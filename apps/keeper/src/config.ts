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
} from '@parry/shared';
import { DEAD_ADDRESS, ONE_ADDRESS, ZERO_ADDRESS, norm } from './util';
import type { LogLevel } from './log';

/** Montra's website. A token's page there is `<site>/token/<address>`. */
const MONTRA_SITE = 'https://montramarkets.xyz';
/** Montra's public Elysium RPC: reads anything, and relays Montra's own transactions. */
const MONTRA_RPC = 'https://rpc.montramarkets.xyz';

export const RELAY_API_URL = 'https://api.relay.link';
/**
 * Relay's router on Elysium: the only contract the fee collector's deposit may
 * be sent to. It is fixed here, not taken from Relay's answer, so an answer
 * that names some other address is refused. If Relay moves to a new router,
 * the collector stops and says so until this is updated (RELAY_ROUTER
 * overrides it).
 */
export const RELAY_ROUTER_ELYSIUM = '0x0729e2a4716d9f7dd17858d5d504426d228697f7';
/** A general Elysium RPC, run by the chain's operator. Montra's own RPC carries only Montra's transactions. */
export const ELYSIUM_GENERAL_RPC = 'https://rpc.elysium.kinetiq.xyz';

const address = z
  .string()
  .trim()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address')
  .transform((s) => s.toLowerCase());

const hex32 = z
  .string()
  .trim()
  .regex(/^0x[0-9a-fA-F]{64}$/, 'must be a 32-byte hex value')
  .transform((s) => s.toLowerCase());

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
  NETWORK: z.preprocess(blank, z.enum(['mainnet', 'testnet']).default('mainnet')),
  DB_PATH: opt(z.string()),
  API_PORT: z.preprocess(blank, z.coerce.number().int().min(1).max(65535).default(8787)),
  CORS_ORIGINS: z.preprocess(blank, z.string().default('http://localhost:3000')),
  TOKEN_ADDRESS: opt(address),
  POOL_ID: opt(hex32),
  HOOK_ADDRESS: opt(address),
  ELYSIUM_RPC: z.preprocess(blank, z.string().url().default(MONTRA_RPC)),
  MONTRA_API: z.preprocess(blank, z.string().url().default('https://api.montramarkets.xyz')),
  INDEX_FROM_BLOCK: opt(z.coerce.number().int().min(0)),
  INDEX_LAG_BLOCKS: z.preprocess(blank, z.coerce.number().int().min(0).max(1000).default(3)),
  EXCLUDE_ADDRESSES: addressList,
  PAYOUT_ADDRESS: opt(address),
  SIGNATURE_CHAIN_ID: z.preprocess(
    blank,
    z
      .string()
      .regex(/^0x[0-9a-fA-F]+$/, 'must be a hex chain id like 0xa4b1')
      .default('0xa4b1'),
  ),
  UNIFIED_ACCOUNTS: z.preprocess(blank, z.enum(['cover', 'exclude']).default('cover')),
  WATCHLIST: addressList,
  WATCHLIST_TIER: z.preprocess(blank, z.enum(['bronze', 'silver', 'gold']).default('silver')),
  DRY_RUN_POOL_USD: z.preprocess(blank, z.coerce.number().min(0).default(10_000)),
  MAX_SEND_USD: z.preprocess(blank, z.coerce.number().positive().default(1000)),
  MAX_DEST_DAILY_USD: z.preprocess(blank, z.coerce.number().positive().default(3000)),
  // 0 means no overall daily limit, which is the default.
  MAX_GLOBAL_DAILY_USD: z.preprocess(blank, z.coerce.number().min(0).default(0)),
  KILL_FILE: z.preprocess(blank, z.string().default('./KILL')),
  PARRY_CONFIG: opt(z.string()),
  // Optional: only to send the "Buy" button somewhere other than the token's Montra page.
  BUY_URL: opt(z.string().url()),
  HL_API_URL: opt(z.string().url()),
  HL_WS_URL: opt(z.string().url()),
  KEEPER_RESUME: opt(z.string()),
  KEEPER_RESOLVE_SEND: opt(z.string().regex(/^[0-9]+:(confirmed|rejected)$/, 'must look like 42:rejected or 42:confirmed')),
  LOG_LEVEL: z.preprocess(blank, z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info')),
  COLLECTOR: z.preprocess(blank, z.enum(['off', 'on']).default('off')),
  DEV_ADDRESS: opt(address),
  // Still accepted so an older settings file loads. Nothing reads it: fees no longer cross HyperEVM.
  HYPEREVM_RPC: opt(z.string().url()),
  RELAY_API: z.preprocess(blank, z.string().url().default(RELAY_API_URL)),
  // The deposit to Relay is not one of Montra's transactions, so it leaves through a general RPC.
  RELAY_SEND_RPC: z.preprocess(blank, z.string().url().default(ELYSIUM_GENERAL_RPC)),
  RELAY_ROUTER: opt(address),
  // Where the collector SENDS on Elysium. Montra's RPC is the one that relays a
  // signed transaction into Elysium's inbox, so this stays on it by default even
  // when ELYSIUM_RPC (used for reading) points at a node of your own.
  ELYSIUM_SEND_RPC: z.preprocess(blank, z.string().url().default(MONTRA_RPC)),
  COLLECT_MIN_HYPE: z.preprocess(blank, z.coerce.number().min(0.05).default(1)),
  COLLECT_EVERY_MINUTES: z.preprocess(blank, z.coerce.number().min(1).default(5)),
  // The worst an order may do against HYPE's price on Hyperliquid. Relay's fee and swap cost about
  // 0.4 to 0.7% in practice, and the order is allowed half of this again on top of what it expects.
  COLLECT_MAX_SLIPPAGE_PCT: z.preprocess(blank, z.coerce.number().min(0.05).max(5).default(2)),
  COLLECT_MAX_ORDER_USD: z.preprocess(blank, z.coerce.number().min(50).default(2000)),
  COLLECTOR_RETRY: opt(z.coerce.number().int().min(1)),
  COLLECTOR_CLOSE: opt(z.coerce.number().int().min(1)),
});

