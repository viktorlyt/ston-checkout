import { randomBytes } from 'node:crypto';
import type { SenderArguments } from '@ton/core';
import { friendlyAddress, rawAddress, sameAddress } from './address';
import { askUnitsForInvoice, parseUnits } from './amounts';
import type { ChainReader } from './chain-reader';
import { cellToBase64, jettonTransferBody, textComment } from './payloads';
import type { StonApi, SwapTxBuilder } from './ston-swap';
import type { CheckoutStore } from './store';
import {
  TON_ASSET_ADDRESS,
  USDT_MASTER_ADDRESS,
  type CreateInvoiceInput,
  type Invoice,
  type PaymentKind,
  type PaymentQuote,
  type SettlementResult,
  type TonConnectTransaction,
} from './types';
import { buildWebhookPayload, type WebhookSender } from './webhook';

export interface CheckoutConfig {
  merchantAddress: string;
  invoiceTtlSeconds: number;
  slippageTolerance: string;
  quoteTtlSeconds: number;
  webhookMaxAttempts: number;
  webhookBackoffMs: number;
  jettonTransferTon: bigint;
  jettonForwardTon: bigint;
}

export class StonCheckoutService {
  constructor(
    private readonly store: CheckoutStore,
    private readonly api: StonApi,
    private readonly swapBuilder: SwapTxBuilder,
    private readonly chain: ChainReader,
    private readonly webhook: WebhookSender | null,
    private readonly config: CheckoutConfig,
  ) {}

  migrate(): Promise<void> {
    return this.store.migrate();
  }

