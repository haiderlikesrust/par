'use client';

import { MARK } from '@/components/brand/Logo';
import { HealthMeter } from '@/components/rescue/HealthMeter';
import { CoinLogo } from '@/components/ui/CoinLogo';
import { QueueIcon, RescueIcon } from '@/components/ui/icons';
import { cx, fmtUsdCompact } from '@/lib/format';
import { usePool } from '@/lib/keeper';

/** A small white card that floats on the picture. */
function Float({ className, children, delay = 0 }: { className?: string; children: React.ReactNode; delay?: number }) {
  return (
    <div
      className={cx(
        'animate-rise absolute rounded-[20px] border border-paper-700/70 bg-paper-850/95 shadow-[0_18px_40px_-22px_rgb(56_44_30/0.45)] backdrop-blur',
        className,
      )}
      style={{ animationDelay: `${delay}ms` }}
    >
      {children}
    </div>
  );
}

/**
 * The one picture on the front page, built from the mark: a big soft cup and
 * the ball held up above it, slowly rising and settling. Around it, three
 * small cards say what the picture means: a position close to liquidation
 * that the pool topped up, a refund on its way, and the pool's live balance.
 * The figures on the first two are an example; the pool's is real.
 */
export function HeroArt() {
  const { data } = usePool();
  const pool = data ? fmtUsdCompact(data.protection.balanceUsd + data.refund.balanceUsd) : null;
  const paused = !!data?.paused;

  return (
    <div
      role="img"
      aria-label="An example: a BTC long close to liquidation gets 412 dollars of margin from the pool and is back to safety. A refund of 96 dollars is paid to another trader."
      className="relative isolate h-[420px] overflow-hidden rounded-[32px] bg-iris sm:h-[460px] lg:h-[520px]"
    >
      {/* soft light from the middle */}
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10"
        style={{
          background:
            'radial-gradient(42% 46% at 52% 58%, rgb(255 255 255 / 0.85), transparent 70%), radial-gradient(40% 40% at 100% 0%, rgb(252 237 226 / 0.9), transparent 70%)',
        }}
      />

      {/* the mark, large: the cup is still, the ball floats above it */}
      <div aria-hidden="true" className="absolute top-[58%] left-[42%] w-[160px] -translate-x-1/2 -translate-y-1/2 sm:top-[54%] sm:left-1/2 sm:w-[250px] lg:w-[280px]">
        <svg viewBox={MARK.viewBox} className="w-full overflow-visible text-brand">
          <ellipse cx="16" cy="17.3" rx="4.6" ry="0.9" fill="currentColor" opacity="0.12" />
          <path d={MARK.cup} fill="none" stroke="currentColor" strokeWidth={MARK.stroke} strokeLinecap="round" />
        </svg>
        <div className="animate-float absolute inset-0">
          <svg viewBox={MARK.viewBox} className="w-full overflow-visible text-brand">
            <circle cx={MARK.ball.cx} cy={MARK.ball.cy} r={MARK.ball.r} fill="currentColor" />
            <circle cx={MARK.ball.cx - 1.7} cy={MARK.ball.cy - 1.9} r="1.3" fill="white" opacity="0.35" />
          </svg>
        </div>
      </div>

      {/* a position the pool reached in time */}
      <Float delay={150} className="top-5 left-5 w-[232px] p-4 sm:top-8 sm:left-8 sm:w-[260px]">
        <div className="flex items-center gap-2.5">
          <CoinLogo coin="BTC" size={24} />
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold text-ink-100">BTC-PERP</div>
            <div className="text-[11.5px] text-ink-500">Long · 10×</div>
          </div>
          <span className="inline-flex h-[22px] items-center rounded-full bg-mint px-2 text-[11px] font-semibold text-mint-ink">Safe again</span>
        </div>
        <HealthMeter health={0.58} trigger={0.16} covered size="sm" className="mt-3.5" />
        <div className="mt-2 flex justify-between text-[10.5px] font-medium text-ink-500">
          <span>Liquidation</span>
          <span>Safe</span>
        </div>
      </Float>

      {/* what the pool did */}
      <Float delay={350} className="top-[44%] right-3 flex items-center gap-3 py-3 pr-4 pl-3 sm:top-[38%] sm:right-8">
        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-brand text-brand-ink">
          <RescueIcon size={17} />
        </span>
        <div>
          <div className="num text-[15px] leading-tight font-semibold text-ink-100">+$412</div>
          <div className="text-[11.5px] text-ink-500">margin added</div>
        </div>
      </Float>

      {/* a refund on its way */}
      <Float delay={550} className="right-5 bottom-5 hidden items-center gap-3 py-3 pr-4 pl-3 sm:right-10 sm:bottom-8 sm:flex">
        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-peach text-peach-ink">
          <QueueIcon size={17} />
        </span>
        <div>
          <div className="num text-[15px] leading-tight font-semibold text-ink-100">$96.40</div>
          <div className="text-[11.5px] text-ink-500">refund paid</div>
        </div>
      </Float>

      {/* the real pool */}
      <Float delay={750} className="bottom-5 left-5 flex items-center gap-2.5 py-2.5 pr-4 pl-3.5 sm:bottom-8 sm:left-8">
        <span className="relative flex h-2 w-2" aria-hidden="true">
          {!paused && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-50" />}
          <span className={cx('relative h-2 w-2 rounded-full', paused ? 'bg-warn' : 'bg-up')} />
        </span>
        <span className="text-[12.5px] text-ink-500">Pool right now</span>
        <span className="num text-[13.5px] font-semibold text-ink-100">
          {pool ?? <span className="inline-block h-3.5 w-12 animate-pulse-soft rounded-xs bg-paper-700 align-middle" />}
        </span>
      </Float>
    </div>
  );
}
