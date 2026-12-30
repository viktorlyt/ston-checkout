export const TON_ASSET_ADDRESS = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
export const USDT_MASTER_ADDRESS = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
export const USDT_DECIMALS = 6;

export type InvoiceStatus = 'pending' | 'paid' | 'underpaid' | 'expired';

export interface Invoice {
  id: string;
  merchantRef: string | null;
  merchantAddress: string;
  amountUnits: bigint;
  queryId: bigint;
  memo: string;
  status: InvoiceStatus;
  paidUnits: bigint;
  createdAt: Date;
  expiresAt: Date;
  paidAt: Date | null;
}

export interface CreateInvoiceInput {
  /** Price in USDT, for example "12.5". Either amountUsdt or amountUnits is required. */
  amountUsdt?: string;
  /** Price in USDT base units (6 decimals). */
  amountUnits?: bigint | string;
  /** Merchant order id. Creating again with the same ref returns the existing invoice. */
  merchantRef?: string;
  /** Overrides the module merchant address. */
  merchantAddress?: string;
  /** Overrides the module invoice TTL. */
  ttlSeconds?: number;
}

/** One incoming USDT jetton transfer to the merchant, as read from the chain indexer. */
export interface IncomingTransfer {
  txHash: string;
  lt: bigint;
  timestamp: number;
  queryId: bigint;
  amountUnits: bigint;
  /** Owner address that sent the jettons (the router for swaps, the payer for direct payments). */
  source: string;
  destination: string;
  jettonMaster: string;
  comment: string | null;
  aborted: boolean;
}

export interface PaymentRecord {
  txHash: string;
  invoiceId: string | null;
  queryId: bigint;
  amountUnits: bigint;
  source: string;
  lt: bigint;
  timestamp: number;
  comment: string | null;
  result: 'paid' | 'underpaid' | 'unmatched' | 'duplicate';
}

export type WebhookEventType = 'invoice.paid' | 'invoice.underpaid' | 'invoice.expired';

export interface WebhookEvent {
  id: string;
  type: WebhookEventType;
  invoice: Invoice;
}

export interface TonConnectMessage {
  address: string;
  amount: string;
  payload?: string;
}

export interface TonConnectTransaction {
  validUntil: number;
  messages: TonConnectMessage[];
}

export type PaymentKind = 'direct_usdt' | 'swap_ton' | 'swap_jetton';

export interface PaymentQuote {
  invoiceId: string;
  kind: PaymentKind;
  offerAsset: string;
  offerUnits: string;
  expectedUsdtUnits: string;
  minUsdtUnits: string;
  invoiceUnits: string;
  queryId: string;
  routerAddress?: string;
  routerVersion?: string;
  poolAddress?: string;
  priceImpact?: string;
  transaction: TonConnectTransaction;
}

export interface SettlementResult {
  scanned: number;
  paid: Invoice[];
  underpaid: Invoice[];
  expired: Invoice[];
  unmatched: number;
  duplicates: number;
}
