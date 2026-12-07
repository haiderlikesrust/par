import { describe, expect, it } from 'vitest';
import { VENUE_WEIGHT } from '../src/adapters/weight-limiter';
import type { SendRow, WalletRow } from '../src/db';
import { PACE_MS, READS_PER_PACE, READ_EVERY_MS, SCAN_EVERY_MS, TURNS_PER_PACE, TURN_AFTER_MS, VENUE_CACHE_MS } from '../src/jobs/monitor';
import type { Logger } from '../src/log';
import type { Lane } from '../src/ports';
import { DAY, MINUTE } from '../src/util';
import { T0, addHolder, addr, cross, flush, fund, makeWorld, openAccount, runKeeper, setMarks, type World } from './helpers';

/** Whole tokens that put a wallet in the lowest tier of the test rules (0.05% of a supply of one billion). */
const BRONZE_BAG = 600_000;
const holder = (i: number): string => addr(0x5000 + i);
const H = holder(0);

/**
 * The scripted account: long 50 SOL at $100 on a 20x setting, with $400 of
 * collateral unless said otherwise. With $400 it is far from the trigger at
 * $100, within three times the trigger's distance (warm) at about $96.03,
 * within one and a half times (urgent) at about $94.26, and at the trigger at
 * about $93.69. The venue would liquidate it near $92.56.
 */
function scripted(w: World, address: string, balance = 400, leverage = 20): void {
  openAccount(w, address, balance, [cross('SOL', 50, 100, leverage)]);
}

/** The keeper's own loops on the fake clock, for this long. */
const run = runKeeper;

interface Seen {
  method: string;
  owner: string | null;
  lane: Lane;
  /** When the read was made, in ms after the world began. */
  at: number;
}

/** Every read of the venue from now on, with the time it was made. */
function timed(w: World): () => Seen[] {
  const times: number[] = [];
  const offset = w.venue.reads.length;
  w.venue.onRead = () => void times.push(w.clock.now() - T0);
  return () => w.venue.reads.slice(offset).map((r, i) => ({ ...r, at: times[i] ?? Number.NaN }));
}

const ofAccount = (seen: Seen[], owner?: string): Seen[] => seen.filter((r) => r.method === 'account' && (owner === undefined || r.owner === owner));
const scansOf = (seen: Seen[]): Seen[] => seen.filter((r) => r.method === 'positions');
const gaps = (times: number[]): number[] => times.slice(1).map((t, i) => t - (times[i] ?? 0));
/** The weight a list of reads cost. */
const weightOf = (seen: Seen[]): number =>
  seen.reduce(
    (sum, r) => sum + (r.method === 'positions' ? VENUE_WEIGHT.scan : r.method === 'account' ? VENUE_WEIGHT.account : r.method === 'liquidations' ? VENUE_WEIGHT.liquidations : r.method === 'depositCredited' ? 0 : 1),
    0,
  );

interface Heard {
  msg: string;
  fields: Record<string, unknown> | undefined;
}

/** Swaps the world's logger for one that keeps what was warned. */
function listen(w: World): Heard[] {
  const heard: Heard[] = [];
  const log: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (msg, fields) => void heard.push({ msg, fields }),
    error: (msg, fields) => void heard.push({ msg, fields }),
    child: () => log,
  };
  w.ctx.log = log;
  return heard;
}

const wallet = (w: World, address: string): WalletRow | undefined => w.db.get<WalletRow>('SELECT * FROM wallets WHERE address = ?', address);
const sends = (w: World): SendRow[] => w.db.all<SendRow>('SELECT * FROM sends ORDER BY id');

/** A funded world with `n` holders of the lowest tier, each given an account by `open`. Their wallets are synced; nothing has been read. */
async function crowd(n: number, open: (w: World, address: string, i: number) => void): Promise<World> {
  const w = makeWorld();
  await fund(w, 20_000);
  for (let i = 0; i < n; i++) {
    addHolder(w, holder(i), BRONZE_BAG);
    open(w, holder(i), i);
  }
  w.jobs.monitor.syncWallets();
  return w;
}

