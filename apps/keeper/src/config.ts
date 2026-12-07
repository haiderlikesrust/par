import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_CONFIG,
  assertConfig,
  toMicro,
  type KeeperMode,
  type ProtectionConfig,
  type TierId,
} from '@app/shared';
import type { LogLevel } from './log';
import { BURN_ADDRESSES, isAddress } from './util';

/* ------------------------------ Solana and Orderly ------------------------------ */

/** Solana's public RPC nodes. Enough for a dry run; a live keeper names its own, because these are rate limited. */
const PUBLIC_SOLANA_RPC = { mainnet: 'https://api.mainnet-beta.solana.com', testnet: 'https://api.devnet.solana.com' } as const;
/** Orderly's own broker id for development. It exists on the test network only. */
const TESTNET_BROKER_ID = 'demo';
/** Wrapped SOL: what the token's pool is paired with, and what a buyer pays in. */
const WRAPPED_SOL = 'So11111111111111111111111111111111111111112';

/**
 * Where the "Buy" button leads unless BUY_URL says otherwise: Jupiter's swap
 * page with SOL to sell and the token to buy.
 */
export const buyLinkFor = (mint: string): string => `https://jup.ag/swap?sell=${WRAPPED_SOL}&buy=${mint}`;

/**
 * A Solana address: base58, 32 bytes. Outer spaces go; the letters stay
 * exactly as they were typed, because base58 is case-sensitive and the same
 * letters in another case are another wallet.
 */
const address = z
  .string()
  .trim()
  .refine((s) => isAddress(s), 'must be a Solana address (base58, 32 bytes), exactly as the wallet shows it');

/** Empty strings in an env file mean "not set". */
const blank = (v: unknown): unknown => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const opt = <T extends z.ZodType>(schema: T) => z.preprocess(blank, schema.optional());

