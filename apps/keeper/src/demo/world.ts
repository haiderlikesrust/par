import {
  dailyRemainingMicro,
  fromMicro,
  planRefunds,
  refundOwedUsd,
  sizeRescue,
  splitDeposit,
  tierThreshold,
  toMicro,
  type CrossSnapshot,
  type ProtectionConfig,
  type QueueItem,
  type TierId,
} from '@parry/shared';
import type { FakeChain } from '../adapters/fake/chain';
import type { FakeExchange, FakePosition } from '../adapters/fake/exchange';
import type { FakeSigner } from '../adapters/fake/signer';
import { SAMPLE_CARD, type FakeTokenFeed } from '../adapters/fake/tokenfeed';
import type { Ctx } from '../core/context';
import { KV, walletCoverage } from '../core/coverage';
import { emitEvent, ledgerAdd, openSendsTotal, poolBalance, poolSpentSince, poolsTotal, type QueueRow } from '../db';
import type { HlAbstraction, TokenCard } from '../ports';
import { DAY, HOUR, MINUTE, parseBig, prng, startOfUtcDay } from '../util';

/**
 * The demo world: a believable, internally consistent Parry with no network
 * and no keys. History is not written by hand: it is produced by replaying
 * thirty days of deposits, rescues and liquidations through the same shared
 * sizing and queue math the real keeper uses, under whatever rules are
 * configured, so every invariant holds.
 */

export interface DemoFakes {
  exchange: FakeExchange;
  chain: FakeChain;
  tokenFeed: FakeTokenFeed;
  signer: FakeSigner;
}

/** Reference prices for the demo's markets. Sample values, not live data. */
export const DEMO_MIDS: Record<string, number> = {
  BTC: 59_600,
  ETH: 2_148,
  SOL: 96.4,
  HYPE: 67.9,
  XRP: 1.42,
  BNB: 512.5,
  DOGE: 0.1184,
  SUI: 1.94,
  AVAX: 17.82,
  LINK: 11.63,
};

export const DEMO_MAX_LEVERAGE: Record<string, number> = {
  BTC: 40,
  ETH: 25,
  SOL: 20,
  HYPE: 10,
  XRP: 20,
  BNB: 10,
  DOGE: 10,
  SUI: 10,
  AVAX: 10,
  LINK: 10,
};

const ONE = 10n ** 18n;
const SUPPLY = 1_000_000_000n * ONE;
const PRICE_USD = 0.0058;
const HISTORY_DAYS = 30;
const SEED = 0x9a77e;
/** Cross notional a holder trades, by the size of their bag. */
const NOTIONAL_USD: Record<TierId, [number, number]> = {
  bronze: [1_200, 6_000],
  silver: [5_000, 18_000],
  gold: [15_000, 35_000],
};

export interface DemoProfile {
  address: string;
  mode: HlAbstraction;
  cash: number;
  positions: FakePosition[];
}

const coinsOf = (rules: ProtectionConfig): string[] => {
  const known = rules.coveredCoins.filter((c) => DEMO_MIDS[c] !== undefined);
  return known.length > 0 ? known : Object.keys(DEMO_MIDS);
};

/** Cross maintenance margin and notional of a profile at the reference prices. */
export function profileCross(p: DemoProfile, mids: Record<string, number> = DEMO_MIDS): { mm: number; ntl: number; pnl: number } {
  let mm = 0;
  let ntl = 0;
  let pnl = 0;
  for (const pos of p.positions) {
    if (pos.type !== 'cross') continue;
    const px = mids[pos.coin] ?? pos.entryPx;
    const n = Math.abs(pos.szi) * px;
    ntl += n;
    mm += n / (2 * pos.maxLeverage);
    pnl += pos.szi * (px - pos.entryPx);
  }
  return { mm, ntl, pnl };
}

