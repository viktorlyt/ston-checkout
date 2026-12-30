import { DynamicModule, Module, type Provider } from '@nestjs/common';
import { Pool } from 'pg';
import { ToncenterChainReader, type ChainReader } from './chain-reader';
import { StonCheckoutService, type CheckoutConfig } from './checkout.service';
import { createStonApi, StonSdkSwapTxBuilder, type StonApi, type SwapTxBuilder } from './ston-swap';
import { CheckoutStore } from './store';
import { WebhookSender } from './webhook';

export const STON_CHECKOUT_OPTIONS = 'STON_CHECKOUT_OPTIONS';
export const STON_CHECKOUT_POOL = 'STON_CHECKOUT_POOL';

export interface StonCheckoutOptions {
  databaseUrl: string;
  /** Merchant wallet that receives USDT. */
  merchantAddress: string;
  /** Invoice lifetime. Default 1800 seconds. */
  invoiceTtlSeconds?: number;
  /** Slippage used for swap quotes. Default "0.01". */
  slippageTolerance?: string;
  /** How long a built payment transaction stays valid. Default 300 seconds. */
  quoteTtlSeconds?: number;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookMaxAttempts?: number;
  /** TON Center v3 base URL. Default https://toncenter.com/api/v3 */
  toncenterBaseUrl?: string;
  toncenterApiKey?: string;
  /** TON JSON-RPC endpoint used by the STON.fi SDK to read jetton wallets. */
  tonRpcEndpoint?: string;
  stonApiBaseUrl?: string;
  /** Test overrides. */
  pool?: Pool;
  api?: StonApi;
  swapBuilder?: SwapTxBuilder;
  chainReader?: ChainReader;
}

export interface StonCheckoutAsyncOptions {
  imports?: DynamicModule['imports'];
  inject?: Array<string | symbol | (new (...args: never[]) => unknown)>;
  useFactory: (...args: never[]) => Promise<StonCheckoutOptions> | StonCheckoutOptions;
}

const poolProvider: Provider = {
  provide: STON_CHECKOUT_POOL,
  inject: [STON_CHECKOUT_OPTIONS],
  useFactory: (options: StonCheckoutOptions) => options.pool ?? new Pool({ connectionString: options.databaseUrl }),
};

const serviceProvider: Provider = {
  provide: StonCheckoutService,
  inject: [STON_CHECKOUT_OPTIONS, STON_CHECKOUT_POOL],
  useFactory: (options: StonCheckoutOptions, pool: Pool) => {
    if (options.webhookUrl && !options.webhookSecret) {
      throw new Error('webhookSecret is required when webhookUrl is set');
    }
    const config: CheckoutConfig = {
      merchantAddress: options.merchantAddress,
      invoiceTtlSeconds: options.invoiceTtlSeconds ?? 1800,
      slippageTolerance: options.slippageTolerance ?? '0.01',
      quoteTtlSeconds: options.quoteTtlSeconds ?? 300,
      webhookMaxAttempts: options.webhookMaxAttempts ?? 5,
      webhookBackoffMs: 1000,
      jettonTransferTon: 100_000_000n,
      jettonForwardTon: 10_000_000n,
    };
    return new StonCheckoutService(
      new CheckoutStore(pool),
      options.api ?? createStonApi(options.stonApiBaseUrl),
      options.swapBuilder ?? new StonSdkSwapTxBuilder(options.tonRpcEndpoint, options.toncenterApiKey),
      options.chainReader ?? new ToncenterChainReader(options.toncenterBaseUrl, options.toncenterApiKey),
      options.webhookUrl && options.webhookSecret
        ? new WebhookSender({ url: options.webhookUrl, secret: options.webhookSecret })
        : null,
      config,
    );
  },
};

@Module({})
export class StonCheckoutModule {
  static forRoot(options: StonCheckoutOptions): DynamicModule {
    return {
      module: StonCheckoutModule,
      providers: [{ provide: STON_CHECKOUT_OPTIONS, useValue: options }, poolProvider, serviceProvider],
      exports: [StonCheckoutService],
    };
  }

  static forRootAsync(options: StonCheckoutAsyncOptions): DynamicModule {
    return {
      module: StonCheckoutModule,
      imports: options.imports ?? [],
      providers: [
        {
          provide: STON_CHECKOUT_OPTIONS,
          inject: options.inject ?? [],
          useFactory: options.useFactory,
        },
        poolProvider,
        serviceProvider,
      ],
      exports: [StonCheckoutService],
    };
  }
}
