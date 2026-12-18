'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import type { TradeView } from '@app/shared';
import { Button } from '@/components/ui/Button';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { TradeIcon } from '@/components/ui/icons';
import { Empty, Skeleton } from '@/components/ui/primitives';
import { IconBadge } from '@/components/ui/tiles';
import { cx, fmtDate, fmtPx, fmtSize, fmtUsd, shortAddr, timeAgo, toneOf } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { getTrades, useTrades } from '@/lib/keeper';

/** The page of one wallet: by its name when it has one, else by its address. */
export const profileHref = (username: string | null | undefined, address: string): string => `/u/${encodeURIComponent(username || address)}`;

/** A number from an address that stays the same for that address. */
function seedOf(address: string): number {
  let h = 2166136261;
  for (let i = 0; i < address.length; i++) {
    h ^= address.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * A picture for a wallet, drawn from its address: two soft tones and an
 * angle. No upload, so nothing to moderate, and the same wallet looks the
 * same everywhere.
 */
export function Avatar({ address, size = 28, className }: { address: string; size?: number; className?: string }) {
  const seed = seedOf(address);
  const a = seed % 360;
  const b = (a + 40 + ((seed >>> 9) % 120)) % 360;
  const angle = (seed >>> 17) % 360;
  return (
    <span
      aria-hidden="true"
      className={cx('inline-block shrink-0 rounded-full ring-2 ring-paper-850', className)}
      style={{ width: size, height: size, background: `linear-gradient(${angle}deg, oklch(0.8 0.11 ${a}), oklch(0.6 0.13 ${b}))` }}
    />
  );
}

/** A wallet as a link to its page: the name where there is one, the short address where there is not. */
export function UserLink({ address, username, className, avatar = true }: { address: string; username: string | null; className?: string; avatar?: boolean }) {
  return (
    <Link
      href={profileHref(username, address)}
      title={username ? `${username} · ${address}` : address}
      className={cx('inline-flex min-w-0 items-center gap-2 underline decoration-transparent underline-offset-4 hover:decoration-paper-500', className)}
    >
      {avatar && <Avatar address={address} size={20} />}
      {username ? <span className="truncate font-medium text-ink-100">{username}</span> : <span className="num truncate text-ink-200">{shortAddr(address, 4, 4)}</span>}
    </Link>
  );
}

const ACTION: Record<TradeView['kind'], string> = { open: 'Opened', increase: 'Added to', reduce: 'Reduced', close: 'Closed' };

/** "Opened long", "Closed short", "Liquidated long". */
export function tradeAction(t: TradeView): string {
  return `${t.liquidated ? 'Liquidated' : ACTION[t.kind]} ${t.side}`;
}

/** The colour a trade is told in: red for a liquidation, else the side's own. */
const actionTone = (t: TradeView): string => (t.liquidated ? 'text-down' : t.side === 'long' ? 'text-up' : 'text-down');

/** The grid a trade row is laid on, in a wide tile only. With `who`, a column for the wallet. */
const COLS = (who: boolean): string =>
  who
    ? '@2xl:grid-cols-[5.5rem_minmax(0,1fr)_minmax(0,1.7fr)_minmax(0,0.75fr)_minmax(0,0.75fr)]'
    : '@2xl:grid-cols-[5.5rem_minmax(0,1.8fr)_minmax(0,0.75fr)_minmax(0,0.75fr)]';

/**
 * Position changes, newest first, as soft rows. `showUser` adds who it was,
 * for a list of everyone's. A price with ≈ is the mark at the keeper's look,
 * not the fill.
 */
export function TradeList({
  items,
  loading,
  failed,
  showUser = false,
  empty,
  now,
  footer,
}: {
  items: TradeView[] | undefined;
  loading: boolean;
  failed: boolean;
  showUser?: boolean;
  empty: ReactNode;
  now: number | null;
  footer?: ReactNode;
}) {
  if (loading) {
    return (
      <div className="space-y-2 p-1" aria-busy="true">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-12 w-full rounded-[16px]" />
        ))}
      </div>
    );
  }
  if (failed || !items) return <Empty title="Unavailable right now">The history did not load. The page retries on its own.</Empty>;
  if (items.length === 0) {
    return (
      <Empty
        title="Nothing yet"
        icon={
          <IconBadge tint="sky">
            <TradeIcon size={18} />
          </IconBadge>
        }
      >
        {empty}
      </Empty>
    );
  }

  return (
    // Laid out by the width of the tile it is in, not of the window: the same list sits full width on a profile and beside a column on the explorer.
    <div className="@container">
      <div className={cx('hidden gap-4 px-3 pb-1.5 text-[12px] font-medium text-ink-500 @2xl:grid', COLS(showUser))}>
        <span>When</span>
        {showUser && <span>Who</span>}
        <span>Trade</span>
        <span className="text-right">Value</span>
        <span className="text-right">Profit</span>
      </div>
      <ol className="space-y-0.5">
        {items.map((t) => {
          const when = now === null ? fmtDate(t.ts) : timeAgo(t.ts, now);
          const profit = t.pnlUsd === null ? '—' : fmtUsd(t.pnlUsd, { sign: true });
          const profitTone = t.pnlUsd === null ? 'text-ink-500' : toneOf(t.pnlUsd, 2, 'text-ink-400');
          const price = (
            <span title={t.pxExact ? 'Worked out from the position’s average entry price' : 'The mark price when the keeper saw the change, not the fill itself'}>
              {!t.pxExact && <span className="text-ink-500">≈ </span>}
              {fmtPx(t.px)}
            </span>
          );
          const action = (
            <span className="block min-w-0 truncate">
              <span className={cx('font-medium', actionTone(t))}>{tradeAction(t)}</span>
              <span className="ml-1.5 font-medium text-ink-100">{t.coin}</span>
              {t.leverage !== null && <span className="num ml-1.5 text-[12px] text-ink-500">{Math.round(t.leverage)}×</span>}
            </span>
          );
          return (
            <li key={t.id} className="rounded-[16px] transition-colors hover:bg-paper-800">
              {/* Narrow: the trade and its value on top, who and when under it. */}
              <div className="flex items-center gap-3 px-3 py-2.5 text-[13px] @2xl:hidden">
                <CoinLogo coin={t.coin} size={26} />
                <div className="min-w-0 flex-1">
                  {action}
                  <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] text-ink-500">
                    {showUser && (
                      <>
                        <UserLink address={t.address} username={t.username} avatar={false} />
                        <span aria-hidden="true">·</span>
                      </>
                    )}
                    <span className="shrink-0" title={new Date(t.ts).toLocaleString()}>
                      {when}
                    </span>
                  </div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="num text-ink-100">{fmtUsd(t.valueUsd)}</div>
                  <div className={cx('num mt-0.5 text-[12px]', profitTone)}>{profit}</div>
                </div>
              </div>

              {/* Wide: one line, the size and price under the trade. */}
              <div className={cx('hidden items-center gap-4 px-3 py-2.5 text-[13px] @2xl:grid', COLS(showUser))}>
                <span className="whitespace-nowrap text-ink-400" title={new Date(t.ts).toLocaleString()}>
                  {when}
                </span>
                {showUser && (
                  <span className="min-w-0">
                    <UserLink address={t.address} username={t.username} />
                  </span>
                )}
                <span className="flex min-w-0 items-center gap-2.5">
                  <CoinLogo coin={t.coin} size={26} />
                  <span className="min-w-0">
                    {action}
                    <span className="num block truncate text-[12px] text-ink-500">
                      {fmtSize(t.size)} at {price}
                    </span>
                  </span>
                </span>
                <span className="num text-right text-ink-100">{fmtUsd(t.valueUsd)}</span>
                <span className={cx('num text-right', profitTone)}>{profit}</span>
              </div>
            </li>
          );
        })}
      </ol>
      {footer}
    </div>
  );
}

