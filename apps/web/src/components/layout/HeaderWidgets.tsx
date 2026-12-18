'use client';

import Link from 'next/link';
import { cx, fmtUsdCompact } from '@/lib/format';
import { usePool } from '@/lib/keeper';

/**
 * The pool, live, in the header: the one number that says whether a lift
 * has anything behind it. Links to the full breakdown.
 */
export function PoolReadout() {
  const { data, isLoading, isError } = usePool();
  if (isError) return null;
  const total = data ? data.protection.balanceUsd + data.refund.balanceUsd : null;
  const paused = !!data?.paused;

  return (
    <Link
      href="/rescue"
      title="USDC in the protection and refund pools"
      // From a laptop up: below that the wallet button has the side to itself.
      className="group hidden h-10 shrink-0 items-center gap-2 rounded-full border border-paper-700/80 bg-paper-850 pr-4 pl-3.5 shadow-soft transition-colors hover:border-paper-600 lg:flex"
    >
      <span className="relative flex h-2 w-2" aria-hidden="true">
        {!paused && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-50" />}
        <span className={cx('relative h-2 w-2 rounded-full', paused ? 'bg-warn' : 'bg-up')} />
      </span>
      <span className="text-[12.5px] text-ink-500">Pool</span>
      <span className="num text-[13.5px] font-semibold text-ink-100">
        {isLoading || total == null ? (
          <span className="inline-block h-3.5 w-12 animate-pulse-soft rounded-xs bg-paper-700 align-middle" />
        ) : (
          fmtUsdCompact(total)
        )}
      </span>
    </Link>
  );
}