export interface SignerLimits {
  maxSendMicro: number;
  maxDestDailyMicro: number;
  maxGlobalDailyMicro: number;
}

/** The fee collector: moves the pool's creator fees to the payout wallet. */
export interface CollectorConfig {
  enabled: boolean;
  /** The wallet the pool pays. Its key, in live mode, comes from DEV_PRIVATE_KEY and is never stored here. */
  devAddress: string | null;
  /** The Elysium RPC the claim is sent through: Montra's, which carries Montra's own transactions. Reading uses `elysiumRpc`. */
  elysiumSendRpc: string;
  /** Relay's API. Its key comes from RELAY_API_KEY and is never stored here. */
  relayApi: string;
  /** The Elysium RPC the deposit to Relay is sent through. */
  relaySendRpc: string;
  /** The one contract that deposit may go to. */
  relayRouter: string;
  /** A claim smaller than this is left to grow. */
  minClaimHype: number;
  /** The shortest gap between two claims, in minutes. */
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
  network: 'mainnet' | 'testnet';
  dbPath: string;
  apiPort: number;
  corsOrigins: string[];
  tokenAddress: string | null;
  poolId: string | null;
  hookAddress: string | null;
  elysiumRpc: string;
  montraApi: string;
  indexFromBlock: number | null;
  indexLagBlocks: number;
  /** Addresses that hold tokens but are never covered. Always includes the burn addresses. */
  excludeAddresses: string[];
  payoutAddress: string | null;
  signatureChainId: `0x${string}`;
  unifiedAccounts: 'cover' | 'exclude';
  /** Stand-in holders for dry-run and demo. Never honoured in live mode. */
  watchlist: string[];
  watchlistTier: TierId;
  /** Size of the virtual pool in dry-run when there is no payout wallet to read. */
  dryRunPoolUsd: number;
  limits: SignerLimits;
  killFile: string;
  buyUrl: string | null;
  hlApiUrl: string;
  hlWsUrl: string;
  /** Owner asked to clear a pause on this start. */
  resumeOnStart: boolean;
  /** Owner's verdict on a transfer the keeper could not settle itself, applied once at start. */
  resolveSend: { id: number; outcome: 'confirmed' | 'rejected' } | null;
  logLevel: LogLevel;
  rules: ProtectionConfig;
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
    throw new ConfigError(`PARRY_CONFIG: cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError('PARRY_CONFIG: file must hold a JSON object');
  }
  const known = new Set(Object.keys(DEFAULT_CONFIG));
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new ConfigError(`PARRY_CONFIG: unknown rule "${key}"`);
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
 * wallet's, the dev wallet's) is ever copied into the returned config: each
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
  if (mode === 'live') {
    if (!e.PAYOUT_ADDRESS) problems.push('live mode needs PAYOUT_ADDRESS');
    if (role === 'keeper' && !(env.PAYOUT_PRIVATE_KEY ?? '').trim()) {
      problems.push('live mode needs PAYOUT_PRIVATE_KEY');
    }
    if (e.WATCHLIST.length > 0) problems.push('WATCHLIST is for dry-run only and is refused in live mode');
  }
  const collecting = e.COLLECTOR === 'on' && mode !== 'demo';
  if (collecting) {
    // Everything but the token is checked now, so launch day is one setting.
    if (testnet) problems.push('the fee collector needs NETWORK=mainnet: Elysium has no test network');
    if (!e.PAYOUT_ADDRESS) problems.push('the fee collector needs PAYOUT_ADDRESS');
    if (!e.DEV_ADDRESS) problems.push('the fee collector needs DEV_ADDRESS, the wallet the pool pays');
    if (e.DEV_ADDRESS && e.DEV_ADDRESS === e.PAYOUT_ADDRESS) problems.push('DEV_ADDRESS and PAYOUT_ADDRESS must be different wallets');
    if (mode === 'live' && role === 'keeper' && !(env.DEV_PRIVATE_KEY ?? '').trim()) {
      problems.push('the fee collector in live mode needs DEV_PRIVATE_KEY');
    }
    if (mode === 'live' && role === 'keeper' && !(env.RELAY_API_KEY ?? '').trim()) {
      problems.push('the fee collector in live mode needs RELAY_API_KEY (free, from dashboard.relay.link)');
    }
  }
  if (e.TOKEN_ADDRESS && mode !== 'demo' && e.INDEX_FROM_BLOCK === undefined) {
    // Not fatal: the indexer falls back to the launch block on the token card.
  }
  if (problems.length > 0) throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`);

