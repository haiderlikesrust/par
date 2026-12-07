'use client';

import { BRAND } from '@app/shared';
import { ModeNote } from '@/components/layout/ModeBadge';
import { Skeleton } from '@/components/ui/primitives';
import { cx, fmtUsdCompact } from '@/lib/format';
import { usePool, usePrelaunch } from '@/lib/keeper';

export function LiveStats() {
  const { data, isLoading, isError } = usePool();
  const prelaunch = usePrelaunch();

  const stats: { label: string; value: string; sub: string }[] = [
    {
      label: 'In the pool',
      value: data ? fmtUsdCompact(data.protection.balanceUsd + data.refund.balanceUsd) : '—',
      sub: 'USDC in a public Solana wallet',
    },
    {
      label: 'Rescues sent',
      value: data ? data.totals.rescues.toLocaleString('en-US') : '—',
      sub: data ? `${fmtUsdCompact(data.totals.rescuedUsd)} in margin` : ' ',
    },
    {
      label: 'Refunded',
      value: data ? fmtUsdCompact(data.totals.refundedUsd) : '—',
      sub: data ? `${data.refund.waiting} waiting in the queue` : ' ',
    },
    {
      label: 'Holders covered',
      value: data ? data.totals.holdersCovered.toLocaleString('en-US') : '—',
      sub: 'holding a tier right now',
    },
  ];

  return (
    <section aria-label="Pool figures" className="relative border-y border-deep-700 bg-deep-950">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{ background: 'radial-gradient(40% 120% at 12% 50%, rgb(255 90 31 / 0.05), transparent)' }}
      />
      <div className="relative mx-auto max-w-6xl px-5">
        <dl className="grid grid-cols-2 divide-deep-700 lg:grid-cols-4 lg:divide-x">
          {stats.map((s, i) => (
            <div key={s.label} className={cx('py-8', i > 0 && 'lg:pl-8', i % 2 === 1 && 'pl-5 lg:pl-8')}>
              <dt className="eyebrow">{s.label}</dt>
              <dd className={cx('num mt-2 text-3xl sm:text-[2.6rem] sm:leading-none', i === 0 ? 'text-signal' : 'text-chalk-100')}>
                {isLoading ? <Skeleton className="h-9 w-28" /> : isError ? '—' : s.value}
              </dd>
              <dd className="mt-1.5 text-xs text-chalk-500">{s.sub}</dd>
            </div>
          ))}
        </dl>
        <ModeNote className="border-t border-deep-700 py-3 text-xs text-warn" />
        {prelaunch && (
          <p className="border-t border-deep-700 py-3 text-xs text-chalk-400" role="status">
            These are real figures, not samples. They start to move when {BRAND.cashtag} launches and its fees reach the pool.
          </p>
        )}
      </div>
    </section>
  );
}
