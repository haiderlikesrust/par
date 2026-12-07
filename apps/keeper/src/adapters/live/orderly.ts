import type { MarketSpec } from '@app/shared';
import { keccak_256 } from '@noble/hashes/sha3';
import { orderlyAccountId } from '../../core/accountid';
import type { Logger } from '../../log';
import type { CallOpts, Clock, Lane, Venue, VenueAccount, VenueLiquidation, VenuePosition } from '../../ports';
import { MINUTE, errMsg, isAddress } from '../../util';
import { PriceStream } from '../price-stream';
import { RateLimitedError, VENUE_WEIGHT, WeightLimiter } from '../weight-limiter';
import { RangeTooLargeError, evmRpc, systemFetch, type FetchLike } from './transport';

export type OrderlyNetwork = 'mainnet' | 'testnet';

/** Where Orderly lives, by network. See docs/INTEGRATION.md. */
export const ORDERLY = {
  mainnet: {
    api: 'https://api.orderly.org',
    stream: 'wss://ws-evm.orderly.org/ws/stream',
    /** Orderly's own chain (id 291), where its Ledger contract records every credit. */
    chainRpc: 'https://rpc.orderly.network',
    ledger: '0x6F7a338F2aA472838dEFD3283eB360d4Dff5D203',
    /** How Orderly's chain names Solana in a deposit. */
    solanaChainId: 900900900n,
  },
  testnet: {
    api: 'https://testnet-api.orderly.org',
    stream: 'wss://testnet-ws-evm.orderly.org/ws/stream',
    chainRpc: 'https://testnet-rpc.orderly.org',
    ledger: '0x1826B75e2ef249173FC735149AE4B8e9ea10abff',
    solanaChainId: 901901901n,
  },
} as const;

/**
 * The id Orderly's own SDK puts in the stream's address when nobody is signed
 * in. The stream closes at once on an id it does not know (measured: a
 * well-formed id of an account that was never registered is refused), and the
 * payout wallet has no account at Orderly, so its own id cannot be used. Only
 * public topics are ever asked for.
 */
export const PUBLIC_STREAM_ID = 'OqdphuyCtYWxwzhxyLLjOWNdFP7sQt8RPWzmb5xY';

/** `AccountDepositSol(accountId, depositNonce, eventId, pubkey, tokenHash, tokenAmount, srcChainId, srcChainDepositNonce, brokerHash)`: the first three are indexed. */
const DEPOSIT_EVENT = 'AccountDepositSol(bytes32,uint64,uint64,bytes32,bytes32,uint128,uint256,uint64,bytes32)';
export const DEPOSIT_EVENT_TOPIC = `0x${Buffer.from(keccak_256(new TextEncoder().encode(DEPOSIT_EVENT))).toString('hex')}`;
/** The six words of the event's data, in order: pubkey, tokenHash, tokenAmount, srcChainId, srcChainDepositNonce, brokerHash. */
const DEPOSIT_DATA_BYTES = 6 * 32;

/** Orderly's chain makes a block every two seconds (measured on both networks). */
const BLOCKS_PER_DAY = 43_200;
/**
 * How far back the credit of a deposit is looked for. A credit follows its
 * deposit by about twenty seconds; two weeks covers a keeper that was switched
 * off for days with a rescue still open.
 */
const CREDIT_LOOKBACK_BLOCKS = 14 * BLOCKS_PER_DAY;
/** Blocks per log query. Orderly's node answered five million at once; this is asked in pieces all the same. */
const CREDIT_CHUNK_BLOCKS = 200_000;
const CREDIT_MIN_CHUNK_BLOCKS = 1_000;

/** Rows per page: the most the venue gives. */
const SCAN_PAGE = 5_000;
const SCAN_MAX_PAGES = 40;
/** The newest liquidations of one market: one small page is nearly always all that is needed. */
const LIQ_FIRST_PAGE = 200;
const LIQ_PAGE = 500;
const LIQ_MAX_PAGES = 40;
/**
 * A liquidation is listed as two rows: the account that lost the position,
 * then, up to two seconds later (measured over 4,000 rows), whoever took it
 * over. The second is matched to the first within this window.
 */