const addressList = z.preprocess(
  blank,
  z
    .string()
    .optional()
    .transform((s) =>
      (s ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(address)),
);

const EnvSchema = z.object({
  KEEPER_MODE: z.preprocess(blank, z.enum(['demo', 'dry-run', 'live']).default('demo')),
  // One switch for everything that touches money: Orderly's network and the Solana cluster go together.
  NETWORK: z.preprocess(blank, z.enum(['mainnet', 'testnet']).default('mainnet')),
  // Our id at Orderly. The account id of every holder is worked out from it, so its letters are kept as typed.
  BROKER_ID: opt(z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be a broker id such as woofi_pro: letters, digits, _ and -')),
  SOLANA_RPC_URL: opt(z.string().url()),
  // A second, independent Solana RPC. It is asked one thing only: whether a transaction the first one
  // cannot find is really dead. Defaults to the network's public node.
  SOLANA_RPC_URL_2: opt(z.string().url()),
  // The RPC of Orderly's own chain, where the credit of a deposit is looked up. Defaults to Orderly's public one.
  ORDERLY_CHAIN_RPC: opt(z.string().url()),
  // The most a payment may bid for priority, in micro-lamports per compute unit. A rescue of 500,000 units at
  // the default costs at most 0.0005 SOL on top of the network's fee.
  PRIORITY_FEE_MAX_MICROLAMPORTS: z.preprocess(blank, z.coerce.number().int().min(0).max(50_000_000).default(1_000_000)),
  DB_PATH: opt(z.string()),
  API_PORT: z.preprocess(blank, z.coerce.number().int().min(1).max(65535).default(8787)),
  CORS_ORIGINS: z.preprocess(blank, z.string().default('http://localhost:3000')),
  // The token's mint.
  TOKEN_ADDRESS: opt(address),
  EXCLUDE_ADDRESSES: addressList,
  PAYOUT_ADDRESS: opt(address),
  WATCHLIST: addressList,
  WATCHLIST_TIER: z.preprocess(blank, z.enum(['bronze', 'silver', 'gold']).default('silver')),
  DRY_RUN_POOL_USD: z.preprocess(blank, z.coerce.number().min(0).default(10_000)),
  MAX_SEND_USD: z.preprocess(blank, z.coerce.number().positive().default(1000)),
  MAX_DEST_DAILY_USD: z.preprocess(blank, z.coerce.number().positive().default(3000)),
  // 0 means no overall daily limit, which is the default.
  MAX_GLOBAL_DAILY_USD: z.preprocess(blank, z.coerce.number().min(0).default(0)),
  // SOL the payout wallet must keep for transaction fees. A rescue costs about 0.02 SOL, a refund far less.
  FEE_RESERVE_SOL: z.preprocess(blank, z.coerce.number().min(0).default(0.1)),
  KILL_FILE: z.preprocess(blank, z.string().default('./KILL')),
  RULES_CONFIG: opt(z.string()),
  // Where the "Buy" button leads. Unset: Jupiter's swap page for SOL into the token.
  BUY_URL: opt(z.string().url()),
  KEEPER_RESUME: opt(z.string()),
  KEEPER_RESOLVE_SEND: opt(z.string().regex(/^[0-9]+:(confirmed|rejected)$/, 'must look like 42:rejected or 42:confirmed')),
  LOG_LEVEL: z.preprocess(blank, z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info')),

  /* ---- where the token trades, and the fee collector that claims its fees ---- */
  // The token's Meteora bonding curve, for a token launched on one. Its fees are claimed from the curve until it
  // graduates, and from its DAMM v2 pool afterwards: the keeper finds that pool and the position in it by itself.
  CURVE_ADDRESS: opt(address),
  // The Meteora DAMM v2 pool the token trades in, and the liquidity position whose fees are claimed. Needed for a
  // token that was put straight into a pool; optional beside CURVE_ADDRESS.
  POOL_ADDRESS: opt(address),
  POSITION_ADDRESS: opt(address),
  COLLECTOR: z.preprocess(blank, z.enum(['off', 'on']).default('off')),
  // The wallet that claims the fees and swaps them. Its key (COLLECTOR_PRIVATE_KEY, live mode only) is the only one
  // that ever signs a transaction somebody else wrote, so it is a wallet of its own and never the payout wallet.
  COLLECTOR_ADDRESS: opt(address),
  // Fees waiting below this are left in the pool.
  COLLECT_MIN_SOL: z.preprocess(blank, z.coerce.number().min(0.01).default(0.25)),
  COLLECT_EVERY_MINUTES: z.preprocess(blank, z.coerce.number().min(1).default(5)),
  // The worst a swap may do against SOL's price at Orderly. Jupiter is told to allow half of this.
  // Real orders came within 0.1% of that price, so the default leaves room for the two prices drifting apart.
  COLLECT_MAX_SLIPPAGE_PCT: z.preprocess(blank, z.coerce.number().min(0.05).max(5).default(1)),
  COLLECT_MAX_ORDER_USD: z.preprocess(blank, z.coerce.number().min(50).default(2000)),
  COLLECTOR_RETRY: opt(z.coerce.number().int().min(1)),
  COLLECTOR_CLOSE: opt(z.coerce.number().int().min(1)),
});

export interface SignerLimits {
  maxSendMicro: number;
  maxDestDailyMicro: number;
  maxGlobalDailyMicro: number;
}

/** The fee collector: claims the pool's trading fees, swaps them for USDC and delivers that to the payout wallet. */
export interface CollectorConfig {
  enabled: boolean;
  /** The wallet that claims and swaps. Its key, in live mode, comes from COLLECTOR_PRIVATE_KEY and is never stored here. */
  collectorAddress: string | null;
  /** Fees waiting below this many SOL are left to grow. */
  minClaimSol: number;
  /** The shortest gap between two batches, in minutes. */
  everyMinutes: number;
  maxSlippagePct: number;
  maxOrderUsd: number;
  /** A batch the owner has looked at and wants tried again, applied once at start. */
  retryBatch: number | null;
  /** A batch the owner has looked at and wants ended as it is, applied once at start. */
  closeBatch: number | null;
}

export interface KeeperConfig {
  mode: KeeperMode;
  /** The venue's network, and with it the Solana cluster: mainnet with mainnet, the test network with devnet. */
  network: 'mainnet' | 'testnet';
  /** Our id at Orderly. Cover applies to the trading account a wallet opened under it, and to no other. */
  brokerId: string;
  /** The Solana RPC the keeper reads and sends through. */
  solanaRpcUrl: string;
  /** A second Solana RPC, from another provider. Only both together may call a transaction dead. */
  solanaRpcUrl2: string;
  /** The RPC of Orderly's own chain. Null: Orderly's public one for the network. */
  orderlyChainRpc: string | null;
  /** The most a payment bids for priority, in micro-lamports per compute unit. */
  priorityFeeCap: number;
  dbPath: string;
  apiPort: number;
  corsOrigins: string[];
  /** The token's mint, base58. Null before the token launches. */
  tokenAddress: string | null;
  /** Addresses that hold tokens but are never covered. Always includes the burn addresses. */
  excludeAddresses: string[];
  /** The payout wallet, base58. */
  payoutAddress: string | null;
  /** Stand-in holders for dry-run and demo. Never honoured in live mode. */
  watchlist: string[];
  watchlistTier: TierId;
  /** Size of the virtual pool in dry-run when there is no payout wallet to read. */
  dryRunPoolUsd: number;
  limits: SignerLimits;
  /** SOL the payout wallet keeps for transaction fees. Below it the keeper pauses: a rescue it cannot pay the fee for is no rescue. */
  feeReserveSol: number;
  killFile: string;
  buyUrl: string | null;
  /** Owner asked to clear a pause on this start. */
  resumeOnStart: boolean;
  /** Owner's verdict on a transfer the keeper could not settle itself, applied once at start. */
  resolveSend: { id: number; outcome: 'confirmed' | 'rejected' } | null;
  logLevel: LogLevel;
  rules: ProtectionConfig;
  /** The token's Meteora bonding curve, when it was launched on one. */
  curveAddress: string | null;
  /** The token's pool on Meteora (DAMM v2). Null before the token launches. */
  poolAddress: string | null;
  /** The liquidity position in that pool whose fees are the pools' income. */
  positionAddress: string | null;
  collector: CollectorConfig;
}

export type Env = Record<string, string | undefined>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function loadRules(path: string | undefined): ProtectionConfig {
  if (!path) return assertConfig({ ...DEFAULT_CONFIG });
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(resolve(path), 'utf8'));
  } catch (e) {
    throw new ConfigError(`RULES_CONFIG: cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError('RULES_CONFIG: file must hold a JSON object');
  }
  const known = new Set(Object.keys(DEFAULT_CONFIG));
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new ConfigError(`RULES_CONFIG: unknown rule "${key}"`);
  }
  return assertConfig({ ...DEFAULT_CONFIG, ...(raw as Partial<ProtectionConfig>) });
}

export interface LoadOptions {
  /**
   * The API process never needs the signing key, so it does not even check
   * for it. Only the keeper in live mode does.
   */
  role?: 'keeper' | 'api';
}

/**
 * Reads and validates the environment. Neither private key (the payout
 * wallet's, the collector wallet's) is ever copied into the returned config: each
 * is read straight from the environment by the one object that signs with
 * it, when (and only when) that object is built.
 */
export function loadConfig(env: Env = process.env, opts: LoadOptions = {}): KeeperConfig {
  const role = opts.role ?? 'keeper';
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  const mode = e.KEEPER_MODE;
  const testnet = e.NETWORK === 'testnet';

  // No TOKEN_ADDRESS is not a mistake: it is the time before the token
  // launches. The keeper and the API still run, with no holders to watch and
  // nothing to send, and the site says the token is not out yet.
  const problems: string[] = [];
  // Every holder's account at the venue is worked out from the broker id, so a guess is worse than none.
  // The demo makes its own accounts up, and the test network has Orderly's `demo`.
  const brokerId = e.BROKER_ID ?? (mode === 'demo' || testnet ? TESTNET_BROKER_ID : null);
  if (brokerId === null) problems.push('NETWORK=mainnet needs BROKER_ID, our id at Orderly (only the test network has a default, "demo")');
  if (mode === 'live') {
    if (!e.PAYOUT_ADDRESS) problems.push('live mode needs PAYOUT_ADDRESS');
    if (role === 'keeper' && !(env.PAYOUT_PRIVATE_KEY ?? '').trim()) {
      problems.push('live mode needs PAYOUT_PRIVATE_KEY');
    }
    // The public nodes are rate limited, and reading every holder of the token is more than they allow.
    if (role === 'keeper' && !e.SOLANA_RPC_URL) problems.push('live mode needs SOLANA_RPC_URL, a Solana RPC of your own');
    // The second RPC is there to disagree with the first. The same node twice can only agree with itself.
    if (role === 'keeper' && e.SOLANA_RPC_URL && (e.SOLANA_RPC_URL_2 ?? PUBLIC_SOLANA_RPC[e.NETWORK]) === e.SOLANA_RPC_URL) {
      problems.push('SOLANA_RPC_URL_2 must be a different RPC from SOLANA_RPC_URL (leave it empty to use the public node)');
    }
    if (e.WATCHLIST.length > 0) problems.push('WATCHLIST is for dry-run only and is refused in live mode');
  }
  const collecting = e.COLLECTOR === 'on' && mode !== 'demo';
  if (collecting) {
    // Everything but the token and its pool is checked now, so launch day is three settings.
    if (testnet) problems.push('the fee collector needs NETWORK=mainnet: Jupiter swaps on mainnet only');
    if (!e.PAYOUT_ADDRESS) problems.push('the fee collector needs PAYOUT_ADDRESS');
    if (!e.COLLECTOR_ADDRESS) problems.push('the fee collector needs COLLECTOR_ADDRESS, the wallet that claims the fees and swaps them');
    if (e.TOKEN_ADDRESS && !e.CURVE_ADDRESS) {
      if (!e.POOL_ADDRESS && !e.POSITION_ADDRESS) problems.push("the fee collector needs CURVE_ADDRESS, the token's Meteora bonding curve (or POOL_ADDRESS and POSITION_ADDRESS for a token put straight into a pool)");
      else if (!e.POOL_ADDRESS) problems.push("the fee collector needs POOL_ADDRESS, the token's Meteora pool");
      else if (!e.POSITION_ADDRESS) problems.push('the fee collector needs POSITION_ADDRESS, the liquidity position whose fees it claims');
    }
    if (mode === 'live' && role === 'keeper' && !(env.COLLECTOR_PRIVATE_KEY ?? '').trim()) {
      problems.push('the fee collector in live mode needs COLLECTOR_PRIVATE_KEY');
    }
  }
  // Two wallets, and neither is anything else. The collector wallet signs what a third party wrote; the payout
  // wallet holds the pools' money. One address in two of these roles would undo the reason there are two.
  if (e.COLLECTOR_ADDRESS && e.COLLECTOR_ADDRESS === e.PAYOUT_ADDRESS) problems.push('COLLECTOR_ADDRESS and PAYOUT_ADDRESS must be different wallets');
  const notWallets: [string, string | undefined][] = [
    ['TOKEN_ADDRESS (the mint)', e.TOKEN_ADDRESS],
    ['CURVE_ADDRESS (the curve)', e.CURVE_ADDRESS],
    ['POOL_ADDRESS (the pool)', e.POOL_ADDRESS],
    ['POSITION_ADDRESS (the position)', e.POSITION_ADDRESS],
  ];
  for (const [walletName, wallet] of [['COLLECTOR_ADDRESS', e.COLLECTOR_ADDRESS], ['PAYOUT_ADDRESS', e.PAYOUT_ADDRESS]] as const) {
    for (const [what, value] of notWallets) {
      if (wallet && value && wallet === value) problems.push(`${walletName} must be a wallet: it is the same address as ${what}`);
    }
  }
  if (e.POOL_ADDRESS && e.POOL_ADDRESS === e.POSITION_ADDRESS) problems.push('POOL_ADDRESS and POSITION_ADDRESS must be different accounts: the pool, and the position in it');
  if (e.CURVE_ADDRESS && (e.CURVE_ADDRESS === e.POOL_ADDRESS || e.CURVE_ADDRESS === e.POSITION_ADDRESS || e.CURVE_ADDRESS === e.TOKEN_ADDRESS)) {
    problems.push('CURVE_ADDRESS must be the curve itself: it is the same address as the token, the pool or the position');
  }
  // (The second test only tells the compiler what the first already implies: with no broker id there is a problem.)
  if (problems.length > 0 || brokerId === null) throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`);

  // Never holders: the burn addresses, the mint itself, the pool, and the keeper's own two wallets.
  const exclude = new Set<string>([...BURN_ADDRESSES, ...e.EXCLUDE_ADDRESSES]);
  for (const own of [e.TOKEN_ADDRESS, e.PAYOUT_ADDRESS, e.COLLECTOR_ADDRESS, e.CURVE_ADDRESS, e.POOL_ADDRESS, e.POSITION_ADDRESS]) if (own) exclude.add(own);

  let rules: ProtectionConfig;
  try {
    rules = loadRules(e.RULES_CONFIG);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }

  return {
    mode,
    network: e.NETWORK,
    brokerId,
    solanaRpcUrl: e.SOLANA_RPC_URL ?? PUBLIC_SOLANA_RPC[e.NETWORK],
    solanaRpcUrl2: e.SOLANA_RPC_URL_2 ?? PUBLIC_SOLANA_RPC[e.NETWORK],
    orderlyChainRpc: e.ORDERLY_CHAIN_RPC ?? null,
    priorityFeeCap: e.PRIORITY_FEE_MAX_MICROLAMPORTS,
    dbPath: resolve(e.DB_PATH ?? `./data/keeper-${mode}.sqlite`),
    apiPort: e.API_PORT,
    corsOrigins: e.CORS_ORIGINS.split(',')
      .map((s) => s.trim().replace(/\/$/, ''))
      .filter(Boolean),
    tokenAddress: mode === 'demo' ? null : (e.TOKEN_ADDRESS ?? null),
    excludeAddresses: [...exclude],
    payoutAddress: mode === 'demo' ? DEMO_PAYOUT_ADDRESS : (e.PAYOUT_ADDRESS ?? null),
    watchlist: mode === 'dry-run' ? e.WATCHLIST : [],
    watchlistTier: e.WATCHLIST_TIER,
    dryRunPoolUsd: e.DRY_RUN_POOL_USD,
    limits: {
      maxSendMicro: toMicro(e.MAX_SEND_USD),
      maxDestDailyMicro: toMicro(e.MAX_DEST_DAILY_USD),
      maxGlobalDailyMicro: e.MAX_GLOBAL_DAILY_USD > 0 ? toMicro(e.MAX_GLOBAL_DAILY_USD) : Number.POSITIVE_INFINITY,
    },
    feeReserveSol: e.FEE_RESERVE_SOL,
    killFile: resolve(e.KILL_FILE),
    buyUrl: e.BUY_URL ?? (mode !== 'demo' && e.TOKEN_ADDRESS ? buyLinkFor(e.TOKEN_ADDRESS) : null),
    resumeOnStart: e.KEEPER_RESUME === '1' || e.KEEPER_RESUME === 'true',
    resolveSend: e.KEEPER_RESOLVE_SEND
      ? {
          id: Number(e.KEEPER_RESOLVE_SEND.split(':')[0]),
          outcome: e.KEEPER_RESOLVE_SEND.endsWith(':confirmed') ? 'confirmed' : 'rejected',
        }
      : null,
    logLevel: e.LOG_LEVEL,
    rules,
    curveAddress: mode === 'demo' ? null : (e.CURVE_ADDRESS ?? null),
    poolAddress: mode === 'demo' ? null : (e.POOL_ADDRESS ?? null),
    positionAddress: mode === 'demo' ? null : (e.POSITION_ADDRESS ?? null),
    collector: {
      enabled: collecting,
      collectorAddress: e.COLLECTOR_ADDRESS ?? null,
      minClaimSol: e.COLLECT_MIN_SOL,
      everyMinutes: e.COLLECT_EVERY_MINUTES,
      maxSlippagePct: e.COLLECT_MAX_SLIPPAGE_PCT,
      maxOrderUsd: e.COLLECT_MAX_ORDER_USD,
      retryBatch: e.COLLECTOR_RETRY ?? null,
      closeBatch: e.COLLECTOR_CLOSE ?? null,
    },
  };
}

/**
 * The demo world's payout wallet. Not a real account: the 32 bytes are a
 * hash of a sentence, so nobody holds a key for it, and nothing is ever sent
 * to or from it.
 */
export const DEMO_PAYOUT_ADDRESS = 'BZw9DwG6QPzQSgPVHcMmwX6a4eARgfQ5bbvpaaz7hDWY';

/** A config for tests and the demo, with every network setting inert. */
export function testConfig(over: Partial<KeeperConfig> = {}): KeeperConfig {
  const base = loadConfig({ KEEPER_MODE: 'demo', DB_PATH: ':memory:', KILL_FILE: './KILL.test-absent' });
  return { ...base, dbPath: ':memory:', ...over };
}
