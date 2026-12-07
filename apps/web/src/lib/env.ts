/**
 * Public runtime settings.
 *
 * One switch, NEXT_PUBLIC_VENUE_NETWORK, picks the network for everything that
 * touches money: Orderly's endpoints, the Solana chain the wallet signs for,
 * and the broker's accounts. Mainnet and testnet can never be mixed.
 */
import { BRAND } from '@app/shared';

export type Network = 'mainnet' | 'testnet';

/** Defaults to the test network: real money needs the setting spelled out. */
export const NETWORK: Network =
  process.env.NEXT_PUBLIC_VENUE_NETWORK === 'mainnet' ? 'mainnet' : 'testnet';

export const IS_TESTNET = NETWORK === 'testnet';

/**
 * Our id on Orderly. A trading account belongs to one broker id, and cover
 * applies to the account opened under ours. `demo` is Orderly's own id for
 * development on its test network; there is no default on mainnet.
 */
export const BROKER_ID: string = process.env.NEXT_PUBLIC_BROKER_ID?.trim() || (IS_TESTNET ? 'demo' : '');

/** Orderly's number for Solana: mainnet and devnet. */
export const SOLANA_CHAIN_ID = IS_TESTNET ? 901901901 : 900900900;

export const SOLANA_RPC: string =
  process.env.NEXT_PUBLIC_SOLANA_RPC?.trim() ||
  (IS_TESTNET ? 'https://api.devnet.solana.com' : 'https://api.mainnet-beta.solana.com');

/**
 * The collector wallet: the only wallet the launch page (/admin/launch) opens
 * for. A public address, never a key. Empty means the page stays shut on
 * mainnet; on the test network it then opens for any wallet, for rehearsals.
 */
export const COLLECTOR_ADDRESS: string = process.env.NEXT_PUBLIC_COLLECTOR_ADDRESS?.trim() ?? '';

/** The site's public address, with no trailing slash. The token's description link is built from it. */
export const SITE_URL: string = (process.env.NEXT_PUBLIC_SITE_URL?.trim() || BRAND.siteUrl).replace(/\/$/, '');

export const ORDERLY_API =IS_TESTNET ? 'https://testnet-api.orderly.org' : 'https://api.orderly.org';

export const KEEPER_URL = (process.env.NEXT_PUBLIC_KEEPER_URL ?? 'http://localhost:8787').replace(
  /\/$/,
  '',
);

/** The project's account on X, without the @. Empty until there is one. */
const xUser = BRAND.xHandle.replace(/^@/, '');
export const X_HANDLE: string | null = xUser ? `@${xUser}` : null;
export const X_URL: string | null = xUser ? `https://x.com/${xUser}` : null;

export const ORDERLY_URL = 'https://orderly.network';
export const METEORA_URL = 'https://www.meteora.ag';
export const SOLANA_URL = 'https://solana.com';

/** A wallet or a transaction on a public Solana explorer. */
const cluster = IS_TESTNET ? '?cluster=devnet' : '';
export const explorerAddress = (address: string): string => `https://solscan.io/account/${address}${cluster}`;
export const explorerTx = (sig: string): string => `https://solscan.io/tx/${sig}${cluster}`;

export const DEFAULT_COIN = 'BTC';
