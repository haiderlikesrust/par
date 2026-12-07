import {
  coverageFor,
  fromMicro,
  remainingBudgetUsd,
  tierById,
  tierThreshold,
  type BalanceCheckpoint,
  type Coverage,
  type ProtectionConfig,
  type TierDef,
} from '@app/shared';
import type { KeeperConfig } from '../config';
import type { PositionRow, Store } from '../db';
import { BURN_ADDRESSES, DAY, parseBig, tokensToNumber } from '../util';

/** What coverage math needs: the database and the configuration. Works on a read-only handle. */
export interface CoverageEnv {
  db: Store;
  cfg: KeeperConfig;
}

export const KV = {
  supply: 'supply',
  avgPrice: 'token_price_avg_usd',
  /** The token's market facts as the feed last gave them, with `fetchedAt`. */
  tokenFacts: 'token_facts',
  /** Owners the last holder scan found to be programs (pools, vaults), as a JSON list. */
  excludePrograms: 'exclude_programs',
  /** The mint's decimals, as the holder source reports them. */
  decimals: 'token_decimals',
} as const;

/** Circulating supply as last read by the indexer (or seeded by the demo), smallest units. */
export function getSupply(db: Store): bigint | null {
  const raw = db.kvGet(KV.supply);
  if (!raw) return null;
  const v = parseBig(raw);
  return v > 0n ? v : null;
}

/**
 * The mint's decimals, as last written by the holder index (or seeded by the
 * demo). Null until then: nothing here guesses how many a token has.
 */
export function getDecimals(db: Store): number | null {
  const d = db.kvNum(KV.decimals);
  return d !== null && Number.isInteger(d) && d >= 0 && d <= 36 ? d : null;
}

/** An amount in smallest units as whole tokens, null while the decimals are not known. */
export function wholeTokens(db: Store, raw: bigint): number | null {
  const d = getDecimals(db);
  return d === null ? null : tokensToNumber(raw, d);
}

/** Token price for valuing a bag: the 24 h average, falling back to the spot price. */
export function tokenPriceUsd(db: Store): number | null {
  const avg = db.kvNum(KV.avgPrice);
  if (avg !== null && avg > 0) return avg;
  const facts = db.kvJson<{ priceUsd?: number | null }>(KV.tokenFacts);
  const px = facts?.priceUsd;
  return typeof px === 'number' && px > 0 ? px : null;
}

type ListMemo = { raw: string | null; set: Set<string> };
const excludeMemos: Record<string, ListMemo> = {};

/** A JSON list of addresses kept in `meta_kv`, parsed once per change. */
function storedList(db: Store, key: string): Set<string> {
  const raw = db.kvGet(key);
  const memo = excludeMemos[key];
  if (memo && memo.raw === raw) return memo.set;
  let list: string[] = [];
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) list = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    list = [];
  }
  const set = new Set(list);
  excludeMemos[key] = { raw, set };
  return set;
}

/**
 * Pools, vaults, burn addresses, the payout wallet: they hold tokens but are
 * never covered. Addresses are compared exactly as they are written.
 */
export function isExcluded(env: CoverageEnv, address: string): boolean {
  if (BURN_ADDRESSES.includes(address)) return true;
  if (env.cfg.excludeAddresses.includes(address)) return true;
  return storedList(env.db, KV.excludePrograms).has(address);
}

export function isStandIn(env: CoverageEnv, address: string): boolean {
  return env.cfg.mode !== 'live' && env.cfg.watchlist.includes(address);
}

export function loadCheckpoints(db: Store, address: string, untilTs?: number): BalanceCheckpoint[] {
  const rows =
    untilTs === undefined
      ? db.all<{ ts: number; balance: string }>(
          'SELECT ts, balance FROM balance_checkpoints WHERE address = ? ORDER BY slot',
          address,
        )
      : db.all<{ ts: number; balance: string }>(
          'SELECT ts, balance FROM balance_checkpoints WHERE address = ? AND ts <= ? ORDER BY slot',
          address,
          untilTs,
        );
  return rows.map((r) => ({ ts: r.ts, balance: parseBig(r.balance) }));
}

/**
 * What a wallet has drawn from its budget in the window ending at `at`:
 * rescue transfers sent or in flight, plus everything it was awarded in the
 * refund queue. One budget is shared by both.
 */
export function usedInWindowMicro(db: Store, address: string, rules: ProtectionConfig, at: number): number {
  const from = at - rules.budgetWindowDays * DAY;
  const rescues = db.get<{ s: number }>(
    `SELECT COALESCE(SUM(amount), 0) AS s FROM sends
     WHERE kind = 'rescue' AND destination = ?
       AND status IN ('intent', 'submitted', 'unknown', 'confirmed', 'dry')
       AND ts_created > ? AND ts_created <= ?`,
    address,
    from,
    at,
  );
  const refunds = db.get<{ s: number }>(
    `SELECT COALESCE(SUM(owed), 0) AS s FROM refund_queue
     WHERE address = ? AND status != 'void' AND ts > ? AND ts <= ?`,
    address,
    from,
    at,
  );
  return (rescues?.s ?? 0) + (refunds?.s ?? 0);
}

export interface WalletCoverage {
  address: string;
  excluded: boolean;
  /** A watchlist address standing in for a holder (dry-run only). */
  standIn: boolean;
  balance: bigint;
  supply: bigint | null;
  priceUsd: number | null;
  bagUsd: number | null;
  coverage: Coverage;
  usedMicro: number;
  /** What is left of the dollar budget. Infinity when no cap is set: never store or serialise it. */
  remainingUsd: number;
}

