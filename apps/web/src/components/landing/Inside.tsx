'use client';

import Link from 'next/link';
import { useMemo } from 'react';
import { BRAND } from '@app/shared';
import { ModeNote } from '@/components/layout/ModeBadge';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { ArrowUpRight, LeadersIcon, ProofIcon, RadarIcon } from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/primitives';
import { Figure, IconBadge, Tile, type Tint } from '@/components/ui/tiles';
import { cx, fmtPct, fmtPx, fmtUsdCompact, leanOf } from '@/lib/format';
import { usePool, usePrelaunch } from '@/lib/keeper';
import { usePublicMarkets } from '@/lib/venue/public';
import { Band, BandHead } from './parts';

const SHOWN = 8;

/** The busiest markets on Orderly, live, each one a way into the terminal. */
function Markets() {
  const { markets } = usePublicMarkets();
  const top = useMemo(() => (markets ? markets.slice(0, SHOWN) : null), [markets]);

  return (
    <Tile pad="lg" className="reveal lg:col-span-7">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-[17px] font-semibold text-ink-100">The big markets, one wallet</h3>
          <p className="mt-1 text-[13.5px] text-ink-500">Live prices from Orderly&rsquo;s order book. USDC margin, from Solana.</p>
        </div>
        <Link href="/trade" className="inline-flex items-center gap-1 text-[13px] font-medium text-brand-400 hover:text-brand-600">
          All markets
          <ArrowUpRight size={13} />
        </Link>
      </div>
      <ul className="mt-6 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {top && top.length > 0
          ? top.map((m) => {
              const change = m.change * 100;
              const lean = leanOf(change);
              return (
                <li key={m.symbol}>
                  <Link
                    href={`/trade/${m.coin}`}
                    className="flex flex-col gap-3 rounded-[18px] bg-paper-750 p-3.5 transition-colors hover:bg-paper-700"
                  >
                    <span className="flex items-center gap-2">
                      <CoinLogo coin={m.coin} size={22} />
                      <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-ink-100">{m.coin}</span>
                      <span className={cx('num shrink-0 text-[11.5px] font-medium', lean > 0 ? 'text-up' : lean < 0 ? 'text-down' : 'text-ink-500')}>
                        {fmtPct(change, 1, true)}
                      </span>
                    </span>
                    <span className="num truncate text-[15px] font-semibold tracking-[-0.01em] text-ink-200">{fmtPx(m.markPx, m.pxDecimals)}</span>
                  </Link>
                </li>
              );
            })
          : Array.from({ length: SHOWN }, (_, i) => (
              <li key={i} aria-hidden="true" className="h-[86px] animate-pulse-soft rounded-[18px] bg-paper-750" />
            ))}
      </ul>
    </Tile>
  );
}

/** The pool, live: what it holds and what it has done. */
function PoolNow() {
  const { data, isLoading, isError } = usePool();
  const prelaunch = usePrelaunch();
  const total = data ? data.protection.balanceUsd + data.refund.balanceUsd : null;

  const rows: { label: string; value: string; sub: string }[] = [
    {
      label: 'Rescues sent',
      value: data ? data.totals.rescues.toLocaleString('en-US') : '—',
      sub: data ? `${fmtUsdCompact(data.totals.rescuedUsd)} of margin` : '',
    },
    {
      label: 'Refunded',
      value: data ? fmtUsdCompact(data.totals.refundedUsd) : '—',
      sub: data ? `${data.refund.waiting} still waiting` : '',
    },
    {
      label: 'Holders covered',
      value: data ? data.totals.holdersCovered.toLocaleString('en-US') : '—',
      sub: 'holding a tier now',
    },
  ];

  return (
    <Tile tint="iris" pad="lg" className="reveal flex flex-col lg:col-span-5">
      <h3 className="text-[17px] font-semibold text-ink-100">The pool right now</h3>
      <Figure
        className="mt-5"
        size="lg"
        value={isLoading ? <Skeleton className="h-11 w-36 !bg-paper-850/60" /> : isError || total == null ? '—' : fmtUsdCompact(total)}
        sub="USDC in one public Solana wallet, for rescues and refunds"
      />
      <dl className="mt-6 grid flex-1 content-end gap-2">
        {rows.map((r) => (
          <div key={r.label} className="flex items-center justify-between gap-4 rounded-[16px] bg-paper-850/70 px-4 py-3">
            <dt className="text-[13.5px] text-ink-300">
              {r.label}
              {r.sub && <span className="block text-[11.5px] text-ink-500">{r.sub}</span>}
            </dt>
            <dd className="num text-[18px] font-semibold text-ink-100">{isLoading ? <Skeleton className="h-5 w-14" /> : r.value}</dd>
          </div>
        ))}
      </dl>
      <ModeNote className="mt-4 text-[12px] leading-relaxed text-warn" />
      {prelaunch && (
        <p className="mt-4 text-[12px] leading-relaxed text-ink-500" role="status">
          These are real figures, not samples. They start to move when {BRAND.cashtag} launches and its fees reach the pool.
        </p>
      )}
    </Tile>
  );
}

