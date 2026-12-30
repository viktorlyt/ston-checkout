# ston-checkout

NestJS module for non-custodial USDT checkout on TON. A merchant creates an invoice priced in USDT (the USDT jetton on TON). The payer can pay in USDT directly, or in TON or another jetton, which is swapped to USDT on STON.fi and sent straight to the merchant address. The module tracks settlement in PostgreSQL and notifies the merchant with HMAC-signed webhooks.

The payer signs in their own wallet through TON Connect. The backend only builds unsigned transaction payloads and watches the chain. It never holds funds or keys.

> Prototype for a STON.fi DEX grant application. MIT licensed.

## What it does

- **NestJS module**: `StonCheckoutModule.forRoot(...)` and `StonCheckoutModule.forRootAsync(...)`.
- **Invoices priced in USDT**: `createInvoice` stores the amount, the merchant address, and a random 63-bit query id. Creating an invoice again with the same `merchantRef` returns the existing invoice.
- **Direct USDT payment**: builds a TEP-74 jetton transfer to the merchant with the invoice query id and the memo `ston-checkout:<query id>`.
- **Pay with TON or another jetton**: asks the STON.fi API for a reverse swap quote (`simulateReverseSwap`) and builds the swap with the official `@ston-fi/sdk`. The swap uses `receiverAddress` = merchant, `queryId` = invoice query id, and `minAskAmount` = invoice amount, so the merchant gets at least the invoice amount or the swap is refunded to the payer.
- **Settlement tracking**: reads incoming USDT jetton transfers to the merchant from TON Center v3 and matches them to invoices by query id. On-chain data shows that STON.fi keeps the swap query id on the USDT transfer that reaches the receiver (see [docs/live-run.md](docs/live-run.md)).
- **Idempotent**: every transfer hash is stored once. Running the sync again, or after a restart, does not pay an invoice twice or send a webhook twice.
- **Partial payments**: transfers with the same query id are added up. The invoice is `underpaid` until the sum reaches the amount.
- **Webhooks**: `invoice.paid`, `invoice.underpaid`, and `invoice.expired`, signed with HMAC-SHA256 over `timestamp.payload`, stored in an outbox table, and retried with backoff.
- **React component**: `StonCheckout` from `ston-checkout/react` shows the invoice, lets the payer choose an asset, asks the backend for a quote, and passes the transaction to the wallet.

## Invoice statuses

`pending` -> `paid`

`pending` -> `underpaid` -> `paid`

`pending` -> `expired` when the invoice time runs out before payment.

## Why query id and not a comment

STON.fi swap output arrives at the receiver with `forward_ton_amount` = 0 and no comment, so a text memo cannot be read for swap payments. The query id of the swap is kept on the final USDT transfer, so the query id is used as the invoice reference for both direct and swap payments. The memo is still added to direct USDT payments so a person can read it in an explorer.

## Requirements

- Node.js 22+
- PostgreSQL 15+

## Quick start

```ts
import { Module } from '@nestjs/common';
import { StonCheckoutModule } from 'ston-checkout';

@Module({
  imports: [
    StonCheckoutModule.forRoot({
      databaseUrl: process.env.DATABASE_URL!,
      merchantAddress: 'EQ...',
      webhookUrl: 'https://shop.example/webhooks/ston-checkout',
      webhookSecret: process.env.WEBHOOK_SECRET!,
    }),
  ],
})
export class AppModule {}
```

```ts
await checkout.migrate();

const invoice = await checkout.createInvoice({ amountUsdt: '10', merchantRef: 'order-1001' });

// payerAddress comes from TON Connect on the frontend
const quote = await checkout.buildPayment(invoice.id, payerAddress, 'TON');
// quote.transaction is a TON Connect transaction: { validUntil, messages: [{ address, amount, payload }] }

await checkout.syncSettlements();
await checkout.deliverWebhooks();
```

### React

```tsx
import { StonCheckout } from 'ston-checkout/react';

<StonCheckout
  apiBaseUrl="https://shop.example"
  invoiceId={invoice.id}
  payerAddress={walletAddress}
  sendTransaction={(tx) => tonConnectUI.sendTransaction(tx)}
/>;
```

The backend needs two endpoints for the component: `GET /checkout/invoices/:id` and `POST /checkout/invoices/:id/quote` with `{ payerAddress, offerAsset }`.

### Verify a webhook

```ts
import { verifyWebhookSignature } from 'ston-checkout';

const ok = verifyWebhookSignature(
  rawBody,
  secret,
  req.headers['x-ston-checkout-timestamp'],
  req.headers['x-ston-checkout-signature'],
);
```

## Limits of the prototype

- Only STON.fi router v2 and later can send swap output to another address. Quotes ask the API for v2 routers only. Some jettons have no v2 route to USDT with enough liquidity (for example NOT on 2026-12-30), and the quote then fails with the API error.
- Only single-pool routes returned by the STON.fi API are used. Omniston is not used yet.
- The React component is not wired to a running HTTP server in this prototype.

## Docker Compose

```bash
docker compose up --build
```

Compose starts PostgreSQL 17 and the read-only live demo.

## Live run

See [docs/live-run.md](docs/live-run.md) for a read-only run against the STON.fi API and TON mainnet: real quotes for TON to USDT and STON to USDT, unsigned payloads for a test address, and settlement matching of a real USDT transfer.

## Development

```bash
npm ci
npm run lint
npm run build
npm test
```

Tests use a local PostgreSQL database from `DATABASE_URL`.

## License

MIT. Copyright (c) 2026 Viktor Lytvynenko.
