'use client';

import Link from 'next/link';
import { ArrowUpRight } from '@/components/ui/icons';
import { fmtUsdCompact } from '@/lib/format';
import { usePool, useToken } from '@/lib/keeper';

/**
 * The pool, live, in the header: the one number that says whether the
 * Shield has anything behind it. Links to the full breakdown.
 */
export function PoolPill() {
  const { data, isLoading, isError } = usePool();
  if (isError) return null;
  const total = data ? data.protection.balanceUsd + data.refund.balanceUsd : null;

  return (
    <Link
      href="/shield"
      title="USDC in the protection and refund pools"
      className="group hidden h-9 items-center gap-2.5 rounded-full border border-ink-600 bg-ink-850 pr-3.5 pl-3 transition-colors hover:border-lime/40 lg:flex"
    >
      <span className="relative flex h-2 w-2" aria-hidden="true">
        {!data?.paused && (
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-lime opacity-50" />
        )}
        <span className={`relative h-2 w-2 rounded-full ${data?.paused ? 'bg-warn' : 'bg-lime'}`} />
      </span>
      <span className="text-[11px] tracking-[0.12em] text-fog-500 uppercase">Pool</span>
      <span className="num text-[13px] text-fog-100">
        {isLoading || total == null ? (
          <span className="inline-block h-3.5 w-12 animate-pulse-soft rounded-xs bg-ink-700 align-middle" />
        ) : (
          fmtUsdCompact(total)
        )}
      </span>
    </Link>
  );
}

/** Where to get the token: Montra once it is live, the token section before that. */
export function BuyLink() {
  const { data } = useToken();
  const className =
    'hidden h-9 items-center gap-1.5 rounded-md border border-lime/35 px-3.5 text-[13px] font-semibold text-lime transition-colors hover:border-lime/70 hover:bg-lime-900 xl:inline-flex';

  if (data?.configured && data.buyUrl) {
    return (
      <a href={data.buyUrl} target="_blank" rel="noreferrer" className={className}>
        Buy $PARRY
        <ArrowUpRight size={14} />
      </a>
    );
  }
  return (
    <Link href="/#token" className={className}>
      $PARRY
    </Link>
  );
}
