import { USDT_DECIMALS } from './types';

/** "12.5" -> 12500000n for 6 decimals. */
export function parseUnits(value: string, decimals = USDT_DECIMALS): bigint {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid amount: ${value}`);
  }
  const [whole, frac = ''] = trimmed.split('.');
  if (frac.length > decimals) {
    throw new Error(`Amount ${value} has more than ${decimals} decimals`);
  }
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

export function formatUnits(units: bigint, decimals = USDT_DECIMALS): string {
  const base = 10n ** BigInt(decimals);
  const whole = units / base;
  const frac = (units % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

/**
 * Smallest ask amount whose minimum output after slippage is at least the invoice amount.
 * STON.fi sets minAsk = ask * (1 - slippage), so ask = ceil(invoice / (1 - slippage)).
 */
export function askUnitsForInvoice(invoiceUnits: bigint, slippageTolerance: string): bigint {
  const scale = 1_000_000_000n;
  const slip = parseUnits(slippageTolerance, 9);
  if (slip < 0n || slip >= scale) {
    throw new Error(`Invalid slippage tolerance: ${slippageTolerance}`);
  }
  const denominator = scale - slip;
  return (invoiceUnits * scale + denominator - 1n) / denominator;
}