/**
 * The trades of one wallet, or of everyone when no wallet is named: the newest
 * page keeps itself up to date, and older pages are added below it on request.
 * Give it a `key` of the wallet, so one wallet's older pages never show under another.
 */
export function TradeFeed({ address, showUser = false, empty }: { address: string | null; showUser?: boolean; empty: ReactNode }) {
  const now = useNow(15_000);
  const first = useTrades(address);
  // Older pages, and the newest page as it stood when the first of them was asked for, so nothing falls between the two.
  const [older, setOlder] = useState<{ items: TradeView[]; next: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const next = older ? older.next : (first.data?.nextCursor ?? null);
  let items = first.data?.items;
  if (items && older) {
    const seen = new Set(items.map((t) => t.id));
    items = [...items, ...older.items.filter((t) => !seen.has(t.id))].sort((a, b) => b.id - a.id);
  }

  const more = async (): Promise<void> => {
    if (next === null || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const page = await getTrades(address, next);
      setOlder((prev) => ({ items: [...(prev?.items ?? first.data?.items ?? []), ...page.items], next: page.nextCursor }));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <TradeList
      items={items}
      loading={first.isLoading}
      failed={first.isError}
      showUser={showUser}
      empty={empty}
      now={now}
      footer={
        next !== null ? (
          <div className="flex items-center justify-center gap-3 pt-3 pb-1">
            <Button size="sm" variant="secondary" loading={busy} onClick={() => void more()}>
              Show older
            </Button>
            {failed && <span className="text-[12.5px] text-warn">That did not load. Try again.</span>}
          </div>
        ) : undefined
      }
    />
  );
}
