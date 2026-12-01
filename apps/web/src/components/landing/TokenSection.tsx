'use client';

import Image from 'next/image';
import Link from 'next/link';
import { buttonClass } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/primitives';
import { MONTRA_URL } from '@/lib/env';
import { cx, fmtPct, fmtUsdCompact, shortAddr } from '@/lib/format';
import { useToken } from '@/lib/keeper';

const FACTS = [
  'Paired with HYPE on Montra, in its own Uniswap v4 pool',
  'Whole supply seeded as liquidity and locked for good',
  'No owner, no mint, no transfer tax, no blacklist',
  '3% fee on every buy and sell funds the pool',
];

export function TokenSection() {
  const { data, isLoading } = useToken();
  const live = !!data?.configured;
  const prelaunch = !!data && data.mode !== 'demo' && !data.configured;
  const price =
    data?.priceUsd == null
      ? '—'
      : data.priceUsd >= 0.01
        ? `$${data.priceUsd.toFixed(4)}`
        : `$${data.priceUsd.toPrecision(3)}`;
  const change = data?.change24hPct ?? null;

  const cells: { label: string; value: string; tone?: string }[] = [
    { label: 'Price', value: price },
    {
      label: '24h',
      value: fmtPct(change, 2, true),
      tone: change == null ? undefined : change >= 0 ? 'text-up' : 'text-down',
    },
    { label: 'Market cap', value: fmtUsdCompact(data?.marketCapUsd) },
    { label: '24h volume', value: fmtUsdCompact(data?.volume24hUsd) },
    { label: 'Holders', value: data?.holders == null ? '—' : data.holders.toLocaleString('en-US') },
    // Before launch the pool has not reported a fee, so the planned one is shown.
    { label: 'Pool fee', value: `${data?.feePct || 3}%` },
  ];

  return (
    <section id="token" className="scroll-mt-20 border-y border-ink-700 bg-ink-950">
      <div className="mx-auto grid max-w-6xl gap-12 px-5 py-24 lg:grid-cols-[1fr_1.1fr] lg:items-center">
        <div className="reveal">
          <div className="eyebrow flex items-center gap-2.5 text-lime">
            <span aria-hidden="true" className="h-px w-6 bg-lime/60" />
            The token
          </div>
          <h2 className="display mt-3 flex items-center gap-3 text-5xl text-fog-100 sm:text-6xl">
            <Image
              src="/brand/parry-coin.webp"
              alt=""
              width={104}
              height={104}
              className="-ml-2 h-[88px] w-[88px] shrink-0 drop-shadow-[0_10px_30px_rgb(200_255_46/0.25)] sm:h-[104px] sm:w-[104px]"
            />
            $PARRY
          </h2>
          <p className="mt-6 max-w-md text-base leading-relaxed text-fog-400">
            Holding it is the whole membership. No staking, no lock-up, no claim button: the
            balance in your wallet decides your tier.
          </p>
          <ul className="mt-7 space-y-3">
            {FACTS.map((f) => (
              <li key={f} className="flex gap-3 text-sm text-fog-300">
                <svg width="16" height="16" viewBox="0 0 16 16" className="mt-0.5 shrink-0 text-lime" aria-hidden="true">
                  <path d="M3 8.5 6.5 12 13 4.5" stroke="currentColor" strokeWidth="2" fill="none" />
                </svg>
                {f}
              </li>
            ))}
          </ul>
          <div className="mt-9 flex flex-wrap items-center gap-3">
            {live && data?.buyUrl ? (
              <a href={data.buyUrl} target="_blank" rel="noreferrer" className={buttonClass('primary', 'lg')}>
                Buy on Montra
              </a>
            ) : (
              <span className={cx(buttonClass('secondary', 'lg'), 'cursor-default opacity-70')}>
                Launching on Montra
              </span>
            )}
            <Link href="/shield" className={buttonClass('ghost', 'lg')}>
              Check my tier
            </Link>
          </div>
        </div>

        <div className="reveal surface overflow-hidden rounded-xl border border-ink-600 shadow-pop">
          <div className="flex items-center justify-between border-b border-ink-700 px-5 py-4">
            <span className="text-sm font-semibold text-fog-100">PARRY / HYPE</span>
            {live && data?.address ? (
              <a
                href={`${MONTRA_URL}/token/${data.address}`}
                target="_blank"
                rel="noreferrer"
                className="num text-xs text-fog-500 hover:text-fog-200"
              >
                {shortAddr(data.address)} ↗
              </a>
            ) : (
              <span className="text-xs text-warn">
                {data?.mode === 'demo' ? 'Not launched yet · sample figures' : 'Not launched yet'}
              </span>
            )}
          </div>
          <dl className="grid grid-cols-2 gap-px bg-ink-700 sm:grid-cols-3">
            {cells.map((c) => (
              <div key={c.label} className="bg-ink-850 px-5 py-5">
                <dt className="eyebrow">{c.label}</dt>
                <dd className={cx('num mt-2 text-xl', c.tone ?? 'text-fog-100')}>
                  {isLoading ? <Skeleton className="h-6 w-20" /> : c.value}
                </dd>
              </div>
            ))}
          </dl>
          <p className="border-t border-ink-700 px-5 py-4 text-xs leading-relaxed text-fog-500">
            {prelaunch
              ? '$PARRY is not trading yet, so it has no contract address and no price. Any token using this name today is not Parry. The real address will be shown here at launch.'
              : 'Prices are set by trading alone and can fall to almost nothing. Only the address shown here, once launched, is the real $PARRY.'}
          </p>
        </div>
      </div>
    </section>
  );
}
