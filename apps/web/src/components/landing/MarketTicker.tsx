'use client';

import Link from 'next/link';
import { useMemo } from 'react';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { cx, fmtPct, fmtPx, leanOf } from '@/lib/format';
import { usePublicMarkets } from '@/lib/venue/public';
import type { Market } from '@/lib/venue/shape';

const SHOWN = 14;

function Item({ m, hidden }: { m: Market; hidden?: boolean }) {
  const changePct = m.change * 100;
  const lean = leanOf(changePct);
  return (
    <li className="shrink-0">
      <Link
        href={`/trade/${m.coin}`}
        tabIndex={hidden ? -1 : undefined}
        className="group flex h-12 items-center gap-2.5 border-r border-deep-700/70 px-5 transition-colors hover:bg-deep-850"
      >
        <CoinLogo coin={m.coin} size={18} />
        <span className="text-[13px] font-semibold text-chalk-100">{m.coin}</span>
        <span className="num text-[13px] text-chalk-300">{fmtPx(m.markPx, m.pxDecimals)}</span>
        <span className={cx('num text-xs', lean > 0 ? 'text-up' : lean < 0 ? 'text-down' : 'text-chalk-500')}>
          {fmtPct(changePct, 2, true)}
        </span>
        {m.maxLeverage > 0 && (
          <span className="num rounded-xs border border-deep-600 px-1 text-[10px] leading-4 text-chalk-400 group-hover:border-signal/50 group-hover:text-signal-400">
            {m.maxLeverage}×
          </span>
        )}
      </Link>
    </li>
  );
}

/**
 * The busiest markets on Orderly, live, drifting past under the hero. Every
 * price is real, the small figure is the market's highest leverage, and each
 * one opens that market in the terminal.
 */
export function MarketTicker() {
  const { markets } = usePublicMarkets();
  const top = useMemo(() => (markets ? markets.slice(0, SHOWN) : null), [markets]);

  return (
    <section aria-label="Live markets on Orderly" className="border-t border-deep-700 bg-deep-950">
      <div className="fade-x overflow-hidden">
        {top && top.length > 0 ? (
          // Two copies end to end: when the first has scrolled out, the second is exactly where it began.
          <div className="flex w-max animate-marquee hover:[animation-play-state:paused] focus-within:[animation-play-state:paused]">
            <ul className="flex shrink-0">
              {top.map((m) => (
                <Item key={m.symbol} m={m} />
              ))}
            </ul>
            <ul className="flex shrink-0" aria-hidden="true">
              {top.map((m) => (
                <Item key={m.symbol} m={m} hidden />
              ))}
            </ul>
          </div>
        ) : (
          <div className="flex h-12 items-center gap-10 px-5" aria-hidden="true">
            {Array.from({ length: 10 }, (_, i) => (
              <span key={i} className="h-3 w-28 shrink-0 animate-pulse-soft rounded-xs bg-deep-800" />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
