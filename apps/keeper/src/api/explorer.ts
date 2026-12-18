import {
  coinOf,
  usernameKey,
  type ProfileResponse,
  type ProfileView,
  type ProfilesResponse,
  type SearchHit,
  type SearchResponse,
  type TierId,
  type TradeKind,
  type TradeView,
  type TradesResponse,
} from '@app/shared';
import { walletCoverage } from '../core/coverage';
import { PROFILE_KV, type ProfileRow } from '../profile';
import { isAddress } from '../util';
import { PAYMENT_MADE, PAYMENT_VISIBLE, envelope, paymentView, usd, type PaymentRow, type ViewEnv } from './views';

/*
 * The explorer: who is who, and what each wallet did. Built from the database
 * alone, like every other view. Profiles are what wallets signed for; trades
 * are the changes in positions the scan recorded.
 */

/** A base58 fragment: what a search for an address may contain. */
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const SEARCH_HITS = 8;
const PAYMENTS_SHOWN = 50;
/** A liquidation is read from the exchange a little after the position changed, or a little before the scan saw it. */
const LIQ_BEFORE_MS = 120_000;
const LIQ_AFTER_MS = 60_000;

const round = (n: number, places: number): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

function profileOf(row: ProfileRow | undefined | null, address: string): ProfileView {
  return row
    ? { address: row.address, username: row.username, bio: row.bio, x: row.x, createdAt: row.created_ts, updatedAt: row.updated_ts }
    : { address, username: null, bio: '', x: '', createdAt: null, updatedAt: null };
}

const tierOf = (env: ViewEnv, address: string, now: number): TierId | null =>
  (walletCoverage(env, address, now).coverage.tier?.id ?? null) as TierId | null;

/** The wallet a profile page is for: an address as it stands, or the wallet that holds a name. Null for a name nobody has. */
export function resolveId(env: ViewEnv, id: string): string | null {
  if (isAddress(id)) return id;
  const row = env.db.get<{ address: string }>('SELECT address FROM profiles WHERE name_key = ?', usernameKey(id));
  return row?.address ?? null;
}