describe('the scan', () => {
  it('reads every position on the terminal every five seconds, on the lane that is served first, at a cost that never changes', async () => {
    const w = makeWorld();
    const seen = timed(w);
    w.jobs.monitor.syncWallets();
    await run(w, MINUTE);

    const scans = scansOf(seen());
    expect(scans.map((r) => r.at)).toEqual(Array.from({ length: 12 }, (_, i) => 250 + i * SCAN_EVERY_MS));
    expect(scans.every((r) => r.lane === 'critical')).toBe(true);
    expect(w.jobs.monitor.lastScan()).toBe(T0 + 55_250);
    // With nobody to watch, the only other reads are the liquidations of the three covered markets, every ten seconds.
    const history = seen().filter((r) => r.method === 'liquidations');
    expect(history).toHaveLength(18);
    expect(history.every((r) => r.lane === 'ledger')).toBe(true);
    expect(seen()).toHaveLength(12 + 18);
    // 240 a minute for the scan and 36 for the liquidations.
    expect(w.venue.weightPerMin()).toBe(12 * VENUE_WEIGHT.scan + 18 * VENUE_WEIGHT.liquidations);
    expect(w.venue.weightPerMin()).toBe(276);
  });

  it('backs off while the venue cannot be read, says once that it is behind, and is back to five seconds after the first answer', async () => {
    const w = makeWorld();
    const heard = listen(w);
    const seen = timed(w);
    w.jobs.monitor.syncWallets();
    for (let i = 0; i < 3; i++) w.venue.failNext('positions', new Error('HTTP 502'));
    await run(w, 62_000, 1_000);

    // Ten seconds after one failure, fifteen after two, twenty after three; then every five again.
    expect(scansOf(seen()).map((r) => r.at)).toEqual([1_000, 11_000, 26_000, 46_000, 51_000, 56_000, 61_000]);
    const failed = heard.filter((h) => h.msg === 'the scan of positions failed');
    expect(failed.map((h) => h.fields?.['failures'])).toEqual([1, 2, 3]);
    expect(failed.every((h) => h.fields?.['error'] === 'HTTP 502')).toBe(true);
    // More than four scans' time without an answer is said, once a minute at most.
    const behind = heard.filter((h) => h.msg === 'the scan of positions is behind');
    expect(behind).toHaveLength(1);
    expect(behind[0]?.fields).toMatchObject({ lastScanAt: T0, failures: 2 });
    expect(w.jobs.monitor.lastScan()).toBe(T0 + 61_000);
  });
});

