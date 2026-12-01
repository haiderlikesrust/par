'use client';

import { ModeNote } from '@/components/layout/ModeBadge';
import { Skeleton } from '@/components/ui/primitives';
import { fmtUsdCompact } from '@/lib/format';
import { usePool, usePrelaunch } from '@/lib/keeper';

export function LiveStats() {
  const { data, isLoading, isError } = usePool();
  const prelaunch = usePrelaunch();

  const stats: { label: string; value: string; sub: string }[] = [
    {
      label: 'In the pool',
      value: data ? fmtUsdCompact(data.protection.balanceUsd + data.refund.balanceUsd) : '—',
      sub: 'USDC on Hyperliquid',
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
    <section aria-label="Pool figures" className="border-y border-ink-700 bg-ink-950">
      <div className="mx-auto max-w-6xl px-5">
        <dl className="grid grid-cols-2 divide-ink-700 lg:grid-cols-4 lg:divide-x">
          {stats.map((s, i) => (
            <div key={s.label} className={`py-7 ${i > 0 ? 'lg:pl-8' : ''} ${i % 2 === 1 ? 'pl-5 lg:pl-8' : ''}`}>
              <dt className="eyebrow">{s.label}</dt>
              <dd className="num mt-2 text-3xl text-fog-100 sm:text-4xl">
                {isLoading ? <Skeleton className="h-9 w-28" /> : isError ? '—' : s.value}
              </dd>
              <dd className="mt-1.5 text-xs text-fog-500">{s.sub}</dd>
            </div>
          ))}
        </dl>
        <ModeNote className="border-t border-ink-700 py-3 text-xs text-warn" />
        {prelaunch && (
          <p className="border-t border-ink-700 py-3 text-xs text-fog-400" role="status">
            These are real figures, not samples. They start to move when $PARRY launches and its fees reach the pool.
          </p>
        )}
      </div>
    </section>
  );
}
