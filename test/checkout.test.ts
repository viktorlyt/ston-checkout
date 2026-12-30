import { createServer, type Server } from 'node:http';
import { Address, Cell } from '@ton/core';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CheckoutStore,
  StonCheckoutModule,
  StonCheckoutService,
  ToncenterChainReader,
  USDT_MASTER_ADDRESS,
  askUnitsForInvoice,
  formatUnits,
  parseUnits,
  rawAddress,
  signWebhookPayload,
  verifyWebhookSignature,
  type ChainReader,
  type IncomingTransfer,
  type StonApi,
  type SwapSimulation,
  type SwapTxBuilder,
} from '../src/index';

const databaseUrl = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/ston_checkout';

// Public mainnet addresses used only as valid address strings.
const MERCHANT = 'EQBB37CSXkSuzly7DgaNq17G_60FpgN88uKFBvKdSuCmsIzy';
const PAYER = 'EQDWK8m3J1UXmb63zcWKWSavBMEAT7a1qUjIXAi8Vda6mebj';
const NOT = 'EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT';
const ROUTER_V22 = 'EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3';

class FakeApi implements StonApi {
  reverseCalls: Array<{ askUnits: string; offerAddress: string }> = [];

  async simulateReverseSwap(query: { offerAddress: string; askAddress: string; askUnits: string; slippageTolerance: string }): Promise<SwapSimulation> {
    this.reverseCalls.push({ askUnits: query.askUnits, offerAddress: query.offerAddress });
    const ask = BigInt(query.askUnits);
    const slip = BigInt(Math.round(Number(query.slippageTolerance) * 1_000_000));
    return {
      offerAddress: query.offerAddress,
      askAddress: query.askAddress,
      offerUnits: (ask * 1500n).toString(),
      askUnits: ask.toString(),
      minAskUnits: ((ask * (1_000_000n - slip)) / 1_000_000n).toString(),
      routerAddress: ROUTER_V22,
      poolAddress: 'EQCGScrZe1xbyWqWDvdI6mzP-GAcAWFv6ZXuaJOuSqemxku4',
      priceImpact: '0.0001',
      router: { address: ROUTER_V22, majorVersion: 2, minorVersion: 2, routerType: 'ConstantProduct', ptonMasterAddress: 'EQBnGWMCf3-FZZq1W4IWcWiGAc3PHuZ0_H-7sad2oY00o83S' },
    };
  }

  async simulateSwap(): Promise<SwapSimulation> {
    throw new Error('not used');
  }

  async getJettonWalletAddress(): Promise<string> {
    return 'EQCSLWJ9fY7b0A5OI72wxUp27l4fRlc6GvRBeFf6PiPpH4p3';
  }
}

class FakeSwapBuilder implements SwapTxBuilder {
  calls: Array<Parameters<SwapTxBuilder['buildSwapTx']>[0]> = [];

  async buildSwapTx(params: Parameters<SwapTxBuilder['buildSwapTx']>[0]) {
    this.calls.push(params);
    return { to: Address.parse(params.payerAddress), value: 300_000_000n, body: Cell.EMPTY };
  }
}

class FakeChain implements ChainReader {
  transfers: IncomingTransfer[] = [];

  async getIncomingTransfers(params: { afterLt?: bigint | null }): Promise<IncomingTransfer[]> {
    return this.transfers.filter((t) => !params.afterLt || t.lt > params.afterLt);
  }
}

function transfer(partial: Partial<IncomingTransfer> & { txHash: string; queryId: bigint; amountUnits: bigint; lt: bigint }): IncomingTransfer {
  return {
    timestamp: Math.floor(Date.now() / 1000),
    source: ROUTER_V22,
    destination: rawAddress(MERCHANT),
    jettonMaster: rawAddress(USDT_MASTER_ADDRESS),
    comment: null,
    aborted: false,
    ...partial,
  };
}

describe('amounts', () => {
  it('parses and formats USDT amounts', () => {
    expect(parseUnits('12.5')).toBe(12_500_000n);
    expect(parseUnits('0.000001')).toBe(1n);
    expect(formatUnits(12_500_000n)).toBe('12.5');
    expect(formatUnits(10_000_000n)).toBe('10');
    expect(() => parseUnits('1.1234567')).toThrow();
  });

  it('raises the swap ask so the minimum output covers the invoice', () => {
    const ask = askUnitsForInvoice(10_000_000n, '0.01');
    expect(ask).toBe(10_101_011n);
    expect((ask * 99n) / 100n).toBeGreaterThanOrEqual(10_000_000n);
    expect(askUnitsForInvoice(10_000_000n, '0')).toBe(10_000_000n);
  });
});

