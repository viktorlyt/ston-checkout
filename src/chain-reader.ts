import { Address } from '@ton/core';
import { rawAddress } from './address';
import type { IncomingTransfer } from './types';

export interface ChainReader {
  /** Incoming jetton transfers of one jetton master to the owner, with lt greater than afterLt, oldest first. */
  getIncomingTransfers(params: {
    ownerAddress: string;
    jettonMaster: string;
    afterLt?: bigint | null;
    limit?: number;
  }): Promise<IncomingTransfer[]>;
}

interface ToncenterTransfer {
  query_id: string;
  source: string;
  destination: string;
  amount: string;
  jetton_master: string;
  transaction_hash: string;
  transaction_lt: string;
  transaction_now: number;
  transaction_aborted: boolean;
  decoded_forward_payload?: { type?: string; comment?: string } | null;
}

interface ToncenterResponse {
  jetton_transfers: ToncenterTransfer[];
  address_book?: Record<string, { user_friendly?: string }>;
}

/** Reads jetton transfers from the TON Center v3 API. Read-only. */
export class ToncenterChainReader implements ChainReader {
  constructor(
    private readonly baseUrl = 'https://toncenter.com/api/v3',
    private readonly apiKey?: string,
    private readonly fetchFn: typeof fetch = globalThis.fetch,
  ) {}

  private async fetchWithRetry(url: URL): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetchFn(url, {
        headers: this.apiKey ? { 'X-API-Key': this.apiKey } : {},
      });
      if ((response.status !== 429 && response.status < 500) || attempt >= 4) {
        return response;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }

  async getIncomingTransfers(params: {
    ownerAddress: string;
    jettonMaster: string;
    afterLt?: bigint | null;
    limit?: number;
  }): Promise<IncomingTransfer[]> {
    const limit = params.limit ?? 100;
    const collected: IncomingTransfer[] = [];
    let offset = 0;
    for (;;) {
      const url = new URL(`${this.baseUrl.replace(/\/$/, '')}/jetton/transfers`);
      url.searchParams.set('owner_address', params.ownerAddress);
      url.searchParams.set('jetton_master', params.jettonMaster);
      url.searchParams.set('direction', 'in');
      url.searchParams.set('sort', 'desc');
      url.searchParams.set('limit', String(limit));
      url.searchParams.set('offset', String(offset));
      if (params.afterLt) {
        url.searchParams.set('start_lt', (params.afterLt + 1n).toString());
      }
      const response = await this.fetchWithRetry(url);
      if (!response.ok) {
        throw new Error(`TON Center request failed: HTTP ${response.status}`);
      }
      const data = (await response.json()) as ToncenterResponse;
      const ownerRaw = rawAddress(params.ownerAddress);
      for (const t of data.jetton_transfers ?? []) {
        const destination = Address.parse(t.destination).toRawString().toLowerCase();
        if (destination !== ownerRaw) {
          continue;
        }
        const comment =
          t.decoded_forward_payload && t.decoded_forward_payload.type === 'text_comment'
            ? (t.decoded_forward_payload.comment ?? null)
            : null;
        collected.push({
          txHash: t.transaction_hash,
          lt: BigInt(t.transaction_lt),
          timestamp: t.transaction_now,
          queryId: BigInt(t.query_id),
          amountUnits: BigInt(t.amount),
          source: Address.parse(t.source).toString({ bounceable: true, urlSafe: true }),
          destination,
          jettonMaster: Address.parse(t.jetton_master).toRawString().toLowerCase(),
          comment,
          aborted: t.transaction_aborted,
        });
      }
      if (!data.jetton_transfers || data.jetton_transfers.length < limit || offset >= 900) {
        break;
      }
      offset += limit;
    }
    return collected.filter((t) => !t.aborted).sort((a, b) => (a.lt < b.lt ? -1 : a.lt > b.lt ? 1 : 0));
  }
}
