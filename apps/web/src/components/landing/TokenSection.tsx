'use client';

import Link from 'next/link';
import { BRAND } from '@app/shared';
import { LogoMark } from '@/components/brand/Logo';
import { buttonClass } from '@/components/ui/Button';
import { ArrowUpRight } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/primitives';
import { explorerAddress } from '@/lib/env';
import { cx, fmtPct, fmtUsdCompact, shortAddr, toneOf } from '@/lib/format';
import { useToken } from '@/lib/keeper';
import { pct } from '@/lib/rules';

const T = BRAND.cashtag;

export function TokenSection() {
  const { data, isLoading } = useToken();
  const live = !!data?.configured;
  const prelaunch = !!data && data.mode !== 'demo' && !data.configured;
  // Before launch the pool has not reported a fee, so the planned one is shown.
  const fee = pct(data?.feePct || 3);
  const price =
    data?.priceUsd == null
      ? '—'
      : data.priceUsd >= 0.01
        ? `$${data.priceUsd.toFixed(4)}`
        : `$${data.priceUsd.toPrecision(3)}`;
  const change = data?.change24hPct ?? null;

  const facts = [
    `Trades in one Meteora pool, against SOL`,
    `${fee} pool fee on every buy and sell, taken in SOL`,
    'The fee is the pool’s, not a tax in the token: sending it costs nothing extra',
    `Only trades in this pool fund ${BRAND.name}. Trades anywhere else pay it nothing`,
  ];

  const cells: { label: string; value: string; tone?: string }[] = [
    { label: 'Price', value: price },
    { label: '24h', value: fmtPct(change, 2, true), tone: toneOf(change) || undefined },
    { label: 'Market cap', value: fmtUsdCompact(data?.marketCapUsd) },
    { label: '24h volume', value: fmtUsdCompact(data?.volume24hUsd) },
    { label: 'Holders', value: data?.holders == null ? '—' : data.holders.toLocaleString('en-US') },
    { label: 'Pool fee', value: fee },
  ];

  return (
    <section id="token" className="scroll-mt-20 border-y border-deep-700 bg-deep-950">
      <div className="mx-auto grid max-w-6xl gap-12 px-5 py-24 lg:grid-cols-[1fr_1.1fr] lg:items-center">
        <div className="reveal">
          <div className="eyebrow flex items-center gap-2.5 text-signal">
            <span aria-hidden="true" className="h-px w-6 bg-signal/60" />
            The token
          </div>
          <h2 className="display mt-4 flex items-center gap-4 text-4xl text-chalk-100 sm:text-5xl">
            <LogoMark size={64} className="shrink-0 drop-shadow-[0_10px_30px_rgb(255_90_31/0.3)]" />
            {T}
          </h2>
          <p className="mt-6 max-w-md text-base leading-relaxed text-chalk-400">
            Holding it is the whole membership. No staking, no lock-up, no claim button: the balance in your
            wallet decides your tier.
          </p>
          <ul className="mt-7 space-y-3">
            {facts.map((f) => (
              <li key={f} className="flex gap-3 text-sm text-chalk-300">
                <svg width="16" height="16" viewBox="0 0 16 16" className="mt-0.5 shrink-0 text-chalk-500" aria-hidden="true">
                  <path d="M3 8h10" stroke="currentColor" strokeWidth="2" fill="none" />
                </svg>
                {f}
              </li>
            ))}
          </ul>
          <div className="mt-9 flex flex-wrap items-center gap-3">
            {live && data?.buyUrl ? (
              <a href={data.buyUrl} target="_blank" rel="noreferrer" className={buttonClass('primary', 'lg')}>
                Buy on Meteora
                <ArrowUpRight size={16} />
              </a>
            ) : (
              <span className={cx(buttonClass('secondary', 'lg'), 'cursor-default opacity-70')}>
                Launching on Meteora
              </span>
            )}
            <Link href="/rescue" className={buttonClass('ghost', 'lg')}>
              Check my tier
            </Link>
          </div>
        </div>

        <div className="reveal plate shadow-pop">
          <div className="flex items-center justify-between gap-4 border-b border-deep-700 px-5 py-4">
            <span className="num text-sm font-semibold text-chalk-100">{BRAND.ticker} / SOL</span>
            {live && data?.address ? (
              <a
                href={explorerAddress(data.address)}
                target="_blank"
                rel="noreferrer"
                className="num inline-flex items-center gap-1 text-xs text-chalk-500 hover:text-chalk-200"
              >
                {shortAddr(data.address)}
                <ArrowUpRight size={11} />
              </a>
            ) : (
              <span className="text-xs text-warn">
                {data?.mode === 'demo' ? 'Not launched yet · sample figures' : 'Not launched yet'}
              </span>
            )}
          </div>
          <dl className="grid grid-cols-2 gap-px bg-deep-700 sm:grid-cols-3">
            {cells.map((c) => (
              <div key={c.label} className="bg-deep-850 px-5 py-5">
                <dt className="eyebrow">{c.label}</dt>
                <dd className={cx('num mt-2 text-xl', c.tone ?? 'text-chalk-100')}>
                  {isLoading ? <Skeleton className="h-6 w-20" /> : c.value}
                </dd>
              </div>
            ))}
          </dl>
          <p className="border-t border-deep-700 px-5 py-4 text-xs leading-relaxed text-chalk-500">
            {prelaunch
              ? `${T} is not trading yet, so it has no address and no price. Any token using this name today is not ${BRAND.name}. The real address will be shown here at launch.`
              : `Its price is set by trading alone and can fall to almost nothing. Only the address shown here, once launched, is the real ${T}.`}
          </p>
        </div>
      </div>
    </section>
  );
}
