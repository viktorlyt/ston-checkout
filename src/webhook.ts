import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Invoice, WebhookEventType } from './types';
import { formatUnits } from './amounts';
import { friendlyAddress } from './address';

export function signWebhookPayload(payload: string, secret: string, timestamp: string): string {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(
  payload: string,
  secret: string,
  timestamp: string,
  signatureHeader: string,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) {
    return false;
  }
  const expected = Buffer.from(signWebhookPayload(payload, secret, timestamp), 'utf8');
  const actual = Buffer.from(signatureHeader, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function invoiceToJson(invoice: Invoice) {
  return {
    id: invoice.id,
    merchantRef: invoice.merchantRef,
    merchantAddress: friendlyAddress(invoice.merchantAddress),
    amountUsdt: formatUnits(invoice.amountUnits),
    amountUnits: invoice.amountUnits.toString(),
    paidUnits: invoice.paidUnits.toString(),
    paidUsdt: formatUnits(invoice.paidUnits),
    queryId: invoice.queryId.toString(),
    memo: invoice.memo,
    status: invoice.status,
    createdAt: invoice.createdAt.toISOString(),
    expiresAt: invoice.expiresAt.toISOString(),
    paidAt: invoice.paidAt ? invoice.paidAt.toISOString() : null,
  };
}

export function buildWebhookPayload(event: WebhookEventType, invoice: Invoice): string {
  return JSON.stringify({
    id: `${invoice.id}:${event}`,
    type: event,
    createdAt: new Date().toISOString(),
    invoice: invoiceToJson(invoice),
  });
}

export interface WebhookConfig {
  url: string;
  secret: string;
  timeoutMs?: number;
}

export class WebhookSender {
  constructor(
    private readonly config: WebhookConfig,
    private readonly fetchFn: typeof fetch = globalThis.fetch,
  ) {}

  async send(deliveryId: string, payload: string): Promise<{ ok: boolean; status?: number; error?: string }> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    try {
      const response = await this.fetchFn(this.config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ston-checkout-signature': signWebhookPayload(payload, this.config.secret, timestamp),
          'x-ston-checkout-timestamp': timestamp,
          'x-ston-checkout-delivery': deliveryId,
        },
        body: payload,
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
      });
      return response.ok
        ? { ok: true, status: response.status }
        : { ok: false, status: response.status, error: `HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