/** Largest cross position of a profile by notional. */
export function profileLargest(p: DemoProfile, mids: Record<string, number> = DEMO_MIDS): FakePosition | undefined {
  return p.positions
    .filter((x) => x.type === 'cross')
    .sort((a, b) => Math.abs(b.szi) * (mids[b.coin] ?? 0) - Math.abs(a.szi) * (mids[a.coin] ?? 0))[0];
}

/** Account value that puts a cross account past the rescue trigger but short of liquidation. */
export function brinkEquity(mm: number, ntl: number, rules: ProtectionConfig, u: number): number {
  const trigger = Math.max(mm / rules.triggerRatio, mm + (rules.triggerBufferPct / 100) * ntl);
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
  const { db, cfg, rules, clock } = ctx;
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
  const blockOf = (ts: number): number => 13_000_000 + Math.max(0, Math.floor((ts - (now - 90 * DAY)) / 1000));
  const coins = coinsOf(rules);
  const [bronze, silver, gold] = [rules.tiers[0], rules.tiers[1] ?? rules.tiers[0], rules.tiers[2] ?? rules.tiers[rules.tiers.length - 1]];
  if (!bronze || !silver || !gold) throw new Error('demo needs at least one tier');
  const minTokens = (tier: typeof bronze): number => Number(tierThreshold(tier, SUPPLY) / ONE);

  db.tx(() => {
    /* ---- token ---- */
    const card: TokenCard = { ...SAMPLE_CARD, priceUsd: PRICE_USD, marketCapUsd: PRICE_USD * 1_000_000_000, supply: SUPPLY.toString() };
    db.kvSet(KV.supply, SUPPLY.toString());
    db.kvSet(KV.avgPrice, PRICE_USD);
    db.kvSetJson(KV.tokenCard, { ...card, fetchedAt: now });
    db.kvSetJson(KV.excludeDynamic, []);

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
        holders.push({ address: `0x${hex(40)}`, tier, tokens: Math.round(u(lo, hi)), bought });
      }
    }
    const checkpoint = (address: string, at: number, tokens: number, logIndex = 0): void => {
      const ts = Math.floor(at);
      db.run(
        'INSERT OR REPLACE INTO balance_checkpoints (address, block, log_index, ts, balance) VALUES (?, ?, ?, ?, ?)',
        address,
        blockOf(ts),
        logIndex,
        ts,
        (BigInt(Math.round(tokens)) * ONE).toString(),
      );
    };
    const setHolder = (address: string, ts: number, tokens: number): void => {
      db.run(
        'INSERT OR REPLACE INTO holders (address, balance, updated_block) VALUES (?, ?, ?)',
        address,
        (BigInt(Math.round(tokens)) * ONE).toString(),
        blockOf(ts),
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

    /* ---- Hyperliquid accounts ---- */
    const profiles: DemoProfile[] = [];
    const epochs = new Map<string, Epoch>();
    const unsupported = holders.find((h) => h.tier === 'silver');
    for (const h of holders) {
      const roll = rng();
      let mode: HlAbstraction = roll < 0.42 ? 'unifiedAccount' : roll < 0.75 ? 'default' : 'disabled';
      if (h === unsupported) mode = 'portfolioMargin';
      const positions: FakePosition[] = [];
      const style = rng();
      const [lo, hi] = NOTIONAL_USD[h.tier];
      const base = u(lo, hi);
      if (style < 0.8 || h === unsupported) {
        const n = style < 0.46 ? 1 : style < 0.7 ? 2 : 3;
        const used = new Set<string>();
        for (let i = 0; i < n; i++) {
          const coin = pick(coins.filter((c) => !used.has(c)));
          used.add(coin);
          const px = DEMO_MIDS[coin] ?? 1;
          const maxLeverage = DEMO_MAX_LEVERAGE[coin] ?? 10;
          const ntl = base * (i === 0 ? 1 : u(0.15, 0.5));
          const long = rng() < 0.62;
          positions.push({
            coin,
            szi: Number(((long ? 1 : -1) * (ntl / px)).toPrecision(5)),
            entryPx: px * (1 + (long ? -1 : 1) * u(-0.012, 0.03)),
            type: 'cross',
            leverage: Math.min(maxLeverage, pick([3, 5, 10, 20])),
            maxLeverage,
          });
        }
        if (rng() < 0.18) {
          const coin = pick(coins.filter((c) => !used.has(c)));
          const px = DEMO_MIDS[coin] ?? 1;
          const ntl = base * u(0.2, 0.6);
          positions.push({ coin, szi: Number((ntl / px).toPrecision(5)), entryPx: px * u(0.985, 1.01), type: 'isolated', leverage: 5, maxLeverage: DEMO_MAX_LEVERAGE[coin] ?? 10, isolatedMargin: ntl / 5 });
        }
      } else if (style < 0.88) {
        const coin = pick(coins);
        const px = DEMO_MIDS[coin] ?? 1;
        const ntl = base * u(0.4, 1);
        positions.push({ coin, szi: Number((ntl / px).toPrecision(5)), entryPx: px * u(0.98, 1.01), type: 'isolated', leverage: 5, maxLeverage: DEMO_MAX_LEVERAGE[coin] ?? 10, isolatedMargin: ntl / 5 });
      }
      const profile: DemoProfile = { address: h.address, mode, cash: 0, positions };
      const { mm, ntl, pnl } = profileCross(profile);
      // Comfortably clear of the trigger: a 3% to 9% price buffer.
      profile.cash = ntl > 0 ? mm + u(0.03, 0.09) * ntl - pnl : u(20, 900);
      profiles.push(profile);
      // The position was opened soon after the bag was bought.
      epochs.set(h.address, { start: Math.floor(h.bought + u(0.3, 1) * HOUR), rescues: 0, lastRescue: 0 });
    }
    const profileOf = new Map(profiles.map((p) => [p.address, p]));
    const supported = (address: string): boolean => profileOf.get(address)?.mode !== 'portfolioMargin';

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
    // days that the refund pool's daily allowance cannot clear, so there is a line to look at.
    for (let i = 0; i < 9; i++) events.push({ ts: Math.floor(now - u(3, 26) * DAY), kind: 'liquidation' });
    for (let i = 0; i < 5; i++) events.push({ ts: Math.floor(now - u(0.15, 2.5) * DAY), kind: 'liquidation', heavy: true });
    events.sort((a, b) => a.ts - b.ts);

    const nonces = new Set<number>();
    const nonceFor = (ts: number): number => {
      let n = ts;
      while (nonces.has(n)) n++;
      nonces.add(n);
      return n;
    };
    const insertSend = (kind: 'rescue' | 'refund', refId: number, destination: string, amount: number, ts: number): number => {
      const id = db.run(
        `INSERT INTO sends (kind, ref_id, destination, amount, nonce, status, ts_created, ts_confirmed, hl_hash)
         VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)`,
        kind,
        refId,
        destination,
        amount,
        nonceFor(ts),
        ts,
        ts + int(300, 1400),
        `0x${hex(64)}`,
      ).lastId;
      ledgerAdd(db, { ts, bucket: kind === 'rescue' ? 'protection' : 'refund', delta: -amount, reason: kind, ref: String(id) });
      return id;
    };

    const env = { db, cfg };
    let rescuesDone = 0;
    let queued = 0;
    let seq = 0;
    let seller: { address: string; at: number; done: boolean } | null = null;
    let suspended: { address: string; from: number } | null = null;
    const liquidatedOnce = new Set<string>();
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
        for (let attempt = 0; attempt < 8; attempt++) {
          const again = holders.filter((h) => (epochs.get(h.address)?.rescues ?? 0) > 0);
          const h = repeat && attempt < 4 && again.length > 0 ? pick(again) : pick(holders);
          const profile = profileOf.get(h.address);
          const epoch = epochs.get(h.address);
          if (!profile || !epoch || !supported(h.address) || isSuspended(h.address, ev.ts)) continue;
          // The position has to exist, be seasoned, and not have been rescued a moment ago.
          if (ev.ts < epoch.start + 10 * MINUTE || ev.ts - epoch.lastRescue < 6 * HOUR) continue;
          const { mm, ntl } = profileCross(profile);
          if (ntl <= 0) continue;
          const cov = walletCoverage(env, h.address, ev.ts);
          if (!cov.coverage.tier) continue;
          const snapshot: CrossSnapshot = { accountValue: brinkEquity(mm, ntl, rules, rng()), maintenanceMargin: mm, notional: ntl };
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
          const coin = profileLargest(profile)?.coin ?? null;
          const granted = toMicro(decision.grantedUsd);
          const rescueId = db.run(
            `INSERT INTO rescues (address, ts, tier, coin, av, mm, ntl, ratio, buffer, wanted, granted, cap_reason, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent')`,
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
          ).lastId;
          const sendId = insertSend('rescue', rescueId, h.address, granted, ev.ts);
          db.run('UPDATE rescues SET send_id = ? WHERE id = ?', sendId, rescueId);
          emitEvent(db, { ts: ev.ts + 900, type: 'rescue', address: h.address, amount: granted, coin });
          epoch.rescues++;
          epoch.lastRescue = ev.ts;
          rescuesDone++;
          // One rescued wallet pulls collateral out a few hours later and is suspended for it.
          if (!suspended && ev.ts > now - 12 * DAY && ev.ts < now - 2 * DAY && h.tier !== 'gold') {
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
        if (!profile || !epoch || liquidatedOnce.has(h.address) || !supported(h.address) || isSuspended(h.address, ev.ts)) return false;
        if (ev.ts < epoch.start + HOUR || ev.ts - epoch.lastRescue < 2 * HOUR) return false;
        return profileCross(profile).ntl > 0 && walletCoverage(env, h.address, ev.ts).coverage.tier !== null;
      });
      // A position that has used up its tier's rescues is the one that gets liquidated next.
      const spentOut = liquidatable.filter((h) => allowanceLeft(h.address, walletCoverage(env, h.address, ev.ts).coverage.rescuesPerPosition) <= 0);
      const limited = liquidatable.filter((h) => walletCoverage(env, h.address, ev.ts).coverage.rescuesPerPosition !== null);
      // Otherwise any tier with a limit (or anyone, under rules that set none), leaning to the larger bags.
      const anyone = limited.length > 0 ? limited : liquidatable;
      const larger = anyone.filter((x) => x.tier !== 'bronze');
      const h =
        ev.heavy && larger.length > 0
          ? pick(larger)
          : spentOut.length > 0 && rng() < 0.6
            ? pick(spentOut)
            : larger.length > 0 && rng() < 0.6
              ? pick(larger)
              : anyone.length > 0
                ? pick(anyone)
                : undefined;
      if (!h) continue;
      const profile = profileOf.get(h.address);
      const position = profile ? profileLargest(profile) : undefined;
      const epoch = epochs.get(h.address);
      if (!profile || !position || !epoch) continue;
      const cov = walletCoverage(env, h.address, ev.ts);
      if (!cov.coverage.tier) continue;
      const ntl = Math.abs(position.szi) * (DEMO_MIDS[position.coin] ?? 0);
      // A liquidated position has lost roughly the margin that was behind it.
      const lossUsd = cents(ntl * (ev.heavy ? u(0.1, 0.15) : u(0.05, 0.12)));
      const owedUsd = refundOwedUsd(lossUsd, cov.remainingUsd);
      if (owedUsd <= 0) continue;
      const loss = toMicro(lossUsd);
      const owed = toMicro(owedUsd);
      seq++;
      const queueId = db.run(
        `INSERT INTO refund_queue (seq, address, tier, coin, loss, owed, paid, status, ts)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'open', ?)`,
        seq,
        h.address,
        cov.coverage.tier.id,
        position.coin,
        loss,
        owed,
        ev.ts,
      ).lastId;
      db.run(
        `INSERT INTO liquidations (address, hl_hash, ts, lev_type, coin, loss, tier_at_event, eligible, reason_code, queue_id)
         VALUES (?, ?, ?, 'cross', ?, ?, ?, 1, 'OK', ?)`,
        h.address,
        `0x${hex(64)}`,
        ev.ts,
        position.coin,
        loss,
        cov.coverage.tier.id,
        queueId,
      );
      emitEvent(db, { ts: ev.ts, type: 'liquidation', address: h.address, amount: loss, coin: position.coin, note: `queued #${seq}` });
      liquidatedOnce.add(h.address);
      queued++;
      // The holder opens the position again a few hours later: a new position, with its rescues back.
      epochs.set(h.address, { start: Math.floor(ev.ts + u(1, 6) * HOUR), rescues: 0, lastRescue: 0 });
      // One wallet sells most of its bag right after being liquidated: its entry pauses before it is paid.
      if (queued === 10 && !seller) seller = { address: h.address, at: ev.ts + MINUTE, done: false };
    }

    /* ---- liquidations that did not reach the queue, so the feed shows those too ---- */
    // One is on an account mode the keeper cannot read.
    if (unsupported) {
      const ts = Math.floor(now - 2.6 * DAY);
      const coin = profileOf.get(unsupported.address)?.positions[0]?.coin ?? pick(coins);
      const loss = toMicro(cents(u(120, 700)));
      db.run(
        `INSERT INTO liquidations (address, hl_hash, ts, lev_type, coin, loss, tier_at_event, eligible, reason_code)
         VALUES (?, ?, ?, 'cross', ?, ?, NULL, 0, 'UNSUPPORTED_ACCOUNT_MODE')`,
        unsupported.address,
        `0x${hex(64)}`,
        ts,
        coin,
        loss,
      );
      emitEvent(db, { ts, type: 'liquidation', address: unsupported.address, amount: loss, coin, note: 'UNSUPPORTED_ACCOUNT_MODE' });
    }
    // The other is the suspended wallet, liquidated while its cover was off.
    const sus = suspended as { address: string; from: number } | null;
    if (sus) {
      const until = sus.from + rules.suspensionDays * DAY;
      db.run(
        "INSERT OR IGNORE INTO wallets (address, class, next_poll_at) VALUES (?, 'C0', 0)",
        sus.address,
      );
      const ts = Math.floor(Math.min(sus.from + u(0.5, 1.5) * DAY, now - HOUR));
      const profile = profileOf.get(sus.address);
      const position = profile ? profileLargest(profile) : undefined;
      if (profile && position && ts > sus.from) {
        const tier = walletCoverage(env, sus.address, ts).coverage.tier?.id ?? null;
        const loss = toMicro(cents(Math.abs(position.szi) * (DEMO_MIDS[position.coin] ?? 0) * u(0.04, 0.1)));
        db.run(
          `INSERT INTO liquidations (address, hl_hash, ts, lev_type, coin, loss, tier_at_event, eligible, reason_code)
           VALUES (?, ?, ?, 'cross', ?, ?, ?, 0, 'SUSPENDED')`,
          sus.address,
          `0x${hex(64)}`,
          ts,
          position.coin,
          loss,
          tier,
        );
        emitEvent(db, { ts, type: 'liquidation', address: sus.address, amount: loss, coin: position.coin, note: 'SUSPENDED' });
        epochs.set(sus.address, { start: Math.floor(ts + u(1, 6) * HOUR), rescues: 0, lastRescue: 0 });
      }
      db.kvSetJson('demo_suspended', { address: sus.address, until });
    }

    /* ---- wallets and positions as the monitor would have left them ---- */
    for (const h of holders) {
      const profile = profileOf.get(h.address);
      const epoch = epochs.get(h.address);
      if (!profile || !epoch) continue;
      // Liquidated too recently to have opened anything again: the account is flat for now.
      if (epoch.start > now - 20 * MINUTE) profile.positions = profile.positions.filter((p) => p.type !== 'cross');
      const stored = profile.mode === 'unifiedAccount' ? 'unified' : profile.mode === 'portfolioMargin' ? 'portfolioMargin' : 'standard';
      const until = sus && sus.address === h.address ? sus.from + rules.suspensionDays * DAY : null;
      db.run(
        `INSERT OR REPLACE INTO wallets (address, hl_exists, account_mode, mode_checked_at, class, next_poll_at, ledger_cursor_ms,
                                         suspended_until, reason_code)
         VALUES (?, 1, ?, ?, 'C0', 0, ?, ?, ?)`,
        h.address,
        stored,
        now,
        now,
        until,
        until ? 'SUSPENDED' : null,
      );
      for (const p of profile.positions) {
        const seen = Math.floor(Math.min(epoch.start, now - 12 * MINUTE));
        const px = DEMO_MIDS[p.coin] ?? 1;
        db.run(
          `INSERT OR REPLACE INTO positions (address, coin, szi, entry_px, lev_type, leverage, liq_px, position_value,
                                             first_seen_ts, seen_count, last_increase_ts, updated_ts)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
          h.address,
          p.coin,
          p.szi,
          p.entryPx,
          p.type,
          p.leverage,
          toMicro(Math.abs(p.szi) * px),
          seen,
          int(4, 60),
          seen,
          now,
        );
      }
    }
    db.kvSetJson('demo_profiles', profiles);

    /* ---- unclaimed creator fees ---- */
    let claimable = 0;
    for (let ts = start; ts < now; ts += 6 * HOUR) {
      claimable = rng() < 0.3 ? u(0.05, 0.4) : claimable + u(0.3, 1.6);
      const day = (ts - start) / DAY;
      const tokenUsd = PRICE_USD * (0.62 + 0.38 * (day / HISTORY_DAYS)) * u(0.94, 1.06);
      db.run(
        `INSERT OR REPLACE INTO fee_snapshots (ts, claimable_wei, hype_usd, token_usd, mcap_usd, holders) VALUES (?, ?, ?, ?, ?, ?)`,
        ts,
        (BigInt(Math.round(claimable * 1e6)) * 10n ** 12n).toString(),
        DEMO_MIDS['HYPE'] ?? null,
        tokenUsd,
        tokenUsd * 1_000_000_000,
        Math.round(520 + 25 * day + u(-8, 8)),
      );
    }
    const hype = Number(u(2.1, 4.4).toFixed(4));
    const hypeUsd = DEMO_MIDS['HYPE'] ?? 0;
    db.kvSetJson('unclaimed_fees', { ts: now, wei: (BigInt(Math.round(hype * 1e6)) * 10n ** 12n).toString(), hype, usd: hype * hypeUsd });

    db.kvSet('treasury_cursor_ms', now);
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
  // The database outlives this process; hashes from this run must not repeat an earlier run's.
  fakes.exchange.uniqueHashes(Date.now());
  fakes.exchange.setMids(DEMO_MIDS, false);
  for (const p of loadProfiles(ctx)) {
    fakes.exchange.setAccount(p.address, { mode: p.mode, cash: p.cash, positions: p.positions });
  }
  if (cfg.payoutAddress) {
    // Open sends were debited from the pools but have not left the wallet yet.
    fakes.exchange.setAccount(cfg.payoutAddress, { mode: 'default', cash: fromMicro(poolsTotal(db) + openSendsTotal(db)), positions: [] });
  }
  for (const h of db.all<{ address: string; balance: string }>('SELECT address, balance FROM holders')) {
    fakes.chain.setBalance(h.address, parseBig(h.balance));
  }
  fakes.chain.supply = parseBig(db.kvGet(KV.supply));
  const fees = db.kvJson<{ wei: string }>('unclaimed_fees');
  fakes.chain.claimable = fees ? parseBig(fees.wei) : 0n;
  const card = db.kvJson<TokenCard>(KV.tokenCard);
  if (card) {
    fakes.tokenFeed.cardNow = { ...card };
    fakes.tokenFeed.avg = db.kvNum(KV.avgPrice) ?? card.priceUsd;
  }
  fakes.exchange.publishMids();
}