const LIQ_PAIR_WINDOW_MS = 30_000;
/**
 * Rows are read from this long before the time asked for, so the first row
 * wanted can still be matched to its other half, and so the handful of rows
 * the venue lists slightly out of time order are not cut off.
 */
const LIQ_LEAD_MS = 2 * LIQ_PAIR_WINDOW_MS;

/** The venue told us to stop: never wait longer than this on its word alone. */
const MAX_RETRY_AFTER_MS = 2 * MINUTE;
const SKEW_WARN_MS = 3_000;

const ACCOUNT_ID_RE = /^0x[0-9a-f]{64}$/;
const NONCE_RE = /^[0-9]{1,20}$/;

export interface OrderlyOptions {
  network: OrderlyNetwork;
  /** Our id at Orderly. */
  brokerId: string;
  clock: Clock;
  log: Logger;
  /** The transport. Tests pass one that answers from recorded replies. */
  fetch?: FetchLike;
  wsImpl?: typeof WebSocket;
  apiUrl?: string;
  streamUrl?: string;
  /** The RPC of Orderly's own chain, for the credit check. */
  chainRpcUrl?: string;
  limiter?: WeightLimiter;
}

interface Envelope {
  success?: boolean;
  data?: unknown;
  ts?: number;
  timestamp?: number;
  code?: unknown;
  message?: unknown;
}

type Row = Record<string, unknown>;

/** The venue answered, and the answer was a no. `code` is the venue's own. */
export class VenueError extends Error {
  readonly status: number;
  readonly code: string;
  /** When the refused request was sent, by our clock: "no such account" is an answer, and an answer has a time. */
  readonly sentAt: number;
  constructor(what: string, status: number, code: string, message: string, sentAt: number) {
    super(`Orderly ${what}: ${message || code || `HTTP ${status}`}`);
    this.name = 'VenueError';
    this.status = status;
    this.code = code;
    this.sentAt = sentAt;
  }
}