  const exclude = new Set<string>([ZERO_ADDRESS, DEAD_ADDRESS, ONE_ADDRESS, ...e.EXCLUDE_ADDRESSES]);
  if (e.TOKEN_ADDRESS) exclude.add(e.TOKEN_ADDRESS);
  if (e.HOOK_ADDRESS) exclude.add(e.HOOK_ADDRESS);
  if (e.PAYOUT_ADDRESS) exclude.add(e.PAYOUT_ADDRESS);

  let rules: ProtectionConfig;
  try {
    rules = loadRules(e.PARRY_CONFIG);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }

  return {
    mode,
    network: e.NETWORK,
    dbPath: resolve(e.DB_PATH ?? `./data/parry-${mode}.sqlite`),
    apiPort: e.API_PORT,
    corsOrigins: e.CORS_ORIGINS.split(',')
      .map((s) => s.trim().replace(/\/$/, ''))
      .filter(Boolean),
    tokenAddress: mode === 'demo' ? null : (e.TOKEN_ADDRESS ?? null),
    poolId: e.POOL_ID ?? null,
    hookAddress: e.HOOK_ADDRESS ?? null,
    elysiumRpc: e.ELYSIUM_RPC,
    montraApi: e.MONTRA_API.replace(/\/$/, ''),
    indexFromBlock: e.INDEX_FROM_BLOCK ?? null,
    indexLagBlocks: e.INDEX_LAG_BLOCKS,
    excludeAddresses: [...exclude].map(norm),
    payoutAddress: mode === 'demo' ? DEMO_PAYOUT_ADDRESS : (e.PAYOUT_ADDRESS ?? null),
    signatureChainId: e.SIGNATURE_CHAIN_ID.toLowerCase() as `0x${string}`,
    unifiedAccounts: e.UNIFIED_ACCOUNTS,
    watchlist: mode === 'dry-run' ? e.WATCHLIST : [],
    watchlistTier: e.WATCHLIST_TIER,
    dryRunPoolUsd: e.DRY_RUN_POOL_USD,
    limits: {
      maxSendMicro: toMicro(e.MAX_SEND_USD),
      maxDestDailyMicro: toMicro(e.MAX_DEST_DAILY_USD),
      maxGlobalDailyMicro: e.MAX_GLOBAL_DAILY_USD > 0 ? toMicro(e.MAX_GLOBAL_DAILY_USD) : Number.POSITIVE_INFINITY,
    },
    killFile: resolve(e.KILL_FILE),
    // The token's own page on Montra is where it is bought, so the link follows from the address.
    buyUrl: e.BUY_URL ?? (e.TOKEN_ADDRESS ? `${MONTRA_SITE}/token/${e.TOKEN_ADDRESS}` : null),
    hlApiUrl: (e.HL_API_URL ?? (testnet ? 'https://api.hyperliquid-testnet.xyz' : 'https://api.hyperliquid.xyz')).replace(
      /\/$/,
      '',
    ),
    hlWsUrl: e.HL_WS_URL ?? (testnet ? 'wss://api.hyperliquid-testnet.xyz/ws' : 'wss://api.hyperliquid.xyz/ws'),
    resumeOnStart: e.KEEPER_RESUME === '1' || e.KEEPER_RESUME === 'true',
    resolveSend: e.KEEPER_RESOLVE_SEND
      ? {
          id: Number(e.KEEPER_RESOLVE_SEND.split(':')[0]),
          outcome: e.KEEPER_RESOLVE_SEND.endsWith(':confirmed') ? 'confirmed' : 'rejected',
        }
      : null,
    logLevel: e.LOG_LEVEL,
    rules,
    collector: {
      enabled: collecting,
      devAddress: e.DEV_ADDRESS ?? null,
      elysiumSendRpc: e.ELYSIUM_SEND_RPC,
      relayApi: e.RELAY_API,
      relaySendRpc: e.RELAY_SEND_RPC,
      relayRouter: e.RELAY_ROUTER ?? RELAY_ROUTER_ELYSIUM,
      minClaimHype: e.COLLECT_MIN_HYPE,
      everyMinutes: e.COLLECT_EVERY_MINUTES,
      maxSlippagePct: e.COLLECT_MAX_SLIPPAGE_PCT,
      maxOrderUsd: e.COLLECT_MAX_ORDER_USD,
      retryBatch: e.COLLECTOR_RETRY ?? null,
      closeBatch: e.COLLECTOR_CLOSE ?? null,
    },
  };
}

/** The demo world's payout wallet. Not a real account; nothing is ever sent to or from it. */
export const DEMO_PAYOUT_ADDRESS = '0x9a77e0000000000000000000000000000000d3a0';

/** A config for tests and the demo, with every network setting inert. */
export function testConfig(over: Partial<KeeperConfig> = {}): KeeperConfig {
  const base = loadConfig({ KEEPER_MODE: 'demo', DB_PATH: ':memory:', KILL_FILE: './KILL.test-absent' });
  return { ...base, dbPath: ':memory:', ...over };
}
