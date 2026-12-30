import { createServer } from 'node:http';
import { Cell } from '@ton/core';
import { Pool } from 'pg';
import {
  CheckoutStore,
  StonCheckoutService,
  WebhookSender,
  StonSdkSwapTxBuilder,
  ToncenterChainReader,
  USDT_MASTER_ADDRESS,
  createStonApi,
  formatUnits,
  friendlyAddress,
  verifyWebhookSignature,
  type IncomingTransfer,
  type Invoice,
} from 'ston-checkout';

const databaseUrl = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/ston_checkout';
const TEST_PAYER = 'EQDWK8m3J1UXmb63zcWKWSavBMEAT7a1qUjIXAi8Vda6mebj';
const STON = 'EQA2kCVNwVsil2EM2mB0SkXytxCqQjS4mttjDpnXmwG9T6bO';
const WEBHOOK_SECRET = 'live-run-secret';

function mt(date = new Date()): string {
  return (
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Edmonton',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date) + ' MT'
  );
}

function utc(ts: number): string {
  return new Date(ts * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function log(...args: unknown[]) {
  console.log(...args);
}

function decodeSwapBody(payload: string) {
  const s = Cell.fromBase64(payload).beginParse();
  const op = s.loadUint(32);
  const queryId = s.loadUintBig(64);
  const amount = s.loadCoins();
  return { op: '0x' + op.toString(16), queryId, amount };
}

async function main() {
  log(`# ston-checkout live run, started ${mt()}`);
  log(`Node.js ${process.version}`);

  const pool = new Pool({ connectionString: databaseUrl });
  await pool.query(
    'DROP TABLE IF EXISTS ston_checkout_webhooks, ston_checkout_payments, ston_checkout_invoices, ston_checkout_cursors',
  );
  const store = new CheckoutStore(pool);
  await store.migrate();

  // 1. Find a public address that recently received USDT from a STON.fi swap, with a non-zero query id.
  const scout = new ToncenterChainReader();
  const candidates = [
    'EQBB37CSXkSuzly7DgaNq17G_60FpgN88uKFBvKdSuCmsIzy',
    'EQDWK8m3J1UXmb63zcWKWSavBMEAT7a1qUjIXAi8Vda6mebj',
    'EQD3VHnOngGiPLTqQfFyz2ke0-I7dhW7xqgWG-az6w8qr-uQ',
  ];
  let merchant = '';
  let sample: IncomingTransfer | null = null;
  let history: IncomingTransfer[] = [];
  for (const candidate of candidates) {
    const list = await scout.getIncomingTransfers({ ownerAddress: candidate, jettonMaster: USDT_MASTER_ADDRESS, limit: 50 });
    const hit = [...list].reverse().find((t) => t.queryId !== 0n && t.amountUnits > 0n);
    log(`Candidate merchant ${candidate}: ${list.length} incoming USDT transfers, usable: ${hit ? 'yes' : 'no'}`);
    if (hit) {
      merchant = candidate;
      sample = hit;
      history = list;
      break;
    }
  }
  if (!sample) throw new Error('No usable incoming USDT transfer found');

  // 2. Local webhook receiver that checks the HMAC signature.
  const received: Array<{ type: string; verified: boolean; invoiceId: string; status: string }> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const verified = verifyWebhookSignature(
        body,
        WEBHOOK_SECRET,
        String(req.headers['x-ston-checkout-timestamp'] ?? ''),
        String(req.headers['x-ston-checkout-signature'] ?? ''),
      );
      const parsed = JSON.parse(body);
      received.push({ type: parsed.type, verified, invoiceId: parsed.invoice.id, status: parsed.invoice.status });
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const service = new StonCheckoutService(
    store,
    createStonApi(),
    new StonSdkSwapTxBuilder(),
    scout,
    new WebhookSender({ url: `http://127.0.0.1:${port}/webhook`, secret: WEBHOOK_SECRET }),
    {
      merchantAddress: merchant,
      invoiceTtlSeconds: 1800,
      slippageTolerance: '0.01',
      quoteTtlSeconds: 300,
      webhookMaxAttempts: 5,
      webhookBackoffMs: 1000,
      jettonTransferTon: 100_000_000n,
      jettonForwardTon: 10_000_000n,
    },
  );

  // 3. Create invoices. The first one reuses the query id of the real transfer so settlement matching can be shown.
  const matched = await store.insertInvoice({
    merchantRef: 'live-match-1',
    merchantAddress: merchant,
    amountUnits: sample.amountUnits,
    queryId: sample.queryId,
    memo: `ston-checkout:${sample.queryId}`,
    ttlSeconds: 1800,
  });
  const again = await service.createInvoice({ amountUsdt: '1', merchantRef: 'live-match-1' });
  const fresh = await service.createInvoice({ amountUsdt: '10', merchantRef: 'live-order-10' });
  const freshAgain = await service.createInvoice({ amountUsdt: '10', merchantRef: 'live-order-10' });

  log('');
  log('## Invoices');
  log(`Merchant address (public, received USDT from STON.fi swaps): ${merchant}`);
  log(`Invoice live-match-1: id ${matched.invoice.id}, amount ${formatUnits(matched.invoice.amountUnits)} USDT, query id ${matched.invoice.queryId}, memo ${matched.invoice.memo}`);
  log(`Second create with merchantRef live-match-1 returned the same invoice: ${again.id === matched.invoice.id}`);
  log(`Invoice live-order-10: id ${fresh.id}, amount ${formatUnits(fresh.amountUnits)} USDT, query id ${fresh.queryId}, memo ${fresh.memo}, expires ${fresh.expiresAt.toISOString()}`);
  log(`Second create with merchantRef live-order-10 returned the same invoice: ${freshAgain.id === fresh.id}`);
  log(`Invoices in database: ${await store.countInvoices()}`);

  // 4. Quotes and unsigned transactions for a test payer address. Nothing is signed or sent.
  log('');
  log(`## Quotes for invoice live-order-10 (10 USDT), payer ${TEST_PAYER}`);
  for (const asset of ['USDT', 'TON', STON]) {
    const quote = await service.buildPayment(fresh.id, TEST_PAYER, asset);
    const msg = quote.transaction.messages[0];
    log('');
    log(`### ${quote.kind} (offer asset ${asset === STON ? 'STON ' + STON : asset})`);
    log(`- offer units: ${quote.offerUnits} (${formatUnits(BigInt(quote.offerUnits), quote.kind === 'swap_jetton' || quote.kind === 'swap_ton' ? 9 : 6)})`);
    log(`- expected USDT out: ${formatUnits(BigInt(quote.expectedUsdtUnits))} USDT`);
    log(`- min USDT out: ${formatUnits(BigInt(quote.minUsdtUnits))} USDT`);
    if (quote.routerAddress) {
      log(`- router: ${quote.routerAddress} (v${quote.routerVersion}), pool: ${quote.poolAddress}, price impact: ${quote.priceImpact}`);
    }
    log(`- TON Connect message: to ${msg.address}, value ${msg.amount} nanoton, validUntil ${quote.transaction.validUntil}`);
    log(`- payload (base64 BOC): ${msg.payload}`);
    if (quote.kind === 'direct_usdt') {
      const s = Cell.fromBase64(msg.payload!).beginParse();
      const op = s.loadUint(32);
      const qid = s.loadUintBig(64);
      const amount = s.loadCoins();
      const dest = s.loadAddress();
      log(`- decoded: op 0x${op.toString(16)} (jetton transfer), query id ${qid}, amount ${formatUnits(amount)} USDT, destination ${dest.toString({ bounceable: true, urlSafe: true })}`);
    } else {
      const d = decodeSwapBody(msg.payload!);
      log(`- decoded outer body: op ${d.op}, query id ${d.queryId}, coins ${d.amount}`);
      log(`- swap query id equals invoice query id: ${d.queryId === fresh.queryId}`);
    }
  }

  // 5. Settlement matching against real mainnet transfers.
  log('');
  log('## Settlement matching on TON mainnet (read-only)');
  log(`Incoming USDT transfers to ${merchant} read from TON Center: ${history.length}`);
  const sync = await service.syncSettlements();
  log(`syncSettlements: scanned ${sync.scanned}, paid ${sync.paid.length}, underpaid ${sync.underpaid.length}, unmatched ${sync.unmatched}, duplicates ${sync.duplicates}, expired ${sync.expired.length}`);
  const payments = await store.listPayments();
  const hit = payments.find((p) => p.txHash === sample!.txHash);
  log('');
  log('Matched transfer:');
  log(`- tx hash: ${sample.txHash}`);
  log(`- lt: ${sample.lt}, time: ${utc(sample.timestamp)}`);
  log(`- from (source owner): ${friendlyAddress(sample.source)}`);
  log(`- query id: ${sample.queryId}`);
  log(`- amount: ${formatUnits(sample.amountUnits)} USDT (${sample.amountUnits} units)`);
  log(`- stored result: ${hit?.result}, invoice: ${hit?.invoiceId}`);
  log(`- tonviewer: https://tonviewer.com/transaction/${sample.txHash}`);
  const after = await service.getInvoice(matched.invoice.id);
  log(`Invoice live-match-1 status: ${after?.status}, paid ${formatUnits(after?.paidUnits ?? 0n)} USDT, paidAt ${after?.paidAt?.toISOString()}`);

  log('');
  log('Other incoming transfers to the same address (stored as unmatched, up to 5):');
  for (const p of payments.filter((p) => p.result === 'unmatched').slice(-5)) {
    log(`- ${p.txHash}: ${formatUnits(p.amountUnits)} USDT, query id ${p.queryId}, ${utc(p.timestamp)}, comment ${JSON.stringify(p.comment)}`);
  }

  // 6. Idempotency: reset the cursor and scan again.
  await pool.query('DELETE FROM ston_checkout_cursors');
  const rescan = await service.syncSettlements();
  log('');
  log(`Rescan after cursor reset: scanned ${rescan.scanned}, paid ${rescan.paid.length}, duplicates ${rescan.duplicates}, unmatched ${rescan.unmatched}`);
  log(`Payment rows after rescan: ${(await store.listPayments()).length}`);

  // 7. Webhooks.
  const delivered = await service.deliverWebhooks();
  log('');
  log('## Webhooks');
  log(`Delivered ${delivered.delivered}, failed ${delivered.failed}`);
  for (const r of received) {
    log(`- ${r.type} for invoice ${r.invoiceId}, status ${r.status}, signature verified: ${r.verified}`);
  }
  log(`Webhook rows: ${JSON.stringify(await store.webhookStatuses())}`);
  const invoices: Invoice[] = await service.listInvoices();
  log(`Final invoices: ${invoices.map((i) => `${i.merchantRef}=${i.status}`).join(', ')}`);

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
  log('');
  log(`Finished ${mt()}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
