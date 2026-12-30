import { Address } from '@ton/core';

/** Raw "workchain:hex" form, so EQ..., UQ... and raw inputs compare equal. */
export function rawAddress(value: string): string {
  return Address.parse(value).toRawString().toLowerCase();
}

export function friendlyAddress(value: string): string {
  return Address.parse(value).toString({ bounceable: true, urlSafe: true });
}

export function sameAddress(a: string, b: string): boolean {
  return rawAddress(a) === rawAddress(b);
}
