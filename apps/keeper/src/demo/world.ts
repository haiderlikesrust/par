import {
  BRAND,
  coinOf,
  coveredCrossShare,
  crossSnapshot,
  dailyRemainingMicro,
  fromMicro,
  imrFor,
  maxLeverageOf,
  mmrFor,
  planRefunds,
  refundOwedUsd,
  sizeRescue,
  splitDeposit,
  tierThreshold,
  toMicro,
  triggerBuffer,
  type CrossSnapshot,
  type MarketSpec,
  type OpenPosition,
  type ProtectionConfig,
  type QueueItem,
  type TierId,
} from '@app/shared';
import bs58 from 'bs58';
import type { FakeHolders } from '../adapters/fake/holders';
import type { FakeSettlement } from '../adapters/fake/settlement';
import type { FakeSigner } from '../adapters/fake/signer';
import { SAMPLE_FACTS, type FakeTokenFeed } from '../adapters/fake/tokenfeed';
import type { FakeVenue, FakeVenuePosition } from '../adapters/fake/venue';
import type { Ctx } from '../core/context';
import { KV, walletCoverage } from '../core/coverage';
import { emitEvent, ledgerAdd, openSendsTotal, poolBalance, poolSpentSince, poolsTotal, type QueueRow } from '../db';
import type { UnclaimedFees } from '../jobs/housekeeping';
import { INDEXER_KV } from '../jobs/indexer';
import { topUpOffsets } from '../jobs/liquidations';
import { hasNoRoom, isCoveredCoin } from '../jobs/rescue';
import { TREASURY_KV } from '../jobs/treasury';
import type { TokenFacts } from '../ports';
import { DAY, HOUR, MINUTE, parseBig, prng, startOfUtcDay } from '../util';

/**
 * The demo world: a believable, internally consistent Liftd with no network
 * and no keys. History is not written by hand: it is produced by replaying
 * thirty days of deposits, rescues and liquidations through the same shared
 * sizing and queue math the real keeper uses, under whatever rules are
 * configured, so every invariant holds.
 */

export interface DemoFakes {
  tokenFeed: FakeTokenFeed;
  signer: FakeSigner;
  /** The fake Solana: the payout wallet's USDC and SOL live here. */
  settlement: FakeSettlement;
  /** The fake Orderly: every trader's account, the mark prices, the liquidations. */
  venue: FakeVenue;
  holders: FakeHolders;
}

const symbolOf = (coin: string): string => `PERP_${coin}_USDC`;

/**
 * The demo's markets, by the venue's own names. The three majors carry the
 * venue's real rules (up to 100x, liquidated at 0.6%, a 0.6% liquidation
 * fee). The other two stand for its thinner markets. Sample values.
 */