describe('webhook signatures', () => {
  it('verifies a correct signature and rejects tampering or old timestamps', () => {
    const payload = '{"type":"invoice.paid"}';
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signWebhookPayload(payload, 'secret', ts);
    expect(verifyWebhookSignature(payload, 'secret', ts, sig)).toBe(true);
    expect(verifyWebhookSignature(payload + ' ', 'secret', ts, sig)).toBe(false);
    expect(verifyWebhookSignature(payload, 'other', ts, sig)).toBe(false);
    const old = String(Math.floor(Date.now() / 1000) - 1000);
    expect(verifyWebhookSignature(payload, 'secret', old, signWebhookPayload(payload, 'secret', old))).toBe(false);
  });
});

describe('ston-checkout with PostgreSQL', () => {
  let pool: Pool;
  let store: CheckoutStore;
  let service: StonCheckoutService;
  let api: FakeApi;
  let swaps: FakeSwapBuilder;
  let chain: FakeChain;
  let server: Server;
  let webhookUrl: string;
  const received: Array<{ verified: boolean; body: string; type: string }> = [];

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl });
    store = new CheckoutStore(pool);
    await store.migrate();
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const verified = verifyWebhookSignature(
          body,
          'whsec',
          String(req.headers['x-ston-checkout-timestamp'] ?? ''),
          String(req.headers['x-ston-checkout-signature'] ?? ''),
        );
        received.push({ verified, body, type: JSON.parse(body).type });
        res.statusCode = 200;
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    webhookUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/webhook`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE ston_checkout_webhooks, ston_checkout_payments, ston_checkout_invoices, ston_checkout_cursors');
    received.length = 0;
    api = new FakeApi();
    swaps = new FakeSwapBuilder();
    chain = new FakeChain();
    const moduleRef = await Test.createTestingModule({
      imports: [
        StonCheckoutModule.forRoot({
          databaseUrl,
          pool,
          merchantAddress: MERCHANT,
          webhookUrl,
          webhookSecret: 'whsec',
          api,
          swapBuilder: swaps,
          chainReader: chain,
        }),
      ],
    }).compile();
    service = moduleRef.get(StonCheckoutService);
  });

  it('creates an invoice once per merchant ref', async () => {
    const first = await service.createInvoice({ amountUsdt: '10', merchantRef: 'order-1' });
    const second = await service.createInvoice({ amountUsdt: '10', merchantRef: 'order-1' });
    expect(second.id).toBe(first.id);
    expect(first.amountUnits).toBe(10_000_000n);
    expect(first.queryId).toBeGreaterThan(0n);
    expect(first.status).toBe('pending');
    expect(await store.countInvoices()).toBe(1);
  });

  it('supports forRootAsync', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        StonCheckoutModule.forRootAsync({
          useFactory: () => ({ databaseUrl, pool, merchantAddress: MERCHANT, api, swapBuilder: swaps, chainReader: chain }),
        }),
      ],
    }).compile();
    const asyncService = moduleRef.get(StonCheckoutService);
    const invoice = await asyncService.createInvoice({ amountUsdt: '1' });
    expect(invoice.status).toBe('pending');
  });

  it('builds a direct USDT transfer with the invoice query id and memo', async () => {
    const invoice = await service.createInvoice({ amountUsdt: '2.5' });
    const quote = await service.buildPayment(invoice.id, PAYER, 'USDT');
    expect(quote.kind).toBe('direct_usdt');
    const body = Cell.fromBase64(quote.transaction.messages[0].payload!).beginParse();
    expect(body.loadUint(32)).toBe(0x0f8a7ea5);
    expect(body.loadUintBig(64)).toBe(invoice.queryId);
    expect(body.loadCoins()).toBe(2_500_000n);
    expect(body.loadAddress().toRawString().toLowerCase()).toBe(rawAddress(MERCHANT));
    body.loadAddress();
    body.loadBit();
    body.loadCoins();
    expect(body.loadBit()).toBe(true);
    const comment = body.loadRef().beginParse();
    expect(comment.loadUint(32)).toBe(0);
    expect(comment.loadStringTail()).toBe(invoice.memo);
  });

  it('builds a swap payment to the merchant with min output equal to the invoice', async () => {
    const invoice = await service.createInvoice({ amountUsdt: '10' });
    const quote = await service.buildPayment(invoice.id, PAYER, 'TON');
    expect(quote.kind).toBe('swap_ton');
    expect(api.reverseCalls[0].askUnits).toBe('10101011');
    expect(quote.minUsdtUnits).toBe('10000000');
    expect(swaps.calls[0].minAskUnits).toBe(10_000_000n);
    expect(swaps.calls[0].queryId).toBe(invoice.queryId);
    expect(rawAddress(swaps.calls[0].merchantAddress)).toBe(rawAddress(MERCHANT));
    expect(swaps.calls[0].offerIsTon).toBe(true);

    const jettonQuote = await service.buildPayment(invoice.id, PAYER, NOT);
    expect(jettonQuote.kind).toBe('swap_jetton');
    expect(swaps.calls[1].offerIsTon).toBe(false);
  });

  it('marks an invoice paid from a matching transfer, only once, and sends a signed webhook', async () => {
    const invoice = await service.createInvoice({ amountUsdt: '10', merchantRef: 'order-2' });
    chain.transfers = [transfer({ txHash: 'tx-paid-1', queryId: invoice.queryId, amountUnits: 10_050_000n, lt: 100n })];

    const first = await service.syncSettlements();
    expect(first.paid.map((i) => i.id)).toEqual([invoice.id]);
    expect((await service.getInvoice(invoice.id))?.status).toBe('paid');

    const delivered = await service.deliverWebhooks();
    expect(delivered.delivered).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0].verified).toBe(true);
    expect(received[0].type).toBe('invoice.paid');

    // Same transfer seen again after a restart (cursor reset) is not applied twice.
    await pool.query('DELETE FROM ston_checkout_cursors');
    const second = await service.syncSettlements();
    expect(second.duplicates).toBe(1);
    expect(second.paid).toHaveLength(0);
    await service.deliverWebhooks();
    expect(received).toHaveLength(1);
    expect(await store.listPayments(invoice.id)).toHaveLength(1);
  });

  it('tracks underpayment and completes the invoice with a second transfer', async () => {
    const invoice = await service.createInvoice({ amountUsdt: '10' });
    chain.transfers = [transfer({ txHash: 'tx-part-1', queryId: invoice.queryId, amountUnits: 4_000_000n, lt: 10n })];
    await service.syncSettlements();
    let current = await service.getInvoice(invoice.id);
    expect(current?.status).toBe('underpaid');
    expect(current?.paidUnits).toBe(4_000_000n);

    chain.transfers.push(transfer({ txHash: 'tx-part-2', queryId: invoice.queryId, amountUnits: 6_000_000n, lt: 11n }));
    await service.syncSettlements();
    current = await service.getInvoice(invoice.id);
    expect(current?.status).toBe('paid');
    expect(current?.paidUnits).toBe(10_000_000n);

    await service.deliverWebhooks();
    expect(received.map((r) => r.type)).toEqual(['invoice.underpaid', 'invoice.paid']);
    expect(received.every((r) => r.verified)).toBe(true);
  });

  it('ignores transfers with an unknown query id and expires old invoices', async () => {
    const invoice = await service.createInvoice({ amountUsdt: '3', ttlSeconds: 1 });
    chain.transfers = [transfer({ txHash: 'tx-unknown', queryId: 42n, amountUnits: 3_000_000n, lt: 5n })];
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const result = await service.syncSettlements();
    expect(result.unmatched).toBe(1);
    expect(result.expired.map((i) => i.id)).toEqual([invoice.id]);
    expect((await service.getInvoice(invoice.id))?.status).toBe('expired');
    await service.deliverWebhooks();
    expect(received.map((r) => r.type)).toEqual(['invoice.expired']);
  });
});

describe('TON Center reader', () => {
  it('keeps only incoming transfers to the owner and decodes comments', async () => {
    const ownerRaw = rawAddress(MERCHANT);
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          jetton_transfers: [
            {
              query_id: '5885731262075120725',
              source: '0:92e1411ae546f5c0b1f4f6f0e8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8',
              destination: ownerRaw,
              amount: '180017365',
              jetton_master: rawAddress(USDT_MASTER_ADDRESS),
              transaction_hash: 'hash1',
              transaction_lt: '126600854000077',
              transaction_now: 1798651285,
              transaction_aborted: false,
              decoded_forward_payload: null,
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const reader = new ToncenterChainReader('https://toncenter.com/api/v3', undefined, fakeFetch);
    const list = await reader.getIncomingTransfers({ ownerAddress: MERCHANT, jettonMaster: USDT_MASTER_ADDRESS });
    expect(list).toHaveLength(1);
    expect(list[0].queryId).toBe(5885731262075120725n);
    expect(list[0].amountUnits).toBe(180017365n);
  });
});
