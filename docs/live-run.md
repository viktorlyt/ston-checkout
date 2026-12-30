# Live Run Report

Recorded on **2026-12-30 from 11:28:46 to 11:28:50 MT (UTC-6)**.

This run is read-only. No transaction was signed or sent, and no funds were used. Quotes come from the public STON.fi API, unsigned payloads are built with the official STON.fi SDK, and settlement matching uses real incoming USDT transfers on TON mainnet read from TON Center.

## Environment

- Node.js: `v24.24.0`
- @ston-fi/sdk: `3.0.1`
- @ston-fi/api: `0.35.0`
- @ton/ton: `16.3.0`
- PostgreSQL: 17.12, local instance, database `ston_checkout`
- STON.fi API: `https://api.ston.fi`
- TON Center v3: `https://toncenter.com/api/v3`
- Docker was not installed on this machine, so PostgreSQL ran as a local cluster instead of Docker Compose. The Dockerfile and docker-compose.yml are included.
- No public STON.fi testnet API was found (`api.testnet.ston.fi` did not respond), so the run used mainnet read-only.

## Addresses

- Merchant (public address that received USDT from STON.fi swaps): `EQBB37CSXkSuzly7DgaNq17G_60FpgN88uKFBvKdSuCmsIzy`
- Test payer (public address, used only to build unsigned payloads): `EQDWK8m3J1UXmb63zcWKWSavBMEAT7a1qUjIXAi8Vda6mebj`
- USDT jetton master: `EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs`
- STON jetton master: `EQA2kCVNwVsil2EM2mB0SkXytxCqQjS4mttjDpnXmwG9T6bO`

## Results

- Two invoices were created. Creating an invoice again with the same `merchantRef` returned the same invoice, and the database had 2 invoices.
- Invoice `live-order-10` for 10 USDT got three unsigned TON Connect transactions for the test payer:
  - Direct USDT: jetton transfer of 10 USDT to the merchant, query id `3610634312761336749`, the invoice query id, with memo `ston-checkout:3610634312761336749`.
  - TON to USDT swap: reverse quote of 14.677518551 TON for 10.101012 USDT expected, minimum output set to 10 USDT, router v2.2 `EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3`, price impact 0.000005588. The payload query id equals the invoice query id.
  - STON to USDT swap: reverse quote of 34.757088458 STON for 10.101012 USDT expected, minimum output set to 10 USDT, router v2.2 `EQBigMnbY4NU1uwdvzertV5mv_yI7282R-ffW7XZFWPEVRDG`, price impact 0.000033324. The payload query id equals the invoice query id.
