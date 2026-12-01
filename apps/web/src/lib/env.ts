/**
 * Public runtime settings. One NETWORK switch drives every Hyperliquid
 * endpoint and signing constant, so mainnet and testnet can never be mixed.
 */

export type Network = 'mainnet' | 'testnet';

export const NETWORK: Network =
  process.env.NEXT_PUBLIC_HL_NETWORK === 'testnet' ? 'testnet' : 'mainnet';

export const IS_TESTNET = NETWORK === 'testnet';

export const KEEPER_URL = (process.env.NEXT_PUBLIC_KEEPER_URL ?? 'http://localhost:8787').replace(
  /\/$/,
  '',
);

/** Optional builder code. Off unless both an address and a fee are set. */
const builderAddress = process.env.NEXT_PUBLIC_BUILDER_ADDRESS?.toLowerCase();
/** Fee in tenths of a basis point (10 = 0.01%). Hyperliquid caps perps at 100. */
const builderFee = Number(process.env.NEXT_PUBLIC_BUILDER_FEE_TENTHS_BPS ?? 0);

export const BUILDER: { address: `0x${string}`; fee: number } | null =
  builderAddress && /^0x[0-9a-f]{40}$/.test(builderAddress) && builderFee > 0 && builderFee <= 100
    ? { address: builderAddress as `0x${string}`, fee: Math.floor(builderFee) }
    : null;

export const HL_APP_URL = IS_TESTNET
  ? 'https://app.hyperliquid-testnet.xyz'
  : 'https://app.hyperliquid.xyz';

export const MONTRA_URL = 'https://montramarkets.xyz';

/** Parry on X. */
export const X_HANDLE = '@useparryhl';
export const X_URL = 'https://x.com/useparryhl';

export const DEFAULT_COIN = 'BTC';

/** Name of the API wallet Parry registers on a user's Hyperliquid account. */
export const AGENT_NAME = 'Parry';
