'use client';

import { useId, useMemo, useState } from 'react';
import { afterTopUp, priceBuffer, sizeRescue, type CrossSnapshot } from '@parry/shared';
import { cx, fmtUsd, fmtUsdCompact } from '@/lib/format';
import { findMarket, useMarkets } from '@/lib/hl/markets';
import { useMounted } from '@/lib/hooks';
import { usePool } from '@/lib/keeper';
import { pct, shareWords, trim, type Rules } from './rules';

const SIZE_PRESETS = [10_000, 50_000, 250_000, 1_000_000];
/** Stand-ins until Hyperliquid's market list has loaded. */
const LEVERAGE_PRESETS = [40, 25, 20, 10, 5, 3];
const FALLBACK_POOL_USD = 10_000;

interface MarketOption {
  key: string;
  label: string;
  maxLeverage: number;
}

const parseUsd = (text: string): number => {
  const n = Number(text.replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : 0;
};

const compact = (n: number): string => (n >= 1_000_000 ? `$${n / 1_000_000}M` : `$${n / 1_000}K`);

type Verdict = { tone: 'lime' | 'warn' | 'down'; title: string; body: string };

/**
 * Works a position through the keeper's own sizing function, so what it
 * shows is what the keeper would decide for an account sitting exactly on
 * the Parry line.
 */
export function RescueCalculator({ r }: { r: Rules }) {
  const { cfg } = r;
  const mounted = useMounted();
  const marketsQuery = useMarkets();
  const markets = mounted ? marketsQuery.data : undefined;
  const { data: pool } = usePool();
  const sizeId = useId();
  const marketId = useId();
  const poolId = useId();

  const options = useMemo<MarketOption[]>(() => {
    const live: MarketOption[] = [];
    if (markets) {
      for (const coin of cfg.coveredCoins) {
        const m = findMarket(markets, coin);
        if (m) live.push({ key: m.coin, label: `${m.coin} · up to ${m.maxLeverage}×`, maxLeverage: m.maxLeverage });
      }
    }
    if (live.length > 0) return live;
    return LEVERAGE_PRESETS.map((l) => ({ key: `lev-${l}`, label: `A ${l}× market`, maxLeverage: l }));
  }, [markets, cfg.coveredCoins]);

  const [choice, setChoice] = useState<string | null>(null);
  const [sizeText, setSizeText] = useState('50,000');
  /** null follows the pool's real balance; text is the reader's own "what if". */
  const [poolText, setPoolText] = useState<string | null>(null);

  const market = options.find((o) => o.key === choice) ?? options[0]!;
  const notional = parseUsd(sizeText);
  const realPool = pool?.protection.balanceUsd ?? null;
  // Before launch the pool is empty, and a calculator that can only answer
  // "the pool cannot pay" teaches nothing, so it starts from an example.
  const livePool = r.prelaunch && realPool === 0 ? null : realPool;
  const poolUsd = poolText != null ? parseUsd(poolText) : (livePool ?? FALLBACK_POOL_USD);
  const poolHint =
    poolText != null
      ? 'Your figure'
      : livePool == null
        ? r.prelaunch
          ? 'Example figure: the real pool is empty until launch'
          : 'Example figure'
        : pool?.mode === 'live'
          ? 'Live balance'
          : 'Sample balance';

  const calc = useMemo(() => {
    if (!(notional > 0)) return null;
    const mm = notional / (2 * market.maxLeverage);
    const byBuffer = mm + (cfg.triggerBufferPct / 100) * notional;
    const byRatio = mm / cfg.triggerRatio;
    const lineValue = Math.max(byBuffer, byRatio);
    // A hair inside the line, so rounding cannot leave the account "just outside" it.
    const atLine: CrossSnapshot = { accountValue: lineValue * (1 - 1e-9), maintenanceMargin: mm, notional };
    const paceUsd = (poolUsd * cfg.maxRescuePoolPct) / 100;
    const dailyUsd = (poolUsd * cfg.dailyPoolSpendCapPct) / 100;
    const decision = sizeRescue(
      {
        snapshot: atLine,
        remainingBudgetUsd: Number.POSITIVE_INFINITY,
        poolAvailableUsd: poolUsd,
        dailyRemainingUsd: dailyUsd,
        floatAvailableUsd: Number.POSITIVE_INFINITY,
        recentOutflowUsd: 0,
      },
      cfg,
    );
    const ceiling = 2 * mm;
    const fullTarget = lineValue + decision.wantedUsd;
    const after = afterTopUp(atLine, decision.grantedUsd);
    const mostPossibleUsd = Math.min(paceUsd, dailyUsd, poolUsd);
    // What a position needs grows in step with its size, so the largest one
    // this pool can still rescue on this market follows directly.
    const needPerDollar = decision.wantedUsd / notional;
    const share = cfg.minRescueSharePct / 100;
    const canPay = needPerDollar > 0 && mostPossibleUsd >= cfg.minTopUpUsd;
    return {
      largestInFull: canPay ? mostPossibleUsd / needPerDollar : null,
      largestAtAll: canPay && share > 0 && share < 1 ? mostPossibleUsd / (needPerDollar * share) : null,
      leastWorthSendingUsd: decision.wantedUsd * share,
      mm,
      lineValue,
      firedBy: byBuffer >= byRatio ? ('buffer' as const) : ('ratio' as const),
      bufferAtLinePct: priceBuffer(atLine) * 100,
      ceiling,
      atCeiling: Math.abs(fullTarget - ceiling) < 0.01,
      fullTarget,
      fullBufferPct: ((fullTarget - mm) / notional) * 100,
      decision,
      afterValue: after.accountValue,
      afterBufferPct: priceBuffer(after) * 100,
      mostPossibleUsd,
      paceUsd,
    };
  }, [notional, market.maxLeverage, poolUsd, cfg]);

  const verdict: Verdict | null = (() => {
    if (!calc) return null;
    const { decision } = calc;
    const most = fmtUsd(calc.mostPossibleUsd);
    if (decision.skip === 'FUTILE') {
      const underShare = calc.mostPossibleUsd < calc.leastWorthSendingUsd;
      return {
        tone: 'down',
        title: 'Not rescued: too large for the pool right now',
        body: `The most the pool could send is ${most}, ${
          underShare
            ? `less than ${shareWords(cfg.minRescueSharePct)} of the ${fmtUsd(decision.wantedUsd)} this position needs`
            : 'and that would leave the account still on the Parry line'
        }. Nothing is sent; if the position is liquidated, the loss joins the refund queue.`,
      };
    }
    if (decision.skip === 'POOL_EMPTY' || decision.skip === 'DAILY_CAP') {
      return {
        tone: 'down',
        title: 'Not rescued: the pool cannot pay',
        body: `With ${fmtUsd(poolUsd)} in the pool, the most one rescue could be is ${most}, which is below the ${fmtUsd(cfg.minTopUpUsd, { decimals: 0 })} minimum transfer.`,
      };
    }
    if (decision.skip) {
      return {
        tone: 'warn',
        title: 'Nothing to send',
        body: `The top-up this position needs is below the ${fmtUsd(cfg.minTopUpUsd, { decimals: 0 })} minimum transfer.`,
      };
    }
    if (decision.capReason === 'none') {
      return {
        tone: 'lime',
        title: `Rescued in full: ${fmtUsd(decision.grantedUsd)}`,
        body: `Liquidation moves from ${pct(calc.bufferAtLinePct)} away to ${pct(calc.afterBufferPct)} away. The transfer is yours to keep.`,
      };
    }
    const why =
      decision.capReason === 'pace'
        ? `One rescue may take at most ${pct(cfg.maxRescuePoolPct)} of the pool`
        : decision.capReason === 'daily'
          ? `The pool may spend at most ${pct(cfg.dailyPoolSpendCapPct)} of itself in a day`
          : 'The pool does not hold enough for the full amount';
    return {
      tone: 'warn',
      title: `Rescued in part: ${fmtUsd(decision.grantedUsd)} of ${fmtUsd(decision.wantedUsd)}`,
      body: `${why}. That is ${Math.floor((decision.grantedUsd / decision.wantedUsd) * 100)}% of the full top-up and moves liquidation to ${pct(calc.afterBufferPct)} away, so it is sent.`,
    };
  })();

  const field =
    'h-11 w-full rounded-md border border-ink-600 bg-ink-900 text-fog-100 outline-none transition-colors hover:border-ink-500 focus:border-lime';

  return (
    <div className="overflow-hidden rounded-xl border border-ink-600 bg-ink-850">
      <div className="grid lg:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]">
        {/* ------------------------------- inputs ------------------------------- */}
        <div className="space-y-5 border-b border-ink-700 p-5 lg:border-r lg:border-b-0">
          <div>
            <label htmlFor={sizeId} className="eyebrow">
              Position size
            </label>
            <div className="relative mt-2">
              <span className="num pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fog-500">$</span>
              <input
                id={sizeId}
                inputMode="decimal"
                autoComplete="off"
                value={sizeText}
                onChange={(e) => setSizeText(e.target.value)}
                className={cx(field, 'num pr-3 pl-7')}
              />
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {SIZE_PRESETS.map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setSizeText(v.toLocaleString('en-US'))}
                  aria-pressed={notional === v}
                  className={cx(
                    'num h-7 rounded-sm border px-2 text-xs transition-colors',
                    notional === v
                      ? 'border-lime/40 bg-lime-900 text-lime'
                      : 'border-ink-600 text-fog-400 hover:border-ink-500 hover:text-fog-100',
                  )}
                >
                  {compact(v)}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label htmlFor={marketId} className="eyebrow">
              Market
            </label>
            <select
              id={marketId}
              value={market.key}
              onChange={(e) => setChoice(e.target.value)}
              className={cx(field, 'mt-2 cursor-pointer px-3 text-sm')}
            >
              {options.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
            <p className="mt-2 text-xs leading-relaxed text-fog-500">
              Maximum leverage sets the maintenance margin, whatever leverage you trade at.
            </p>
          </div>

          <div>
            <div className="flex items-baseline justify-between">
              <label htmlFor={poolId} className="eyebrow">
                Protection pool
              </label>
              {poolText != null && (
                <button type="button" onClick={() => setPoolText(null)} className="text-xs text-lime hover:underline">
                  Reset
                </button>
              )}
            </div>
            <div className="relative mt-2">
              <span className="num pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-fog-500">$</span>
              <input
                id={poolId}
                inputMode="decimal"
                autoComplete="off"
                value={poolText ?? Math.round(poolUsd).toLocaleString('en-US')}
                onChange={(e) => setPoolText(e.target.value)}
                className={cx(field, 'num pr-3 pl-7')}
              />
            </div>
            <p className="mt-2 text-xs text-fog-500">{poolHint}. Change it to see how pacing behaves.</p>
          </div>
        </div>

        {/* ------------------------------- results ------------------------------ */}
        <div className="min-w-0 p-5">
          {!calc ? (
            <p className="py-10 text-center text-sm text-fog-500">Enter a position size to see the numbers.</p>
          ) : (
            <>
              <Scale calc={calc} />

              <dl className="mt-6 grid gap-x-6 gap-y-4 sm:grid-cols-2">
                <Result
                  marker="liq"
                  label="Liquidation"
                  value={fmtUsd(calc.mm)}
                  note={`Account value equals maintenance margin, about ${pct(100 / (2 * market.maxLeverage))} of the position.`}
                />
                <Result
                  marker="line"
                  label="Parry line"
                  value={fmtUsd(calc.lineValue)}
                  note={
                    calc.firedBy === 'buffer'
                      ? `Fires on the buffer test, ${pct(cfg.triggerBufferPct)} from liquidation.`
                      : `Fires on the ratio test at ${trim(cfg.triggerRatio)}, ${pct(calc.bufferAtLinePct)} from liquidation.`
                  }
                />
                <Result
                  marker="after"
                  label="After a full rescue"
                  value={fmtUsd(calc.fullTarget)}
                  note={
                    calc.atCeiling
                      ? `The ceiling: twice the maintenance margin. Liquidation is ${pct(calc.fullBufferPct)} away.`
                      : `Liquidation is ${pct(calc.fullBufferPct)} away.`
                  }
                />
                <Result
                  label="Full top-up"
                  value={fmtUsd(calc.decision.wantedUsd)}
                  note={`One rescue can be at most ${fmtUsd(calc.paceUsd)}, ${pct(cfg.maxRescuePoolPct)} of the pool.`}
                />
              </dl>

              {verdict && (
                <div
                  role="status"
                  className={cx(
                    'mt-6 rounded-lg border p-4',
                    verdict.tone === 'lime' && 'border-lime/30 bg-lime-900/50',
                    verdict.tone === 'warn' && 'border-warn/30 bg-warn-900/50',
                    verdict.tone === 'down' && 'border-down/30 bg-down-900/50',
                  )}
                >
                  <div
                    className={cx(
                      'text-sm font-semibold',
                      verdict.tone === 'lime' && 'text-lime',
                      verdict.tone === 'warn' && 'text-warn',
                      verdict.tone === 'down' && 'text-down',
                    )}
                  >
                    {verdict.title}
                  </div>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-fog-300">{verdict.body}</p>
                </div>
              )}

              {calc.largestInFull != null && (
                <p className="mt-4 text-[13px] leading-relaxed text-fog-400">
                  With this pool, a {market.maxLeverage}× market is rescued in full up to a position of about{' '}
                  <span className="num text-fog-100">{fmtUsdCompact(calc.largestInFull)}</span>
                  {calc.largestAtAll != null && (
                    <>
                      , and in part up to about{' '}
                      <span className="num text-fog-100">{fmtUsdCompact(calc.largestAtAll)}</span>. Anything larger
                      waits for the pool to grow
                    </>
                  )}
                  .
                </p>
              )}
            </>
          )}
        </div>
      </div>
      <p className="border-t border-ink-700 px-5 py-3.5 text-xs leading-relaxed text-fog-500">
        An estimate. Hyperliquid’s real maintenance margin is higher on very large positions, the payout wallet
        has its own per-transfer limit, and nothing here is a promise that a rescue will be sent.
      </p>
    </div>
  );
}

/* ---------------------------------- pieces -------------------------------- */

type Marker = 'liq' | 'line' | 'after';

function MarkerGlyph({ marker }: { marker: Marker }) {
  if (marker === 'liq') return <span className="h-3 w-1 rounded-full bg-down" aria-hidden="true" />;
  if (marker === 'line') return <span className="h-3 w-0.5 bg-lime shadow-[0_0_8px_rgb(200_255_46/0.9)]" aria-hidden="true" />;
  return <span className="h-2.5 w-2.5 rounded-full border-2 border-fog-100 bg-ink-850" aria-hidden="true" />;
}

function Result({ marker, label, value, note }: { marker?: Marker; label: string; value: string; note: string }) {
  return (
    <div className="min-w-0">
      <dt className="eyebrow flex items-center gap-2">
        {marker && (
          <span className="flex w-2.5 justify-center">
            <MarkerGlyph marker={marker} />
          </span>
        )}
        {label}
      </dt>
      <dd className="num mt-1.5 text-xl text-fog-100">{value}</dd>
      <dd className="mt-1 text-[13px] leading-relaxed text-fog-400">{note}</dd>
    </div>
  );
}

/**
 * Account value from liquidation (left) to the ceiling (right), with the
 * Parry line and where a rescue leaves the account.
 */
function Scale({
  calc,
}: {
  calc: { mm: number; lineValue: number; afterValue: number; fullTarget: number; ceiling: number };
}) {
  const at = (value: number): number => Math.min(100, Math.max(0, ((value - calc.mm) / (calc.ceiling - calc.mm)) * 100));
  const line = at(calc.lineValue);
  const after = at(calc.afterValue);
  const full = at(calc.fullTarget);
  const sent = after > line + 0.05;

  return (
    <div>
      <div className="flex items-baseline justify-between text-xs text-fog-500">
        <span>Account value</span>
        <span className="num">{fmtUsd(calc.mm, { decimals: 0 })} to {fmtUsd(calc.ceiling, { decimals: 0 })}</span>
      </div>
      <div
        className="relative mt-3 h-3"
        role="img"
        aria-label={`Scale of account value. Liquidation at ${fmtUsd(calc.mm)}, the Parry line at ${fmtUsd(calc.lineValue)}, ${sent ? `and ${fmtUsd(calc.afterValue)} after the rescue` : 'and no rescue sent'}.`}
      >
        <div className="absolute inset-0 overflow-hidden rounded-full bg-ink-700">
          {/* the stretch a rescue will not let the account sit in */}
          <div className="absolute inset-y-0 left-0 bg-down/30" style={{ width: `${line}%` }} />
          {/* what a full rescue would restore, and what is actually sent */}
          <div className="absolute inset-y-0 bg-lime/20" style={{ left: `${line}%`, width: `${Math.max(0, full - line)}%` }} />
          {sent && <div className="absolute inset-y-0 bg-lime" style={{ left: `${line}%`, width: `${after - line}%` }} />}
        </div>
        <span className="absolute -inset-y-1 left-0 w-1 rounded-full bg-down" />
        <span
          className="absolute -inset-y-1.5 w-0.5 -translate-x-1/2 bg-lime shadow-[0_0_10px_rgb(200_255_46/0.9)]"
          style={{ left: `${line}%` }}
        />
        {sent && (
          <span
            className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-fog-100 bg-ink-850"
            style={{ left: `${after}%` }}
          />
        )}
      </div>
      <div className="mt-2.5 flex justify-between text-[11px] tracking-wide text-fog-500 uppercase">
        <span>Liquidation</span>
        <span>Ceiling</span>
      </div>
    </div>
  );
}
