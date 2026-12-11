import type { ExchangeConnector, NetworkInfo } from './types.ts'

export interface VenueDefinition {
  readonly id: string
  readonly label: string
  readonly symbolSeparator: string
  readonly lowercaseSymbol: boolean
  readonly defaultFees: { readonly maker: number; readonly taker: number }
  readonly wsEndpoint: string | null
  readonly defaultWithdrawalFees: Record<string, number>
  readonly defaultNetworks: Record<string, Record<string, NetworkInfo>>
}

/**
 * Single source of truth for all supported spot venues: display labels,
 * ticker formatting, default trading fees, WebSocket endpoints, withdrawal fees,
 * and deposit/withdrawal network tables.
 */
export const VENUE_REGISTRY: readonly VenueDefinition[] = [
  {
    id: 'kraken',
    label: 'Kraken',
    symbolSeparator: '/',
    lowercaseSymbol: false,
    defaultFees: { maker: 0.0016, taker: 0.0026 },
    wsEndpoint: 'wss://ws.kraken.com/v2',
    defaultWithdrawalFees: {
      USDT: 1.0,
      PEARL: 3.0,
      BTC: 0.000015,
      ETH: 0.0018,
      SOL: 0.01,
      DOGE: 5,
      XRP: 0.02,
    },
    defaultNetworks: {
      USDT: {
        arbitrum: { fee: 1, min: 4, wd: true, dep: true },
        avaxc: { fee: 1, min: 5, wd: true, dep: true },
        erc20: { fee: 0.6132, min: 0.73584, wd: true, dep: true },
        optimism: { fee: 1, min: 2.5, wd: true, dep: true },
        polygon: { fee: 1, min: 2, wd: true, dep: true },
        sol: { fee: 1.032, min: 1.2384, wd: true, dep: true },
        ton: { fee: 0.1, min: 2.5, wd: true, dep: true },
        trc20: { fee: 1, min: 6, wd: true, dep: true },
      },
      PEARL: { pearl: { fee: 3, min: 1, wd: true, dep: true } },
      BTC: { btc: { fee: 0.000015, min: 0.0005, wd: true, dep: true } },
      ETH: { erc20: { fee: 0.0018, min: 0.005, wd: true, dep: true } },
      SOL: { sol: { fee: 0.01, min: 0.05, wd: true, dep: true } },
      DOGE: { doge: { fee: 5, min: 50, wd: true, dep: true } },
      XRP: { xrp: { fee: 0.02, min: 5, wd: true, dep: true } },
    },
  },
  {
    id: 'gate',
    label: 'Gate.io',
    symbolSeparator: '_',
    lowercaseSymbol: false,
    defaultFees: { maker: 0.002, taker: 0.002 },
    wsEndpoint: 'wss://api.gateio.ws/ws/v4/',
    defaultWithdrawalFees: {
      USDT: 0.5,
      PEARL: 0.0272,
      BTC: 0.00003,
      ETH: 0.000445,
      SOL: 0.01,
      DOGE: 2,
      XRP: 0.02,
    },
    defaultNetworks: {
      USDT: {
        algo: { fee: null, min: null, wd: true, dep: false },
        aptos: { fee: 0.04, min: null, wd: true, dep: true },
        arbitrum: { fee: 0.05, min: null, wd: true, dep: true },
        avaxc: { fee: null, min: null, wd: true, dep: true },
        bep20: { fee: 0.5, min: null, wd: true, dep: true },
        celo: { fee: null, min: null, wd: true, dep: true },
        erc20: { fee: 1, min: null, wd: true, dep: true },
        near: { fee: null, min: null, wd: true, dep: true },
        optimism: { fee: null, min: null, wd: true, dep: true },
        polygon: { fee: 0.05, min: null, wd: true, dep: true },
        sol: { fee: 0.5, min: null, wd: true, dep: true },
        ton: { fee: null, min: null, wd: false, dep: true },
        trc20: { fee: 1.5, min: null, wd: true, dep: true },
      },
      PEARL: { pearl: { fee: 0.0272, min: null, wd: true, dep: true } },
      BTC: {
        bep20: { fee: null, min: null, wd: true, dep: true },
        btc: { fee: 0.00003, min: null, wd: true, dep: true },
      },
      ETH: {
        arbitrum: { fee: null, min: null, wd: true, dep: true },
        base: { fee: null, min: null, wd: true, dep: true },
        bep20: { fee: null, min: null, wd: true, dep: true },
        erc20: { fee: 0.000445, min: null, wd: true, dep: true },
        optimism: { fee: null, min: null, wd: true, dep: true },
      },
      SOL: { sol: { fee: 0.01, min: null, wd: true, dep: true } },
      DOGE: { doge: { fee: 2, min: null, wd: true, dep: true } },
      XRP: { xrp: { fee: 0.02, min: null, wd: true, dep: true } },
    },
  },
  {
    id: 'safetrade',
    label: 'SafeTrade',
    symbolSeparator: '',
    lowercaseSymbol: true,
    defaultFees: { maker: 0.001, taker: 0.001 },
    wsEndpoint: null,
    defaultWithdrawalFees: {
      USDT: 1.0,
      PEARL: 0.01,
      BTC: 0.00005,
      ETH: 0.001,
      SOL: 0.01,
      DOGE: 2,
      XRP: 0.02,
    },
    defaultNetworks: {
      USDT: { trc20: { fee: 1, min: 5, wd: true, dep: true } },
      PEARL: { pearl: { fee: 0.01, min: 1, wd: true, dep: true } },
      BTC: { btc: { fee: 0.00005, min: 0.0005, wd: true, dep: true } },
      ETH: { erc20: { fee: 0.001, min: 0.005, wd: true, dep: true } },
      SOL: { sol: { fee: 0.01, min: 0.05, wd: true, dep: true } },
      DOGE: { doge: { fee: 2, min: 20, wd: true, dep: true } },
      XRP: { xrp: { fee: 0.02, min: 5, wd: true, dep: true } },
    },
  },
  {
    id: 'lbank',
    label: 'LBank',
    symbolSeparator: '_',
    lowercaseSymbol: true,
    defaultFees: { maker: 0.002, taker: 0.002 },
    wsEndpoint: null,
    defaultWithdrawalFees: {
      USDT: 0.2,
      PEARL: 1.0,
      BTC: 0.00005,
      ETH: 0.0001,
      SOL: 0.01,
      DOGE: 2,
      XRP: 0.02,
    },
    defaultNetworks: {
      USDT: {
        arbitrum: { fee: 0.5, min: 5, wd: true, dep: true },
        avaxc: { fee: 1, min: 5, wd: false, dep: true },
        bep20: { fee: 0.2, min: 2, wd: true, dep: true },
        erc20: { fee: 1, min: 5, wd: true, dep: true },
        klay: { fee: 1, min: 5, wd: true, dep: true },
        near: { fee: 1, min: 5, wd: true, dep: true },
        plasma: { fee: 0.2, min: 1, wd: true, dep: true },
        polygon: { fee: 1, min: 5, wd: true, dep: true },
        sol: { fee: 0.5, min: 10, wd: true, dep: true },
        ton: { fee: 1, min: 1, wd: true, dep: true },
        trc20: { fee: 1.5, min: 5, wd: true, dep: true },
      },
      PEARL: { pearl: { fee: 1, min: 1, wd: true, dep: true } },
      BTC: { btc: { fee: 0.00005, min: 0.00005, wd: true, dep: true } },
      ETH: {
        arbitrum: { fee: 0.0001, min: 0.001, wd: true, dep: true },
        base: { fee: 0.0001, min: 0.0005, wd: true, dep: true },
        bep20: { fee: 0.0001, min: 0.001, wd: true, dep: true },
        erc20: { fee: 0.0001, min: 0.001, wd: true, dep: true },
        optimism: { fee: 0.0001, min: 0.003, wd: true, dep: true },
      },
      SOL: { sol: { fee: 0.0141, min: 0.01, wd: true, dep: true } },
      DOGE: {
        bep20: { fee: 18.0668, min: 10, wd: true, dep: true },
        doge: { fee: 18.0668, min: 10, wd: true, dep: true },
      },
      XRP: { xrp: { fee: 1.0767, min: 10, wd: true, dep: true } },
    },
  },
  {
    id: 'bigone',
    label: 'BigONE',
    symbolSeparator: '-',
    lowercaseSymbol: false,
    defaultFees: { maker: 0.001, taker: 0.001 },
    wsEndpoint: null,
    defaultWithdrawalFees: {
      USDT: 1.0,
      PEARL: 0.02,
      BTC: 0.0005,
      ETH: 0.003,
      SOL: 0.01,
      DOGE: 2,
      XRP: 0.02,
    },
    defaultNetworks: {
      USDT: {
        bep20: { fee: 1, min: 10, wd: true, dep: true },
        erc20: { fee: 0.65, min: 0.000001, wd: true, dep: true },
        sol: { fee: 3, min: 10, wd: false, dep: true },
        trc20: { fee: 3, min: 0.000001, wd: true, dep: true },
      },
      PEARL: { pearl: { fee: 0.02, min: 0.00000001, wd: true, dep: true } },
      BTC: { btc: { fee: 0.000066, min: 0.001, wd: true, dep: true } },
      ETH: {
        bep20: { fee: 0.0023, min: 0.001, wd: false, dep: true },
        erc20: { fee: 0.0013, min: 0.00000001, wd: true, dep: true },
      },
      SOL: { sol: { fee: 0.03, min: 0.03, wd: true, dep: true } },
      DOGE: {
        bep20: { fee: 122, min: 14.8, wd: false, dep: true },
        doge: { fee: 20, min: 30, wd: true, dep: true },
      },
      XRP: { xrp: { fee: 0.2, min: 5, wd: true, dep: true } },
    },
  },
  {
    id: 'bybit',
    label: 'Bybit',
    symbolSeparator: '',
    lowercaseSymbol: false,
    defaultFees: { maker: 0.001, taker: 0.001 },
    wsEndpoint: 'wss://stream.bybit.com/v5/public/spot',
    defaultWithdrawalFees: {
      USDT: 0.1,
      BTC: 0.000057,
      ETH: 0.0018,
      SOL: 0.01,
      DOGE: 4,
      XRP: 0.2,
    },
    defaultNetworks: {
      USDT: {
        mantle: { fee: 0, min: 0.3, wd: true, dep: true },
        hyperevm: { fee: 0, min: 2, wd: true, dep: true },
        polygon: { fee: 0.07, min: 1, wd: true, dep: true },
        arbitrum: { fee: 0.1, min: 1, wd: true, dep: true },
        avaxc: { fee: 0.1, min: 10, wd: true, dep: true },
        bep20: { fee: 0.15, min: 10, wd: true, dep: true },
        ton: { fee: 0.15, min: 1, wd: true, dep: true },
        sol: { fee: 0.5, min: 10, wd: true, dep: true },
        celo: { fee: 0.5, min: 1, wd: true, dep: true },
        erc20: { fee: 0.8, min: 6, wd: true, dep: true },
        optimism: { fee: 1, min: 1, wd: true, dep: true },
        monad: { fee: 1, min: 2, wd: true, dep: true },
        trc20: { fee: 1.3, min: 2.6, wd: true, dep: true },
        aptos: { fee: 0.002, min: 0, wd: false, dep: true },
        plasma: { fee: 0, min: 2, wd: false, dep: true },
      },
      BTC: { btc: { fee: 0.000057, min: 0.00027, wd: true, dep: true } },
      ETH: { erc20: { fee: 0.0018, min: 0.002, wd: true, dep: true } },
      SOL: { sol: { fee: 0.01, min: 0.02, wd: true, dep: true } },
      DOGE: { doge: { fee: 4, min: 8, wd: true, dep: true } },
      XRP: { xrp: { fee: 0.2, min: 1.2, wd: true, dep: true } },
    },
  },
] as const

export const VENUE_MAP: ReadonlyMap<string, VenueDefinition> = new Map(
  VENUE_REGISTRY.map((v) => [v.id, v]),
)

export function getVenueDefinition(exchange: string): VenueDefinition | undefined {
  return VENUE_MAP.get(exchange.trim().toLowerCase())
}

export function getVenueLabels(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const v of VENUE_REGISTRY) {
    out[v.id] = v.label
  }
  return out
}

export type VenueConnectorFactory = () => ExchangeConnector