const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A finite number from the venue's number or decimal string. Null for anything else: nothing is guessed. */
function numOf(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function rowsOf(data: unknown, what: string): unknown[] {
  if (!isRow(data) || !Array.isArray(data['rows'])) throw new Error(`Orderly ${what}: the answer has no rows`);
  return data['rows'];
}

/**
 * One position as the venue lists it, in the scan and inside an account
 * alike. Null when a field the keeper relies on is missing or makes no sense.
 */
function parsePosition(r: Row, owner: string, accountId: string): VenuePosition | null {
  const symbol = r['symbol'];
  const size = numOf(r['position_qty']);
  const markPx = numOf(r['mark_price']);
  const leverage = numOf(r['leverage']);
  const mode = r['margin_mode'];
  if (typeof symbol !== 'string' || symbol === '' || size === null || markPx === null || !(markPx > 0)) return null;
  if (leverage === null || !(leverage > 0)) return null;
  const margin = mode === 'CROSS' ? 'cross' : mode === 'ISOLATED' ? 'isolated' : null;
  if (margin === null) return null;
  // The size is signed and the side is given as a word: the two must agree.
  const side = r['side'];
  if (side !== 'LONG' && side !== 'SHORT') return null;
  if (size !== 0 && size > 0 !== (side === 'LONG')) return null;
  const entry = numOf(r['average_open_price']);
  const liq = numOf(r['est_liq_price']);
  const opened = numOf(r['opened_at']);
  return {
    accountId,
    owner,
    symbol,
    qty: size,
    markPx,
    entryPx: entry !== null && entry > 0 ? entry : null,
    leverage,
    margin,
    // The venue writes 0 where it has no estimate.
    liqPx: liq !== null && liq > 0 ? liq : null,
    openedAt: opened !== null && opened > 0 ? opened : null,
  };
}

interface LiqRow {
  accountId: string;
  address: string;
  /** The direction the row's account TRADED in. */
  side: 'LONG' | 'SHORT';
  qty: number;
  notional: number;
  markPx: number;
  time: number;
}

/**
 * Orderly as the keeper's venue: its public REST API for positions, accounts,
 * liquidations, market rules and marks; its public stream for live marks; and
 * the Ledger contract on its own chain for the credit of a deposit.
 *
 * Everything here is public and read-only. The adapter holds no key and can
 * move nothing.
 *
 * Every REST request is charged to the weight limiter before it is sent. When
 * the venue answers 429 the adapter backs off for as long as the venue says
 * and throws `RateLimitedError`: the jobs treat that as "not now".
 */
export class OrderlyVenue implements Venue {
  private readonly opts: OrderlyOptions;
  private readonly fetchImpl: FetchLike;
  private readonly limiter: WeightLimiter;
  private readonly ownsLimiter: boolean;
  private readonly api: string;
  private readonly chainRpc: string;
  private readonly ledger: string;
  private readonly streamUrl: string;
  private stream: PriceStream | null = null;
  private streamUsers = 0;
  /** Until when the venue asked us to send nothing. */
  private blockedUntil = 0;
  /** The venue's clock minus ours, from the last answer that carried a time. */
  private skewMs: number | null = null;
  private skewWarnedAt = Number.NEGATIVE_INFINITY;
  private brokerChecked = false;
  private closed = false;
  /** Per market: the unreadable liquidation rows last warned about, so one hole is one warning. */
  private readonly liqHoles = new Map<string, string>();

  constructor(opts: OrderlyOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetch ?? systemFetch;
    this.limiter = opts.limiter ?? new WeightLimiter(opts.clock);
    this.ownsLimiter = !opts.limiter;
    const net = ORDERLY[opts.network];
    this.api = (opts.apiUrl ?? net.api).replace(/\/+$/, '');
    this.chainRpc = opts.chainRpcUrl ?? net.chainRpc;
    this.ledger = net.ledger.toLowerCase();
    this.streamUrl = `${(opts.streamUrl ?? net.stream).replace(/\/+$/, '')}/${PUBLIC_STREAM_ID}`;
  }

  accountId(owner: string): string {
    return orderlyAccountId(owner, this.opts.brokerId);
  }

  /** The venue's clock minus ours, ms, from the last answer; null before the first. For the smoke check and the logs. */
  clockSkewMs(): number | null {
    return this.skewMs;
  }

  /* --------------------------------- reads --------------------------------- */

  async markets(opts?: CallOpts): Promise<MarketSpec[]> {
    // The first time through, make sure the venue knows our broker id at all. A
    // wrong id is not an error anywhere else: the scan of an unknown broker is
    // simply empty, and the keeper would watch nobody without ever saying so.
    if (!this.brokerChecked) await this.checkBroker(opts);
    const { data } = await this.get(opts?.lane ?? 'misc', VENUE_WEIGHT.markets, '/v1/public/info', 'market rules');
    const out: MarketSpec[] = [];
    let bad = 0;
    for (const r of rowsOf(data, 'market rules')) {
      if (!isRow(r)) {
        bad++;
        continue;
      }
      // Some markets belong to one broker alone. Ours and everybody's are kept.
      const broker = r['broker_id'];
      if (broker !== null && broker !== undefined && broker !== this.opts.brokerId) continue;
      const symbol = r['symbol'];
      const baseImr = numOf(r['base_imr']);
      const baseMmr = numOf(r['base_mmr']);
      const imrFactor = numOf(r['imr_factor']);
      const fee = numOf(r['std_liquidation_fee']);
      if (typeof symbol !== 'string' || symbol === '' || baseImr === null || baseMmr === null || imrFactor === null || !(baseImr > 0) || !(baseMmr > 0) || imrFactor < 0) {
        bad++;
        continue;
      }
      out.push({ symbol, baseImr, baseMmr, imrFactor, ...(fee !== null && fee >= 0 ? { liquidationFee: fee } : {}) });
    }
    if (bad > 0) this.opts.log.warn('market rules: rows that could not be read were left out', { rows: bad });
    return out;
  }

  /** Asks the venue whether our broker id exists. Throws a sentence a person can act on when it does not. */
  private async checkBroker(opts?: CallOpts): Promise<void> {
    const id = this.opts.brokerId;
    let rows: unknown[];
    try {
      const { data } = await this.get(opts?.lane ?? 'misc', 1, `/v1/public/broker/name?broker_id=${encodeURIComponent(id)}`, 'broker check');
      rows = rowsOf(data, 'broker check');
    } catch (e) {
      // "Broker ID does not exist" comes back as an error of the venue's own; anything else is the network.
      if (e instanceof VenueError && /broker/i.test(e.message)) throw new BrokerUnknownError(id, this.opts.network);
      throw e;
    }
    if (!rows.some((r) => isRow(r) && r['broker_id'] === id)) throw new BrokerUnknownError(id, this.opts.network);
    this.brokerChecked = true;
  }

  async positions(opts?: CallOpts): Promise<VenuePosition[]> {
    const lane = opts?.lane ?? 'state';
    const out: VenuePosition[] = [];
    let bad = 0;
    let cursor: string | null = null;
    for (let page = 0; ; page++) {
      // Part of the list is worse than none: the monitor would take every wallet on the missing pages for flat.
      if (page >= SCAN_MAX_PAGES) throw new Error(`Orderly positions: more than ${SCAN_MAX_PAGES} pages`);
      const { data } = await this.query(lane, VENUE_WEIGHT.scan, { type: 'platformPositions', broker_id: this.opts.brokerId, limit: SCAN_PAGE, ...(cursor ? { cursor } : {}) }, 'positions');
      for (const r of rowsOf(data, 'positions')) {
        if (!isRow(r)) {
          bad++;
          continue;
        }
        const address = r['address'];
        // The venue filters by broker; a row of another broker would mean it did not.
        if (r['broker_id'] !== this.opts.brokerId || typeof address !== 'string') {
          bad++;
          continue;
        }
        // Wallets of other chains can trade under the same broker. They cannot hold the token: not ours to watch.
        if (!isAddress(address)) continue;
        // Cover is for the account the wallet's own address gives. Any other account of the same wallet (a
        // sub-account) could not be paid into by a rescue, so it is not listed.
        const accountId = this.accountId(address);
        if (r['account_id'] !== accountId) continue;
        const p = parsePosition(r, address, accountId);
        if (!p) {
          bad++;
          continue;
        }
        if (p.qty !== 0) out.push(p);
      }
      cursor = nextCursor(data);
      if (!cursor) break;
    }
    if (bad > 0) this.opts.log.warn('positions: rows that could not be read were left out', { rows: bad });
    return out;
  }

  async account(owner: string, opts?: CallOpts): Promise<VenueAccount> {
    const accountId = this.accountId(owner);
    const none = (time: number): VenueAccount => ({ accountId, owner, exists: false, marginValue: 0, marginRatio: null, balance: 0, positions: [], time });
    let answer: { data: unknown; sentAt: number };
    try {
      answer = await this.query(opts?.lane ?? 'state', VENUE_WEIGHT.account, { type: 'accountState', address: owner, broker_id: this.opts.brokerId }, 'account');
    } catch (e) {
      // The venue's way of saying it has never seen this wallet.
      if (e instanceof VenueError && e.status === 404 && e.code === 'ADDRESS_NOT_FOUND') return none(e.sentAt);
      throw e;
    }
    // The venue stamps its answer with the time it SENT it, not the time the figures were worked out, so
    // that stamp proves nothing about freshness. The moment just before our request left is the latest
    // time the figures can be vouched for, and it is what the two-second rule of a rescue is measured from.
    const time = answer.sentAt;
    const data = answer.data;
    const list = isRow(data) && Array.isArray(data['accounts']) ? data['accounts'] : null;
    if (!list) throw new Error('Orderly account: the answer has no accounts');
    // The venue finds a wallet whatever the case of its letters, and one wallet can have several accounts.
    // Only the account whose id comes out of this exact address under our broker is the holder's.
    const a = list.find((x): x is Row => isRow(x) && x['account_id'] === accountId);
    if (!a) return none(time);

    const rawPositions = Array.isArray(a['positions']) ? a['positions'] : null;
    if (!rawPositions) throw new Error('Orderly account: the answer has no positions list');
    const positions: VenuePosition[] = [];
    let crossNotional = 0;
    for (const r of rawPositions) {
      const p = isRow(r) ? parsePosition(r, owner, accountId) : null;
      // Unlike the scan, nothing can be left out here: every position counts towards the account's margin.
      if (!p) throw new Error('Orderly account: a position could not be read');
      if (p.qty === 0) continue;
      positions.push(p);
      if (p.margin === 'cross') {
        // The venue's own notional for the position, so that ratio times notional gives its collateral back exactly.
        const notional = numOf((r as Row)['notional']);
        crossNotional += notional !== null ? Math.abs(notional) : Math.abs(p.qty) * p.markPx;
      }
    }
    const collateral = numOf(a['total_collateral_value']);
    const ratio = numOf(a['margin_ratio']);
    const upnl = numOf(a['total_unrealized_pnl']) ?? 0;
    let marginValue: number;
    let marginRatio: number | null;
    if (crossNotional > 0) {
      // With positions open the venue must say how well they are backed. When its own sums are missing
      // (it leaves them empty while its calculator is behind) the account cannot be judged at all.
      if (ratio === null) throw new Error('Orderly account: no margin ratio for an account with positions');
      marginRatio = ratio;
      marginValue = ratio * crossNotional;
    } else {
      if (collateral === null) throw new Error('Orderly account: no collateral figure');
      marginRatio = null;
      marginValue = collateral;
    }
    return { accountId, owner, exists: true, marginValue, marginRatio, balance: (collateral ?? marginValue) - upnl, positions, time };
  }

  /**
   * See the port. Orderly's list has no id per liquidation, no filter by time
   * or broker, and lists every liquidation as several rows: the account that
   * lost the position, then whoever took it over (a liquidator, the insurance
   * fund, or ordinary traders whose positions were reduced against it), then
   * an empty row of the insurance fund. Only the first kind is a liquidation
   * OF somebody. It is told apart by order: a row is the taking-over half when
   * an earlier row of the same market, the same size and the opposite side,
   * from another account, is still unmatched a moment before it.
   *
   * `side` in a row is the direction that account TRADED in, so the position
   * that was liquidated is the opposite: a liquidated long shows as `SHORT`.
   * (Measured against the fills of fourteen liquidated accounts; Orderly's
   * documentation says the reverse.)
   */
  async liquidations(symbol: string, sinceMs: number, opts?: CallOpts): Promise<VenueLiquidation[]> {
    const lane = opts?.lane ?? 'ledger';
    const readFrom = sinceMs - LIQ_LEAD_MS;
    const rows: LiqRow[] = [];
    let bad = 0;
    let newestBad = 0;
    let cursor: string | null = null;
    for (let page = 0; ; page++) {
      if (page >= LIQ_MAX_PAGES) throw new Error(`Orderly liquidations: more than ${LIQ_MAX_PAGES} pages for ${symbol}`);
      const body = { type: 'liquidations', symbol, limit: page === 0 ? LIQ_FIRST_PAGE : LIQ_PAGE, ...(cursor ? { cursor } : {}) };
      const { data } = await this.query(lane, VENUE_WEIGHT.liquidations, body, 'liquidations');
      let oldest = Number.POSITIVE_INFINITY;
      for (const r of rowsOf(data, 'liquidations')) {
        const row = isRow(r) && r['symbol'] === symbol ? parseLiqRow(r) : null;
        if (!row) {
          // The venue lists rows with holes in them (the test network has days-old ones with every
          // figure null). The time on such a row still says how far back the page reaches, and one
          // from before the time asked for is nobody's business: only a hole INSIDE it is worth a word.
          const t = isRow(r) ? numOf(r['timestamp']) : null;
          if (t !== null && t > 0) {
            oldest = Math.min(oldest, t);
            if (t < readFrom) continue;
          }
          bad++;
          newestBad = Math.max(newestBad, t ?? 0);
          continue;
        }
        oldest = Math.min(oldest, row.time);
        rows.push(row);
      }
      cursor = nextCursor(data);
      // Newest first: once a page reaches back past the lead-in, everything wanted has been read.
      if (!cursor || oldest < readFrom) break;
    }
    // The same hole is met on every read until it is older than the time asked for: said once, not every ten seconds.
    const holes = bad > 0 ? `${bad}|${newestBad}` : '';
    if (holes !== (this.liqHoles.get(symbol) ?? '')) {
      this.liqHoles.set(symbol, holes);
      if (bad > 0) this.opts.log.warn('liquidations: rows that could not be read were left out', { symbol, rows: bad });
    }

    // Oldest first, keeping the venue's own order among rows of the same instant.
    rows.reverse();
    rows.sort((a, b) => a.time - b.time);
    const open: LiqRow[] = [];
    const seen = new Map<string, number>();
    const out: VenueLiquidation[] = [];
    for (const row of rows) {
      // The insurance fund's empty row: nothing changed hands.
      if (row.qty === 0) continue;
      // Rows too old to be anybody's other half are let go.
      while (open.length > 0 && row.time - (open[0]?.time ?? 0) > LIQ_PAIR_WINDOW_MS) open.shift();
      const first = open.findIndex((o) => o.qty === row.qty && o.side !== row.side && o.accountId !== row.accountId && row.time - o.time <= LIQ_PAIR_WINDOW_MS);
      if (first !== -1) {
        // The other half of an earlier row: this account TOOK the position, it did not lose one.
        open.splice(first, 1);
        continue;
      }
      open.push(row);
      if (row.time < sinceMs) continue;
      // A wallet of another chain, or an account other than the one this address has under OUR broker
      // (the same wallet trading on another front end): not a liquidation the pool has anything to do with.
      if (!isAddress(row.address) || row.accountId !== this.accountId(row.address)) continue;
      const positionSide = row.side === 'LONG' ? 'short' : 'long';
      // The venue gives no id. Everything it says about the row names it, and rows that are the same in
      // every field (a large position is taken in equal pieces within one millisecond) are told apart by
      // their place among their twins, which is the same on every read.
      const base = `${row.accountId}|${symbol}|${row.time}|${positionSide}|${row.qty}|${row.markPx}`;
      const nth = seen.get(base) ?? 0;
      seen.set(base, nth + 1);
      out.push({ key: `${base}#${nth}`, accountId: row.accountId, owner: row.address, symbol, side: positionSide, qty: row.qty, notional: row.notional, markPx: row.markPx, time: row.time });
    }
    return out;
  }

  /**
   * True only for a log that is the Ledger's own `AccountDepositSol`, for this
   * account, from Solana, carrying exactly this nonce. A node that cannot be
   * read throws: "not credited" must never be said on a failed question, or a
   * rescue that did arrive would be held against the holder.
   */
  async depositCredited(accountId: string, nonce: string): Promise<boolean> {
    if (!ACCOUNT_ID_RE.test(accountId)) throw new Error('depositCredited: not an account id');
    if (!NONCE_RE.test(nonce)) throw new Error('depositCredited: not a deposit nonce');
    const want = BigInt(nonce);
    const rpc = <T>(method: string, params: unknown[]): Promise<T> => evmRpc<T>(this.fetchImpl, this.chainRpc, method, params, 10_000);
    const head = Number.parseInt(await rpc<string>('eth_blockNumber', []), 16);
    if (!Number.isSafeInteger(head) || head < 0) throw new Error("depositCredited: Orderly's chain gave no block number");
    const first = Math.max(0, head - CREDIT_LOOKBACK_BLOCKS);
    let chunk = CREDIT_CHUNK_BLOCKS;
    // Newest blocks first: a credit follows its deposit within seconds, so it is nearly always in the first piece.
    for (let to = head; to >= first; ) {
      const from = Math.max(first, to - chunk + 1);
      let logs: unknown;
      try {
        logs = await rpc<unknown>('eth_getLogs', [{ address: this.ledger, topics: [DEPOSIT_EVENT_TOPIC, accountId], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }]);
      } catch (e) {
        if (!(e instanceof RangeTooLargeError) || chunk <= CREDIT_MIN_CHUNK_BLOCKS) throw e;
        chunk = Math.max(CREDIT_MIN_CHUNK_BLOCKS, Math.floor(chunk / 4));
        continue;
      }
      if (!Array.isArray(logs)) throw new Error("depositCredited: Orderly's chain gave no list of logs");
      for (const lg of logs) if (this.isCreditOf(lg, accountId, want)) return true;
      to = from - 1;
    }
    return false;
  }

  /** The node was asked for exactly this; every part is checked again, because a node can be wrong or lying. */
  private isCreditOf(lg: unknown, accountId: string, nonce: bigint): boolean {
    if (!isRow(lg) || lg['removed'] === true) return false;
    const address = lg['address'];
    const topics = lg['topics'];
    const data = lg['data'];
    if (typeof address !== 'string' || address.toLowerCase() !== this.ledger) return false;
    if (!Array.isArray(topics) || topics.length !== 4) return false;
    if (String(topics[0]).toLowerCase() !== DEPOSIT_EVENT_TOPIC || String(topics[1]).toLowerCase() !== accountId) return false;
    if (typeof data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(data) || data.length !== 2 + 2 * DEPOSIT_DATA_BYTES) return false;
    const word = (i: number): bigint => BigInt(`0x${data.slice(2 + i * 64, 2 + (i + 1) * 64)}`);
    // Words 3 and 4: the chain the money came from, and the nonce the vault there gave the deposit.
    return word(3) === ORDERLY[this.opts.network].solanaChainId && word(4) === nonce;
  }

  async marks(opts?: CallOpts): Promise<Record<string, number>> {
    const { data } = await this.get(opts?.lane ?? 'misc', VENUE_WEIGHT.marks, '/v1/public/futures', 'marks');
    const out: Record<string, number> = {};
    for (const r of rowsOf(data, 'marks')) {
      if (!isRow(r)) continue;
      const symbol = r['symbol'];
      const px = numOf(r['mark_price']);
      if (typeof symbol === 'string' && px !== null && px > 0) out[symbol] = px;
    }
    return out;
  }

  subscribeMarks(on: (marks: Record<string, number>) => void): () => void {
    if (this.closed) return () => undefined;
    if (!this.stream) {
      this.stream = new PriceStream({
        url: this.streamUrl,
        clock: this.opts.clock,
        log: this.opts.log.child('stream'),
        subscribe: { id: 'marks', event: 'subscribe', topic: 'markprices' },
        // The venue pings every ten seconds and keeps a silent client for minutes; a ping of our own keeps the socket in use.
        ping: { event: 'ping' },
        parse: parseMarkPrices,
        ...(this.opts.wsImpl ? { wsImpl: this.opts.wsImpl } : {}),
      });
    }
    const stream = this.stream;
    const off = stream.subscribe(on);
    this.streamUsers++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      off();
      this.streamUsers--;
      // Nobody is listening any more: the socket is closed for good, not left to reconnect for nobody.
      if (this.streamUsers <= 0 && this.stream === stream) {
        stream.close();
        this.stream = null;
        this.streamUsers = 0;
      }
    };
  }

  weightPerMin(): number {
    return this.limiter.used();
  }

  hasBudget(lane: Lane, weight: number): boolean {
    return this.opts.clock.now() >= this.blockedUntil && this.limiter.has(lane, weight);
  }

  close(): void {
    this.closed = true;
    this.stream?.close();
    this.stream = null;
    this.streamUsers = 0;
    if (this.ownsLimiter) this.limiter.stop();
  }

  /* ------------------------------- transport ------------------------------- */

  private query(lane: Lane, weight: number, body: Record<string, unknown>, what: string): Promise<{ data: unknown; sentAt: number }> {
    return this.request(lane, weight, '/v1/public/query', JSON.stringify(body), what);
  }

  private get(lane: Lane, weight: number, path: string, what: string): Promise<{ data: unknown; sentAt: number }> {
    return this.request(lane, weight, path, null, what);
  }

  private async request(lane: Lane, weight: number, path: string, body: string | null, what: string): Promise<{ data: unknown; sentAt: number }> {
    const { clock } = this.opts;
    // Still inside the wait the venue asked for: do not even try.
    if (clock.now() < this.blockedUntil) throw new RateLimitedError();
    await this.limiter.take(lane, weight);
    if (clock.now() < this.blockedUntil) throw new RateLimitedError();
    // Taken after the wait for budget and before the request leaves: nothing in the answer can be newer than this.
    const sentAt = clock.now();
    let status: number;
    let text: string;
    let retryAfter: string | null;
    try {
      const res = await this.fetchImpl(this.api + path, {
        method: body === null ? 'GET' : 'POST',
        headers: body === null ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        ...(body === null ? {} : { body }),
        signal: AbortSignal.timeout(lane === 'critical' || lane === 'state' ? 8_000 : 20_000),
      });
      status = res.status;
      retryAfter = res.headers.get('retry-after');
      text = await res.text();
    } catch (e) {
      throw new Error(`Orderly ${what}: ${errMsg(e)}`);
    }
    if (status === 429) {
      this.backOff(retryAfter);
      throw new RateLimitedError();
    }
    let env: Envelope;
    try {
      env = JSON.parse(text) as Envelope;
    } catch {
      throw new Error(`Orderly ${what}: HTTP ${status}, not JSON`);
    }
    if (!isRow(env)) throw new Error(`Orderly ${what}: HTTP ${status}, not an object`);
    if (status < 200 || status >= 300 || env.success !== true) {
      const code = typeof env.code === 'string' || typeof env.code === 'number' ? String(env.code) : '';
      throw new VenueError(what, status, code, typeof env.message === 'string' ? env.message : '', sentAt);
    }
    this.noteClock(typeof env.ts === 'number' ? env.ts : typeof env.timestamp === 'number' ? env.timestamp : null, sentAt, clock.now());
    return { data: env.data, sentAt };
  }

  /** A 429: halve the budgets for a minute, and send nothing at all until the venue's own wait is over. */
  private backOff(retryAfter: string | null): void {
    this.limiter.penalize();
    const seconds = retryAfter === null ? Number.NaN : Number(retryAfter);
    const waitMs = Number.isFinite(seconds) && seconds > 0 ? Math.min(MAX_RETRY_AFTER_MS, seconds * 1000) : 5_000;
    this.blockedUntil = Math.max(this.blockedUntil, this.opts.clock.now() + waitMs);
    this.opts.log.warn('Orderly answered 429: backing off', { waitMs });
  }

  /**
   * Compares the venue's clock with ours, from the time it stamps on an answer
   * and the middle of our request. Times of liquidations are the venue's; the
   * jobs compare them with our clock, so a large gap is worth a line in the log.
   */
  private noteClock(venueTs: number | null, sentAt: number, receivedAt: number): void {
    if (venueTs === null) return;
    this.skewMs = Math.round(venueTs - (sentAt + receivedAt) / 2);
    if (Math.abs(this.skewMs) > SKEW_WARN_MS && receivedAt - this.skewWarnedAt > 10 * MINUTE) {
      this.skewWarnedAt = receivedAt;
      this.opts.log.warn("this machine's clock and Orderly's disagree", { venueMinusOursMs: this.skewMs, hint: 'check the time sync of this machine' });
    }
  }
}

