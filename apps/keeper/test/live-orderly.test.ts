import { describe, expect, it } from 'vitest';
import { FakeClock } from '../src/adapters/fake/clock';
import { BrokerUnknownError, DEPOSIT_EVENT_TOPIC, ORDERLY, OrderlyVenue, PUBLIC_STREAM_ID, VenueError, parseMarkPrices, type OrderlyNetwork } from '../src/adapters/live/orderly';
import { RateLimitedError, VENUE_WEIGHT, WeightLimiter } from '../src/adapters/weight-limiter';
import { orderlyAccountId } from '../src/core/accountid';
import { silentLogger } from '../src/log';
import { clone, fixture, http, recordingLogger, type HttpAsked, type Reply } from './helpers-live';

/**
 * The Orderly adapter against answers Orderly really gave (test/fixtures).
 * No test here reaches a network: the adapter is handed a transport that
 * answers from the recordings.
 */

type Row = Record<string, unknown>;
interface Envelope {
  success: boolean;
  data: { rows: Row[]; next_cursor?: string | null; [k: string]: unknown };
  ts?: number;
  timestamp?: number;
}
interface ChainLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  removed: boolean;
  [k: string]: unknown;
}
interface ChainFixture {
  head: string;
  accountId: string;
  nonces: string[];
  logs: ChainLog[];
}
interface OrderlyFixture {
  testnet: {
    brokerId: string;
    broker: { status: number; body: unknown };
    brokerUnknown: { status: number; body: unknown };
    info: Envelope;
    futures: Envelope;
    positions: Envelope;
    account: { owner: string; body: { success: boolean; data: { address: string; accounts: Row[] }; ts: number } };
    accountMissing: { owner: string; status: number; body: unknown };
  };
  stream: { message: unknown };
  chain: { testnet: ChainFixture; mainnet: ChainFixture };
}

const F = fixture<OrderlyFixture>('orderly.json');
const LIQ = fixture<Envelope>('orderly-liquidations.json');
const T = F.testnet;
const SOL = 'PERP_SOL_USDC';

/** An Ethereum-style node that holds the given logs and answers as one does: only the logs inside the range asked for. */
function chainNode(chain: ChainFixture, opts: { maxRange?: number } = {}): (req: HttpAsked) => Reply {
  return (req) => {
    const body = req.body ?? {};
    if (body['method'] === 'eth_blockNumber') return { body: { jsonrpc: '2.0', id: 1, result: chain.head } };
    if (body['method'] !== 'eth_getLogs') throw new Error(`unexpected chain call ${String(body['method'])}`);
    const q = (body['params'] as { fromBlock: string; toBlock: string }[])[0]!;
    const from = Number.parseInt(q.fromBlock, 16);
    const to = Number.parseInt(q.toBlock, 16);
    if (opts.maxRange !== undefined && to - from + 1 > opts.maxRange) return { body: { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'query exceeds max block range' } } };
    return { body: { jsonrpc: '2.0', id: 1, result: chain.logs.filter((l) => Number.parseInt(l.blockNumber, 16) >= from && Number.parseInt(l.blockNumber, 16) <= to) } };
  };
}

interface Routes {
  /** Answers to `POST /v1/public/query`, by its `type`. */
  query?: (body: Row, req: HttpAsked) => Reply;
  chain?: (req: HttpAsked) => Reply;
  get?: (path: string) => Reply | undefined;
}

function make(routes: Routes = {}, opts: { network?: OrderlyNetwork; brokerId?: string; clock?: FakeClock; wsImpl?: typeof WebSocket; log?: typeof silentLogger; budget?: number } = {}) {
  const network = opts.network ?? 'testnet';
  const clock = opts.clock ?? new FakeClock(T.account.body.ts);
  const net = http((req) => {
    if (req.url === ORDERLY[network].chainRpc) {
      if (!routes.chain) throw new Error('no chain in this test');
      return routes.chain(req);
    }
    const path = req.url.slice(ORDERLY[network].api.length);
    const own = routes.get?.(path);
    if (own) return own;
    if (path.startsWith('/v1/public/broker/name')) return { status: T.broker.status, body: T.broker.body };
    if (path === '/v1/public/info') return { body: T.info };
    if (path === '/v1/public/futures') return { body: T.futures };
    if (path === '/v1/public/query' && req.body && routes.query) return routes.query(req.body, req);
    throw new Error(`unexpected request ${req.method} ${req.url}`);
  });
  const venue = new OrderlyVenue({
    network,
    brokerId: opts.brokerId ?? T.brokerId,
    clock,
    log: opts.log ?? silentLogger,
    fetch: net.fetch,
    ...(opts.wsImpl ? { wsImpl: opts.wsImpl } : {}),
    ...(opts.budget ? { limiter: new WeightLimiter(clock, { state: opts.budget, ledger: opts.budget, misc: opts.budget }) } : {}),
  });
  return { venue, clock, asked: net.asked };
}

const failure = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