export function profileView(env: ViewEnv, now: number, address: string): ProfileResponse {
  const { db, cfg } = env;
  const row = db.get<ProfileRow>('SELECT * FROM profiles WHERE address = ?', address);
  const t = db.get<{ n: number; volume: number; pnl: number; first: number | null; last: number | null }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(qty * px), 0) AS volume, COALESCE(SUM(pnl), 0) AS pnl, MIN(ts) AS first, MAX(ts) AS last
     FROM trades WHERE address = ?`,
    address,
  );
  const liq = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM liquidations WHERE address = ?', address);
  const paid = db.get<{ rescues: number; rescued: number; refunded: number }>(
    `SELECT COALESCE(SUM(CASE WHEN kind = 'rescue' THEN 1 ELSE 0 END), 0) AS rescues,
            COALESCE(SUM(CASE WHEN kind = 'rescue' THEN amount ELSE 0 END), 0) AS rescued,
            COALESCE(SUM(CASE WHEN kind = 'refund' THEN amount ELSE 0 END), 0) AS refunded
     FROM sends WHERE destination = ? AND ${PAYMENT_MADE}`,
    address,
  );
  const payments = db.all<PaymentRow>(
    `SELECT s.id, s.kind, s.destination, s.amount, s.status, s.ts_created, s.ts_confirmed, s.sig,
            CASE s.kind WHEN 'rescue' THEN r.coin ELSE q.coin END AS coin
     FROM sends s
     LEFT JOIN rescues r ON s.kind = 'rescue' AND r.id = s.ref_id
     LEFT JOIN refund_queue q ON s.kind = 'refund' AND q.id = s.ref_id
     WHERE s.destination = ? AND ${PAYMENT_VISIBLE} ORDER BY s.id DESC LIMIT ?`,
    address,
    PAYMENTS_SHOWN,
  );
  const refused = db.kvJson<{ reason?: unknown; at?: unknown }>(`${PROFILE_KV.refusedPrefix}${address}`);
  const listening = db.kvGet(PROFILE_KV.listening) === 'yes';

  return {
    ...envelope(env, now),
    profile: profileOf(row, address),
    tier: tierOf(env, address, now),
    stats: {
      trades: t?.n ?? 0,
      volumeUsd: round(t?.volume ?? 0, 2),
      pnlUsd: round(t?.pnl ?? 0, 2),
      firstTradeAt: t?.first ?? null,
      lastTradeAt: t?.last ?? null,
      liquidations: liq?.n ?? 0,
      rescues: paid?.rescues ?? 0,
      rescuedUsd: usd(paid?.rescued),
      refundedUsd: usd(paid?.refunded),
    },
    payments: payments.map(paymentView),
    refused: refused && typeof refused.reason === 'string' && typeof refused.at === 'number' ? { reason: refused.reason, at: refused.at } : null,
    canSave: listening,
    cannotSave: listening ? null : `The keeper has not said it keeps profiles yet (${cfg.mode}). Is it running?`,
  };
}

type TradeRow = {
  id: number;
  address: string;
  symbol: string;
  ts: number;
  kind: string;
  side: string;
  qty: number;
  px: number;
  px_exact: number;
  qty_after: number;
  pnl: number | null;
  leverage: number | null;
  margin_mode: string;
  username: string | null;
  liquidated: number;
};

const KINDS = new Set<string>(['open', 'increase', 'reduce', 'close']);

function tradeView(r: TradeRow): TradeView {
  return {
    id: r.id,
    ts: r.ts,
    address: r.address,
    username: r.username,
    coin: coinOf(r.symbol),
    kind: (KINDS.has(r.kind) ? r.kind : 'open') as TradeKind,
    side: r.side === 'short' ? 'short' : 'long',
    size: r.qty,
    px: r.px,
    pxExact: r.px_exact === 1,
    valueUsd: round(r.qty * r.px, 2),
    sizeAfter: r.qty_after,
    pnlUsd: r.pnl === null ? null : round(r.pnl, 2),
    leverage: r.leverage,
    margin: r.margin_mode === 'isolated' ? 'isolated' : 'cross',
    liquidated: r.liquidated === 1,
  };
}

/** Position changes, newest first: of one wallet, or of everyone when no wallet is named. */
export function tradesView(env: ViewEnv, now: number, address: string | null, cursor: number | null, limit: number): TradesResponse {
  const rows = env.db.all<TradeRow>(
    `SELECT t.*, p.username AS username,
            CASE WHEN t.kind IN ('reduce', 'close') AND EXISTS (
              SELECT 1 FROM liquidations l
              WHERE l.address = t.address AND l.symbol = t.symbol AND l.ts BETWEEN t.ts - ${LIQ_BEFORE_MS} AND t.ts + ${LIQ_AFTER_MS}
            ) THEN 1 ELSE 0 END AS liquidated
     FROM trades t LEFT JOIN profiles p ON p.address = t.address
     WHERE t.id < ? ${address === null ? '' : 'AND t.address = ?'}
     ORDER BY t.id DESC LIMIT ?`,
    ...(address === null ? [cursor ?? Number.MAX_SAFE_INTEGER, limit + 1] : [cursor ?? Number.MAX_SAFE_INTEGER, address, limit + 1]),
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { ...envelope(env, now), items: page.map(tradeView), nextCursor: rows.length > limit && last ? last.id : null };
}

/** The newest profiles, and how many there are. */
export function profilesView(env: ViewEnv, now: number, limit: number): ProfilesResponse {
  const rows = env.db.all<ProfileRow>('SELECT * FROM profiles ORDER BY created_ts DESC, address LIMIT ?', limit);
  const total = env.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM profiles')?.n ?? 0;
  return { ...envelope(env, now), items: rows.map((r) => profileOf(r, r.address)), total };
}

/** LIKE treats % and _ as wildcards: a name may hold an underscore. */
const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Who a search finds: names that start with what was typed, then names that
 * contain it, then wallets whose address starts with it. A whole address is
 * always an answer, whether or not the keeper has seen that wallet.
 */
export function searchView(env: ViewEnv, now: number, raw: string): SearchResponse {
  const { db } = env;
  const q = raw.trim().replace(/^@+/, '');
  const found = new Map<string, ProfileRow | null>();
  const add = (address: string, row: ProfileRow | null): void => {
    if (found.size < SEARCH_HITS && !found.has(address)) found.set(address, row);
  };

  if (q.length >= 2 && q.length <= 44) {
    if (isAddress(q)) add(q, db.get<ProfileRow>('SELECT * FROM profiles WHERE address = ?', q) ?? null);

    const key = likeEscape(usernameKey(q));
    for (const row of db.all<ProfileRow>(`SELECT * FROM profiles WHERE name_key LIKE ? ESCAPE '\\' ORDER BY length(name_key), name_key LIMIT ?`, `${key}%`, SEARCH_HITS)) {
      add(row.address, row);
    }
    if (found.size < SEARCH_HITS) {
      for (const row of db.all<ProfileRow>(`SELECT * FROM profiles WHERE name_key LIKE ? ESCAPE '\\' ORDER BY length(name_key), name_key LIMIT ?`, `%${key}%`, SEARCH_HITS)) {
        add(row.address, row);
      }
    }

    // The start of an address. GLOB keeps capitals apart, which base58 needs, and uses the index.
    if (found.size < SEARCH_HITS && q.length >= 4 && BASE58.test(q)) {
      const addresses = db.all<{ address: string }>(
        `SELECT address FROM profiles WHERE address GLOB ?
         UNION SELECT address FROM positions WHERE address GLOB ?
         UNION SELECT address FROM wallets WHERE address GLOB ?
         UNION SELECT address FROM (SELECT DISTINCT address FROM trades WHERE address GLOB ?)
         ORDER BY address LIMIT ?`,
        `${q}*`,
        `${q}*`,
        `${q}*`,
        `${q}*`,
        SEARCH_HITS,
      );
      for (const a of addresses) add(a.address, db.get<ProfileRow>('SELECT * FROM profiles WHERE address = ?', a.address) ?? null);
    }
  }

  const items: SearchHit[] = [...found].map(([address, row]) => ({
    address,
    username: row?.username ?? null,
    bio: row?.bio ?? '',
    tier: tierOf(env, address, now),
  }));
  return { ...envelope(env, now), items };
}
