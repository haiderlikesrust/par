'use client';

import Link from 'next/link';
import { BRAND } from '@app/shared';
import { ArrowUpRight } from '@/components/ui/icons';
import { cx, fmtUsdCompact } from '@/lib/format';
import { usePool, useToken } from '@/lib/keeper';

/**
 * The pool, live, in the header: the one number that says whether a Mayday
 * call has anything behind it. Links to the full breakdown.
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
      className="group hidden h-9 shrink-0 items-center gap-2 rounded-full border border-deep-700/80 bg-deep-850/60 pr-3.5 pl-3 transition-colors hover:border-deep-600 lg:flex"
    >
      <span className="relative flex h-2 w-2" aria-hidden="true">
        {!paused && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-50" />}
        <span className={cx('relative h-2 w-2 rounded-full', paused ? 'bg-warn' : 'bg-up')} />
      </span>
      <span className="eyebrow !text-[10px]">Pool</span>
      <span className="num text-[13px] text-chalk-100">
        {isLoading || total == null ? (
          <span className="inline-block h-3.5 w-12 animate-pulse-soft rounded-xs bg-deep-700 align-middle" />
        ) : (
          fmtUsdCompact(total)
        )}
      </span>
    </Link>
  );
}

/** Where to get the token: its pool once it is live, the token section before that. */
export function BuyLink() {
  const { data } = useToken();
  const className =
    'hidden h-9 shrink-0 items-center gap-1.5 rounded-full bg-signal/12 px-4 text-[13px] font-semibold text-signal-400 transition-colors hover:bg-signal/20 xl:inline-flex';

  if (data?.configured && data.buyUrl) {
    return (
      <a href={data.buyUrl} target="_blank" rel="noreferrer" className={className}>
        Buy {BRAND.cashtag}
        <ArrowUpRight size={14} />
      </a>
    );
  }
  return (
    <Link href="/#token" className={className}>
      {BRAND.cashtag}
    </Link>
  );
}
