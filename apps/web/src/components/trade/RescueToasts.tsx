'use client';

import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { RescueView } from '@app/shared';
import { RescueIcon } from '@/components/ui/icons';
import { IconBadge } from '@/components/ui/tiles';
import { explorerTx } from '@/lib/env';
import { cx, fmtUsd, shortAddr } from '@/lib/format';
import { getPositions, useRescues } from '@/lib/keeper';
import { useWallet } from '@/lib/wallet';
import { CloseIcon } from './chart/icons';
import { useChartPrefs } from './chart/prefs';
import { freshLifts, sideOf } from './lifts';

/**
 * A small card in the corner of the trading screen when the pool has just
 * rescued someone: whose position, how much, and a link to the payment. One
 * at a time, gone on its own after a few seconds, and switched off for good
 * from the card itself or from the chart's "Traders" menu.
 */

interface Toast {
  rescue: RescueView;
  side: 'long' | 'short' | null;
}

const SHOWN_MS = 8_000;
/** Never a long parade: when more arrive at once, the newest few are shown. */
const MAX_WAITING = 3;
const POSITIONS = 200;

/** A finger's worth of room around a line of small text, without moving anything. */
const TAP = 'relative after:absolute after:-inset-x-1.5 after:-inset-y-3';

export function RescueToasts() {
  const on = useChartPrefs((s) => s.lifts);
  return on ? <Live /> : null;
}

function Live() {
  const { data } = useRescues();
  const client = useQueryClient();
  const seen = useRef<ReadonlySet<number> | null>(null);
  const [waiting, setWaiting] = useState<Toast[]>([]);
  const [held, setHeld] = useState(false);

  const announce = useEffectEvent(async (fresh: RescueView[]) => {
    // A rescue does not say which way the position faces, so the open positions are looked at once. Without them it still shows.
    const positions = await client
      .fetchQuery({ queryKey: ['keeper', 'positions', POSITIONS], queryFn: () => getPositions(POSITIONS), staleTime: 5_000, retry: false })
      .catch(() => null);
    const next = fresh.map((rescue) => ({ rescue, side: positions ? sideOf(rescue, positions.items) : null }));
    setWaiting((w) => [...w, ...next].slice(-MAX_WAITING));
  });

  useEffect(() => {
    if (!data) return;
    const news = freshLifts(seen.current, data.items, data.asOf);
    seen.current = news.seen;
    if (news.fresh.length > 0) void announce(news.fresh);
  }, [data]);

  const current = waiting[0];
  const id = current?.rescue.id;
  const dismiss = (gone: number) => {
    setHeld(false);
    setWaiting((w) => w.filter((t) => t.rescue.id !== gone));
  };

  // It leaves on its own, but not from under a pointer or the keyboard.
  useEffect(() => {
    if (id == null || held) return;
    const timer = setTimeout(() => setWaiting((w) => w.filter((t) => t.rescue.id !== id)), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [id, held]);

  return (
    // The region is always there, so a screen reader hears what is put into it. Above the phone's tab bar, beside the rail elsewhere.
    <div
      role="status"
      className="pointer-events-none fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+5.25rem)] z-[46] md:inset-x-auto md:bottom-5 md:left-[calc(76px+1rem)]"
    >
      {current && (
        <div
          key={current.rescue.id}
          onMouseEnter={() => setHeld(true)}
          onMouseLeave={() => setHeld(false)}
          onFocus={() => setHeld(true)}
          onBlur={() => setHeld(false)}
          className="pointer-events-auto animate-rise"
        >
          <Card toast={current} demo={data?.mode === 'demo'} onDismiss={() => dismiss(current.rescue.id)} />
        </div>
      )}
    </div>
  );
}

function Card({ toast: { rescue: r, side }, demo, onDismiss }: { toast: Toast; demo: boolean; onDismiss: () => void }) {
  const me = useWallet().address;
  const setLifts = useChartPrefs((s) => s.setLifts);
  const mine = !!me && me === r.address;
  const what = `${r.coin ?? 'cross'} ${side ?? 'position'}`;
  const link = cx(TAP, 'font-medium text-iris-ink underline decoration-iris-ink/30 underline-offset-4 hover:decoration-iris-ink');

  return (
    <div className="flex items-start gap-3 rounded-[20px] border border-paper-700/80 bg-paper-850 p-3.5 shadow-pop md:w-[21rem]">
      <IconBadge tint="iris">
        <RescueIcon size={17} />
      </IconBadge>
      <div className="min-w-0 flex-1">
        <p className="text-[13.5px] leading-snug text-ink-200">
          <span className="font-semibold text-ink-100">{mine ? `Your ${what} was just lifted` : `Just lifted: ${what}`}</span>
          {demo && <span className="ml-1.5 text-[11.5px] text-butter-ink">Sample</span>}
        </p>
        <p className="mt-0.5 text-[13px] text-ink-400">
          <span className="num font-semibold text-brand-400">+{fmtUsd(r.amountUsd)}</span> margin from the pool
          {!mine && (
            <>
              {' '}
              to <span className="num">{shortAddr(r.address, 4, 4)}</span>
            </>
          )}
        </p>
        <p className="mt-2 flex items-center gap-4 text-[12.5px] whitespace-nowrap">
          {/* A sample payment has no transaction on Solana to open, so it goes to the site's own list. */}
          {r.txHash && !demo ? (
            <a href={explorerTx(r.txHash)} target="_blank" rel="noreferrer" className={link}>
              See payment
            </a>
          ) : (
            <Link href="/proof" className={link}>
              See payment
            </Link>
          )}
          <button type="button" onClick={() => setLifts(false)} className={cx(TAP, 'text-ink-500 transition-colors hover:text-ink-200')}>
            Stop showing
          </button>
        </p>
      </div>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="-mt-1 -mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-400 transition-colors hover:bg-paper-750 hover:text-ink-100"
      >
        <CloseIcon size={13} />
      </button>
    </div>
  );
}
