import { useCallback, useEffect, useState, type CSSProperties } from 'react';

export interface TonConnectTransactionRequest {
  validUntil: number;
  messages: Array<{ address: string; amount: string; payload?: string }>;
}

export interface CheckoutQuote {
  invoiceId: string;
  kind: 'direct_usdt' | 'swap_ton' | 'swap_jetton';
  offerAsset: string;
  offerUnits: string;
  expectedUsdtUnits: string;
  minUsdtUnits: string;
  invoiceUnits: string;
  queryId: string;
  transaction: TonConnectTransactionRequest;
}

export interface CheckoutInvoiceView {
  id: string;
  amountUsdt: string;
  paidUsdt: string;
  status: 'pending' | 'paid' | 'underpaid' | 'expired';
  memo: string;
  expiresAt: string;
}

export interface StonCheckoutProps {
  /** Base URL of the backend that exposes the ston-checkout endpoints. */
  apiBaseUrl: string;
  invoiceId: string;
  /** Connected wallet address from TON Connect. */
  payerAddress: string | null;
  /** Usually tonConnectUI.sendTransaction. */
  sendTransaction: (tx: TonConnectTransactionRequest) => Promise<unknown>;
  /** Assets the payer can choose from. Default: USDT, TON, NOT. */
  assets?: Array<{ label: string; asset: string; decimals: number }>;
  pollIntervalMs?: number;
  onPaid?: (invoice: CheckoutInvoiceView) => void;
}

const defaultAssets = [
  { label: 'USDT', asset: 'USDT', decimals: 6 },
  { label: 'TON', asset: 'TON', decimals: 9 },
  { label: 'NOT', asset: 'EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT', decimals: 9 },
];

function formatUnits(units: string, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const value = BigInt(units);
  const frac = (value % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${value / base}.${frac}` : (value / base).toString();
}

const box: CSSProperties = { fontFamily: 'system-ui, sans-serif', maxWidth: 360, padding: 16, border: '1px solid #ddd', borderRadius: 12 };

/**
 * Small checkout widget. It asks the backend for an unsigned transaction and passes it to the wallet.
 * The backend never holds funds or keys.
 */
export function StonCheckout(props: StonCheckoutProps) {
  const assets = props.assets ?? defaultAssets;
  const [invoice, setInvoice] = useState<CheckoutInvoiceView | null>(null);
  const [asset, setAsset] = useState(assets[0]);
  const [quote, setQuote] = useState<CheckoutQuote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = props.apiBaseUrl.replace(/\/$/, '');

  const loadInvoice = useCallback(async () => {
    const res = await fetch(`${base}/checkout/invoices/${props.invoiceId}`);
    if (!res.ok) throw new Error(`Invoice request failed: HTTP ${res.status}`);
    const data = (await res.json()) as CheckoutInvoiceView;
    setInvoice(data);
    if (data.status === 'paid') props.onPaid?.(data);
  }, [base, props]);

  useEffect(() => {
    loadInvoice().catch((e: Error) => setError(e.message));
    const timer = setInterval(() => {
      loadInvoice().catch(() => undefined);
    }, props.pollIntervalMs ?? 5000);
    return () => clearInterval(timer);
  }, [loadInvoice, props.pollIntervalMs]);

  async function loadQuote() {
    if (!props.payerAddress) {
      setError('Connect a TON wallet first');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${base}/checkout/invoices/${props.invoiceId}/quote`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payerAddress: props.payerAddress, offerAsset: asset.asset }),
      });
      if (!res.ok) throw new Error(`Quote failed: HTTP ${res.status}`);
      setQuote((await res.json()) as CheckoutQuote);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function pay() {
    if (!quote) return;
    setBusy(true);
    setError(null);
    try {
      await props.sendTransaction(quote.transaction);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={box}>
      <h3 style={{ marginTop: 0 }}>Pay invoice</h3>
      {invoice && (
        <p>
          Amount: <b>{invoice.amountUsdt} USDT</b>
          <br />
          Status: {invoice.status}
        </p>
      )}
      {invoice?.status !== 'paid' && (
        <>
          <label>
            Pay with{' '}
            <select
              value={asset.asset}
              onChange={(e) => {
                const next = assets.find((a) => a.asset === e.target.value);
                if (next) setAsset(next);
                setQuote(null);
              }}
            >
              {assets.map((a) => (
                <option key={a.asset} value={a.asset}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>
          {!quote && (
            <button onClick={loadQuote} disabled={busy} style={{ marginLeft: 8 }}>
              Get quote
            </button>
          )}
          {quote && (
            <div>
              <p>
                You pay about {formatUnits(quote.offerUnits, asset.decimals)} {asset.label}. The merchant gets at least{' '}
                {formatUnits(quote.minUsdtUnits, 6)} USDT.
              </p>
              <button onClick={pay} disabled={busy}>
                Pay in wallet
              </button>
            </div>
          )}
        </>
      )}
      {error && <p style={{ color: '#b00020' }}>{error}</p>}
    </div>
  );
}