  async createInvoice(input: CreateInvoiceInput): Promise<Invoice> {
    const amountUnits =
      input.amountUnits !== undefined
        ? BigInt(input.amountUnits)
        : input.amountUsdt !== undefined
          ? parseUnits(input.amountUsdt)
          : 0n;
    if (amountUnits <= 0n) {
      throw new Error('Invoice amount must be positive');
    }
    const merchantAddress = input.merchantAddress ?? this.config.merchantAddress;
    rawAddress(merchantAddress);
    for (let attempt = 0; attempt < 5; attempt++) {
      const queryId = randomQueryId();
      try {
        const { invoice } = await this.store.insertInvoice({
          merchantRef: input.merchantRef ?? null,
          merchantAddress,
          amountUnits,
          queryId,
          memo: `ston-checkout:${queryId.toString()}`,
          ttlSeconds: input.ttlSeconds ?? this.config.invoiceTtlSeconds,
        });
        return invoice;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'Query id collision') {
          throw error;
        }
      }
    }
    throw new Error('Could not allocate a unique query id');
  }

  getInvoice(id: string): Promise<Invoice | null> {
    return this.store.getInvoice(id);
  }

  listInvoices(limit?: number): Promise<Invoice[]> {
    return this.store.listInvoices(limit);
  }

  /**
   * Builds an unsigned TON Connect transaction for the payer.
   * offerAsset is "TON", the TON placeholder address, USDT, or any jetton master that STON.fi can swap to USDT.
   */
  async buildPayment(invoiceId: string, payerAddress: string, offerAsset = 'USDT'): Promise<PaymentQuote> {
    const invoice = await this.requirePayableInvoice(invoiceId);
    rawAddress(payerAddress);
    const asset = normalizeAsset(offerAsset);
    const validUntil = Math.min(
      Math.floor(Date.now() / 1000) + this.config.quoteTtlSeconds,
      Math.floor(invoice.expiresAt.getTime() / 1000),
    );

    if (sameAddress(asset, USDT_MASTER_ADDRESS)) {
      const payerJettonWallet = await this.api.getJettonWalletAddress({
        ownerAddress: payerAddress,
        jettonAddress: USDT_MASTER_ADDRESS,
      });
      const body = jettonTransferBody({
        queryId: invoice.queryId,
        amount: invoice.amountUnits,
        destination: invoice.merchantAddress,
        responseDestination: payerAddress,
        forwardTonAmount: this.config.jettonForwardTon,
        forwardPayload: textComment(invoice.memo),
      });
      return {
        invoiceId: invoice.id,
        kind: 'direct_usdt',
        offerAsset: USDT_MASTER_ADDRESS,
        offerUnits: invoice.amountUnits.toString(),
        expectedUsdtUnits: invoice.amountUnits.toString(),
        minUsdtUnits: invoice.amountUnits.toString(),
        invoiceUnits: invoice.amountUnits.toString(),
        queryId: invoice.queryId.toString(),
        transaction: {
          validUntil,
          messages: [
            {
              address: friendlyAddress(payerJettonWallet),
              amount: this.config.jettonTransferTon.toString(),
              payload: cellToBase64(body),
            },
          ],
        },
      };
    }

    const targetAsk = askUnitsForInvoice(invoice.amountUnits, this.config.slippageTolerance);
    const simulation = await this.api.simulateReverseSwap({
      offerAddress: asset,
      askAddress: USDT_MASTER_ADDRESS,
      askUnits: targetAsk.toString(),
      slippageTolerance: this.config.slippageTolerance,
      dexVersion: ['2'],
    });
    if (BigInt(simulation.minAskUnits) < invoice.amountUnits) {
      throw new Error('Quote minimum output is below the invoice amount');
    }
    const offerIsTon = sameAddress(asset, TON_ASSET_ADDRESS);
    const tx: SenderArguments = await this.swapBuilder.buildSwapTx({
      simulation,
      payerAddress,
      merchantAddress: invoice.merchantAddress,
      offerIsTon,
      offerJettonAddress: asset,
      askJettonAddress: USDT_MASTER_ADDRESS,
      offerUnits: BigInt(simulation.offerUnits),
      minAskUnits: invoice.amountUnits,
      queryId: invoice.queryId,
      // Wallet addresses from the simulation, so the SDK does not need extra RPC calls.
      offerJettonWallet: simulation.offerJettonWallet,
      askJettonWallet: simulation.askJettonWallet,
    });
    const transaction: TonConnectTransaction = {
      validUntil,
      messages: [
        {
          address: tx.to.toString({ bounceable: true, urlSafe: true }),
          amount: tx.value.toString(),
          payload: tx.body ? cellToBase64(tx.body) : undefined,
        },
      ],
    };
    const kind: PaymentKind = offerIsTon ? 'swap_ton' : 'swap_jetton';
    return {
      invoiceId: invoice.id,
      kind,
      offerAsset: asset,
      offerUnits: simulation.offerUnits,
      expectedUsdtUnits: simulation.askUnits,
      minUsdtUnits: invoice.amountUnits.toString(),
      invoiceUnits: invoice.amountUnits.toString(),
      queryId: invoice.queryId.toString(),
      routerAddress: simulation.routerAddress,
      routerVersion: `${simulation.router.majorVersion}.${simulation.router.minorVersion}`,
      poolAddress: simulation.poolAddress,
      priceImpact: simulation.priceImpact,
      transaction,
    };
  }

  /** Reads new incoming USDT transfers to the merchant and matches them to invoices by query id. */
  async syncSettlements(): Promise<SettlementResult> {
    const merchant = this.config.merchantAddress;
    const afterLt = await this.store.getCursor(merchant);
    const transfers = await this.chain.getIncomingTransfers({
      ownerAddress: merchant,
      jettonMaster: USDT_MASTER_ADDRESS,
      afterLt,
    });
    const result: SettlementResult = {
      scanned: transfers.length,
      paid: [],
      underpaid: [],
      expired: [],
      unmatched: 0,
      duplicates: 0,
    };
    let maxLt = afterLt ?? 0n;
    for (const transfer of transfers) {
      if (transfer.lt > maxLt) {
        maxLt = transfer.lt;
      }
      if (!sameAddress(transfer.jettonMaster, USDT_MASTER_ADDRESS)) {
        continue;
      }
      const applied = await this.store.applyTransfer(transfer, buildWebhookPayload);
      if (applied.result === 'paid' && applied.invoice) {
        result.paid.push(applied.invoice);
      } else if (applied.result === 'underpaid' && applied.invoice) {
        result.underpaid.push(applied.invoice);
      } else if (applied.result === 'duplicate') {
        result.duplicates += 1;
      } else {
        result.unmatched += 1;
      }
    }
    if (maxLt > 0n) {
      await this.store.setCursor(merchant, maxLt);
    }
    result.expired = await this.store.expireInvoices(buildWebhookPayload);
    return result;
  }

  async deliverWebhooks(): Promise<{ delivered: number; failed: number }> {
    const stats = { delivered: 0, failed: 0 };
    if (!this.webhook) {
      return stats;
    }
    const pending = await this.store.pendingWebhooks();
    for (const row of pending) {
      const sent = await this.webhook.send(row.id, row.payload);
      if (sent.ok) {
        await this.store.markWebhookDelivered(row.id);
        stats.delivered += 1;
      } else {
        await this.store.markWebhookFailed(
          row.id,
          sent.error ?? 'unknown error',
          this.config.webhookMaxAttempts,
          this.config.webhookBackoffMs,
        );
        stats.failed += 1;
      }
    }
    return stats;
  }

  private async requirePayableInvoice(invoiceId: string): Promise<Invoice> {
    const invoice = await this.store.getInvoice(invoiceId);
    if (!invoice) {
      throw new Error('Invoice not found');
    }
    if (invoice.status === 'paid') {
      throw new Error('Invoice is already paid');
    }
    if (invoice.status === 'expired' || invoice.expiresAt.getTime() <= Date.now()) {
      throw new Error('Invoice has expired');
    }
    return invoice;
  }
}

export function randomQueryId(): bigint {
  // 63 random bits, never zero, so it fits uint64 and is not the default query id.
  const value = randomBytes(8).readBigUInt64BE() & 0x7fffffffffffffffn;
  return value === 0n ? 1n : value;
}

export function normalizeAsset(asset: string): string {
  const upper = asset.trim().toUpperCase();
  if (upper === 'USDT') {
    return USDT_MASTER_ADDRESS;
  }
  if (upper === 'TON') {
    return TON_ASSET_ADDRESS;
  }
  return friendlyAddress(asset);
}