/** Our broker id is not one the venue knows. The keeper must not start: it would watch nobody and say nothing. */
export class BrokerUnknownError extends Error {
  constructor(brokerId: string, network: string) {
    super(`Orderly (${network}) has no broker with the id "${brokerId}": check BROKER_ID and NETWORK`);
    this.name = 'BrokerUnknownError';
  }
}

function nextCursor(data: unknown): string | null {
  const c = isRow(data) ? data['next_cursor'] : null;
  return typeof c === 'string' && c !== '' ? c : null;
}

function parseLiqRow(r: Row): LiqRow | null {
  const accountId = r['account_id'];
  const address = r['address'];
  const side = r['side'];
  const qty = numOf(r['position_qty']);
  const notional = numOf(r['notional']);
  const markPx = numOf(r['mark_price']);
  const time = numOf(r['timestamp']);
  if (typeof accountId !== 'string' || typeof address !== 'string') return null;
  if (side !== 'LONG' && side !== 'SHORT') return null;
  if (qty === null || notional === null || markPx === null || time === null || !(time > 0)) return null;
  return { accountId: accountId.toLowerCase(), address, side, qty: Math.abs(qty), notional: Math.abs(notional), markPx, time };
}

/** `{ topic: 'markprices', ts, data: [{ symbol, price }] }`, once a second. */
export function parseMarkPrices(message: unknown): Record<string, number> | null {
  if (!isRow(message) || message['topic'] !== 'markprices' || !Array.isArray(message['data'])) return null;
  const out: Record<string, number> = {};
  for (const r of message['data']) {
    if (!isRow(r)) continue;
    const symbol = r['symbol'];
    const px = numOf(r['price']);
    if (typeof symbol === 'string' && px !== null && px > 0) out[symbol] = px;
  }
  return out;
}
