import { StonApiClient } from '@ston-fi/api';
import { dexFactory } from '@ston-fi/sdk';
import { TonClient } from '@ton/ton';
import type { SenderArguments } from '@ton/core';

export interface SwapSimulation {
  offerAddress: string;
  askAddress: string;
  offerUnits: string;
  askUnits: string;
  minAskUnits: string;
  offerJettonWallet: string;
  askJettonWallet: string;
  routerAddress: string;
  poolAddress: string;
  priceImpact: string;
  router: {
    address: string;
    majorVersion: number;
    minorVersion: number;
    routerType: string;
    ptonMasterAddress: string;
  };
}

export interface StonApi {
  simulateReverseSwap(query: {
    offerAddress: string;
    askAddress: string;
    askUnits: string;
    slippageTolerance: string;
    dexVersion?: Array<'1' | '2'>;
  }): Promise<SwapSimulation>;
  simulateSwap(query: {
    offerAddress: string;
    askAddress: string;
    offerUnits: string;
    slippageTolerance: string;
  }): Promise<SwapSimulation>;
  getJettonWalletAddress(query: { ownerAddress: string; jettonAddress: string }): Promise<string>;
}

export function createStonApi(baseUrl?: string): StonApi {
  return new StonApiClient(baseUrl ? { baseURL: baseUrl } : undefined) as unknown as StonApi;
}

export interface SwapTxBuilder {
  buildSwapTx(params: {
    simulation: SwapSimulation;
    payerAddress: string;
    merchantAddress: string;
    offerIsTon: boolean;
    offerJettonAddress: string;
    askJettonAddress: string;
    offerUnits: bigint;
    minAskUnits: bigint;
    queryId: bigint;
    offerJettonWallet?: string;
    askJettonWallet?: string;
  }): Promise<SenderArguments>;
}

/** Builds unsigned STON.fi v2 swap messages with the official SDK. The output goes to the merchant. */
export class StonSdkSwapTxBuilder implements SwapTxBuilder {
  private readonly client: TonClient;

  constructor(rpcEndpoint = 'https://toncenter.com/api/v2/jsonRPC', apiKey?: string) {
    this.client = new TonClient({ endpoint: rpcEndpoint, apiKey });
  }

  async buildSwapTx(params: {
    simulation: SwapSimulation;
    payerAddress: string;
    merchantAddress: string;
    offerIsTon: boolean;
    offerJettonAddress: string;
    askJettonAddress: string;
    offerUnits: bigint;
    minAskUnits: bigint;
    queryId: bigint;
    offerJettonWallet?: string;
    askJettonWallet?: string;
  }): Promise<SenderArguments> {
    const { router } = params.simulation;
    if (router.majorVersion < 2) {
      throw new Error('STON.fi router v1 cannot send swap output to another address');
    }
    const dex = dexFactory({
      majorVersion: router.majorVersion,
      minorVersion: router.minorVersion,
      routerType: router.routerType as never,
    });
    const routerContract = this.client.open(dex.Router.create(router.address));
    const common = {
      userWalletAddress: params.payerAddress,
      receiverAddress: params.merchantAddress,
      refundAddress: params.payerAddress,
      excessesAddress: params.payerAddress,
      offerAmount: params.offerUnits,
      minAskAmount: params.minAskUnits,
      queryId: params.queryId,
      offerJettonWalletAddress: params.offerJettonWallet,
      askJettonWalletAddress: params.askJettonWallet,
    };
    if (params.offerIsTon) {
      const proxyTon = dex.pTON.create(router.ptonMasterAddress);
      return routerContract.getSwapTonToJettonTxParams({
        ...common,
        proxyTon,
        askJettonAddress: params.askJettonAddress,
      });
    }
    return routerContract.getSwapJettonToJettonTxParams({
      ...common,
      offerJettonAddress: params.offerJettonAddress,
      askJettonAddress: params.askJettonAddress,
    });
  }
}
