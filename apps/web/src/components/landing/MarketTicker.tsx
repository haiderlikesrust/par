'use client';

import Link from 'next/link';
import { useMemo } from 'react';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { cx, fmtPct, fmtPx } from '@/lib/format';
import { useMarkets, type Market } from '@/lib/hl/markets';
import { useMounted } from '@/lib/hooks';

const SHOWN = 14;

function Item({ m, hidden }: { m: Market; hidden?: boolean }) {
  const up = m.change24hPct >= 0;
  return (
    <li className="shrink-0">
      <Link
        href={`/trade/${m.coin}`}
        tabIndex={hidden ? -1 : undefined}
        className="group flex h-12 items-center gap-2.5 border-r border-ink-700/70 px-5 transition-colors hover:bg-ink-850"
      >
        <CoinLogo coin={m.coin} size={18} />
        <span className="text-[13px] font-semibold text-fog-100">{m.coin}</span>
        <span className="num text-[13px] text-fog-300">{fmtPx(m.markPx)}</span>
        <span className={cx('num text-xs', up ? 'text-up' : 'text-down')}>{fmtPct(m.change24hPct, 2, true)}</span>
      </Link>
    </li>
  );
}

/**
 * The busiest Hyperliquid markets, live, drifting past under the hero. Every
 * price is real and each one opens that market in the terminal.
 */
export function MarketTicker() {
  const mounted = useMounted();
  const { data } = useMarkets();
  const top = useMemo(
    () => (mounted && data ? [...data].sort((a, b) => b.volume24hUsd - a.volume24hUsd).slice(0, SHOWN) : null),
    [mounted, data],
  );

  return (
    <section aria-label="Live markets on Hyperliquid" className="border-t border-ink-700 bg-ink-950">
      <div className="fade-x overflow-hidden">
        {top && top.length > 0 ? (
          // Two copies end to end: when the first has scrolled out, the second is exactly where it began.
          <div className="flex w-max animate-marquee hover:[animation-play-state:paused] focus-within:[animation-play-state:paused]">
            <ul className="flex shrink-0">
              {top.map((m) => (
                <Item key={m.coin} m={m} />
              ))}
            </ul>
            <ul className="flex shrink-0" aria-hidden="true">
              {top.map((m) => (
                <Item key={m.coin} m={m} hidden />
              ))}
            </ul>
          </div>
        ) : (
          <div className="flex h-12 items-center gap-10 px-5" aria-hidden="true">
            {Array.from({ length: 10 }, (_, i) => (
              <span key={i} className="h-3 w-28 shrink-0 animate-pulse-soft rounded-xs bg-ink-800" />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