describe('orderly: market rules and the broker check', () => {
  it('reads the margin rules of every market that is ours to trade, after asking once whether the venue knows our broker id', async () => {
    const { venue, asked } = make();
    const markets = await venue.markets();
    // The fourth recorded row belongs to another broker alone ("portalbox"): not a market of ours.
    expect(T.info.data.rows.map((r) => r['broker_id'])).toEqual([null, null, null, 'portalbox']);
    expect(markets).toEqual([
      { symbol: 'PERP_BTC_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 9.1e-8, liquidationFee: 0.006 },
      { symbol: 'PERP_ETH_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 1.724e-7, liquidationFee: 0.006 },
      { symbol: 'PERP_SOL_USDC', baseImr: 0.01, baseMmr: 0.006, imrFactor: 0.0000010667, liquidationFee: 0.006 },
    ]);
    await venue.markets();
    expect(asked.map((a) => a.url.replace(ORDERLY.testnet.api, ''))).toEqual(['/v1/public/broker/name?broker_id=demo', '/v1/public/info', '/v1/public/info']);
    // One for the broker check, one for each read of the rules.
    expect(venue.weightPerMin()).toBe(1 + 2 * VENUE_WEIGHT.markets);
    venue.close();
  });

  it('a market of our own broker is kept', async () => {
    const { venue } = make({ get: (path) => (path.startsWith('/v1/public/broker/name') ? { body: { success: true, data: { rows: [{ broker_id: 'portalbox', broker_name: 'x' }] } } } : undefined) }, { brokerId: 'portalbox' });
    expect((await venue.markets()).map((m) => m.symbol)).toEqual(['PERP_BTC_USDC', 'PERP_ETH_USDC', 'PERP_SOL_USDC', 'PERP_UMBREON215PSA10_USDC_portalbox']);
    venue.close();
  });

  it('refuses a broker id the venue does not know, in words a person can act on', async () => {
    // What Orderly really answers for an unknown id: HTTP 500 with its own code.
    const unknown = make({ get: (path) => (path.startsWith('/v1/public/broker/name') ? { status: T.brokerUnknown.status, body: T.brokerUnknown.body } : undefined) }, { brokerId: 'no_such_broker_x' });
    const e = await failure(unknown.venue.markets());
    expect(e).toBeInstanceOf(BrokerUnknownError);
    expect(String(e)).toMatch(/has no broker with the id "no_such_broker_x": check BROKER_ID and NETWORK/);
    // The rules were never asked for: nothing is built on an id that is wrong.
    expect(unknown.asked).toHaveLength(1);
    unknown.venue.close();

    // An answer that lists other brokers but not ours is the same no.
    const other = make({}, { brokerId: 'someone_else' });
    expect(await failure(other.venue.markets())).toBeInstanceOf(BrokerUnknownError);
    other.venue.close();

    // A venue that cannot be reached is not "unknown broker": the question is still open, and is asked again next time.
    let down = true;
    const flaky = make({
      get: (path) => {
        if (down && path.startsWith('/v1/public/broker/name')) throw new Error('socket hang up');
        return undefined;
      },
    });
    const netErr = await failure(flaky.venue.markets());
    expect(netErr).not.toBeInstanceOf(BrokerUnknownError);
    expect(String(netErr)).toMatch(/Orderly broker check: socket hang up/);
    down = false;
    expect(await flaky.venue.markets()).toHaveLength(3);
    flaky.venue.close();
  });

  it('reads the mark of every market over REST', async () => {
    const { venue } = make();
    expect(await venue.marks()).toEqual({ PERP_ETH_USDC: 1466.35, PERP_BTC_USDC: 47166.5, PERP_SOL_USDC: 61.39 });
    venue.close();
  });
});

describe('orderly: the scan of positions', () => {
  const solana = T.positions.data.rows.filter((r) => !String(r['address']).startsWith('0x'));

  it('lists every position of a Solana wallet under our broker, and nobody else', async () => {
    const { venue, asked } = make({ query: () => ({ body: T.positions }) });
    const positions = await venue.positions();
    // Three recorded rows are wallets of another chain trading under the same broker: they cannot hold the token.
    expect(T.positions.data.rows).toHaveLength(10);
    expect(solana).toHaveLength(7);
    expect(positions).toHaveLength(7);
    expect(asked[0]?.body).toEqual({ type: 'platformPositions', broker_id: 'demo', limit: 5000 });
    for (const p of positions) expect(p.accountId).toBe(orderlyAccountId(p.owner, 'demo'));
    expect(positions.find((p) => p.owner.startsWith('GT9G5t') && p.symbol === SOL)).toEqual({
      accountId: '0x9e9da89286fb015f12d0934ce86e6736e77c3644de2fc9386be14cc54288bf95',
      owner: 'GT9G5tgudLFwn85wWf5WMm3gzzmXei3qsTBrKo2Ckry9',
      symbol: SOL,
      qty: -4.3,
      markPx: 61.39,
      entryPx: 87.56895117,
      leverage: 10,
      margin: 'cross',
      liqPx: 138.40375554,
      openedAt: 1794180619541,
    });
    // The venue writes 0 where it has no liquidation estimate: that is "none", not a price of zero.
    expect(positions.find((p) => p.owner.startsWith('7TwbZT'))).toMatchObject({ qty: 2, liqPx: null, entryPx: 175.703 });
    expect(venue.weightPerMin()).toBe(VENUE_WEIGHT.scan);
    venue.close();
  });

  it('reads every page, and gives nothing rather than a part when one of them fails', async () => {
    const rows = T.positions.data.rows;
    const pages: Record<string, Envelope> = {
      first: { ...T.positions, data: { ...T.positions.data, rows: rows.slice(0, 4), next_cursor: 'page-2' } },
      'page-2': { ...T.positions, data: { ...T.positions.data, rows: rows.slice(4, 8), next_cursor: 'page-3' } },
      'page-3': { ...T.positions, data: { ...T.positions.data, rows: rows.slice(8), next_cursor: null } },
    };
    const paged = make({ query: (body) => ({ body: pages[typeof body['cursor'] === 'string' ? body['cursor'] : 'first'] }) });
    expect(await paged.venue.positions()).toHaveLength(7);
    expect(paged.asked.map((a) => a.body?.['cursor'])).toEqual([undefined, 'page-2', 'page-3']);
    expect(paged.venue.weightPerMin()).toBe(3 * VENUE_WEIGHT.scan);
    paged.venue.close();

    // The third page is lost. A list without it would make every wallet on it look flat.
    const broken = make({
      query: (body) => {
        if (body['cursor'] === 'page-3') throw new Error('socket hang up');
        return { body: pages[typeof body['cursor'] === 'string' ? body['cursor'] : 'first'] };
      },
    });
    await expect(broken.venue.positions()).rejects.toThrow(/Orderly positions: socket hang up/);
    broken.venue.close();

    // A venue that never stops handing out pages is not followed for ever.
    const endless = make({ query: () => ({ body: pages['first'] }) }, { budget: 1_000_000 });
    await expect(endless.venue.positions()).rejects.toThrow(/more than 40 pages/);
    endless.venue.close();
  });

  it('leaves out what cannot be covered and what cannot be read, and says how many rows it could not read', async () => {
    const rows = clone(solana);
    // An account of the wallet other than the one its address gives under our broker: a rescue could not pay into it.
    rows[0]!['account_id'] = `0x${'ab'.repeat(32)}`;
    // A closed position.
    rows[1]!['position_qty'] = '0.00000000';
    // Rows that make no sense: a size that disagrees with its side, no mark, a row of another broker.
    rows[2]!['side'] = rows[2]!['side'] === 'LONG' ? 'SHORT' : 'LONG';
    rows[3]!['mark_price'] = '0';
    rows[4]!['broker_id'] = 'woofi_pro';
    const { log, lines } = recordingLogger();
    const { venue } = make({ query: () => ({ body: { ...T.positions, data: { ...T.positions.data, rows } } }) }, { log });
    const positions = await venue.positions();
    expect(positions.map((p) => `${p.owner}|${p.symbol}`)).toEqual(solana.slice(5).map((r) => `${String(r['address'])}|${String(r['symbol'])}`));
    expect(lines.filter((l) => l.level === 'warn')).toEqual([{ level: 'warn', msg: 'positions: rows that could not be read were left out', data: { rows: 3 } }]);
    venue.close();
  });
});

describe('orderly: one account', () => {
  const OWNER = T.account.owner;
  const ID = orderlyAccountId(OWNER, 'demo');

  it('maps the account to what the monitor judges it by, stamped with the moment just before the request left', async () => {
    const clock = new FakeClock(1_796_616_183_000);
    const { venue, asked } = make({ query: () => ({ body: T.account.body }) }, { clock });
    const a = await venue.account(OWNER);
    expect(asked[0]?.body).toEqual({ type: 'accountState', address: OWNER, broker_id: 'demo' });
    expect(ID).toBe('0x9e9da89286fb015f12d0934ce86e6736e77c3644de2fc9386be14cc54288bf95');
    expect(a.accountId).toBe(ID);
    expect(a.owner).toBe(OWNER);
    expect(a.exists).toBe(true);
    // Our clock when the request left, not the stamp the venue put on its answer (that is only when it was sent back).
    expect(a.time).toBe(1_796_616_183_000);
    expect(T.account.body.ts).not.toBe(a.time);
    expect(a.marginRatio).toBe(0.644898801774);
    // The venue's own ratio times its own notional of the cross positions: 0.6449 × (257.44 + 263.93).
    expect(a.marginValue).toBeCloseTo(0.644898801774 * (257.443648 + 263.934), 9);
    expect(a.marginValue).toBeCloseTo(336.2358, 3);
    // Collateral 90, less the 246.27 of profit that is not settled.
    expect(a.balance).toBeCloseTo(90 - 246.265816, 9);
    expect(a.positions).toEqual([
      { accountId: ID, owner: OWNER, symbol: 'PERP_ETH_USDC', qty: -0.1756, markPx: 1466.08, entryPx: 2154.71629272, leverage: 10, margin: 'cross', liqPx: 3351.92214593, openedAt: 1794180623527 },
      { accountId: ID, owner: OWNER, symbol: SOL, qty: -4.3, markPx: 61.38, entryPx: 87.56895117, leverage: 10, margin: 'cross', liqPx: 138.40171368, openedAt: 1794180619541 },
    ]);
    expect(venue.weightPerMin()).toBe(VENUE_WEIGHT.account);
    venue.close();
  });

  it('a wallet the venue has never seen is an account that does not exist, and that is an answer with a time', async () => {
    const clock = new FakeClock(1_796_616_183_500);
    const { venue } = make({ query: () => ({ status: T.accountMissing.status, body: T.accountMissing.body }) }, { clock });
    const missing = T.accountMissing.owner;
    expect(T.accountMissing.status).toBe(404);
    expect(await venue.account(missing)).toEqual({
      accountId: orderlyAccountId(missing, 'demo'),
      owner: missing,
      exists: false,
      marginValue: 0,
      marginRatio: null,
      balance: 0,
      positions: [],
      time: 1_796_616_183_500,
    });
    venue.close();
  });

  it('only the account this exact address has under our broker is the holder\'s', async () => {
    // The venue finds a wallet whatever the case of its letters, and one wallet can have accounts under several
    // brokers: the answer below holds an account, but not the one this address gives.
    const other = clone(T.account.body);
    other.data.accounts[0]!['account_id'] = `0x${'cd'.repeat(32)}`;
    const none = make({ query: () => ({ body: other }) });
    expect(await none.venue.account(OWNER)).toMatchObject({ exists: false, positions: [], marginValue: 0 });
    none.venue.close();

    // With both in the list, ours is picked whatever its place.
    const both = clone(T.account.body);
    both.data.accounts.unshift({ ...clone(both.data.accounts[0]!), account_id: `0x${'cd'.repeat(32)}`, broker_id: 'woofi_pro', margin_ratio: '9', positions: [] });
    const two = make({ query: () => ({ body: both }) });
    expect(await two.venue.account(OWNER)).toMatchObject({ exists: true, marginRatio: 0.644898801774 });
    two.venue.close();
  });

  it('an account with nothing open is judged by its collateral', async () => {
    const flat = clone(T.account.body);
    flat.data.accounts[0]!['positions'] = [];
    flat.data.accounts[0]!['margin_ratio'] = '10';
    flat.data.accounts[0]!['total_unrealized_pnl'] = '0';
    const { venue } = make({ query: () => ({ body: flat }) });
    expect(await venue.account(OWNER)).toMatchObject({ exists: true, marginValue: 90, marginRatio: null, balance: 90, positions: [] });
    venue.close();
  });

  it('throws rather than judge an account on figures it could not read', async () => {
    const noRatio = clone(T.account.body);
    noRatio.data.accounts[0]!['margin_ratio'] = null;
    const a = make({ query: () => ({ body: noRatio }) });
    await expect(a.venue.account(OWNER)).rejects.toThrow(/no margin ratio for an account with positions/);
    a.venue.close();

    const badPosition = clone(T.account.body);
    (badPosition.data.accounts[0]!['positions'] as Row[])[1]!['mark_price'] = null;
    const b = make({ query: () => ({ body: badPosition }) });
    await expect(b.venue.account(OWNER)).rejects.toThrow(/a position could not be read/);
    b.venue.close();

    // Any refusal other than "no such address" is an error, never "no account".
    const c = make({ query: () => ({ status: 400, body: { success: false, code: 'BAD_REQUEST', message: 'nope' } }) });
    const e = await failure(c.venue.account(OWNER));
    expect(e).toBeInstanceOf(VenueError);
    expect(String(e)).toMatch(/Orderly account: nope/);
    c.venue.close();

    const d = make({ query: () => ({ body: '<html>bad gateway</html>', status: 502 }) });
    await expect(d.venue.account(OWNER)).rejects.toThrow(/HTTP 502, not JSON/);
    d.venue.close();
  });
});

describe('orderly: liquidations', () => {
  const rows = LIQ.data.rows;
  const all = (brokerId: string, sinceMs = 0, page: Envelope = LIQ) => {
    const m = make({ query: () => ({ body: page }) }, { brokerId, network: 'mainnet' });
    return m.venue.liquidations(SOL, sinceMs).finally(() => m.venue.close());
  };

  it('returns only the accounts that were liquidated under OUR broker id', async () => {
    // 140 seconds of one market on mainnet: 51 rows, of which 16 are accounts that lost a position.
    expect(rows).toHaveLength(51);
    const raydium = await all('raydium');
    expect(raydium.map((l) => l.qty)).toEqual([4, 4.12, 13.39, 15, 24.32, 73, 1.1, 0.14, 36.69]);
    for (const l of raydium) expect(l.accountId).toBe(orderlyAccountId(l.owner, 'raydium'));
    // The same wallets under another id of ours: their accounts are not the ones that were liquidated.
    expect((await all('dextools')).map((l) => [l.qty, l.time])).toEqual([[1.91, 1796424360403]]);
    expect((await all('solinu')).map((l) => [l.qty, l.time])).toEqual([[0.2, 1796424419431]]);
    // Every liquidated account under these brokers is a wallet of another chain: none of ours.
    for (const broker of ['woofi_pro', 'orderly', 'alpix', 'sigsig', 'fillx', 'vanta_exchange', 'root', 'demo']) expect(await all(broker), broker).toEqual([]);
  });

  it('`side` is the side of the POSITION that was liquidated, and the other fields are the venue\'s own', async () => {
    const [first] = await all('raydium');
    // The recorded row says SHORT: the direction the account traded in when its long was closed.
    const row = rows.find((r) => r['timestamp'] === 1796424359121);
    expect(row?.['side']).toBe('SHORT');
    const owner = String(row?.['address']);
    const accountId = '0x13230593ff7522a39d7f19239dd2ce578f7411ca292318eee537745b27c2b97d';
    expect(row?.['account_id']).toBe(accountId);
    expect(orderlyAccountId(owner, 'raydium')).toBe(accountId);
    expect(first).toEqual({
      // Everything the venue says about the row, and its place among rows that say the same.
      key: `${accountId}|PERP_SOL_USDC|1796424359121|long|4|59.285#0`,
      accountId,
      owner,
      symbol: SOL,
      side: 'long',
      qty: 4,
      notional: 237.14,
      markPx: 59.285,
      time: 1796424359121,
    });
    expect((await all('raydium')).every((l) => l.side === 'long')).toBe(true);
    // The mirror image: an account that had to BUY was short.
    const flipped = clone(LIQ);
    for (const r of flipped.data.rows) r['side'] = r['side'] === 'LONG' ? 'SHORT' : 'LONG';
    expect((await all('raydium', 0, flipped)).every((l) => l.side === 'short')).toBe(true);
  });

  it('never lists whoever took a position over, nor the insurance fund\'s empty row', async () => {
    // Make the taker of the 73-SOL liquidation a Solana wallet under our broker: it traded, it was not liquidated.
    const taker = 'AzM482FbnoPF5aLWfq92yN5qstEKw2ZSk9yXpBSCGdtD';
    const edited = clone(LIQ);
    const takerRow = edited.data.rows.find((r) => r['timestamp'] === 1796424420605)!;
    expect(takerRow['position_qty']).toBe('73.00000000');
    takerRow['address'] = taker;
    takerRow['account_id'] = orderlyAccountId(taker, 'raydium');
    takerRow['broker_id'] = 'raydium';
    // And the fund's zero rows too, for good measure.
    for (const r of edited.data.rows) {
      if (r['broker_id'] !== 'root') continue;
      r['address'] = taker;
      r['account_id'] = orderlyAccountId(taker, 'raydium');
    }
    const got = await all('raydium', 0, edited);
    expect(got.map((l) => l.qty)).toEqual([4, 4.12, 13.39, 15, 24.32, 73, 1.1, 0.14, 36.69]);
    expect(got.some((l) => l.owner === taker)).toBe(false);
  });

  it('gives each row a key that is the same on every read, and tells twins apart', async () => {
    const once = await all('raydium');
    const again = await all('raydium');
    expect(again.map((l) => l.key)).toEqual(once.map((l) => l.key));
    expect(new Set(once.map((l) => l.key)).size).toBe(once.length);
    // Later, with newer rows on top and the oldest gone from the page: every row still there keeps its key.
    const later = clone(LIQ);
    later.data.rows = [{ ...clone(rows[9]!), timestamp: 1796424500000, position_qty: '2.50000000' }, ...later.data.rows.slice(0, 40)];
    const laterKeys = (await all('raydium', 0, later)).map((l) => l.key);
    for (const key of laterKeys.slice(0, -1)) if (!key.includes('|1796424500000|')) expect(once.map((l) => l.key)).toContain(key);
    expect(laterKeys.filter((k) => once.some((l) => l.key === k)).length).toBeGreaterThanOrEqual(6);

    // A large position is taken in equal pieces within one millisecond: rows alike in every field.
    const twins = clone(LIQ);
    const piece = twins.data.rows.find((r) => r['timestamp'] === 1796424359121)!;
    twins.data.rows.splice(twins.data.rows.indexOf(piece), 0, clone(piece));
    const keys = (await all('raydium', 0, twins)).filter((l) => l.time === 1796424359121).map((l) => l.key);
    expect(keys).toHaveLength(2);
    expect(keys[0]?.endsWith('#0')).toBe(true);
    expect(keys[1]).toBe(keys[0]?.replace(/#0$/, '#1'));
  });

  it('returns rows from `sinceMs` on, still pairing the first of them with rows from just before', async () => {
    // From the instant of the 24.32 row: the rows before it are read (to pair by) and not returned.
    expect((await all('raydium', 1796424419382)).map((l) => l.qty)).toEqual([24.32, 73, 1.1, 0.14, 36.69]);
    expect((await all('raydium', 1796424419383)).map((l) => l.qty)).toEqual([73, 1.1, 0.14, 36.69]);
    // Starting right at a taker's row: it is still known for a taker, because its other half was read too.
    expect((await all('orderly', 1796424419600)).map((l) => l.qty)).toEqual([]);
    expect(await all('raydium', 1796424439270)).toEqual([]);
  });

  it('reads back page by page until it is past the time asked for, and no further', async () => {
    const pages: Record<string, Envelope> = {
      first: { ...LIQ, data: { rows: rows.slice(0, 15), next_cursor: 'older-1' } },
      'older-1': { ...LIQ, data: { rows: rows.slice(15, 39), next_cursor: 'older-2' } },
      'older-2': { ...LIQ, data: { rows: rows.slice(39), next_cursor: 'older-3' } },
    };
    const route = (body: Row): Reply => {
      const page = pages[typeof body['cursor'] === 'string' ? body['cursor'] : 'first'];
      if (!page) throw new Error('a page too far');
      return { body: page };
    };
    // Everything from the 24.32 row on: the first page ends 3 s after it, the second reaches a minute further back.
    const some = make({ query: route }, { brokerId: 'raydium', network: 'mainnet' });
    expect((await some.venue.liquidations(SOL, 1796424419382)).map((l) => l.qty)).toEqual([24.32, 73, 1.1, 0.14, 36.69]);
    expect(some.asked.map((a) => a.body)).toEqual([
      { type: 'liquidations', symbol: SOL, limit: 200 },
      { type: 'liquidations', symbol: SOL, limit: 500, cursor: 'older-1' },
      { type: 'liquidations', symbol: SOL, limit: 500, cursor: 'older-2' },
    ]);
    expect(some.venue.weightPerMin()).toBe(3 * VENUE_WEIGHT.liquidations);
    some.venue.close();

    // Nothing newer than the newest row is wanted: one page is enough, whatever cursor comes with it.
    const none = make({ query: route }, { brokerId: 'raydium', network: 'mainnet' });
    expect(await none.venue.liquidations(SOL, 1796424439269 + 61_000)).toEqual([]);
    expect(none.asked).toHaveLength(1);
    none.venue.close();

    // A page that cannot be read fails the whole question: a liquidation must not go missing quietly.
    const broken = make({ query: (body) => (body['cursor'] === 'older-1' ? { status: 500, body: { success: false, code: -1000, message: 'unknown' } } : route(body)) }, { brokerId: 'raydium', network: 'mainnet' });
    await expect(broken.venue.liquidations(SOL, 0)).rejects.toThrow(VenueError);
    broken.venue.close();
  });

  it('leaves out a row with holes in it: quietly when it is older than the time asked for, with one warning when it is not', async () => {
    // As the test network lists them (70 of the 200 newest SOL rows on 2026-12-07, all days old): every figure null.
    const hole = (timestamp: number): Row => ({
      symbol: SOL,
      side: null,
      position_qty: null,
      notional: null,
      mark_price: null,
      est_liq_price: null,
      address: '0x3c2368648e215434c2234c24c70045d31671359a',
      account_id: '0x855d87bd90b9d5e24fac6dbfb44a336caae8c4a94e15a849ac7c0a540314df6e',
      broker_id: 'orderly',
      timestamp,
    });
    const oldestRow = 1796424341249;
    expect(Math.min(...rows.map((r) => Number(r['timestamp'])))).toBe(oldestRow);
    const page = clone(LIQ);
    page.data.rows.push(hole(oldestRow - 3_600_000), hole(oldestRow - 3_600_001));
    const { log, lines } = recordingLogger();
    // (The recorded page is older than this test's clock, which earns a warning of its own: not this test's subject.)
    const warned = () => lines.filter((l) => l.level === 'warn' && l.msg.startsWith('liquidations'));
    const m = make({ query: () => ({ body: page }) }, { brokerId: 'raydium', network: 'mainnet', log });

    // Asked from the 24.32 row on: the holes are an hour older than anything wanted.
    expect((await m.venue.liquidations(SOL, 1796424419382)).map((l) => l.qty)).toEqual([24.32, 73, 1.1, 0.14, 36.69]);
    expect(warned()).toEqual([]);
    // Asked from the beginning: now they are inside it. Said once, however often the list is read.
    expect((await m.venue.liquidations(SOL, 0)).map((l) => l.qty)).toEqual([4, 4.12, 13.39, 15, 24.32, 73, 1.1, 0.14, 36.69]);
    expect((await m.venue.liquidations(SOL, 0)).map((l) => l.qty)).toEqual([4, 4.12, 13.39, 15, 24.32, 73, 1.1, 0.14, 36.69]);
    expect(warned()).toEqual([{ level: 'warn', msg: 'liquidations: rows that could not be read were left out', data: { symbol: SOL, rows: 2 } }]);
    // A new hole is news.
    page.data.rows.unshift(hole(1796424500000));
    await m.venue.liquidations(SOL, 0);
    expect(warned().map((l) => l.data)).toEqual([{ symbol: SOL, rows: 2 }, { symbol: SOL, rows: 3 }]);
    m.venue.close();

    // The time on a hole still says how far back a page reaches: no older page is asked for once one is past the time wanted.
    const paged = make(
      {
        query: (body) => {
          if (body['cursor'] !== undefined) throw new Error('a page too far');
          return { body: { ...LIQ, data: { rows: [...rows.slice(0, 15), hole(oldestRow - 3_600_000)], next_cursor: 'older-1' } } };
        },
      },
      { brokerId: 'raydium', network: 'mainnet' },
    );
    await paged.venue.liquidations(SOL, 1796424419382);
    expect(paged.asked).toHaveLength(1);
    paged.venue.close();
  });
});

describe('orderly: staying inside the rate limit', () => {
  it('backs off for as long as the venue says after a 429, and sends nothing meanwhile', async () => {
    let limited = true;
    const { venue, clock, asked } = make({ query: () => (limited ? { status: 429, body: { success: false, code: -1003, message: 'Rate limit exceeded' }, headers: { 'Retry-After': '7' } } : { body: T.positions }) });
    expect(venue.hasBudget('critical', 1)).toBe(true);
    expect(await failure(venue.positions())).toBeInstanceOf(RateLimitedError);
    expect(asked).toHaveLength(1);
    // Nothing has budget, on any lane, until the venue's own wait is over.
    for (const lane of ['critical', 'state', 'ledger', 'misc'] as const) expect(venue.hasBudget(lane, 1), lane).toBe(false);
    limited = false;
    expect(await failure(venue.account(T.account.owner))).toBeInstanceOf(RateLimitedError);
    expect(await failure(venue.marks())).toBeInstanceOf(RateLimitedError);
    // Neither of those left this machine.
    expect(asked).toHaveLength(1);
    clock.advance(6_999);
    expect(venue.hasBudget('critical', 1)).toBe(false);
    clock.advance(1);
    expect(venue.hasBudget('critical', 1)).toBe(true);
    expect(await venue.positions()).toHaveLength(7);
    expect(asked).toHaveLength(2);
    venue.close();
  });

  it('waits five seconds when the venue names no time, and never more than two minutes on its word', async () => {
    const plain = make({ query: () => ({ status: 429, body: {} }) });
    await failure(plain.venue.positions());
    plain.clock.advance(4_999);
    expect(plain.venue.hasBudget('state', 1)).toBe(false);
    plain.clock.advance(1);
    expect(plain.venue.hasBudget('state', 1)).toBe(true);
    plain.venue.close();

    const long = make({ query: () => ({ status: 429, body: {}, headers: { 'retry-after': '86400' } }) });
    await failure(long.venue.positions());
    long.clock.advance(119_999);
    expect(long.venue.hasBudget('state', 1)).toBe(false);
    long.clock.advance(1);
    expect(long.venue.hasBudget('state', 1)).toBe(true);
    long.venue.close();
  });

  it('halves its own budgets for a minute after a 429', async () => {
    let limited = true;
    const { venue, clock } = make({ query: () => (limited ? { status: 429, body: {}, headers: { 'Retry-After': '1' } } : { body: T.positions }) });
    await failure(venue.positions());
    limited = false;
    clock.advance(1_000);
    // The whole state budget is 950 a minute; half of it is 475, less the 20 the refused scan was charged.
    expect(venue.hasBudget('critical', 455)).toBe(true);
    expect(venue.hasBudget('critical', 456)).toBe(false);
    clock.advance(60_000);
    expect(venue.hasBudget('critical', 950)).toBe(true);
    venue.close();
  });

  it('measures how far its own clock is from the venue\'s', async () => {
    // This machine is two seconds ahead of the stamp on the answer.
    const clock = new FakeClock(T.positions.ts! + 2_000);
    const { log, lines } = recordingLogger();
    const { venue } = make({ query: () => ({ body: T.positions }) }, { clock, log });
    expect(venue.clockSkewMs()).toBeNull();
    await venue.positions();
    expect(venue.clockSkewMs()).toBe(-2_000);
    expect(lines.filter((l) => l.level === 'warn')).toEqual([]);
    // Past three seconds it is worth a line, once.
    clock.advance(2_000);
    await venue.positions();
    await venue.positions();
    expect(lines.filter((l) => l.level === 'warn').map((l) => l.msg)).toEqual(["this machine's clock and Orderly's disagree"]);
    venue.close();
  });
});

describe('orderly: the credit of a deposit', () => {
  const TN = F.chain.testnet;
  const MN = F.chain.mainnet;
  const node = (chain: ChainFixture, network: OrderlyNetwork = 'testnet', opts: { maxRange?: number } = {}) => make({ chain: chainNode(chain, opts) }, { network });
  const withLog = (chain: ChainFixture, change: (log: ChainLog) => void): ChainFixture => {
    const c = clone(chain);
    for (const l of c.logs) change(l);
    return c;
  };

  it('is true exactly when the Ledger logged a deposit from Solana for this account with this nonce', async () => {
    const { venue, asked } = node(TN);
    // Recorded on the test network: the faucet's two deposits into one account.
    expect(TN.nonces).toEqual(['6403', '6406']);
    expect(await venue.depositCredited(TN.accountId, '6406')).toBe(true);
    expect(await venue.depositCredited(TN.accountId, '6403')).toBe(true);
    // The first question, as it left: the Ledger's address, the event, the account, the newest blocks.
    const head = Number.parseInt(TN.head, 16);
    expect(asked[0]?.body).toMatchObject({ method: 'eth_blockNumber' });
    expect(asked[1]?.body).toMatchObject({
      method: 'eth_getLogs',
      params: [{ address: ORDERLY.testnet.ledger.toLowerCase(), topics: [DEPOSIT_EVENT_TOPIC, TN.accountId], fromBlock: `0x${(head - 199_999).toString(16)}`, toBlock: TN.head }],
    });
    expect(DEPOSIT_EVENT_TOPIC).toBe('0x5616dca7e123498d47d24452efa9715ada1ca640dd323f6c9858c6389b48c594');
    venue.close();

    // And on mainnet, a deposit somebody made through a front end of their own.
    const main = node(MN, 'mainnet');
    expect(await main.venue.depositCredited(MN.accountId, '78233')).toBe(true);
    expect(await main.venue.depositCredited(MN.accountId, '78234')).toBe(false);
    main.venue.close();
  });

  it('is false for a nonce that was never credited, after looking through two whole weeks of blocks', async () => {
    const { venue, asked } = node(TN);
    expect(await venue.depositCredited(TN.accountId, '6404')).toBe(false);
    const ranges = asked.filter((a) => a.body?.['method'] === 'eth_getLogs').map((a) => (a.body?.['params'] as { fromBlock: string; toBlock: string }[])[0]!);
    const head = Number.parseInt(TN.head, 16);
    // Newest first, each piece ending where the one before began, down to exactly fourteen days back.
    expect(ranges).toHaveLength(4);
    expect(Number.parseInt(ranges[0]!.toBlock, 16)).toBe(head);
    for (let i = 1; i < ranges.length; i++) expect(Number.parseInt(ranges[i]!.toBlock, 16)).toBe(Number.parseInt(ranges[i - 1]!.fromBlock, 16) - 1);
    expect(Number.parseInt(ranges[3]!.fromBlock, 16)).toBe(head - 14 * 43_200);
    // Another account's deposit with the same nonce is not ours.
    expect(await venue.depositCredited(`0x${'11'.repeat(32)}`, '6406')).toBe(false);
    venue.close();
  });

  it('believes no log it has not checked itself: wrong contract, wrong event, wrong account, wrong chain, withdrawn', async () => {
    const cases: [string, (l: ChainLog) => void][] = [
      ['another contract', (l) => (l.address = '0x000000000000000000000000000000000000dead')],
      ['another event', (l) => (l.topics[0] = `0x${'22'.repeat(32)}`)],
      ['another account', (l) => (l.topics[1] = `0x${'33'.repeat(32)}`)],
      ['an event with fewer indexed fields', (l) => l.topics.pop()],
      // The fourth word of the data is the chain the money came from: here Solana mainnet's id on the test network.
      ['another source chain', (l) => (l.data = `${l.data.slice(0, 2 + 3 * 64)}${(900900900n).toString(16).padStart(64, '0')}${l.data.slice(2 + 4 * 64)}`)],
      ['data cut short', (l) => (l.data = l.data.slice(0, -64))],
      ['data with a word too many', (l) => (l.data += '00'.repeat(32))],
      ['a log the chain took back', (l) => (l.removed = true)],
    ];
    for (const [name, change] of cases) {
      const { venue } = node(withLog(TN, change));
      expect(await venue.depositCredited(TN.accountId, '6406'), name).toBe(false);
      venue.close();
    }
    // Untouched, the same logs say yes: each case above failed for its own reason alone.
    const { venue } = node(withLog(TN, () => undefined));
    expect(await venue.depositCredited(TN.accountId, '6406')).toBe(true);
    venue.close();

    // A real mainnet credit is no credit on the test network, and the reverse: other Ledger, other chain id.
    const crossed = node(MN, 'testnet');
    expect(await crossed.venue.depositCredited(MN.accountId, '78233')).toBe(false);
    crossed.venue.close();
  });

  it('throws when the chain cannot be read: "not credited" is never said on a failed question', async () => {
    const dead = make({
      chain: () => {
        throw new Error('connect ETIMEDOUT');
      },
    });
    await expect(dead.venue.depositCredited(TN.accountId, '6406')).rejects.toThrow(/eth_blockNumber: connect ETIMEDOUT/);
    dead.venue.close();

    // The head is known but the logs are refused.
    const refusing = make({ chain: (req) => (req.body?.['method'] === 'eth_blockNumber' ? { body: { jsonrpc: '2.0', id: 1, result: TN.head } } : { body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'internal error' } } }) });
    await expect(refusing.venue.depositCredited(TN.accountId, '6404')).rejects.toThrow(/eth_getLogs: internal error/);
    refusing.venue.close();

    const garbage = make({ chain: (req) => (req.body?.['method'] === 'eth_blockNumber' ? { body: { jsonrpc: '2.0', id: 1, result: TN.head } } : { body: { jsonrpc: '2.0', id: 1, result: 'nothing' } }) });
    await expect(garbage.venue.depositCredited(TN.accountId, '6404')).rejects.toThrow(/no list of logs/);
    garbage.venue.close();

    const { venue } = node(TN);
    await expect(venue.depositCredited('not-an-id', '6406')).rejects.toThrow(/not an account id/);
    await expect(venue.depositCredited(TN.accountId, '-1')).rejects.toThrow(/not a deposit nonce/);
    await expect(venue.depositCredited(TN.accountId, '')).rejects.toThrow(/not a deposit nonce/);
    venue.close();
  });

  it('asks for fewer blocks at a time when a node says the range is too large', async () => {
    const { venue, asked } = node(TN, 'testnet', { maxRange: 50_000 });
    expect(await venue.depositCredited(TN.accountId, '6406')).toBe(true);
    const sizes = asked
      .filter((a) => a.body?.['method'] === 'eth_getLogs')
      .map((a) => (a.body?.['params'] as { fromBlock: string; toBlock: string }[])[0]!)
      .map((r) => Number.parseInt(r.toBlock, 16) - Number.parseInt(r.fromBlock, 16) + 1);
    // 200,000 is refused, a quarter of it goes through; the credit is 162,176 blocks back.
    expect(sizes[0]).toBe(200_000);
    expect(sizes.slice(1).every((n) => n === 50_000)).toBe(true);
    // A node that refuses even the smallest piece is a failure, not a "no".
    const stubborn = node(TN, 'testnet', { maxRange: 10 });
    await expect(stubborn.venue.depositCredited(TN.accountId, '6406')).rejects.toThrow(/max block range/);
    stubborn.venue.close();
    venue.close();
  });
});

describe('orderly: the stream of marks', () => {
  class FakeSocket extends EventTarget {
    static readonly OPEN = 1;
    static made: FakeSocket[] = [];
    readyState = 0;
    closeCalls = 0;
    readonly sent: string[] = [];
    readonly url: string;
    constructor(url: string) {
      super();
      this.url = url;
      FakeSocket.made.push(this);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      this.closeCalls++;
    }
  }

  it('reads the mark price message as the venue sends it', () => {
    expect(parseMarkPrices(F.stream.message)).toEqual({ PERP_WOO_USDC: 0.00855, PERP_XLM_USDC_mythos: 0.1189, PERP_BTC_USDC: 46836.3, PERP_SOL_USDC: 61.294, PERP_ETH_USDC: 1462.35 });
    // Anything else on the socket is not a price list.
    expect(parseMarkPrices({ event: 'pong', ts: 1 })).toBeNull();
    expect(parseMarkPrices({ id: 'marks', event: 'subscribe', success: true })).toBeNull();
    expect(parseMarkPrices({ topic: 'markprices', data: [{ symbol: 'PERP_BTC_USDC', price: 0 }, { symbol: 7, price: 1 }, null] })).toEqual({});
  });

  it('opens one socket on the public address for all listeners, and closes it when the last one leaves', () => {
    FakeSocket.made = [];
    const { venue } = make({}, { wsImpl: FakeSocket as unknown as typeof WebSocket });
    expect(FakeSocket.made).toHaveLength(0);
    const a: Record<string, number>[] = [];
    const b: Record<string, number>[] = [];
    const offA = venue.subscribeMarks((m) => a.push(m));
    const offB = venue.subscribeMarks((m) => b.push(m));
    expect(FakeSocket.made).toHaveLength(1);
    const socket = FakeSocket.made[0]!;
    // Orderly closes the stream at once on an account id it does not know, so the id its own SDK uses is in the address.
    expect(socket.url).toBe(`wss://testnet-ws-evm.orderly.org/ws/stream/${PUBLIC_STREAM_ID}`);
    socket.readyState = FakeSocket.OPEN;
    socket.dispatchEvent(new Event('open'));
    expect(socket.sent.map((s) => JSON.parse(s) as unknown)).toEqual([{ id: 'marks', event: 'subscribe', topic: 'markprices' }]);
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(F.stream.message) }));
    expect(a).toHaveLength(1);
    expect(b).toEqual(a);
    expect(a[0]?.['PERP_BTC_USDC']).toBe(46836.3);
    offA();
    offA();
    expect(socket.closeCalls).toBe(0);
    offB();
    expect(socket.closeCalls).toBe(1);
    // A new listener gets a new socket; closing the venue closes that too, and nothing opens after.
    venue.subscribeMarks(() => undefined);
    expect(FakeSocket.made).toHaveLength(2);
    venue.close();
    expect(FakeSocket.made[1]?.closeCalls).toBe(1);
    venue.subscribeMarks(() => undefined)();
    expect(FakeSocket.made).toHaveLength(2);
  });
});