export const DEMO_MARKETS: MarketSpec[] = [
  { symbol: 'PERP_BTC_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 0.000000091, liquidationFee: 0.006 },
  { symbol: 'PERP_ETH_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 0.0000001724, liquidationFee: 0.006 },
  { symbol: 'PERP_SOL_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 0.0000010667, liquidationFee: 0.006 },
  { symbol: 'PERP_XRP_USDC', baseImr: 0.05, baseMmr: 0.025, imrFactor: 0.000002, liquidationFee: 0.012 },
  { symbol: 'PERP_DOGE_USDC', baseImr: 0.1, baseMmr: 0.05, imrFactor: 0.000004, liquidationFee: 0.012 },
];

const SPECS = new Map(DEMO_MARKETS.map((m) => [m.symbol, m]));
export const demoSpecOf = (symbol: string): MarketSpec | undefined => SPECS.get(symbol);

/** Reference mark prices for the demo's markets. Sample values, not live data. */
export const DEMO_MARKS: Record<string, number> = {
  PERP_BTC_USDC: 59_600,
  PERP_ETH_USDC: 2_148,
  PERP_SOL_USDC: 96.4,
  PERP_XRP_USDC: 1.42,
  PERP_DOGE_USDC: 0.1184,
};

/** How long the pretend venue takes to credit a deposit, as the real one does: about half a minute. */
export const DEMO_CREDIT_DELAY_MS = 28_000;

/** The demo token's decimals, as a Solana mint has them. */
const DEMO_DECIMALS = 6;
const ONE = 10n ** BigInt(DEMO_DECIMALS);
const SUPPLY = 1_000_000_000n * ONE;
/** Stands for the token's pool: it holds whatever the demo holders do not. Not a real account. */
export const DEMO_POOL_ADDRESS = bs58.encode(new Uint8Array(32).fill(7));
/** SOL the demo payout wallet holds for fees, in lamports. */
const DEMO_FEE_LAMPORTS = 5_000_000_000n;
const PRICE_USD = 0.0058;
const HISTORY_DAYS = 30;
const SEED = 0x9a77e;
/** Cross notional a holder trades, by the size of their bag. */
const NOTIONAL_USD: Record<TierId, [number, number]> = {
  bronze: [1_200, 6_000],
  silver: [5_000, 18_000],
  gold: [15_000, 35_000],
};
/**
 * Leverage settings holders trade at. Under rules that ask for a least room
 * (2.4%), a position can be rescued up to 33x; at 50x and 100x it is refund
 * only from the moment it is opened. Under the rules as shipped a rescue is
 * sent at every setting.
 */
const HOLDER_LEVERAGE = [5, 10, 10, 20, 20, 20, 20, 25, 50];
const TRADER_LEVERAGE = [3, 5, 10, 20, 20, 50, 100];
/** Traders on the terminal who hold no tier. */
const OTHER_TRADERS = 26;

/** A trader's account at the pretend venue, as the demo keeps it between runs. */
export interface DemoProfile {
  address: string;
  /** False for a trader who holds no tier: on the terminal like anyone else, and outside the pool's reach. */
  holder: boolean;
  /** USDC in the account, before unrealised profit or loss. */
  balance: number;
  positions: FakeVenuePosition[];
  /**
   * The cross positions this trader runs as a habit: what they open again
   * some time after being liquidated, at the same leverage settings.
   */
  usual: FakeVenuePosition[];
}

/** Room above the liquidation level a refund-only account is given, as a share of notional: such accounts sit close to it. */
export const REFUND_ONLY_BUFFER: [number, number] = [0.012, 0.022];
/** The same for an account a top-up can help: clear of the 1.2% trigger. */
export const ROOMY_BUFFER: [number, number] = [0.03, 0.09];

/** The demo's markets in covered coins, or all of them when the rules name none it has. */
const coveredSymbols = (rules: ProtectionConfig): string[] => {
  const known = DEMO_MARKETS.map((m) => m.symbol).filter((s) => isCoveredCoin(rules, coinOf(s)));
  return known.length > 0 ? known : DEMO_MARKETS.map((m) => m.symbol);
};

/** Pretend positions as the risk maths reads them, at the given mark prices. */
export function openPositions(positions: FakeVenuePosition[], marks: Record<string, number> = DEMO_MARKS): OpenPosition[] {
  return positions
    .filter((p) => p.qty !== 0)
    .map((p) => ({
      symbol: p.symbol,
      qty: p.qty,
      markPx: marks[p.symbol] ?? p.entryPx,
      entryPx: p.entryPx,
      leverage: p.leverage ?? 10,
      margin: p.margin ?? 'cross',
    }));
}

/** The cross account of a pretend trader at the given marks, and the unrealised profit or loss inside its value. */
export function profileCross(
  p: Pick<DemoProfile, 'balance' | 'positions'>,
  marks: Record<string, number> = DEMO_MARKS,
): { cross: CrossSnapshot; pnl: number; open: OpenPosition[] } {
  const open = openPositions(p.positions, marks);
  let pnl = 0;
  for (const x of open) if (x.margin === 'cross') pnl += x.qty * (x.markPx - (x.entryPx ?? x.markPx));
  const cross = crossSnapshot(p.balance + pnl, open, demoSpecOf) ?? { accountValue: p.balance + pnl, maintenanceMargin: 0, initialMargin: 0, notional: 0 };
  return { cross, pnl, open };
}

/** The largest cross position by notional, optionally among some markets only. */
export function profileLargest(
  positions: FakeVenuePosition[],
  marks: Record<string, number> = DEMO_MARKS,
  accept: (p: FakeVenuePosition) => boolean = () => true,
): FakeVenuePosition | undefined {
  const size = (p: FakeVenuePosition): number => Math.abs(p.qty) * (marks[p.symbol] ?? p.entryPx);
  return positions.filter((p) => (p.margin ?? 'cross') === 'cross' && p.qty !== 0 && accept(p)).sort((a, b) => size(b) - size(a))[0];
}

/** The USDC balance that leaves a cross account `buffer` of room (a share of notional) above its liquidation level at these marks. */
export function balanceFor(positions: FakeVenuePosition[], buffer: number, marks: Record<string, number> = DEMO_MARKS): number {
  const { cross, pnl } = profileCross({ balance: 0, positions }, marks);
  return cross.maintenanceMargin + buffer * cross.notional - pnl;
}

/** Account value that puts a cross account past the rescue trigger but short of liquidation. */
export function brinkEquity(s: Pick<CrossSnapshot, 'maintenanceMargin' | 'initialMargin' | 'notional'>, rules: ProtectionConfig, u: number): number {
  const mm = s.maintenanceMargin;
  // The trigger sits closer to liquidation where the leverage leaves a top-up little to restore.
  const trigger = Math.max(mm / rules.triggerRatio, mm + triggerBuffer({ ...s, accountValue: mm }, rules) * s.notional);
  return mm + (trigger - mm) * (0.5 + 0.47 * u);
}

export function loadProfiles(ctx: Pick<Ctx, 'db'>): DemoProfile[] {
  return ctx.db.kvJson<DemoProfile[]>('demo_profiles') ?? [];
}

/* --------------------------------- seeding -------------------------------- */

interface SeedHolder {
  address: string;
  /** Tier the bag meets by size. */
  tier: TierId;
  tokens: number;
  /** When the bag was bought. */
  bought: number;
}

/** One life of a wallet's position: when it was opened, and how often it has been rescued since. */
interface Epoch {
  start: number;
  rescues: number;
  lastRescue: number;
}

/**
 * Fills an empty demo database. Idempotent: does nothing if the database
 * was already seeded.
 */
export function seedDemo(ctx: Ctx): boolean {
  const { db, cfg, rules, clock, venue } = ctx;
  if (db.kvGet('demo_seeded') === '1') return false;
  if (cfg.mode !== 'demo') throw new Error('the demo world can only be seeded in demo mode');

  const rng = prng(SEED);
  const u = (lo: number, hi: number): number => lo + (hi - lo) * rng();
  const int = (lo: number, hi: number): number => Math.floor(u(lo, hi + 1));
  const pick = <T>(xs: T[]): T => xs[Math.min(xs.length - 1, Math.floor(rng() * xs.length))] as T;
  const hex = (n: number): string => {
    let s = '';
    for (let i = 0; i < n; i++) s += Math.floor(rng() * 16).toString(16);
    return s;
  };
  const cents = (x: number): number => Math.floor(x * 100) / 100;

  const now = clock.now();
  const start = startOfUtcDay(now) - (HISTORY_DAYS - 1) * DAY;
  /** A made-up address: 32 bytes off the seeded generator, in base58. Nobody holds a key for it. */
  const address = (): string => {
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) bytes[i] = Math.floor(rng() * 256);
    return bs58.encode(bytes);
  };
  /** A made-up transaction signature: 64 bytes in base58. */
  const signature = (): string => {
    const bytes = new Uint8Array(64);
    for (let i = 0; i < 64; i++) bytes[i] = Math.floor(rng() * 256);
    return bs58.encode(bytes);
  };
  // Solana makes a slot about every 400 ms.
  const slotOf = (ts: number): number => 300_000_000 + Math.max(0, Math.floor((ts - (now - 90 * DAY)) / 400));
  const covered = coveredSymbols(rules);
  const uncoveredSymbol = DEMO_MARKETS.map((m) => m.symbol).find((s) => !isCoveredCoin(rules, coinOf(s))) ?? null;
  const [bronze, silver, gold] = [rules.tiers[0], rules.tiers[1] ?? rules.tiers[0], rules.tiers[2] ?? rules.tiers[rules.tiers.length - 1]];
  if (!bronze || !silver || !gold) throw new Error('demo needs at least one tier');
  const minTokens = (tier: typeof bronze): number => Number(tierThreshold(tier, SUPPLY) / ONE);

  /** One position of about `ntl` dollars at the reference price. Most are under water, as positions near trouble are. */
  const position = (symbol: string, ntl: number, leverage: number, margin: 'cross' | 'isolated', long: boolean): FakeVenuePosition => {
    const spec = demoSpecOf(symbol);
    const px = DEMO_MARKS[symbol] ?? 1;
    const setting = Math.min(leverage, spec ? maxLeverageOf(spec) : leverage);
    // The margin behind the position, above the level it is liquidated at. A loss can only be a part of that.
    const behind = Math.max(0, 1 / setting - (spec?.baseMmr ?? 0));
    const move = rng() < 0.7 ? u(0.15, 0.85) * behind : -u(0.002, 0.03);
    return {
      symbol,
      qty: Number(((long ? 1 : -1) * (ntl / px)).toPrecision(5)),
      entryPx: px * (1 + (long ? 1 : -1) * move),
      leverage: setting,
      margin,
    };
  };
  /** Collateral that leaves a cross account `buffer` of room at the reference prices. */
  const fundTo = (profile: DemoProfile, buffer: number): void => {
    const { cross } = profileCross({ balance: 0, positions: profile.positions });
    profile.balance = cross.notional > 0 ? balanceFor(profile.positions, buffer) : u(20, 900);
  };
  const crossOnly = (positions: FakeVenuePosition[]): FakeVenuePosition[] =>
    positions.filter((p) => (p.margin ?? 'cross') === 'cross').map((p) => ({ ...p }));

  db.tx(() => {
    /* ---- token ---- */
    const facts: TokenFacts = {
      ...SAMPLE_FACTS,
      name: BRAND.name,
      symbol: BRAND.ticker,
      priceUsd: PRICE_USD,
      marketCapUsd: PRICE_USD * 1_000_000_000,
    };
    db.kvSet(KV.supply, SUPPLY.toString());
    db.kvSet(KV.decimals, DEMO_DECIMALS);
    db.kvSet(KV.avgPrice, PRICE_USD);
    db.kvSetJson(KV.tokenFacts, { ...facts, fetchedAt: now });

    /* ---- holders, sized against the configured tier thresholds ---- */
    const holders: SeedHolder[] = [];
    // [tier, how many, smallest bag, largest bag, bought within the last day?]
    const plan: [TierId, number, number, number, boolean][] = [
      ['gold', 6, minTokens(gold) * 1.02, minTokens(gold) * 1.9, false],
      ['silver', 16, minTokens(silver) * 1.03, minTokens(gold) * 0.92, false],
      ['bronze', 34, minTokens(bronze) * 1.04, minTokens(silver) * 0.95, false],
      ['gold', 1, minTokens(gold) * 1.05, minTokens(gold) * 1.3, true],
      ['silver', 1, minTokens(silver) * 1.1, minTokens(silver) * 1.8, true],
      ['bronze', 2, minTokens(bronze) * 1.1, minTokens(bronze) * 2.2, true],
    ];
    for (const [tier, count, lo, hi, recent] of plan) {
      for (let i = 0; i < count; i++) {
        const bought = Math.floor(now - (recent ? u(0.06, 0.9) : u(2.2, 48)) * DAY);
        holders.push({ address: address(), tier, tokens: Math.round(u(lo, hi)), bought });
      }
    }
    const checkpoint = (address: string, at: number, tokens: number): void => {
      const ts = Math.floor(at);
      db.run(
        'INSERT OR REPLACE INTO balance_checkpoints (address, slot, ts, balance) VALUES (?, ?, ?, ?)',
        address,
        slotOf(ts),
        ts,
        (BigInt(Math.round(tokens)) * ONE).toString(),
      );
    };
    const setHolder = (address: string, ts: number, tokens: number): void => {
      db.run(
        'INSERT OR REPLACE INTO holders (address, balance, updated_slot) VALUES (?, ?, ?)',
        address,
        (BigInt(Math.round(tokens)) * ONE).toString(),
        slotOf(ts),
      );
    };
    for (const h of holders) {
      // Some bags were built in two buys; the first one already met a lower tier.
      if (h.tier !== 'bronze' && rng() < 0.35) {
        checkpoint(h.address, h.bought - u(3, 20) * DAY, Math.round(minTokens(bronze) * u(1.05, 2.5)));
      }
      checkpoint(h.address, h.bought, h.tokens);
      setHolder(h.address, h.bought, h.tokens);
    }

    /* ---- the holders' accounts at the venue ---- */
    const profiles: DemoProfile[] = [];
    const epochs = new Map<string, Epoch>();
    // Three holders are set up by hand, so the demo always shows them:
    //   a 100x account: refund only under rules that ask for a least room, however large its tier;
    //   a plain 20x account, which is what gets rescued;
    //   one whose largest position is in a market the pool does not cover.
    const silvers = holders.filter((h) => h.tier === 'silver');
    const at100x = silvers[0];
    const withUncovered = uncoveredSymbol ? silvers[1] : undefined;
    const at20x = holders.find((h) => h.tier === 'bronze');
    for (const h of holders) {
      const positions: FakeVenuePosition[] = [];
      const style = rng();
      const [lo, hi] = NOTIONAL_USD[h.tier];
      const base = u(lo, hi);
      if (h === at100x) {
        positions.push(position(symbolOf('BTC'), base, 100, 'cross', true));
      } else if (h === at20x) {
        positions.push(position(symbolOf('SOL'), base, 20, 'cross', true));
      } else if (h === withUncovered && uncoveredSymbol) {
        positions.push(position(uncoveredSymbol, base, 10, 'cross', true));
        positions.push(position(pick(covered), base * u(0.2, 0.4), 10, 'cross', rng() < 0.5));
      } else if (style < 0.8) {
        const n = style < 0.46 ? 1 : style < 0.7 ? 2 : 3;
        const used = new Set<string>();
        // One leverage habit per trader: people rarely run 5x on one market and 50x on the next.
        const leverage = pick(HOLDER_LEVERAGE);
        for (let i = 0; i < n; i++) {
          const left = covered.filter((s) => !used.has(s));
          if (left.length === 0) break;
          const symbol = pick(left);
          used.add(symbol);
          positions.push(position(symbol, base * (i === 0 ? 1 : u(0.15, 0.5)), leverage, 'cross', rng() < 0.62));
        }
        if (rng() < 0.18) {
          const left = covered.filter((s) => !used.has(s));
          if (left.length > 0) positions.push(position(pick(left), base * u(0.2, 0.6), 5, 'isolated', true));
        }
      } else if (style < 0.88) {
        positions.push(position(pick(covered), base * u(0.4, 1), 5, 'isolated', true));
      }
      const profile: DemoProfile = { address: h.address, holder: true, balance: 0, positions, usual: crossOnly(positions) };
      const shape = profileCross(profile).cross;
      // Where a top-up has room, comfortably clear of the trigger. Where it has none, the account
      // sits where such accounts do: close to the level at which it is liquidated.
      fundTo(profile, shape.notional > 0 && hasNoRoom(shape, rules) ? u(...REFUND_ONLY_BUFFER) : u(...ROOMY_BUFFER));
      profiles.push(profile);
      // The position was opened soon after the bag was bought.
      epochs.set(h.address, { start: Math.floor(h.bought + u(0.3, 1) * HOUR), rescues: 0, lastRescue: 0 });
    }
    const profileOf = new Map(profiles.map((p) => [p.address, p]));
    /** A holder's cross account while its position is open, with the collateral the caller names. */
    const crossOf = (profile: DemoProfile): { cross: CrossSnapshot; open: OpenPosition[] } => {
      const { cross, open } = profileCross({ balance: 0, positions: profile.positions });
      return { cross, open };
    };
    const rescuable = (profile: DemoProfile): boolean => {
      const { cross, open } = crossOf(profile);
      return cross.notional > 0 && !hasNoRoom(cross, rules) && coveredCrossShare(open, rules.coveredCoins) >= rules.minCoveredNotionalShare;
    };
    const isCovered = (p: FakeVenuePosition): boolean => isCoveredCoin(rules, coinOf(p.symbol));

    /* ---- everyone else on the terminal: traders who hold no tier ---- */
    const others: DemoProfile[] = [];
    for (let i = 0; i < OTHER_TRADERS; i++) {
      const positions: FakeVenuePosition[] = [];
      // A few large accounts, so the list of largest positions is not all holders.
      const base = i < 4 ? u(60_000, 260_000) : u(600, 22_000);
      const n = rng() < 0.75 ? 1 : 2;
      const used = new Set<string>();
      for (let k = 0; k < n; k++) {
        const symbol = pick(DEMO_MARKETS.map((m) => m.symbol).filter((s) => !used.has(s)));
        used.add(symbol);
        positions.push(position(symbol, base * (k === 0 ? 1 : u(0.2, 0.6)), pick(TRADER_LEVERAGE), rng() < 0.85 ? 'cross' : 'isolated', rng() < 0.55));
      }
      const profile: DemoProfile = { address: address(), holder: false, balance: 0, positions, usual: crossOnly(positions) };
      // Further from liquidation than the prices wander, so the demo's own liquidations are the holders'.
      fundTo(profile, u(0.03, 0.2));
      others.push(profile);
    }

    /* ---- thirty days of history, replayed in order ---- */
    type Ev = { ts: number; kind: 'deposit' | 'rescue' | 'liquidation' | 'pay'; heavy?: boolean };
    const events: Ev[] = [];
    for (let d = 0; d < HISTORY_DAYS; d++) {
      const dayStart = start + d * DAY;
      const dayEnd = Math.min(dayStart + DAY, now - 3 * MINUTE);
      if (dayEnd <= dayStart) continue;
      const at = (): number => Math.floor(u(dayStart, dayEnd));
      const r = rng();
      const deposits = r < 0.12 ? 0 : r < 0.55 ? 1 : r < 0.88 ? 2 : 3;
      for (let i = 0; i < deposits; i++) events.push({ ts: at(), kind: 'deposit' });
      // Activity grows with the pool.
      // About forty over the month, more of them as the pool fills, and still going on the last day.
      const rescueTries = d < 2 ? 0 : d < 12 ? (rng() < 0.5 ? 1 : 0) : int(1, 3);
      for (let i = 0; i < rescueTries; i++) events.push({ ts: at(), kind: 'rescue' });
      for (let h = 8; h <= 24; h += 8) {
        const ts = dayStart + h * HOUR - 1;
        if (ts < now - 3 * MINUTE) events.push({ ts, kind: 'pay' });
      }
    }
    // Liquidations: a steady few over the month, then a cluster in the last couple of
    // days that the refund pool cannot clear, so there is a line to look at.
    for (let i = 0; i < 9; i++) events.push({ ts: Math.floor(now - u(3, 26) * DAY), kind: 'liquidation' });
    for (let i = 0; i < 6; i++) events.push({ ts: Math.floor(now - u(0.15, 2.5) * DAY), kind: 'liquidation', heavy: true });
    events.sort((a, b) => a.ts - b.ts);

    let vaultNonce = 0;
    const insertSend = (kind: 'rescue' | 'refund', refId: number, destination: string, amount: number, ts: number): number => {
      const landed = ts + int(300, 1400);
      // History: every payment landed, and every rescue was credited by the venue half a minute later.
      const id = db.run(
        `INSERT INTO sends (kind, ref_id, destination, account_id, amount, status, ts_created, ts_confirmed, sig, deposit_nonce, credited_at)
         VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?)`,
        kind,
        refId,
        destination,
        kind === 'rescue' ? venue.accountId(destination) : null,
        amount,
        ts,
        landed,
        signature(),
        kind === 'rescue' ? String(++vaultNonce) : null,
        kind === 'rescue' ? landed + 26_000 : null,
      ).lastId;
      ledgerAdd(db, { ts, bucket: kind === 'rescue' ? 'protection' : 'refund', delta: -amount, reason: kind, ref: String(id) });
      return id;
    };

    let liquidationKeys = 0;
    /** One liquidation as the detector would have written it. Returns its row id. */
    const insertLiquidation = (l: {
      address: string;
      ts: number;
      position: FakeVenuePosition;
      markPx: number;
      feeUsd: number;
      loss: number;
      tier: TierId | null;
      eligible: boolean;
      reason: string;
    }): number =>
      db.run(
        `INSERT INTO liquidations (address, venue_key, ts, symbol, coin, margin_mode, qty, mark_px, entry_px, fee, loss,
                                   tier_at_event, eligible, reason_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        l.address,
        `demo-${++liquidationKeys}`,
        l.ts,
        l.position.symbol,
        coinOf(l.position.symbol),
        l.position.margin ?? 'cross',
        Math.abs(l.position.qty),
        l.markPx,
        l.position.entryPx,
        toMicro(l.feeUsd),
        l.loss,
        l.tier,
        l.eligible,
        l.reason,
      ).lastId;
    /**
     * What a liquidation of the whole position cost: the price went against
     * it until most of the margin behind it was gone, and the venue's fee came
     * on top. `share` is how much of that margin the move ate.
     *
     * The leverage setting only says how little margin a position may have.
     * An account that kept far more collateral than that is liquidated later,
     * after a deeper slide, and has lost that much more: `slide` is such a
     * move, as a share of the entry price.
     */
    const liquidationOf = (p: FakeVenuePosition, share: number, slide = 0): { markPx: number; feeUsd: number; lossUsd: number } => {
      const spec = demoSpecOf(p.symbol);
      const qty = Math.abs(p.qty);
      const behind = Math.max(0.004, 1 / (p.leverage ?? 10) - (spec?.baseMmr ?? 0));
      const markPx = p.entryPx * (1 - Math.sign(p.qty) * Math.max(share * behind, slide));
      const feeUsd = qty * markPx * (spec?.liquidationFee ?? 0);
      return { markPx, feeUsd, lossUsd: cents(qty * Math.abs(p.entryPx - markPx) + feeUsd) };
    };

    const env = { db, cfg };
    let rescuesDone = 0;
    let queued = 0;
    let seq = 0;
    let seller: { address: string; at: number; done: boolean } | null = null;
    let suspended: { address: string; from: number } | null = null;
    /** True once a position that had used up its rescues was liquidated into the queue. */
    let spentThenLiquidated = false;
    const liquidatedOnce = new Set<string>();
    const rescuedEver = new Set<string>();
    const sellerGone = (address: string, ts: number): boolean => seller !== null && seller.address === address && ts >= seller.at;
    const isSuspended = (address: string, ts: number): boolean => suspended !== null && suspended.address === address && ts >= suspended.from;
    /** Rescues the wallet's current position has left at `ts` under its tier, Infinity if unlimited. */
    const allowanceLeft = (address: string, allowed: number | null): number =>
      allowed === null ? Number.POSITIVE_INFINITY : allowed - (epochs.get(address)?.rescues ?? 0);

    const payQueue = (ts: number): void => {
      const rows = db.all<QueueRow>("SELECT * FROM refund_queue WHERE status IN ('open', 'paused') ORDER BY seq");
      for (const r of rows) {
        if (r.status === 'open' && sellerGone(r.address, ts)) {
          db.run("UPDATE refund_queue SET status = 'paused', paused_since = ? WHERE id = ?", ts, r.id);
          r.status = 'paused';
        }
      }
      const pool = poolBalance(db, 'refund');
      const spent = poolSpentSince(db, 'refund', startOfUtcDay(ts));
      // Whole cents only, as the real payer sends.
      const available = Math.floor(Math.min(pool, dailyRemainingMicro(pool, spent, rules.dailyPoolSpendCapPct)) / 10_000) * 10_000;
      const items: QueueItem[] = rows.map((r) => ({ id: r.id, seq: r.seq, address: r.address, owedMicro: r.owed, paidMicro: r.paid, status: r.status }));
      const payments = planRefunds(items, available, {
        minPaymentMicro: toMicro(rules.minRefundPaymentUsd),
        isEligible: (a) => !sellerGone(a, ts),
        hasOpenSend: () => false,
        maxPayments: 5,
      });
      for (const p of payments) {
        const row = rows.find((r) => r.id === p.id);
        if (!row) continue;
        insertSend('refund', row.id, row.address, p.amountMicro, ts);
        const paid = row.paid + p.amountMicro;
        db.run('UPDATE refund_queue SET paid = ?, status = ? WHERE id = ?', paid, paid >= row.owed ? 'paid' : row.status, row.id);
        emitEvent(db, { ts, type: 'refund', address: row.address, amount: p.amountMicro, coin: row.coin, note: paid >= row.owed ? 'paid in full' : 'partial' });
      }
    };

    for (const ev of events) {
      // The seller's bag drops below the lowest tier part-way through the queue's life.
      if (seller && !seller.done && ev.ts >= seller.at) {
        const left = Math.round(minTokens(bronze) * 0.35);
        checkpoint(seller.address, seller.at, left);
        setHolder(seller.address, seller.at, left);
        seller.done = true;
      }

      if (ev.kind === 'deposit') {
        const day = (ev.ts - start) / DAY;
        const amount = toMicro(cents((150 + 30 * day) * u(0.35, 1.9)));
        const split = splitDeposit(amount, rules.protectionShare);
        const ref = `0x${hex(64)}`;
        ledgerAdd(db, { ts: ev.ts, bucket: 'protection', delta: split.protection, reason: 'deposit', ref });
        ledgerAdd(db, { ts: ev.ts, bucket: 'refund', delta: split.refund, reason: 'deposit', ref });
        emitEvent(db, { ts: ev.ts, type: 'deposit', amount });
        payQueue(ev.ts);
        continue;
      }

      if (ev.kind === 'pay') {
        payQueue(ev.ts);
        continue;
      }

      if (ev.kind === 'rescue') {
        if (rescuesDone >= 48) continue;
        // Half the time the same position gets into trouble again, so counts build up towards the tier's limit.
        const repeat = rng() < 0.5;
        // The plain 20x account is rescued at least once, so the history always has the product's usual case in it.
        const showcase = at20x && rescuesDone >= 2 && !rescuedEver.has(at20x.address) ? at20x : null;
        for (let attempt = 0; attempt < 8; attempt++) {
          const again = holders.filter((h) => (epochs.get(h.address)?.rescues ?? 0) > 0);
          const h = attempt === 0 && showcase ? showcase : repeat && attempt < 4 && again.length > 0 ? pick(again) : pick(holders);
          const profile = profileOf.get(h.address);
          const epoch = epochs.get(h.address);
          if (!profile || !epoch || isSuspended(h.address, ev.ts)) continue;
          // The position has to exist, be seasoned, and not have been rescued a moment ago.
          if (ev.ts < epoch.start + 10 * MINUTE || ev.ts - epoch.lastRescue < 6 * HOUR) continue;
          // Refund-only accounts (no room at their leverage) and accounts mostly in uncovered markets get no rescue.
          if (!rescuable(profile)) continue;
          const { cross: shape } = crossOf(profile);
          const mm = shape.maintenanceMargin;
          const ntl = shape.notional;
          const cov = walletCoverage(env, h.address, ev.ts);
          if (!cov.coverage.tier) continue;
          const snapshot: CrossSnapshot = { ...shape, accountValue: brinkEquity(shape, rules, rng()) };
          const pool = poolBalance(db, 'protection');
          const spent = poolSpentSince(db, 'protection', startOfUtcDay(ev.ts));
          const decision = sizeRescue(
            {
              snapshot,
              remainingBudgetUsd: cov.remainingUsd,
              poolAvailableUsd: fromMicro(pool),
              dailyRemainingUsd: fromMicro(dailyRemainingMicro(pool, spent, rules.dailyPoolSpendCapPct)),
              floatAvailableUsd: Math.min(fromMicro(pool), fromMicro(cfg.limits.maxSendMicro)),
              recentOutflowUsd: 0,
              rescuesUsed: epoch.rescues,
              rescuesAllowed: cov.coverage.rescuesPerPosition,
            },
            rules,
          );
          if (decision.skip !== null || decision.grantedUsd <= 0) continue;
          const shown = profileLargest(profile.positions, DEMO_MARKS, isCovered) ?? profileLargest(profile.positions);
          const coin = shown ? coinOf(shown.symbol) : null;
          const granted = toMicro(decision.grantedUsd);
          const settings = Object.fromEntries(profile.positions.filter((p) => (p.margin ?? 'cross') === 'cross').map((p) => [p.symbol, p.leverage ?? 10]));
          const rescueId = db.run(
            `INSERT INTO rescues (address, ts, tier, coin, av, mm, ntl, ratio, buffer, wanted, granted, cap_reason, status, leverage)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?)`,
            h.address,
            ev.ts,
            cov.coverage.tier.id,
            coin,
            toMicro(snapshot.accountValue),
            toMicro(mm),
            toMicro(ntl),
            mm / snapshot.accountValue,
            (snapshot.accountValue - mm) / ntl,
            toMicro(decision.wantedUsd),
            granted,
            decision.capReason,
            JSON.stringify(settings),
          ).lastId;
          const sendId = insertSend('rescue', rescueId, h.address, granted, ev.ts);
          db.run('UPDATE rescues SET send_id = ? WHERE id = ?', sendId, rescueId);
          emitEvent(db, { ts: ev.ts + 900, type: 'rescue', address: h.address, amount: granted, coin });
          epoch.rescues++;
          epoch.lastRescue = ev.ts;
          rescuedEver.add(h.address);
          rescuesDone++;
          // One rescued wallet pulls collateral out a few hours later and is suspended for it.
          if (!suspended && ev.ts > now - 12 * DAY && ev.ts < now - 2 * DAY && h.tier !== 'gold' && h !== at20x) {
            suspended = { address: h.address, from: ev.ts + 6 * HOUR };
          }
          break;
        }
        continue;
      }

      /* liquidation */
      if (queued >= 14) continue;
      const liquidatable = holders.filter((h) => {
        const profile = profileOf.get(h.address);
        const epoch = epochs.get(h.address);
        if (!profile || !epoch || liquidatedOnce.has(h.address) || isSuspended(h.address, ev.ts)) return false;
        if (ev.ts < epoch.start + HOUR || ev.ts - epoch.lastRescue < 2 * HOUR) return false;
        // The two accounts the demo is meant to show have their positions open when it starts.
        if ((h === at100x || h === at20x) && ev.ts > now - DAY) return false;
        return profileLargest(profile.positions, DEMO_MARKS, isCovered) !== undefined && walletCoverage(env, h.address, ev.ts).coverage.tier !== null;
      });
      // The pool rescues what it can, so the positions that end up liquidated are the ones it
      // could not help. A position that has used up its tier's rescues is the one that goes
      // next (the history always has one of those, if any wallet got that far), and after it
      // one that could never be rescued at all.
      const outOfRescues = liquidatable.filter((h) => {
        const profile = profileOf.get(h.address);
        if (!profile || !rescuable(profile)) return false;
        return allowanceLeft(h.address, walletCoverage(env, h.address, ev.ts).coverage.rescuesPerPosition) <= 0;
      });
      const neverRescuable = liquidatable.filter((h) => {
        const profile = profileOf.get(h.address);
        return profile !== undefined && !rescuable(profile);
      });
      const limited = liquidatable.filter((h) => walletCoverage(env, h.address, ev.ts).coverage.rescuesPerPosition !== null);
      // Otherwise any tier with a limit (or anyone, under rules that set none), leaning to the larger bags.
      const anyone = limited.length > 0 ? limited : liquidatable;
      const larger = anyone.filter((x) => x.tier !== 'bronze');
      // The late ones are taken from the largest positions among those bags: a big position costs the most.
      const sizeOf = (x: SeedHolder): number => {
        const p = profileLargest(profileOf.get(x.address)?.positions ?? [], DEMO_MARKS, isCovered);
        return p ? Math.abs(p.qty) * (DEMO_MARKS[p.symbol] ?? p.entryPx) : 0;
      };
      const largest = [...larger].sort((a, b) => sizeOf(b) - sizeOf(a)).slice(0, 3);
      const h =
        ev.heavy && largest.length > 0
          ? pick(largest)
          : outOfRescues.length > 0 && (!spentThenLiquidated || rng() < 0.6)
            ? pick(outOfRescues)
            : neverRescuable.length > 0 && rng() < 0.6
              ? pick(neverRescuable)
              : larger.length > 0 && rng() < 0.6
                ? pick(larger)
                : anyone.length > 0
                  ? pick(anyone)
                  : undefined;
      if (!h) continue;
      const profile = profileOf.get(h.address);
      const taken = profile ? profileLargest(profile.positions, DEMO_MARKS, isCovered) : undefined;
      const epoch = epochs.get(h.address);
      if (!profile || !taken || !epoch) continue;
      const cov = walletCoverage(env, h.address, ev.ts);
      if (!cov.coverage.tier) continue;
      // The late ones are the costly kind: well-funded accounts that rode a slide of 17% to 22% of the
      // price before they went. Together they cost more than the refund pool has put by, which is what
      // leaves a line to look at when no daily limit holds the pool back. The slide stops short of a loss
      // the payer could not send one wallet in a day: a refund that size holds the line for a day.
      const deepest = (0.9 * fromMicro(cfg.limits.maxDestDailyMicro)) / (Math.abs(taken.qty) * taken.entryPx);
      const cost = ev.heavy ? liquidationOf(taken, 0.9, Math.min(u(0.17, 0.22), deepest)) : liquidationOf(taken, u(0.5, 1));
      const loss = toMicro(cost.lossUsd);
      // Rescue money that reached the wallet shortly before is part of what it lost, and is not refunded again.
      const offsets = topUpOffsets(db, h.address, ev.ts, rules.budgetWindowDays, loss);
      const ownLoss = loss - offsets.reduce((s, o) => s + o.micro, 0);
      const owedUsd = refundOwedUsd(fromMicro(ownLoss), cov.remainingUsd);
      if (owedUsd <= 0) continue;
      const owed = toMicro(owedUsd);
      seq++;
      const coin = coinOf(taken.symbol);
      const queueId = db.run(
        `INSERT INTO refund_queue (seq, address, tier, coin, loss, owed, paid, status, ts)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'open', ?)`,
        seq,
        h.address,
        cov.coverage.tier.id,
        coin,
        loss,
        owed,
        ev.ts,
      ).lastId;
      const liqId = insertLiquidation({ address: h.address, ts: ev.ts, position: taken, markPx: cost.markPx, feeUsd: cost.feeUsd, loss, tier: cov.coverage.tier.id, eligible: true, reason: 'OK' });
      db.run('UPDATE liquidations SET queue_id = ? WHERE id = ?', queueId, liqId);
      for (const o of offsets) {
        db.run('INSERT INTO refund_offsets (send_id, liquidation_id, address, amount, ts) VALUES (?, ?, ?, ?, ?)', o.sendId, liqId, h.address, o.micro, ev.ts);
      }
      emitEvent(db, { ts: ev.ts, type: 'liquidation', address: h.address, amount: loss, coin, note: `queued #${seq}` });
      liquidatedOnce.add(h.address);
      queued++;
      if (outOfRescues.includes(h)) spentThenLiquidated = true;
      // The holder opens the position again a few hours later: a new position, with its rescues back.
      epochs.set(h.address, { start: Math.floor(ev.ts + u(1, 6) * HOUR), rescues: 0, lastRescue: 0 });
      // One wallet sells most of its bag right after being liquidated: its entry pauses before it is paid.
      if (queued >= 10 && !seller && h !== at100x && h !== at20x) seller = { address: h.address, at: ev.ts + MINUTE, done: false };
    }

    /* ---- liquidations that did not reach the queue, so the feed shows those too ---- */
    // One was in a market the pool does not cover.
    const outside = withUncovered ? profileOf.get(withUncovered.address) : undefined;
    const outsidePosition = outside?.positions.find((p) => !isCovered(p));
    if (withUncovered && outside && outsidePosition) {
      const ts = Math.floor(now - 2.6 * DAY);
      const cost = liquidationOf(outsidePosition, u(0.6, 1));
      const loss = toMicro(cost.lossUsd);
      const coin = coinOf(outsidePosition.symbol);
      const tier = walletCoverage(env, withUncovered.address, ts).coverage.tier?.id ?? null;
      insertLiquidation({ address: withUncovered.address, ts, position: outsidePosition, markPx: cost.markPx, feeUsd: cost.feeUsd, loss, tier, eligible: false, reason: 'UNCOVERED_MARKETS' });
      emitEvent(db, { ts, type: 'liquidation', address: withUncovered.address, amount: loss, coin, note: 'UNCOVERED_MARKETS' });
      epochs.set(withUncovered.address, { start: Math.floor(ts + u(1, 6) * HOUR), rescues: 0, lastRescue: 0 });
    }
    // The other is the suspended wallet, liquidated while its cover was off.
    const sus = suspended as { address: string; from: number } | null;
    if (sus) {
      const until = sus.from + rules.suspensionDays * DAY;
      const ts = Math.floor(Math.min(sus.from + u(0.5, 1.5) * DAY, now - HOUR));
      const profile = profileOf.get(sus.address);
      const taken = profile ? (profileLargest(profile.positions, DEMO_MARKS, isCovered) ?? profileLargest(profile.positions)) : undefined;
      if (profile && taken && ts > sus.from) {
        const tier = walletCoverage(env, sus.address, ts).coverage.tier?.id ?? null;
        const cost = liquidationOf(taken, u(0.5, 1));
        const loss = toMicro(cost.lossUsd);
        const coin = coinOf(taken.symbol);
        insertLiquidation({ address: sus.address, ts, position: taken, markPx: cost.markPx, feeUsd: cost.feeUsd, loss, tier, eligible: false, reason: 'SUSPENDED' });
        emitEvent(db, { ts, type: 'liquidation', address: sus.address, amount: loss, coin, note: 'SUSPENDED' });
        epochs.set(sus.address, { start: Math.floor(ts + u(1, 6) * HOUR), rescues: 0, lastRescue: 0 });
      }
      db.kvSetJson('demo_suspended', { address: sus.address, until });
    }

    /* ---- wallets and positions as the monitor would have left them ---- */
    const insertPosition = (owner: string, p: FakeVenuePosition, seen: number, times: number): void => {
      const spec = demoSpecOf(p.symbol);
      const px = DEMO_MARKS[p.symbol] ?? p.entryPx;
      const notional = Math.abs(p.qty) * px;
      db.run(
        `INSERT OR REPLACE INTO positions (address, symbol, qty, entry_px, mark_px, margin_mode, leverage, liq_px, notional, imr, mmr, opened_ts,
                                           first_seen_ts, seen_count, last_increase_ts, updated_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        owner,
        p.symbol,
        p.qty,
        p.entryPx,
        px,
        p.margin ?? 'cross',
        p.leverage ?? 10,
        toMicro(notional),
        spec ? imrFor(spec, notional, p.leverage ?? 10) : null,
        spec ? mmrFor(spec, notional) : null,
        p.openedAt ?? null,
        seen,
        times,
        seen,
        now,
      );
    };
    for (const h of holders) {
      const profile = profileOf.get(h.address);
      const epoch = epochs.get(h.address);
      if (!profile || !epoch) continue;
      // Liquidated too recently to have opened anything again: the account is flat for now,
      // with the little a liquidation leaves in it.
      if (epoch.start > now - 20 * MINUTE && profile.positions.some((p) => (p.margin ?? 'cross') === 'cross')) {
        profile.positions = profile.positions.filter((p) => (p.margin ?? 'cross') !== 'cross');
        profile.balance = u(4, 60);
      }
      const until = sus && sus.address === h.address ? sus.from + rules.suspensionDays * DAY : null;
      db.run(
        'INSERT OR REPLACE INTO wallets (address, has_account, suspended_until, reason_code) VALUES (?, 1, ?, ?)',
        h.address,
        until,
        until ? 'SUSPENDED' : null,
      );
      const seen = Math.floor(Math.min(epoch.start, now - 12 * MINUTE));
      for (const p of profile.positions) {
        p.openedAt = seen;
        insertPosition(h.address, p, seen, int(4, 60));
        // The look the keeper took when it first saw the position: what a liquidation of it is priced from.
        db.run(
          'INSERT INTO position_looks (address, symbol, ts, qty, entry_px, margin_mode, leverage) VALUES (?, ?, ?, ?, ?, ?, ?)',
          h.address,
          p.symbol,
          seen,
          p.qty,
          p.entryPx,
          p.margin ?? 'cross',
          p.leverage ?? 10,
        );
      }
    }
    for (const profile of others) {
      const seen = Math.floor(now - u(0.01, 20) * DAY);
      for (const p of profile.positions) {
        p.openedAt = seen;
        insertPosition(profile.address, p, seen, int(4, 60));
      }
    }
    db.kvSetJson('demo_profiles', [...profiles, ...others]);

    /* ---- trading fees waiting in the token's pool, in SOL ---- */
    const solUsd = DEMO_MARKS[symbolOf('SOL')] ?? null;
    let unclaimed = 0;
    for (let ts = start; ts < now; ts += 6 * HOUR) {
      unclaimed = rng() < 0.3 ? u(0.05, 0.4) : unclaimed + u(0.3, 1.6);
      const day = (ts - start) / DAY;
      const tokenUsd = PRICE_USD * (0.62 + 0.38 * (day / HISTORY_DAYS)) * u(0.94, 1.06);
      db.run(
        `INSERT OR REPLACE INTO fee_snapshots (ts, unclaimed_sol, sol_usd, token_usd, mcap_usd, holders) VALUES (?, ?, ?, ?, ?, ?)`,
        ts,
        Number(unclaimed.toFixed(4)),
        solUsd,
        tokenUsd,
        tokenUsd * 1_000_000_000,
        Math.round(520 + 25 * day + u(-8, 8)),
      );
    }
    const sol = Number(u(2.1, 4.4).toFixed(4));
    const fees: UnclaimedFees = { ts: now, sol, usd: solUsd !== null ? sol * solUsd : null };
    db.kvSetJson('unclaimed_fees', fees);

    db.kvSet('demo_seeded', '1');
  });
  ctx.log.info('demo world seeded');
  return true;
}

/* -------------------------------- hydration ------------------------------- */

/**
 * Points the in-memory fakes at the state in the database. The fakes are
 * rebuilt on every start; the database is what persists.
 */
export function hydrateDemo(ctx: Ctx, fakes: DemoFakes): void {
  const { db, cfg } = ctx;
  const { venue } = fakes;
  // The database outlives this process; a liquidation's key from this run must not repeat an earlier run's.
  venue.liquidationKeySalt = `${Date.now().toString(36)}-`;
  venue.setMarkets(DEMO_MARKETS);
  ctx.markets.prime(DEMO_MARKETS);
  // A rescue takes about half a minute to show in the holder's account, as it does at the real venue.
  venue.creditDelayMs = DEMO_CREDIT_DELAY_MS;
  venue.setMarks(DEMO_MARKS, false);
  for (const p of loadProfiles(ctx)) venue.open(p.address, { balance: p.balance, positions: p.positions });
  if (cfg.payoutAddress) {
    // The payout wallet's money lives on the fake chain. Open sends were debited from the pools
    // but have not left the wallet yet. The pools already account for all of it, so the treasury
    // starts reading after this one made-up arrival and does not book it as a deposit.
    const held = poolsTotal(db) + openSendsTotal(db);
    if (held > 0) db.kvSet(TREASURY_KV.cursorSig, fakes.settlement.credit(cfg.payoutAddress, held));
    else db.kvDel(TREASURY_KV.cursorSig);
    db.kvDel(TREASURY_KV.cursorSlot);
    fakes.settlement.setFeeBalance(cfg.payoutAddress, DEMO_FEE_LAMPORTS);
  }
  // The pretend token carries on from the newest slot on file. The database outlives this
  // process, and a scan that claimed an older slot than the index has would be thrown away.
  const newestSlot = Math.max(
    db.kvNum(INDEXER_KV.slot) ?? 0,
    db.get<{ slot: number | null }>('SELECT MAX(slot) AS slot FROM balance_checkpoints')?.slot ?? 0,
  );
  fakes.holders.slot = Math.max(fakes.holders.slot, newestSlot + 1);
  // Holders as the database has them; the pool stands for everything they do not hold, so a
  // scan adds up to the supply.
  const supply = parseBig(db.kvGet(KV.supply));
  let heldByPeople = 0n;
  for (const h of db.all<{ address: string; balance: string }>('SELECT address, balance FROM holders')) {
    const balance = parseBig(h.balance);
    fakes.holders.set(h.address, balance);
    heldByPeople += balance;
  }
  if (supply > heldByPeople) fakes.holders.set(DEMO_POOL_ADDRESS, supply - heldByPeople, { programOwned: true });
  const stored = db.kvJson<TokenFacts>(KV.tokenFacts);
  if (stored) {
    // The pretend token's name and fee follow the code, not the database it was first seeded into: a demo
    // database from before a rename or a new fee would otherwise show the old ones for good.
    const facts: TokenFacts = { ...stored, name: BRAND.name, symbol: BRAND.ticker, feeBps: SAMPLE_FACTS.feeBps };
    db.kvSetJson(KV.tokenFacts, facts);
    fakes.tokenFeed.factsNow = { ...facts };
    fakes.tokenFeed.avg = db.kvNum(KV.avgPrice) ?? facts.priceUsd;
  }
  venue.publishMarks();
}