/** A small tile that is a way into one page. */
function Door({
  href,
  tint,
  icon,
  title,
  body,
  art,
}: {
  href: string;
  tint: Tint;
  icon: React.ReactNode;
  title: string;
  body: string;
  art?: React.ReactNode;
}) {
  return (
    <Tile as={Link} href={href} tint={tint} pad="lg" interactive className="reveal group flex min-h-[230px] flex-col lg:col-span-4">
      <div className="flex items-start justify-between">
        <IconBadge tint="white" size="lg" className="!bg-paper-850/80">
          {icon}
        </IconBadge>
        <ArrowUpRight size={16} className="text-ink-400 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
      </div>
      {art && <div className="mt-5">{art}</div>}
      <div className="mt-auto pt-6">
        <h3 className="text-[16px] font-semibold text-ink-100">{title}</h3>
        <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-400">{body}</p>
      </div>
    </Tile>
  );
}

/** A few soft bubbles on a track: the live page in miniature. */
function MiniStrip() {
  const dots = [
    { x: 9, s: 14, c: 'bg-rose-ink/70' },
    { x: 21, s: 10, c: 'bg-butter-ink/60' },
    { x: 37, s: 18, c: 'bg-mint-ink/55' },
    { x: 52, s: 12, c: 'bg-mint-ink/55' },
    { x: 68, s: 22, c: 'bg-mint-ink/45' },
    { x: 86, s: 13, c: 'bg-mint-ink/45' },
  ];
  return (
    <div aria-hidden="true" className="relative h-8">
      <span className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-paper-850/80" />
      <span className="absolute top-1/2 left-[15%] h-4 w-[3px] -translate-y-1/2 rounded-full bg-brand" />
      {dots.map((d) => (
        <span
          key={d.x}
          className={cx('absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-sky', d.c)}
          style={{ left: `${d.x}%`, width: d.s, height: d.s }}
        />
      ))}
    </div>
  );
}

export function Inside() {
  return (
    <Band>
      <BandHead title="Everything is out in the open">
        Live prices, the pool&rsquo;s balance, every payment it has made and every position it is watching. Nothing is hidden behind a sign-up.
      </BandHead>
      <div className="grid gap-4 lg:grid-cols-12">
        <Markets />
        <PoolNow />
        <Door
          href="/radar"
          tint="sky"
          icon={<RadarIcon size={20} className="text-sky-ink" />}
          title="Live positions"
          body="Every open position, placed by how close it is to liquidation."
          art={<MiniStrip />}
        />
        <Door
          href="/proof"
          tint="mint"
          icon={<ProofIcon size={20} className="text-mint-ink" />}
          title="Every payment"
          body="Each rescue and refund, with its Solana transaction for anyone to check."
        />
        <Door
          href="/leaders"
          tint="butter"
          icon={<LeadersIcon size={20} className="text-butter-ink" />}
          title="Leaderboard"
          body="The best traders this week, this month and of all time."
        />
      </div>
    </Band>
  );
}