describe('how often one account is read', () => {
  it('follows its distance from the trigger: every ten minutes far away, every half minute within three times, every five seconds within one and a half', async () => {
    const w = await crowd(1, (world, address) => scripted(world, address));
    const seen = timed(w);
    const reads = (): Seen[] => ofAccount(seen(), H);

    // Far: the first read, then one every ten minutes, in the ordinary lane.
    await run(w, 25 * MINUTE, 1_000);
    expect(reads().map((r) => r.at)).toEqual([1_000, 1_000 + READ_EVERY_MS.far, 1_000 + 2 * READ_EVERY_MS.far]);
    expect(reads().every((r) => r.lane === 'state')).toBe(true);
    expect(w.jobs.monitor.bandOf(H)).toBe('far');

    // The price falls to within three times the trigger's distance. The next read, due in five minutes, comes in half a minute.
    let from = w.clock.now() - T0;
    setMarks(w, { SOL: 95.5 });
    await run(w, 5 * MINUTE + 10_000, 1_000);
    const warm = reads().filter((r) => r.at > from);
    expect(warm[0]?.at).toBe(from + 1_000 + READ_EVERY_MS.warm);
    expect(warm).toHaveLength(10);
    expect(gaps(warm.map((r) => r.at)).every((g) => g === READ_EVERY_MS.warm)).toBe(true);
    expect(warm.every((r) => r.lane === 'state')).toBe(true);
    expect(w.jobs.monitor.bandOf(H)).toBe('warm');

    // Within one and a half times: read at once, on the lane that is served first, then as often as the venue's cache allows.
    from = w.clock.now() - T0;
    setMarks(w, { SOL: 94.1 });
    await run(w, MINUTE, 1_000);
    const urgent = reads().filter((r) => r.at > from);
    expect(urgent[0]?.at).toBe(from + 1_000);
    expect(urgent).toHaveLength(12);
    expect(gaps(urgent.map((r) => r.at)).every((g) => g === READ_EVERY_MS.urgent)).toBe(true);
    expect(READ_EVERY_MS.urgent).toBe(VENUE_CACHE_MS);
    expect(urgent.every((r) => r.lane === 'critical')).toBe(true);
    expect(w.jobs.monitor.bandOf(H)).toBe('urgent');
    // Near is not at: nothing was sent.
    expect(sends(w)).toHaveLength(0);

    // The price recovers. One more read finds that out, and the account is back to a read every ten minutes.
    from = w.clock.now() - T0;
    setMarks(w, { SOL: 100 });
    await run(w, READ_EVERY_MS.far, 1_000);
    const calm = reads().filter((r) => r.at > from);
    expect(calm.map((r) => r.at - from)).toEqual([1_000]);
    expect(w.jobs.monitor.bandOf(H)).toBe('far');
    expect(w.jobs.monitor.nextReadAt(H)).toBe(T0 + from + 1_000 + READ_EVERY_MS.far);
  });

  it('between two scans the mark prices alone bring a read forward, and nothing but a read puts one off', async () => {
    const w = await crowd(1, (world, address) => scripted(world, address));
    // Scans at one second and at six; the first read of the account at one.
    await run(w, 7_000, 1_000);
    expect(w.jobs.monitor.bandOf(H)).toBe('far');
    const seen = timed(w);

    // Two seconds after a scan, three before the next: only the price says anything new.
    w.clock.advance(1_000);
    setMarks(w, { SOL: 94.1 });
    expect(w.jobs.monitor.tick()).toBe(1);
    await flush();
    expect(seen()).toEqual([{ method: 'account', owner: H, lane: 'critical', at: 8_000 }]);
    expect(w.jobs.monitor.bandOf(H)).toBe('urgent');

    // The price is back a second later. The guess now says "far", and a guess may not put a read off.
    w.clock.advance(1_000);
    setMarks(w, { SOL: 100 });
    expect(w.jobs.monitor.reestimate()).toBe(0);
    expect(w.jobs.monitor.tick()).toBe(0);
    expect(w.jobs.monitor.bandOf(H)).toBe('urgent');
    expect(w.jobs.monitor.nextReadAt(H)).toBe(T0 + 8_000 + READ_EVERY_MS.urgent);

    // The read that was due anyway finds the account far away, and only then is the next one ten minutes off.
    w.clock.advance(4_000);
    w.venue.publishMarks();
    expect(w.jobs.monitor.tick()).toBe(1);
    await flush();
    expect(w.jobs.monitor.bandOf(H)).toBe('far');
    expect(w.jobs.monitor.nextReadAt(H)).toBe(T0 + 13_000 + READ_EVERY_MS.far);
    // Nothing was ever sent on a price alone.
    expect(sends(w)).toHaveLength(0);
  });

  it('an account the venue prints no liquidation price for is read once, in the ordinary lane, and followed from that read with the marks', async () => {
    const w = await crowd(1, (world, address) => openAccount(world, address, 400));
    await run(w, 7_000, 1_000);
    expect(w.jobs.monitor.bandOf(H)).toBe('idle');
    expect(w.jobs.monitor.nextReadAt(H)).toBe(T0 + 1_000 + READ_EVERY_MS.idle);

    // It opens the scripted position, and the venue gives no liquidation price with it: the
    // scan cannot tell how close the account is.
    w.venue.givesLiqPx = false;
    w.venue.setPositions(H, [cross('SOL', 50, 100)]);
    const seen = timed(w);
    await run(w, 10_000, 1_000);
    // The scan at eleven seconds saw the position; the account was read at the next beat, and once.
    expect(ofAccount(seen())).toEqual([{ method: 'account', owner: H, lane: 'state', at: 12_000 }]);
    expect(w.jobs.monitor.bandOf(H)).toBe('far');
    expect(w.jobs.monitor.nextReadAt(H)).toBe(T0 + 12_000 + READ_EVERY_MS.far);
    expect(wallet(w, H)).toMatchObject({ cross_positions: 1, reason_code: 'UNSEASONED' });

    // From that read on, the prices are enough to see it come near the trigger.
    setMarks(w, { SOL: 94.1 });
    await run(w, 1_000, 1_000);
    expect(ofAccount(seen()).at(-1)).toEqual({ method: 'account', owner: H, lane: 'critical', at: 18_000 });
    expect(w.jobs.monitor.bandOf(H)).toBe('urgent');
  });

  it('a refund-only account, a suspended wallet and a wallet that holds no tier are never read near the trigger, however close they are', async () => {
    const REFUND_ONLY = holder(1);
    const SUSPENDED = holder(2);
    const STRANGER = holder(3);
    const w = makeWorld();
    await fund(w, 20_000);
    addHolder(w, REFUND_ONLY, BRONZE_BAG);
    addHolder(w, SUSPENDED, BRONZE_BAG);
    // A 100x setting leaves 0.4% between the margin the position requires and liquidation: no top-up has room.
    scripted(w, REFUND_ONLY, 360, 100);
    scripted(w, SUSPENDED);
    scripted(w, STRANGER);
    w.jobs.monitor.syncWallets();
    w.db.run('UPDATE wallets SET suspended_until = ? WHERE address = ?', T0 + 30 * DAY, SUSPENDED);
    w.jobs.monitor.syncWallets();
    // Every one of the three is past the 1.2% trigger at this price.
    setMarks(w, { SOL: 93.6 });
    const seen = timed(w);
    await run(w, 31 * MINUTE, 1_000);

    // The refund-only account is read as an account with nothing to rescue: every half hour, in the ordinary lane.
    expect(ofAccount(seen())).toEqual([
      { method: 'account', owner: REFUND_ONLY, lane: 'state', at: 1_000 },
      { method: 'account', owner: REFUND_ONLY, lane: 'state', at: 1_000 + READ_EVERY_MS.idle },
    ]);
    expect(w.jobs.monitor.bandOf(REFUND_ONLY)).toBe('idle');
    expect(wallet(w, REFUND_ONLY)).toMatchObject({ watched: 1, reason_code: 'NO_ROOM', cross_positions: 1 });
    expect(w.jobs.monitor.bandOf(SUSPENDED)).toBe('off');
    expect(wallet(w, SUSPENDED)).toMatchObject({ watched: 0, reason_code: 'SUSPENDED', read_at: null });
    expect(w.jobs.monitor.bandOf(STRANGER)).toBeNull();
    expect(wallet(w, STRANGER)).toBeUndefined();
    // All three are on the terminal all the same, and the scan keeps their positions.
    expect(w.db.all<{ address: string }>('SELECT address FROM positions ORDER BY address').map((r) => r.address)).toEqual([REFUND_ONLY, SUSPENDED, STRANGER].sort());
    // Looks, which price a liquidation, are kept for our own wallets only.
    expect(w.db.all<{ address: string }>('SELECT DISTINCT address FROM position_looks ORDER BY address').map((r) => r.address)).toEqual([REFUND_ONLY, SUSPENDED].sort());
    // Nothing was sent, and nothing was written about a rescue that could never be.
    expect(sends(w)).toHaveLength(0);
    expect(w.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM rescues')?.n).toBe(0);
  });

  it('a read that fails is tried again after a pause that grows, a short one for an account near the trigger', async () => {
    const w = await crowd(1, (world, address) => scripted(world, address));
    const heard = listen(w);
    const seen = timed(w);
    for (let i = 0; i < 3; i++) w.venue.failNext('account', new Error('HTTP 502'));
    await run(w, 100_000, 1_000);
    // Fifteen seconds after one failure, thirty after two, forty-five after three.
    expect(ofAccount(seen(), H).map((r) => r.at)).toEqual([1_000, 16_000, 46_000, 91_000]);
    const failed = heard.filter((h) => h.msg === 'could not read an account');
    expect(failed.map((h) => h.fields?.['retryInMs'])).toEqual([15_000, 30_000, 45_000]);
    expect(w.jobs.monitor.bandOf(H)).toBe('far');
    expect(w.jobs.monitor.inFlightCount()).toBe(0);

    // Near the trigger the pause is three seconds, then six.
    const from = w.clock.now() - T0;
    setMarks(w, { SOL: 94.1 });
    w.venue.failNext('account', new Error('HTTP 502'));
    w.venue.failNext('account', new Error('HTTP 502'));
    await run(w, 21_000, 1_000);
    expect(
      ofAccount(seen(), H)
        .filter((r) => r.at > from)
        .map((r) => r.at - from),
    ).toEqual([1_000, 4_000, 10_000, 15_000, 20_000]);
    expect(heard.filter((h) => h.msg === 'could not read an account').map((h) => h.fields?.['retryInMs'])).toEqual([15_000, 30_000, 45_000, 3_000, 6_000]);
  });

  it('a hint from the site brings the next read forward, but never to before the venue has a new answer to give', async () => {
    const STRANGER = holder(3);
    const w = await crowd(1, (world, address) => openAccount(world, address, 400));
    const seen = timed(w);
    await run(w, 3_000, 1_000);
    // Read once at one second; with nothing open, the next read is half an hour away.
    expect(ofAccount(seen(), H).map((r) => r.at)).toEqual([1_000]);
    expect(w.jobs.monitor.nextReadAt(H)).toBe(T0 + 1_000 + READ_EVERY_MS.idle);

    // The holder opens the wallet page. The venue would only repeat the answer it gave two seconds ago,
    // so the read waits until that answer's five seconds are up.
    w.db.kvSet(`hint:${H}`, w.clock.now());
    w.db.kvSet(`hint:${STRANGER}`, w.clock.now());
    await run(w, 7_000, 1_000);
    expect(ofAccount(seen(), H).map((r) => r.at)).toEqual([1_000, 1_000 + VENUE_CACHE_MS]);
    // A hint for a wallet cover does not apply to is dropped: its account is never read.
    expect(ofAccount(seen(), STRANGER)).toHaveLength(0);
    expect(w.db.all("SELECT key FROM meta_kv WHERE key LIKE 'hint:%'")).toEqual([]);

    // Long after the last answer, a hint is acted on at the next beat.
    await run(w, 90_000, 1_000);
    w.db.kvSet(`hint:${H}`, w.clock.now());
    await run(w, 1_000, 1_000);
    expect(ofAccount(seen(), H).map((r) => r.at)).toEqual([1_000, 6_000, 101_000]);
    expect(ofAccount(seen(), H).every((r) => r.lane === 'state')).toBe(true);
  });
});

describe('left to its own loops', () => {
  it('the keeper follows an account down to the trigger, tops it up once, and waits for the money to arrive before it looks calmly again', async () => {
    const w = await crowd(1, (world, address) => scripted(world, address));
    // The venue credits a deposit about half a minute after it lands on Solana.
    w.venue.creditDelayMs = 30_000;
    // Six minutes at $100: the position is seen again and again, and is older than the five minutes the rules ask for.
    await run(w, 6 * MINUTE, 1_000);
    expect(wallet(w, H)?.reason_code).toBe('OK');
    const seen = timed(w);

    setMarks(w, { SOL: 95.5 });
    await run(w, 10_000);
    expect(w.jobs.monitor.bandOf(H)).toBe('warm');
    setMarks(w, { SOL: 94.1 });
    await run(w, 10_000);
    expect(w.jobs.monitor.bandOf(H)).toBe('urgent');
    expect(sends(w)).toHaveLength(0);

    // The price reaches the trigger. The account is being read every five seconds, so the top-up is on its way within five.
    const from = w.clock.now();
    setMarks(w, { SOL: 93.6 });
    await run(w, 5_000);
    expect(sends(w)).toHaveLength(1);
    const sent = sends(w)[0];
    expect(sent).toMatchObject({ kind: 'rescue', destination: H, status: 'confirmed', credited_at: null });
    expect((sent?.ts_created ?? 0) - from).toBeLessThanOrEqual(READ_EVERY_MS.urgent);
    // Sized on that one read: what brings an account worth $80 on $4,680 of SOL back to a 3% buffer.
    expect(sent?.amount).toBe(88_480_000);

    // While the money is on its way the account is still at the trigger and still read; nothing more is sent.
    await run(w, 25_000);
    expect(sends(w)).toHaveLength(1);
    expect(w.jobs.monitor.bandOf(H)).toBe('urgent');

    // It arrives. The next read finds the account restored and goes back to a read every half minute.
    await run(w, 15_000);
    const credited = sends(w)[0];
    expect(credited?.credited_at).not.toBeNull();
    expect((credited?.credited_at ?? 0) - (credited?.ts_confirmed ?? 0)).toBeGreaterThanOrEqual(30_000);
    expect((credited?.credited_at ?? 0) - (credited?.ts_confirmed ?? 0)).toBeLessThanOrEqual(35_000);
    expect(w.jobs.monitor.bandOf(H)).toBe('warm');
    expect(wallet(w, H)?.reason_code).toBe('OK');
    expect(sends(w)).toHaveLength(1);
    expect(w.venue.balanceMicro(H)).toBe(400_000_000 + 88_480_000);

    // Every read of the account in this minute, the sender's own check before it paid included, was on the lane served first.
    const reads = ofAccount(seen(), H).filter((r) => r.at > (from - T0) - 1);
    expect(reads.every((r) => r.lane === 'critical')).toBe(true);
    // The whole episode stayed far inside the venue's limit.
    expect(w.venue.weightPerMin()).toBeLessThan(400);
  });
});

describe('when many accounts are near the trigger at once', () => {
  /** Forty holders with the scripted position, a little more collateral each: `holder(0)` is the closest to the trigger. */
  const forty = (): Promise<World> => crowd(40, (world, address, i) => scripted(world, address, 400 + i * 0.25));

  it('no more than eleven reads start in any five seconds, the closest accounts get theirs every five, and the others take turns', async () => {
    const w = await forty();
    await run(w, MINUTE);
    const heard = listen(w);
    const seen = timed(w);
    const from = w.clock.now() - T0;
    let peak = 0;
    // Every one of the forty is now within one and a half times the trigger's distance, and none is at it.
    setMarks(w, { SOL: 94 });
    await run(w, 3 * MINUTE, 250, () => {
      peak = Math.max(peak, w.venue.weightPerMin());
    });
    expect(w.jobs.monitor.bandCounts()).toMatchObject({ urgent: 40 });
    expect(sends(w)).toHaveLength(0);

    const reads = ofAccount(seen());
    expect(reads.every((r) => r.lane === 'critical')).toBe(true);
    // The pace: at most eleven in any five seconds, which is 660 of weight a minute.
    for (const r of reads) expect(reads.filter((x) => x.at >= r.at && x.at < r.at + PACE_MS).length).toBeLessThanOrEqual(READS_PER_PACE);
    // The scan was never late, and the venue's limit was never near: 240 for the scan, 660 for accounts, 36 for liquidations.
    expect(gaps(scansOf(seen()).map((r) => r.at)).every((g) => g === SCAN_EVERY_MS)).toBe(true);
    expect(scansOf(seen())).toHaveLength(36);
    expect(peak).toBeLessThanOrEqual(240 + READS_PER_PACE * 12 * VENUE_WEIGHT.account + 36);
    expect(peak).toBeLessThanOrEqual(950);

    const timesOf = (i: number): number[] => reads.filter((r) => r.owner === holder(i)).map((r) => r.at - from);
    // The eight closest are read every five seconds, from the first second on. (Once, when the
    // others' turns begin, three of them start a beat of the heart later.)
    for (let i = 0; i < 8; i++) {
      expect(timesOf(i)[0], `holder ${i}`).toBeLessThanOrEqual(1_000);
      expect(Math.min(...gaps(timesOf(i))), `holder ${i}`).toBe(READ_EVERY_MS.urgent);
      expect(Math.max(...gaps(timesOf(i))), `holder ${i}`).toBeLessThanOrEqual(READ_EVERY_MS.urgent + 250);
      expect(timesOf(i).length, `holder ${i}`).toBe(36);
    }
    // Nobody is left on an estimate alone: three reads in every five seconds go to the accounts
    // that have waited longest, which gives every other account one about once a minute.
    for (let i = 8; i < 40; i++) {
      const times = [0, ...timesOf(i), 3 * MINUTE];
      expect(timesOf(i).length, `holder ${i}`).toBeGreaterThanOrEqual(3);
      expect(Math.max(...gaps(times)), `holder ${i}`).toBeLessThanOrEqual(65_000);
    }
    // The first of them had its first read once it had waited fifteen seconds.
    expect(timesOf(11)[0]).toBe(TURN_AFTER_MS + 250);
    // In every five seconds from then on: eight reads for the closest and three for the others.
    const later = reads.filter((r) => r.at - from > 20_000);
    const closest = new Set(Array.from({ length: 8 }, (_, i) => holder(i)));
    expect(later.filter((r) => r.owner !== null && closest.has(r.owner)).length).toBe(8 * 32);
    expect(later.filter((r) => r.owner === null || !closest.has(r.owner)).length).toBe(TURNS_PER_PACE * 32);
    // And the keeper says that there are more than it can read at the full rate.
    const behind = heard.filter((h) => h.msg === 'reads of accounts near the trigger are behind');
    expect(behind.length).toBeGreaterThanOrEqual(1);
    expect(behind.length).toBeLessThanOrEqual(3);
    expect(Number(behind[0]?.fields?.['waiting'])).toBeGreaterThan(8);
  });

  it('an account whose own top-up is still on its way waits behind the ones a read can still help', async () => {
    // Twelve holders, a dollar of collateral apart: one more than can be read in five seconds.
    const w = await crowd(12, (world, address, i) => scripted(world, address, 400 + i));
    // The top-up will land on Solana and the venue will take its time over it.
    w.venue.holdCredits = true;
    await run(w, 6 * MINUTE, 1_000);
    const seen = timed(w);
    const from = w.clock.now() - T0;
    // The closest is at the trigger at this price; the other eleven are near it.
    setMarks(w, { SOL: 93.68 });
    await run(w, 30_000);

    expect(sends(w)).toHaveLength(1);
    expect(sends(w)[0]).toMatchObject({ kind: 'rescue', destination: holder(0), status: 'confirmed', credited_at: null });
    const timesOf = (i: number): number[] =>
      ofAccount(seen(), holder(i))
        .filter((r) => r.at > from)
        .map((r) => r.at - from);
    // It was read first, as the closest; the sender looked once more before paying; and that is all while the money is on its way.
    expect(timesOf(0)).toEqual([1_000, 1_000]);
    // The eleven a read can still help had every one of the reads there were: eleven in every five
    // seconds, of which the first five seconds' eleventh was the closest account's own.
    for (let i = 1; i < 12; i++) {
      expect(timesOf(i).length, `holder ${i}`).toBe(i < 11 ? 6 : 5);
      expect(gaps(timesOf(i)).every((g) => g === READ_EVERY_MS.urgent), `holder ${i}`).toBe(true);
    }
    expect(timesOf(11)[0]).toBe(1_000 + READ_EVERY_MS.urgent);

    // The venue credits it. It is the closest again by every guess, is read at once, and is found restored.
    w.venue.releaseCredits();
    await run(w, 6_000);
    expect(sends(w)[0]?.credited_at).not.toBeNull();
    expect(timesOf(0).length).toBe(3);
    expect(w.jobs.monitor.bandOf(holder(0))).toBe('warm');
    expect(sends(w)).toHaveLength(1);
  });

  it('after the venue has answered 429 the halved budget goes to the scan and to accounts near the trigger; ordinary reads wait', async () => {
    // Six holders near the trigger at $94 and six with nothing open, whose reads are ordinary.
    const w = await crowd(12, (world, address, i) => (i < 6 ? scripted(world, address, 400 + i) : openAccount(world, address, 400)));
    await run(w, 2 * MINUTE, 1_000);
    const seen = timed(w);
    w.venue.limiter.penalize();
    setMarks(w, { SOL: 94 });
    for (let i = 6; i < 12; i++) w.db.kvSet(`hint:${holder(i)}`, w.clock.now());
    let peak = 0;
    await run(w, 59_000, 1_000, () => {
      peak = Math.max(peak, weightOf(seen().filter((r) => r.lane === 'critical' || r.lane === 'state')));
    });
    expect(w.venue.limiter.penalized()).toBe(true);

    // The scan went on every five seconds.
    expect(scansOf(seen())).toHaveLength(12);
    // Half of 950 is 475 for the scan and every account: never passed.
    expect(peak).toBeLessThanOrEqual(475);
    const reads = ofAccount(seen());
    const near = reads.filter((r) => r.lane === 'critical');
    expect(near.length).toBeGreaterThan(30);
    expect(near.every((r) => holderIndex(r.owner) < 6)).toBe(true);
    // The ordinary lane's share of the halved budget is 285, and the scan alone takes 240 of it: the
    // hinted wallets get four reads between them in the whole minute.
    const ordinary = reads.filter((r) => r.lane === 'state');
    expect(ordinary.length).toBeLessThanOrEqual(4);
    expect(ordinary.every((r) => holderIndex(r.owner) >= 6)).toBe(true);
  });
});

function holderIndex(owner: string | null): number {
  for (let i = 0; i < 600; i++) if (holder(i) === owner) return i;
  return -1;
}

describe('what a quiet minute costs of the 1200 the venue allows', () => {
  /**
   * Runs two full ten-minute rounds and measures the second: by then every
   * account has had its first read and is on its regular schedule.
   */
  async function measure(w: World): Promise<{ seen: Seen[]; peak: number; perMinute: number }> {
    await run(w, 10 * MINUTE, 1_000);
    const seen = timed(w);
    let peak = 0;
    await run(w, 10 * MINUTE, 1_000, () => {
      peak = Math.max(peak, w.venue.weightPerMin());
    });
    return { seen: seen(), peak, perMinute: weightOf(seen()) / 10 };
  }

  it('with 50 covered holders, each with a position far from the trigger: about 300', async () => {
    const w = await crowd(50, (world, address) => scripted(world, address));
    const { seen, peak, perMinute } = await measure(w);

    expect(scansOf(seen)).toHaveLength(120);
    // Each account once in ten minutes, in the ordinary lane.
    const reads = ofAccount(seen);
    expect(reads).toHaveLength(50);
    expect(new Set(reads.map((r) => r.owner)).size).toBe(50);
    expect(reads.every((r) => r.lane === 'state')).toBe(true);
    expect(seen.filter((r) => r.method === 'liquidations')).toHaveLength(180);
    // 240 for the scan, 25 for the accounts, 36 for the liquidations (and one read of the market rules in ten minutes).
    expect(perMinute).toBeCloseTo(301, 0);
    // The accounts' reads fall in the same fifty seconds of every ten minutes, so the busiest minute is higher.
    expect(peak).toBeLessThanOrEqual(240 + 50 * 5 + 36 + 1);
    expect(w.jobs.monitor.bandCounts()).toMatchObject({ far: 50, warm: 0, urgent: 0 });
  });

  it('with 500 covered holders, each with a position far from the trigger: about 530, and under 580 in the busiest minute', async () => {
    const w = await crowd(500, (world, address) => scripted(world, address));
    const { seen, peak, perMinute } = await measure(w);

    // The scan stayed on time behind five hundred accounts.
    expect(gaps(scansOf(seen).map((r) => r.at)).every((g) => g === SCAN_EVERY_MS)).toBe(true);
    expect(scansOf(seen)).toHaveLength(120);
    const reads = ofAccount(seen);
    expect(reads).toHaveLength(500);
    expect(new Set(reads.map((r) => r.owner)).size).toBe(500);
    expect(reads.every((r) => r.lane === 'state')).toBe(true);
    // 240 for the scan, 250 for the accounts, 36 for the liquidations.
    expect(perMinute).toBeCloseTo(526, 0);
    // One read a second at most: 300 a minute for accounts in the busiest minute.
    expect(peak).toBeLessThanOrEqual(240 + 300 + 36 + 1);
    expect(w.jobs.monitor.bandCounts()).toMatchObject({ far: 500, warm: 0, urgent: 0 });
  }, 120_000);

  it('with 500 covered holders who have nothing open: about 360', async () => {
    const w = await crowd(500, (world, address) => openAccount(world, address, 400));
    // Thirty minutes is one round of reads here; the first is spread over the first five hundred seconds.
    await run(w, 30 * MINUTE, 5_000);
    const seen = timed(w);
    await run(w, 30 * MINUTE, 5_000);
    const reads = ofAccount(seen());
    expect(reads).toHaveLength(500);
    expect(new Set(reads.map((r) => r.owner)).size).toBe(500);
    expect(scansOf(seen())).toHaveLength(360);
    expect(reads.every((r) => r.lane === 'state')).toBe(true);
    // 240 for the scan, 83 for the accounts (each once in half an hour), 36 for the liquidations.
    expect(weightOf(seen()) / 30).toBeCloseTo(240 + (500 * VENUE_WEIGHT.account) / 30 + 36, 0);
    expect(w.jobs.monitor.bandCounts()).toMatchObject({ idle: 500 });
  }, 120_000);
});
