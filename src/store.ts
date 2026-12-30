import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { rawAddress } from './address';
import type { IncomingTransfer, Invoice, InvoiceStatus, PaymentRecord, WebhookEventType } from './types';

interface InvoiceRow {
  id: string;
  merchant_ref: string | null;
  merchant_address: string;
  amount_units: string;
  query_id: string;
  memo: string;
  status: InvoiceStatus;
  paid_units: string;
  created_at: Date;
  expires_at: Date;
  paid_at: Date | null;
}

function toInvoice(row: InvoiceRow): Invoice {
  return {
    id: row.id,
    merchantRef: row.merchant_ref,
    merchantAddress: row.merchant_address,
    amountUnits: BigInt(row.amount_units),
    queryId: BigInt(row.query_id),
    memo: row.memo,
    status: row.status,
    paidUnits: BigInt(row.paid_units),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    paidAt: row.paid_at,
  };
}

export interface WebhookRow {
  id: string;
  invoiceId: string;
  eventType: WebhookEventType;
  payload: string;
  attempts: number;
}

export class CheckoutStore {
  constructor(private readonly pool: Pool) {}

  async migrate(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ston_checkout_invoices (
        id uuid PRIMARY KEY,
        merchant_ref text UNIQUE,
        merchant_address text NOT NULL,
        amount_units numeric(40, 0) NOT NULL,
        query_id numeric(20, 0) NOT NULL UNIQUE,
        memo text NOT NULL,
        status text NOT NULL CHECK (status IN ('pending', 'paid', 'underpaid', 'expired')),
        paid_units numeric(40, 0) NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        paid_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS ston_checkout_payments (
        tx_hash text PRIMARY KEY,
        invoice_id uuid REFERENCES ston_checkout_invoices(id),
        query_id numeric(20, 0) NOT NULL,
        amount_units numeric(40, 0) NOT NULL,
        source text NOT NULL,
        lt numeric(30, 0) NOT NULL,
        tx_time timestamptz NOT NULL,
        comment text,
        result text NOT NULL,
        seen_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS ston_checkout_webhooks (
        id uuid PRIMARY KEY,
        invoice_id uuid NOT NULL REFERENCES ston_checkout_invoices(id),
        event_type text NOT NULL,
        payload text NOT NULL,
        status text NOT NULL DEFAULT 'pending',
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        last_error text,
        created_at timestamptz NOT NULL DEFAULT now(),
        delivered_at timestamptz,
        UNIQUE (invoice_id, event_type)
      );
      CREATE TABLE IF NOT EXISTS ston_checkout_cursors (
        merchant_address text PRIMARY KEY,
        last_lt numeric(30, 0) NOT NULL
      );
    `);
  }

  async insertInvoice(input: {
    merchantRef: string | null;
    merchantAddress: string;
    amountUnits: bigint;
    queryId: bigint;
    memo: string;
    ttlSeconds: number;
  }): Promise<{ invoice: Invoice; created: boolean }> {
    const id = randomUUID();
    const inserted = await this.pool.query<InvoiceRow>(
      `INSERT INTO ston_checkout_invoices
         (id, merchant_ref, merchant_address, amount_units, query_id, memo, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', now() + ($7 || ' seconds')::interval)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        id,
        input.merchantRef,
        rawAddress(input.merchantAddress),
        input.amountUnits.toString(),
        input.queryId.toString(),
        input.memo,
        String(input.ttlSeconds),
      ],
    );
    if (inserted.rows[0]) {
      return { invoice: toInvoice(inserted.rows[0]), created: true };
    }
    if (input.merchantRef) {
      const existing = await this.findByMerchantRef(input.merchantRef);
      if (existing) {
        return { invoice: existing, created: false };
      }
    }
    throw new Error('Query id collision');
  }

  async findByMerchantRef(merchantRef: string): Promise<Invoice | null> {
    const result = await this.pool.query<InvoiceRow>(
      'SELECT * FROM ston_checkout_invoices WHERE merchant_ref = $1',
      [merchantRef],
    );
    return result.rows[0] ? toInvoice(result.rows[0]) : null;
  }

  async getInvoice(id: string): Promise<Invoice | null> {
    const result = await this.pool.query<InvoiceRow>('SELECT * FROM ston_checkout_invoices WHERE id = $1', [id]);
    return result.rows[0] ? toInvoice(result.rows[0]) : null;
  }

  async listInvoices(limit = 50): Promise<Invoice[]> {
    const result = await this.pool.query<InvoiceRow>(
      'SELECT * FROM ston_checkout_invoices ORDER BY created_at DESC LIMIT $1',
      [limit],
    );
    return result.rows.map(toInvoice);
  }

  async countInvoices(): Promise<number> {
    const result = await this.pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM ston_checkout_invoices');
    return Number(result.rows[0]?.count ?? 0);
  }

  async getCursor(merchantAddress: string): Promise<bigint | null> {
    const result = await this.pool.query<{ last_lt: string }>(
      'SELECT last_lt::text AS last_lt FROM ston_checkout_cursors WHERE merchant_address = $1',
      [rawAddress(merchantAddress)],
    );
    return result.rows[0] ? BigInt(result.rows[0].last_lt) : null;
  }

  async setCursor(merchantAddress: string, lt: bigint): Promise<void> {
    await this.pool.query(
      `INSERT INTO ston_checkout_cursors (merchant_address, last_lt) VALUES ($1, $2)
       ON CONFLICT (merchant_address) DO UPDATE
         SET last_lt = GREATEST(ston_checkout_cursors.last_lt, EXCLUDED.last_lt)`,
      [rawAddress(merchantAddress), lt.toString()],
    );
  }

  /**
   * Records one incoming transfer and updates the matching invoice in one transaction.
   * The transfer hash is the primary key, so the same transfer is never applied twice.
   */
  async applyTransfer(
    transfer: IncomingTransfer,
    webhookPayload: (event: WebhookEventType, invoice: Invoice) => string,
  ): Promise<{ result: PaymentRecord['result']; invoice: Invoice | null }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO ston_checkout_payments
           (tx_hash, query_id, amount_units, source, lt, tx_time, comment, result)
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6), $7, 'unmatched')
         ON CONFLICT (tx_hash) DO NOTHING
         RETURNING tx_hash`,
        [
          transfer.txHash,
          transfer.queryId.toString(),
          transfer.amountUnits.toString(),
          transfer.source,
          transfer.lt.toString(),
          transfer.timestamp,
          transfer.comment,
        ],
      );
      if (inserted.rowCount === 0) {
        await client.query('COMMIT');
        return { result: 'duplicate', invoice: null };
      }

      const found = await client.query<InvoiceRow>(
        'SELECT * FROM ston_checkout_invoices WHERE query_id = $1 FOR UPDATE',
        [transfer.queryId.toString()],
      );
      const row = found.rows[0];
      if (!row || rawAddress(row.merchant_address) !== rawAddress(transfer.destination)) {
        await client.query('COMMIT');
        return { result: 'unmatched', invoice: null };
      }

      const invoice = toInvoice(row);
      const paidUnits = invoice.paidUnits + transfer.amountUnits;
      let status: InvoiceStatus;
      let event: WebhookEventType | null = null;
      if (invoice.status === 'paid') {
        status = 'paid';
      } else if (paidUnits >= invoice.amountUnits) {
        status = 'paid';
        event = 'invoice.paid';
      } else {
        status = 'underpaid';
        if (invoice.status !== 'underpaid') {
          event = 'invoice.underpaid';
        }
      }

      const updated = await client.query<InvoiceRow>(
        `UPDATE ston_checkout_invoices
         SET status = $2,
             paid_units = $3,
             paid_at = CASE WHEN $2 = 'paid' AND paid_at IS NULL THEN to_timestamp($4) ELSE paid_at END
         WHERE id = $1
         RETURNING *`,
        [invoice.id, status, paidUnits.toString(), transfer.timestamp],
      );
      const next = toInvoice(updated.rows[0]);
      const result: PaymentRecord['result'] = status === 'paid' && event === null ? 'duplicate' : status;
      await client.query(
        'UPDATE ston_checkout_payments SET invoice_id = $2, result = $3 WHERE tx_hash = $1',
        [transfer.txHash, next.id, result],
      );
      if (event) {
        await this.enqueueWebhook(client, next, event, webhookPayload(event, next));
      }
      await client.query('COMMIT');
      return { result, invoice: next };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async expireInvoices(
    webhookPayload: (event: WebhookEventType, invoice: Invoice) => string,
  ): Promise<Invoice[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query<InvoiceRow>(
        `UPDATE ston_checkout_invoices SET status = 'expired'
         WHERE status = 'pending' AND expires_at <= now()
         RETURNING *`,
      );
      const expired = updated.rows.map(toInvoice);
      for (const invoice of expired) {
        await this.enqueueWebhook(client, invoice, 'invoice.expired', webhookPayload('invoice.expired', invoice));
      }
      await client.query('COMMIT');
      return expired;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async enqueueWebhook(
    client: PoolClient,
    invoice: Invoice,
    event: WebhookEventType,
    payload: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO ston_checkout_webhooks (id, invoice_id, event_type, payload)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (invoice_id, event_type) DO NOTHING`,
      [randomUUID(), invoice.id, event, payload],
    );
  }

  async pendingWebhooks(limit = 20): Promise<WebhookRow[]> {
    const result = await this.pool.query<{
      id: string;
      invoice_id: string;
      event_type: WebhookEventType;
      payload: string;
      attempts: number;
    }>(
      `SELECT id, invoice_id, event_type, payload, attempts FROM ston_checkout_webhooks
       WHERE status = 'pending' AND next_attempt_at <= now()
       ORDER BY created_at ASC LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      id: row.id,
      invoiceId: row.invoice_id,
      eventType: row.event_type,
      payload: row.payload,
      attempts: row.attempts,
    }));
  }

  async markWebhookDelivered(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE ston_checkout_webhooks
       SET status = 'delivered', attempts = attempts + 1, delivered_at = now(), last_error = NULL
       WHERE id = $1`,
      [id],
    );
  }

  async markWebhookFailed(id: string, error: string, maxAttempts: number, backoffMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE ston_checkout_webhooks
       SET attempts = attempts + 1,
           status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE 'pending' END,
           next_attempt_at = now() + (($4 * power(2, attempts)) || ' milliseconds')::interval,
           last_error = $2
       WHERE id = $1`,
      [id, error.slice(0, 500), maxAttempts, String(backoffMs)],
    );
  }

  async listPayments(invoiceId?: string): Promise<PaymentRecord[]> {
    const result = await this.pool.query<{
      tx_hash: string;
      invoice_id: string | null;
      query_id: string;
      amount_units: string;
      source: string;
      lt: string;
      tx_time: Date;
      comment: string | null;
      result: PaymentRecord['result'];
    }>(
      invoiceId
        ? 'SELECT * FROM ston_checkout_payments WHERE invoice_id = $1 ORDER BY lt'
        : 'SELECT * FROM ston_checkout_payments ORDER BY lt',
      invoiceId ? [invoiceId] : [],
    );
    return result.rows.map((row) => ({
      txHash: row.tx_hash,
      invoiceId: row.invoice_id,
      queryId: BigInt(row.query_id),
      amountUnits: BigInt(row.amount_units),
      source: row.source,
      lt: BigInt(row.lt),
      timestamp: Math.floor(row.tx_time.getTime() / 1000),
      comment: row.comment,
      result: row.result,
    }));
  }

  async webhookStatuses(): Promise<Array<{ eventType: string; status: string; attempts: number }>> {
    const result = await this.pool.query<{ event_type: string; status: string; attempts: number }>(
      'SELECT event_type, status, attempts FROM ston_checkout_webhooks ORDER BY created_at',
    );
    return result.rows.map((r) => ({ eventType: r.event_type, status: r.status, attempts: r.attempts }));
  }
}