const NOT_HOLDER: Coverage = {
  balanceTier: null,
  tier: null,
  heldSince: null,
  startsAt: null,
  ramp: 0,
  budgetUsd: 0,
  unlimited: false,
  rescuesPerPosition: 0,
  reason: 'NOT_HOLDER',
};

/**
 * The wallet's largest cross position as the last scan saw it. This is
 * "the position" for seasoning and for counting rescues.
 */
export function largestCrossPosition(db: Store, address: string): PositionRow | undefined {
  return db.get<PositionRow>(
    "SELECT * FROM positions WHERE address = ? AND margin_mode = 'cross' ORDER BY notional DESC, symbol LIMIT 1",
    address,
  );
}

/**
 * Rescues a position has already had: transfers to the wallet, sent or in
 * flight, created since the position was first seen. A position that closes
 * and is opened again is a new position and starts from zero.
 */
export function rescuesUsedSince(db: Store, address: string, firstSeenTs: number): number {
  const row = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM sends
     WHERE kind = 'rescue' AND destination = ?
       AND status IN ('confirmed', 'dry', 'submitted', 'intent', 'unknown')
       AND ts_created >= ?`,
    address,
    firstSeenTs,
  );
  return row?.n ?? 0;
}

/** Rescues used by the wallet's current largest cross position; 0 when it has none. */
export function rescuesUsedNow(db: Store, address: string): number {
  const pos = largestCrossPosition(db, address);
  return pos ? rescuesUsedSince(db, address, pos.first_seen_ts) : 0;
}

/**
 * A wallet's coverage at time `at`, from the indexed balance history. Pass a
 * past time to judge eligibility as it stood then (liquidations are judged
 * at the moment they happened, not when they were noticed).
 */
export function walletCoverage(env: CoverageEnv, address: string, at: number): WalletCoverage {
  const { db, cfg } = env;
  const rules = cfg.rules;
  const usedMicro = usedInWindowMicro(db, address, rules, at);
  const supply = getSupply(db);
  const priceUsd = tokenPriceUsd(db);

  if (isStandIn(env, address)) {
    // A stand-in has no bag to value, so only the tier's own cap (if any) applies.
    const tier: TierDef | undefined = tierById(rules, cfg.watchlistTier) ?? rules.tiers[0];
    const cap = tier && tier.weeklyCapUsd > 0 ? tier.weeklyCapUsd : Number.POSITIVE_INFINITY;
    const coverage: Coverage = tier
      ? {
          balanceTier: tier,
          tier,
          heldSince: null,
          startsAt: null,
          ramp: 1,
          budgetUsd: cap,
          unlimited: !Number.isFinite(cap),
          rescuesPerPosition: tier.rescuesPerPosition,
          reason: 'OK',
        }
      : NOT_HOLDER;
    return {
      address,
      excluded: false,
      standIn: true,
      balance: 0n,
      supply,
      priceUsd,
      bagUsd: null,
      coverage,
      usedMicro,
      remainingUsd: remainingBudgetUsd(coverage.budgetUsd, fromMicro(usedMicro)),
    };
  }

  const checkpoints = loadCheckpoints(db, address, at);
  const balance = checkpoints.length > 0 ? (checkpoints[checkpoints.length - 1]?.balance ?? 0n) : 0n;
  const held = wholeTokens(db, balance);
  const bagUsd = priceUsd !== null && held !== null ? held * priceUsd : null;
  const excluded = isExcluded(env, address);

  let coverage: Coverage = NOT_HOLDER;
  if (!excluded && supply !== null && balance > 0n) {
    coverage = coverageFor({ checkpoints, supply, bagUsd: bagUsd ?? 0, now: at }, rules);
  }
  return {
    address,
    excluded,
    standIn: false,
    balance,
    supply,
    priceUsd,
    bagUsd,
    coverage,
    usedMicro,
    remainingUsd: remainingBudgetUsd(coverage.budgetUsd, fromMicro(usedMicro)),
  };
}

/**
 * Whether a wallet holds at least the lowest tier right now, by balance
 * alone. This is the bar for being paid from the refund queue.
 */
export function holdsLowestTier(env: CoverageEnv, address: string, balanceOverride?: bigint): boolean {
  if (isStandIn(env, address)) return true;
  if (isExcluded(env, address)) return false;
  const supply = getSupply(env.db);
  const lowest = env.cfg.rules.tiers[0];
  if (supply === null || !lowest) return false;
  let balance = balanceOverride;
  if (balance === undefined) {
    const row = env.db.get<{ balance: string }>('SELECT balance FROM holders WHERE address = ?', address);
    balance = parseBig(row?.balance);
  }
  const threshold = tierThreshold(lowest, supply);
  return threshold > 0n && balance >= threshold;
}

/** Whole tokens and USD needed for a tier, null when supply or price is unknown. */
export function tierMinimums(
  db: Store,
  tier: TierDef,
): { minTokens: number | null; minUsd: number | null; threshold: bigint | null } {
  const supply = getSupply(db);
  if (supply === null) return { minTokens: null, minUsd: null, threshold: null };
  const threshold = tierThreshold(tier, supply);
  const minTokens = wholeTokens(db, threshold);
  const price = tokenPriceUsd(db);
  return { minTokens, minUsd: price !== null && minTokens !== null ? minTokens * price : null, threshold };
}