- Decoding both swap payloads shows the merchant address inside the swap body as the receiver.
- The quote asks for slightly more than 10 USDT (10.101012) so that the minimum output after 1% slippage is still at least 10 USDT.
- Settlement: TON Center returned 7 incoming USDT transfers to the merchant. Invoice `live-match-1` was created with the query id `5885731262075120725` and the amount 180.017365 USDT of one real transfer. The sync matched that transfer (tx hash `a+C9hbfdkZD6m6ukzWvBXpf+rznGwS7PiJalPP7SYQk=`, lt `126600854000077`, 2026-12-30 17:21:25 UTC, sent by the STON.fi router v2.2) and marked the invoice `paid`. The other 6 transfers were stored as unmatched.
- [Matched transfer on tonviewer](https://tonviewer.com/transaction/a+C9hbfdkZD6m6ukzWvBXpf+rznGwS7PiJalPP7SYQk=)
- Idempotency: after the cursor was reset and the sync ran again, all 7 transfers were seen as duplicates, no invoice was paid again, and the payments table still had 7 rows.
- Webhook: one `invoice.paid` webhook was delivered to a local receiver, the HMAC signature was verified, and it was not sent again after the rescan.

## Query id is kept through STON.fi swaps

Before the run, traces of real STON.fi swaps from 2026-12-30 were read from tonapi to check that the query id can be used as the invoice reference. In each trace the query id of the payer's swap was the same on the USDT transfer that reached the receiver:

| Swap | Router | Payer wallet tx (trace) | Query id on the USDT transfer to the receiver |
| --- | --- | --- | --- |
| TON to USDT | v2.2 `EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3` | [ce10b966...3919](https://tonviewer.com/transaction/ce10b96607fc57a34855b0b54a1cf89e577541cc4f76d41718e24a5f4c883919) | 5885731262075120725 |
| TON to USDT | v1 `EQB3ncyBUTjZUA5EnFKR5_EnOMI9V1tTEAAPaiU71gc4TiUt` | [bdafec80...9984](https://tonviewer.com/transaction/bdafec802bca5bf1465077964d23e42d2936ea32e8b0681b129f1b3eb3599984) | 1798646658 |
| Jetton to USDT | v2.2 `EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3` | [ea441eec...49](https://tonviewer.com/transaction/ea441eece74c7b8eea53c6b94fd607f094b6a172f50e8960dbf78853eb157e49) | 8974212232342393086 |
| Jetton to USDT | v1 `EQB3ncyBUTjZUA5EnFKR5_EnOMI9V1tTEAAPaiU71gc4TiUt` | [fa5e4b04...0b](https://tonviewer.com/transaction/fa5e4b04afa13f42517d6022063a445b8707b159173b54486cc0d58276e4c90b) | 460452933740289 |

The matched transfer above is the first row: its source is the v2.2 router and its query id is 5885731262075120725.

In these swaps the USDT transfer to the receiver had `forward_ton_amount` = 0 and no comment, so a text memo would not reach the merchant for swap payments. That is why invoices are matched by query id.

## Limits seen during the run

- Router v1 has no `receiverAddress`, so swap output goes back to the payer. Quotes ask the API for v2 routers only (`dex_version=2`).
- A reverse quote for NOT to USDT with `dex_version=2` failed with `1015: Insufficient liquidity`. DOGS and CATI failed with `1010: Could not find pool address`. STON and MAJOR worked. Multi-hop routes through Omniston are planned for the grant work.
- The public TON Center API returned HTTP 429 a few times. The reader now retries with backoff.

## Full output

```
# ston-checkout live run, started 2026-12-30, 11:28:46 MT
Node.js v24.24.0
Candidate merchant EQBB37CSXkSuzly7DgaNq17G_60FpgN88uKFBvKdSuCmsIzy: 7 incoming USDT transfers, usable: yes

## Invoices
Merchant address (public, received USDT from STON.fi swaps): EQBB37CSXkSuzly7DgaNq17G_60FpgN88uKFBvKdSuCmsIzy
Invoice live-match-1: id 5ae77b42-3f93-4f74-bc08-356d161fbe73, amount 180.017365 USDT, query id 5885731262075120725, memo ston-checkout:5885731262075120725
Second create with merchantRef live-match-1 returned the same invoice: true
Invoice live-order-10: id ae61506c-6d66-41c4-a9f3-e7825e6514b8, amount 10 USDT, query id 3610634312761336749, memo ston-checkout:3610634312761336749, expires 2026-12-30T17:58:46.762Z
Second create with merchantRef live-order-10 returned the same invoice: true
Invoices in database: 2

## Quotes for invoice live-order-10 (10 USDT), payer EQDWK8m3J1UXmb63zcWKWSavBMEAT7a1qUjIXAi8Vda6mebj

### direct_usdt (offer asset USDT)
- offer units: 10000000 (10)
- expected USDT out: 10 USDT
- min USDT out: 10 USDT
- TON Connect message: to EQDOmTGFywRYAe13JX0dnbBp8UUrE7wD4rQABqBHO_9nNdJ3, value 100000000 nanoton, validUntil 1798652026
- payload (base64 BOC): te6cckEBAgEAgAABrA+KfqUyG4zHCfnjrTmJaAgAg79hJLyJXZy5dhwNG1a9jf9aC0wG+eXFCg3lOpXBTWEANYrybcnVReZvrfNxYpZJq8EwQBPtrWpSMhcCLxV1rqZHMS0BAQBKAAAAAHN0b24tY2hlY2tvdXQ6MzYxMDYzNDMxMjc2MTMzNjc0OSrkQAk=
- decoded: op 0xf8a7ea5 (jetton transfer), query id 3610634312761336749, amount 10 USDT, destination EQBB37CSXkSuzly7DgaNq17G_60FpgN88uKFBvKdSuCmsIzy

### swap_ton (offer asset TON)
- offer units: 14677518551 (14.677518551)
- expected USDT out: 10.101012 USDT
- min USDT out: 10 USDT
- router: EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3 (v2.2), pool: EQCGScrZe1xbyWqWDvdI6mzP-GAcAWFv6ZXuaJOuSqemxku4, price impact: 0.000005588
- TON Connect message: to EQCSIMGBps_qzRG3uPYhON8bucyCtu0mYdL1-u4gSz77IBa3, value 14987518551 nanoton, validUntil 1798652026
- payload (base64 BOC): te6cckEBAwEA1QABZgHzg10yG4zHCfnjrVA2rZKNeAGsV5NuTqovM31vm4sUsk1eCYIAn21rUpGQuBF4q611MwEB4WZk3iqAEkWsT6+x23oBycR3thipTt3Lw+jK50NeiC8K/0fEfSPwA1ivJtydVF5m+t83FilkmrwTBAE+2talIyFwIvFXWupmAGsV5NuTqovM31vm4sUsk1eCYIAn21rUpGQuBF4q611MgAAAADWaoWnAAgBROYloCACDv2EkvIldnLl2HA0bVr2N/1oLTAb55cUKDeU6lcFNYAAABRCl52Py
- decoded outer body: op 0x1f3835d, query id 3610634312761336749, coins 14677518551
- swap query id equals invoice query id: true

### swap_jetton (offer asset STON EQA2kCVNwVsil2EM2mB0SkXytxCqQjS4mttjDpnXmwG9T6bO)
- offer units: 34757088458 (34.757088458)
- expected USDT out: 10.101012 USDT
- min USDT out: 10 USDT
- router: EQBigMnbY4NU1uwdvzertV5mv_yI7282R-ffW7XZFWPEVRDG (v2.2), pool: EQBbsMjyLRj-xJE4eqMbtgABvPq34TF_hwiAGEAUGUb5sNGO, price impact: 0.000033324
- TON Connect message: to EQANpMZTByWxjZqZalQ3IhU_nZ3PiBiykEsCMx9zQm3WcL0B, value 300000000 nanoton, validUntil 1798652027
- payload (base64 BOC): te6cckEBAwEA+wABsg+KfqUyG4zHCfnjrVCBevFMqADFAZO2xwaprdg7fm9XarzNf/kR3t5sj8++t2uyKseIqwA1ivJtydVF5m+t83FilkmrwTBAE+2talIyFwIvFXWupkgcnDgBAQHhZmTeKoAMYCtfeSeCnyqv3MfwBi9HX8SIWVJDBBTqIz9JVsJwffADWK8m3J1UXmb63zcWKWSavBMEAT7a1qUjIXAi8Vda6mYAaxXk25Oqi8zfW+bixSyTV4JggCfbWtSkZC4EXirrXUyAAAAANZqhacACAFE5iWgIAIO/YSS8iV2cuXYcDRtWvY3/WgtMBvnlxQoN5TqVwU1gAAAFEI+OeO8=
- decoded outer body: op 0xf8a7ea5, query id 3610634312761336749, coins 34757088458
- swap query id equals invoice query id: true

## Settlement matching on TON mainnet (read-only)
Incoming USDT transfers to EQBB37CSXkSuzly7DgaNq17G_60FpgN88uKFBvKdSuCmsIzy read from TON Center: 7
syncSettlements: scanned 7, paid 1, underpaid 0, unmatched 6, duplicates 0, expired 0

Matched transfer:
- tx hash: a+C9hbfdkZD6m6ukzWvBXpf+rznGwS7PiJalPP7SYQk=
- lt: 126600854000077, time: 2026-12-30 17:21:25 UTC
- from (source owner): EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3
- query id: 5885731262075120725
- amount: 180.017365 USDT (180017365 units)
- stored result: paid, invoice: 5ae77b42-3f93-4f74-bc08-356d161fbe73
- tonviewer: https://tonviewer.com/transaction/a+C9hbfdkZD6m6ukzWvBXpf+rznGwS7PiJalPP7SYQk=
Invoice live-match-1 status: paid, paid 180.017365 USDT, paidAt 2026-12-30T17:21:25.000Z

Other incoming transfers to the same address (stored as unmatched, up to 5):
- j6x/lbZBobG+hARL/m39KGOiOZrqRyNKIq3quvgAQ/c=: 467.843054 USDT, query id 12011657166541805161, 2026-10-31 01:39:14 UTC, comment null
- pIyqd25BVxm3DpNbeeDluKOOkh6T+cT8uQbMa4DC7Ic=: 180.42305 USDT, query id 4076103123789080033, 2026-11-06 17:59:30 UTC, comment null
- QlzEEFhWt+qWdgIhFG/yzjzM/mQG64Hb3sT0/XQ1u+U=: 409.664278 USDT, query id 4376924159268946731, 2026-11-14 11:33:35 UTC, comment null
- vcpLOKStKgbn6hVmUXnSVrz2eKfcj1N/H74Zq3biD9o=: 170.579717 USDT, query id 8509539254535034766, 2026-11-20 18:06:00 UTC, comment null
- HDxmU+kmRr13VEEMKZL3A2RrrG/qRJzYp0MD9+JV2ng=: 162.616222 USDT, query id 6668898596658627728, 2026-12-18 18:10:20 UTC, comment null

Rescan after cursor reset: scanned 7, paid 0, duplicates 7, unmatched 0
Payment rows after rescan: 7

## Webhooks
Delivered 1, failed 0
- invoice.paid for invoice 5ae77b42-3f93-4f74-bc08-356d161fbe73, status paid, signature verified: true
Webhook rows: [{"eventType":"invoice.paid","status":"delivered","attempts":1}]
Final invoices: live-order-10=pending, live-match-1=paid

Finished 2026-12-30, 11:28:50 MT
```

## How to repeat

```bash
npm ci
npm run build
npm --prefix examples/checkout-demo install
npm --prefix examples/checkout-demo run build
DATABASE_URL=postgres://postgres:postgres@localhost:5432/ston_checkout npm --prefix examples/checkout-demo start
```

Quotes change with the market, so offer amounts will be different on another run.
