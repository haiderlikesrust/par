'use client';

import Link from 'next/link';
import { BRAND } from '@app/shared';
import { LogoGlyph } from '@/components/brand/Logo';
import { buttonClass } from '@/components/ui/Button';
import { ArrowUpRight } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/primitives';
import { Tile } from '@/components/ui/tiles';
import { explorerAddress } from '@/lib/env';
import { cx, fmtPct, fmtUsdCompact, shortAddr, toneOf } from '@/lib/format';
import { useToken } from '@/lib/keeper';
import { pct } from '@/lib/rules';
import { Band } from './parts';

const T = BRAND.cashtag;

export function TokenSection() {
  const { data, isLoading } = useToken();
  const live = !!data?.configured;
  const prelaunch = !!data && data.mode !== 'demo' && !data.configured;
  // Before launch the pool has not reported a fee, so the planned one is shown.
  const fee = pct(data?.feePct || 0.3);
  const price =
    data?.priceUsd == null
      ? '—'
      : data.priceUsd >= 0.01
        ? `$${data.priceUsd.toFixed(4)}`
        : `$${data.priceUsd.toPrecision(3)}`;
  const change = data?.change24hPct ?? null;

  const facts = [
    `Trades on pump.fun, against SOL`,
    `pump.fun pays a ${fee} creator fee on every buy and sell, in SOL`,
    'The fee is the pool’s, not a tax in the token: sending it costs nothing extra',
    `Only trades in this pool fund ${BRAND.name}. Trades anywhere else pay it nothing`,
  ];

  const cells: { label: string; value: string; tone?: string }[] = [
    { label: 'Price', value: price },
    { label: '24h', value: fmtPct(change, 2, true), tone: toneOf(change) || undefined },
    { label: 'Market cap', value: fmtUsdCompact(data?.marketCapUsd) },
    { label: '24h volume', value: fmtUsdCompact(data?.volume24hUsd) },
    { label: 'Holders', value: data?.holders == null ? '—' : data.holders.toLocaleString('en-US') },
    { label: 'Creator fee', value: fee },
  ];

  return (
    <Band id="token">
      <div className="grid gap-4 lg:grid-cols-12">
        <Tile pad="lg" className="reveal flex flex-col lg:col-span-5">
          <div className="flex items-center gap-4">
            <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-[18px] bg-iris text-brand">
              <LogoGlyph style={{ width: 32, height: 32 }} />
            </span>
            <div>
              <h2 className="text-[30px] leading-none font-semibold tracking-[-0.035em] text-ink-100">{T}</h2>
              <p className="mt-1.5 text-[13px] text-ink-500">The token</p>
            </div>
          </div>
          <p className="mt-6 text-[15px] leading-relaxed text-ink-400">
            Holding it is the whole membership. No staking, no lock-up, no claim button: the balance in your
            wallet decides your tier.
          </p>
          <ul className="mt-6 space-y-2">
            {facts.map((f) => (
              <li key={f} className="flex gap-3 rounded-[14px] bg-paper-750 px-3.5 py-2.5 text-[13.5px] leading-snug text-ink-300">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="mt-0.5 shrink-0 text-brand" aria-hidden="true">
                  <path d="M3 8.5 6.5 12 13 4.5" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {f}
              </li>
            ))}
          </ul>
          <div className="mt-auto flex flex-wrap items-center gap-2 pt-7">
            {live && data?.buyUrl ? (
              <a href={data.buyUrl} target="_blank" rel="noreferrer" className={buttonClass('primary', 'md')}>
                Buy on pump.fun
                <ArrowUpRight size={16} />
              </a>
            ) : (
              <span className={cx(buttonClass('secondary', 'md'), 'cursor-default opacity-70')}>
                Launching on pump.fun
              </span>
            )}
            <Link href="/rescue" className={buttonClass('ghost', 'md')}>
              Check my tier
            </Link>
          </div>
        </Tile>

        <Tile tint="iris" pad="lg" className="reveal flex flex-col lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="num text-[15px] font-semibold text-ink-100">{BRAND.ticker} / SOL</span>
            {live && data?.address ? (
              <a
                href={explorerAddress(data.address)}
                target="_blank"
                rel="noreferrer"
                className="mono inline-flex h-8 items-center gap-1 rounded-full bg-paper-850/80 px-3 text-[12px] text-ink-400 hover:text-ink-100"
              >
                {shortAddr(data.address)}
                <ArrowUpRight size={11} />
              </a>
            ) : (
              <span className="inline-flex h-7 items-center rounded-full bg-butter px-3 text-[12px] font-medium text-butter-ink">
                {data?.mode === 'demo' ? 'Not launched yet · sample figures' : 'Not launched yet'}
              </span>
            )}
          </div>
          <dl className="mt-6 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {cells.map((c) => (
              <div key={c.label} className="rounded-[18px] bg-paper-850/80 px-4 py-4">
                <dt className="text-[12.5px] text-ink-500">{c.label}</dt>
                <dd className={cx('num mt-1.5 text-[22px] font-semibold tracking-[-0.02em]', c.tone ?? 'text-ink-100')}>
                  {isLoading ? <Skeleton className="h-6 w-20" /> : c.value}
                </dd>
              </div>
            ))}
          </dl>
          {/* where the money goes: the token's fees end up in the pool */}
          <div className="mt-6 rounded-[20px] bg-paper-850/80 p-4">
            <div className="text-[12.5px] text-ink-500">Where its fees go</div>
            <ol className="mt-3 flex flex-wrap items-center gap-2 text-[13px] font-medium text-ink-200">
              {['Buys and sells', 'Fees, in SOL', 'Swapped to USDC', 'Rescues and refunds'].map((step, i, all) => (
                <li key={step} className="flex items-center gap-2">
                  <span className={cx('inline-flex h-8 items-center rounded-full px-3', i === all.length - 1 ? 'bg-brand text-brand-ink' : 'bg-paper-750')}>
                    {step}
                  </span>
                  {i < all.length - 1 && (
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="text-ink-500" aria-hidden="true">
                      <path d="M3 8h10m-4-4 4 4-4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  )}
                </li>
              ))}
            </ol>
          </div>
          <p className="mt-auto pt-6 text-[12.5px] leading-relaxed text-ink-500">
            {prelaunch
              ? `${T} is not trading yet, so it has no address and no price. Any token using this name today is not ${BRAND.name}. The real address will be shown here at launch.`
              : `Its price is set by trading alone and can fall to almost nothing. Only the address shown here, once launched, is the real ${T}.`}
          </p>
        </Tile>
      </div>
    </Band>
  );
}
