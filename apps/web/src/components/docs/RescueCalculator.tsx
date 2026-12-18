'use client';

import { useId, useMemo, useState, type ReactNode } from 'react';
import {
  afterTopUp,
  crossSnapshot,
  imrFor,
  maxLeverageOf,
  mmrFor,
  needsRescue,
  priceAtBuffer,
  priceBuffer,
  rescueLeverageCap,
  restorableBuffer,
  sizeRescue,
  triggerBufferOf,
  type CrossSnapshot,
  type MarketSpec,
  type OpenPosition,
  type Reach,
  type RescueDecision,
} from '@app/shared';
import { HealthMeter } from '@/components/rescue/HealthMeter';
import { ChevronDown } from '@/components/ui/icons';
import { Pill, Segmented } from '@/components/ui/primitives';
import { Figure, IconBadge, TINT_INK, Tile, type Tint } from '@/components/ui/tiles';
import { REACH_LABEL, REACH_TEXT } from '@/lib/cover';
import { cx, fmtPx, fmtUsd, fmtUsdCompact } from '@/lib/format';
import { usePool } from '@/lib/keeper';
import { usePublicMarkets, usePublicRules } from '@/lib/venue/public';
import { CalcIcon, CheckIcon, InfoIcon, WarnIcon } from './icons';
import { EXAMPLE_SPEC, fracPct } from './market';
import { TileBadge } from './parts';
import { coversEveryMarket, noDollarCap, pct, plural, shareWords, type Rules } from './rules';

const SIZE_PRESETS = [10_000, 50_000, 250_000, 1_000_000];
const DEFAULT_LEVERAGE = 20;
/** Stands in for the protection pool while it holds nothing, so the sums have something to work with. */
const EXAMPLE_POOL_USD = 10_000;
/** Stands in for Bitcoin's price while Orderly's has not loaded. */
const EXAMPLE_PRICE = 100_000;

type Side = 'long' | 'short';

interface MarketOption {
  coin: string;
  spec: MarketSpec;
  /** Taken from the liquidated size, as a fraction. */
  liquidationFee: number;
  maxLeverage: number;
  pxDecimals: number | undefined;
  covered: boolean;
}

const parseUsd = (text: string): number => {
  const n = Number(text.replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : 0;
};

const compact = (n: number): string => (n >= 1_000_000 ? `$${n / 1_000_000}M` : `$${n / 1_000}K`);

interface Calc {
  /** Initial and maintenance margin rates for this size and setting. */
  imr: number;
  mmr: number;
  /** What the account opens with: the margin the position requires, plus any extra. */
  openValue: number;
  /** Room before liquidation at the open, as a fraction of position size. */
  roomOpen: number;
  /** The room at which a rescue is tried. */
  trigger: number;
  /** Null when no price above zero liquidates the account. */
  liqPx: number | null;
  liqDist: number | null;
  /** Null when the position opens already inside the trigger, or no price above zero reaches it. */
  linePx: number | null;
  lineDist: number | null;
  /** True when the position opens already inside the trigger. */
  pastLine: boolean;
  /** The most room a top-up can restore. */
  restorable: number;
  /** Room at the moment the keeper would act. */
  roomBefore: number;
  roomAfter: number;
  decision: RescueDecision;
  /** One rescue's limit, and the most the pool could send at all. */
  paceUsd: number;
  mostPossibleUsd: number;
  /** Leverage settings at which a rescue is sent, and at which it restores the whole target, at this size. */
  capHere: number;
  fullHere: number;
  lossUsd: number | null;
  feeUsd: number | null;
  largestInFull: number | null;
  largestAtAll: number | null;
}

/**
 * The price at which the account has `roomOf(rate)` of room left, as a share
 * of the position, where `rate` is the maintenance rate at that price. On a
 * very large position the rate moves with the size, so the answer is closed in
 * on over a few passes. Null when no price above zero gets there.
 */
function priceAtRoom(
  open: CrossSnapshot,
  position: OpenPosition,
  spec: MarketSpec,
  roomOf: (rate: number) => number,
): number | null {
  let rate = mmrFor(spec, open.notional);
  let px: number | null = null;
  for (let pass = 0; pass < 8; pass++) {
    px = priceAtBuffer({ ...open, maintenanceMargin: open.notional * rate }, position, rate, roomOf(rate));
    if (px == null || !(px > 0)) return null;
    const next = mmrFor(spec, Math.abs(position.qty) * px);
    if (Math.abs(next - rate) < 1e-12) break;
    rate = next;
  }
  return px;
}

type Tone = 'ok' | 'warn' | 'neutral';

interface Verdict {
  reach: Reach;
  tone: Tone;
  title: string;
  body: string;
}

/** Good news is mint, a warning is butter, anything else a plain soft fill. */
const VERDICT_TINT: Record<Tone, Tint> = { ok: 'mint', warn: 'butter', neutral: 'sand' };

/**
 * Works one position through the margin formulas and the sizing function the
 * keeper uses: a cross account that holds this position alone, opened at this
 * leverage setting, at the moment it reaches the line.
 */
export function RescueCalculator({ r }: { r: Rules }) {
  const { cfg } = r;
  const { all, failed } = usePublicRules();
  const { markets } = usePublicMarkets();
  const { data: pool } = usePool();
  const marketId = useId();
  const sizeId = useId();
  const levId = useId();
  const extraId = useId();
  const poolId = useId();
  const sideId = useId();

  const everyMarket = coversEveryMarket(r);
  /** True until Orderly's market list has loaded, and when it cannot be reached. */
  const example = all.length === 0;

  const options = useMemo<MarketOption[]>(() => {
    if (all.length === 0) {
      return [
        {
          coin: 'BTC',
          spec: EXAMPLE_SPEC,
          liquidationFee: EXAMPLE_SPEC.liquidationFee,
          maxLeverage: maxLeverageOf(EXAMPLE_SPEC),
          pxDecimals: undefined,
          covered: true,
        },
      ];
    }
    const order = new Map(cfg.coveredCoins.map((c, i) => [c, i]));
    return all
      .map(
        (rules): MarketOption => ({
          coin: rules.coin,
          spec: rules,
          liquidationFee: rules.liquidationFee,
          maxLeverage: rules.maxLeverage,
          pxDecimals: rules.pxDecimals,
          covered: everyMarket || order.has(rules.coin),
        }),
      )
      .sort((a, b) => {
        if (a.covered !== b.covered) return a.covered ? -1 : 1;
        const oa = order.get(a.coin);
        const ob = order.get(b.coin);
        if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
        return a.coin.localeCompare(b.coin);
      });
  }, [all, cfg.coveredCoins, everyMarket]);

  const [choice, setChoice] = useState<string | null>(null);
  const [side, setSide] = useState<Side>('long');
  const [sizeText, setSizeText] = useState('50,000');
  const [levPick, setLevPick] = useState(DEFAULT_LEVERAGE);
  const [extraText, setExtraText] = useState('');
  /** null follows the pool's real balance; text is the reader's own "what if". */
  const [poolText, setPoolText] = useState<string | null>(null);

  const market = options.find((o) => o.coin === choice) ?? options[0]!;
  const lev = Math.min(market.maxLeverage, Math.max(1, Math.round(levPick) || 1));
  const notional = parseUsd(sizeText);
  const extra = parseUsd(extraText);
  const liveMark = markets?.find((mk) => mk.symbol === market.spec.symbol)?.markPx;
  const price = liveMark ?? (market.coin === 'BTC' ? EXAMPLE_PRICE : null);

  const realPool = pool?.protection.balanceUsd ?? null;
  // Before launch the pool is empty, and sums that can only answer "the pool
  // cannot pay" teach nothing, so they start from an example.
  const livePool = r.prelaunch && realPool === 0 ? null : realPool;
  const poolUsd = poolText != null ? parseUsd(poolText) : (livePool ?? EXAMPLE_POOL_USD);
  const poolHint =
    poolText != null
      ? 'Your figure'
      : livePool == null
        ? r.prelaunch
          ? 'Example figure: the real pool is empty until launch'
          : 'Example figure'
        : pool?.mode === 'live'
          ? 'Live balance'
          : pool?.mode === 'dry-run'
            ? 'Dry-run balance'
            : 'Sample balance';

  const calc = useMemo<Calc | null>(() => {
    if (!(notional > 0)) return null;
    const spec = market.spec;
    // Every distance below is a share of the price, so without a price the sums run on 1.
    const px = price ?? 1;
    const qty = ((side === 'long' ? 1 : -1) * notional) / px;
    const imr = imrFor(spec, notional, lev);
    const mmr = mmrFor(spec, notional);
    const position: OpenPosition = { symbol: spec.symbol, qty, markPx: px, entryPx: px, leverage: lev, margin: 'cross' };
    const open = crossSnapshot(notional * imr + extra, [position], () => spec);
    if (!open) return null;

    // The ratio test, written as room: it only fires first on a market with a very high maintenance rate.
    // The room test follows what a top-up could restore at this setting: see `triggerBufferOf`.
    const triggerAt = (rate: number): number => Math.max(triggerBufferOf(Math.max(0, imr - rate), cfg), rate * (1 / cfg.triggerRatio - 1));
    const trigger = triggerAt(mmr);

    const liqPx = priceAtRoom(open, position, spec, () => 0);
    const pastLine = needsRescue(open, cfg);
    const linePx = pastLine ? null : priceAtRoom(open, position, spec, triggerAt);

    // The account as the keeper would find it: at the open if that is already inside the line, otherwise on it.
    let acting: CrossSnapshot = open;
    if (linePx != null) {
      const n = Math.abs(qty) * linePx;
      const rate = mmrFor(spec, n);
      const mm = n * rate;
      acting = {
        // A hair inside the line, so rounding cannot leave the account "just outside" it.
        accountValue: mm + triggerAt(rate) * n * (1 - 1e-9),
        maintenanceMargin: mm,
        initialMargin: n * imrFor(spec, n, lev),
        notional: n,
      };
    }

    const paceUsd = (poolUsd * cfg.maxRescuePoolPct) / 100;
    const dailyUsd = (poolUsd * cfg.dailyPoolSpendCapPct) / 100;
    const decision = sizeRescue(
      {
        snapshot: acting,
        remainingBudgetUsd: Number.POSITIVE_INFINITY,
        poolAvailableUsd: poolUsd,
        dailyRemainingUsd: dailyUsd,
        floatAvailableUsd: Number.POSITIVE_INFINITY,
        recentOutflowUsd: 0,
      },
      cfg,
    );
    const mostPossibleUsd = Math.min(paceUsd, dailyUsd, poolUsd);
    // What a position needs grows in step with its size, so the largest one this pool can rescue follows.
    const needPerDollar = decision.wantedUsd / notional;
    const least = cfg.minRescueSharePct / 100;
    const canPay = needPerDollar > 0 && mostPossibleUsd >= cfg.minTopUpUsd;

    const capHere = rescueLeverageCap(spec, cfg.minRestoredBufferPct / 100, notional);
    return {
      imr,
      mmr,
      openValue: open.accountValue,
      roomOpen: priceBuffer(open),
      trigger,
      liqPx,
      liqDist: liqPx != null ? Math.abs(liqPx - px) / px : null,
      linePx,
      lineDist: linePx != null ? Math.abs(linePx - px) / px : null,
      pastLine,
      restorable: restorableBuffer(acting),
      roomBefore: priceBuffer(acting),
      roomAfter: priceBuffer(afterTopUp(acting, decision.grantedUsd)),
      decision,
      paceUsd,
      mostPossibleUsd,
      capHere,
      fullHere: Math.min(capHere, rescueLeverageCap(spec, cfg.targetBufferPct / 100, notional)),
      lossUsd: liqPx != null ? Math.abs(qty) * Math.abs(px - liqPx) : null,
      feeUsd: liqPx != null ? market.liquidationFee * Math.abs(qty) * liqPx : null,
      largestInFull: canPay ? mostPossibleUsd / needPerDollar : null,
      largestAtAll: canPay && least > 0 && least < 1 ? mostPossibleUsd / (needPerDollar * least) : null,
    };
  }, [notional, extra, lev, side, price, poolUsd, market, cfg]);

  const verdict: Verdict | null = (() => {
    if (!calc) return null;
    const { decision } = calc;
    const most = fmtUsd(calc.mostPossibleUsd);
    const leftToQueue = 'Nothing is sent. If the position is liquidated, the loss joins the refund queue.';

    if (!market.covered) {
      return {
        reach: 'none',
        tone: 'neutral',
        title: REACH_LABEL.none,
        body: `${market.coin} is not a covered market. ${REACH_TEXT.none}`,
      };
    }
    if (decision.skip === 'NO_ROOM') {
      return {
        reach: 'refund',
        tone: 'warn',
        title: REACH_LABEL.refund,
        body: `At ${lev}× a top-up could restore at most ${fracPct(calc.restorable)} of room, and a rescue is only sent where it can restore ${pct(cfg.minRestoredBufferPct)}. On ${market.coin} at this size that means a setting of ${calc.capHere}× or less. ${REACH_TEXT.refund}`,
      };
    }
    if (calc.liqPx == null || (!calc.pastLine && calc.linePx == null)) {
      return {
        reach: 'rescue',
        tone: 'neutral',
        title: 'Nothing to rescue',
        body: 'With this much margin behind it, no price above zero takes the account to the line, so the pool would not be needed.',
      };
    }
    if (decision.skip === null) {
      if (decision.capReason === 'none') {
        return {
          reach: 'rescue',
          tone: 'ok',
          title: `${REACH_LABEL.rescue}: ${fmtUsd(decision.grantedUsd)} in full`,
          body: `Room before liquidation goes from ${fracPct(calc.roomBefore)} to ${fracPct(calc.roomAfter)}. ${REACH_TEXT.rescue}`,
        };
      }
      const why =
        decision.capReason === 'pace'
          ? `One rescue may take at most ${pct(cfg.maxRescuePoolPct)} of the protection pool`
          : decision.capReason === 'daily'
            ? `The pool may spend at most ${pct(cfg.dailyPoolSpendCapPct)} of itself in a day`
            : 'The pool does not hold enough for the full amount';
      return {
        reach: 'rescue',
        tone: 'ok',
        title: `${REACH_LABEL.rescue}: ${fmtUsd(decision.grantedUsd)} of ${fmtUsd(decision.wantedUsd)}`,
        body: `${why}. What is left is ${Math.floor((decision.grantedUsd / decision.wantedUsd) * 100)}% of the full top-up and takes room to ${fracPct(calc.roomAfter)}, so it is sent.`,
      };
    }
    if (decision.skip === 'FUTILE') {
      const underShare = calc.mostPossibleUsd < (decision.wantedUsd * cfg.minRescueSharePct) / 100;
      return {
        reach: 'refund',
        tone: 'warn',
        title: `${REACH_LABEL.refund} with a pool this size`,
        body: `The most the pool could send is ${most}, ${
          underShare
            ? `less than ${shareWords(cfg.minRescueSharePct)} of the ${fmtUsd(decision.wantedUsd)} this position needs`
            : `which would leave the account still on the lift line`
        }. ${leftToQueue}`,
      };
    }
    if (decision.skip === 'POOL_EMPTY' || decision.skip === 'DAILY_CAP') {
      return {
        reach: 'refund',
        tone: 'warn',
        title: `${REACH_LABEL.refund} with a pool this size`,
        body: `With ${fmtUsd(poolUsd)} in the protection pool, the most one rescue could be is ${most}, below the ${fmtUsd(cfg.minTopUpUsd, { decimals: 0 })} smallest top-up. ${leftToQueue}`,
      };
    }
    if (decision.skip === 'TOO_SMALL') {
      return {
        reach: 'rescue',
        tone: 'neutral',
        title: 'Nothing to send',
        body: `The top-up this position needs, ${fmtUsd(decision.wantedUsd)}, is below the ${fmtUsd(cfg.minTopUpUsd, { decimals: 0 })} smallest top-up. A liquidation would still join the refund queue.`,
      };
    }
    return {
      reach: 'rescue',
      tone: 'neutral',
      title: 'Nothing to send at this point',
      body: 'The account still holds the margin its position requires, and a top-up may not lift it above that. As the price moves against it, the gap opens and a top-up is sized to fill it.',
    };
  })();

  const covered = options.filter((o) => o.covered);
  const others = options.filter((o) => !o.covered);
  const optionLabel = (o: MarketOption): string =>
    example ? `${o.coin} · example rates` : `${o.coin} · up to ${o.maxLeverage}×`;
  const baseCap = rescueLeverageCap(market.spec, cfg.minRestoredBufferPct / 100);
  const levPicks = [...new Set([5, 10, 20, baseCap, 50, market.maxLeverage])]
    .filter((v) => v >= 1 && v <= market.maxLeverage)
    .sort((a, b) => a - b);
  const away = side === 'long' ? 'below' : 'above';
  const refundUsd = calc && calc.lossUsd != null && calc.feeUsd != null ? calc.lossUsd + calc.feeUsd : null;
  /** True when the sums end in a top-up: a covered market, and no rule or limit in the way. */
  const sent = !!calc && market.covered && calc.decision.skip === null;
  /** The safe end of the meters: a quarter past the room a rescue aims for, or past the line where that is further out. */
  const top = calc ? (Math.max(cfg.targetBufferPct / 100, calc.trigger) * 5) / 4 : 1;
  const verdictTint = verdict ? VERDICT_TINT[verdict.tone] : 'sand';

  return (
    <Tile pad="none" className="overflow-hidden">
      {/* -------------------------------- inputs -------------------------------- */}
      <div className="p-5 sm:p-6">
        <div className="flex items-center gap-2.5">
          <IconBadge tint="mint" size="sm">
            <CalcIcon size={14} />
          </IconBadge>
          <div className="min-w-0">
            <h3 className="text-[14.5px] font-semibold text-ink-100">Your position</h3>
            <p className="mt-0.5 text-[12.5px] text-ink-500">Change any figure and the numbers below follow.</p>
          </div>
        </div>

        <div className="mt-5 grid gap-x-4 gap-y-5 sm:grid-cols-2">
          <Field label="Market" htmlFor={marketId}>
            <div className="relative">
              <select
                id={marketId}
                value={market.coin}
                onChange={(e) => setChoice(e.target.value)}
                className={cx(FIELD, 'cursor-pointer appearance-none pr-10 pl-3.5 text-[14px]')}
              >
                {others.length === 0 ? (
                  covered.map((o) => (
                    <option key={o.coin} value={o.coin}>
                      {optionLabel(o)}
                    </option>
                  ))
                ) : (
                  <>
                    <optgroup label="Covered">
                      {covered.map((o) => (
                        <option key={o.coin} value={o.coin}>
                          {optionLabel(o)}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label="Not covered">
                      {others.map((o) => (
                        <option key={o.coin} value={o.coin}>
                          {optionLabel(o)}
                        </option>
                      ))}
                    </optgroup>
                  </>
                )}
              </select>
              <ChevronDown
                size={14}
                className="pointer-events-none absolute top-1/2 right-3.5 -translate-y-1/2 text-ink-500"
              />
            </div>
          </Field>

          <Field label="Side" labelId={sideId}>
            <div role="group" aria-labelledby={sideId}>
              <Segmented
                className="h-11 items-center"
                value={side}
                onChange={setSide}
                options={[
                  { id: 'long', label: 'Long', tone: 'up' },
                  { id: 'short', label: 'Short', tone: 'down' },
                ]}
              />
            </div>
          </Field>

          <div className="sm:col-span-2">
            <div className="flex items-end justify-between gap-3">
              <label htmlFor={levId} className={LABEL}>
                Leverage setting
              </label>
              <span className="num text-[20px] leading-none font-semibold tracking-[-0.02em] text-ink-100">{lev}×</span>
            </div>
            <input
              id={levId}
              type="range"
              min={1}
              max={market.maxLeverage}
              step={1}
              value={lev}
              onChange={(e) => setLevPick(Number(e.target.value))}
              className="lev-range mt-2 w-full"
            />
            <div role="group" aria-label="Common leverage settings">
              <Segmented
                className="mt-2"
                value={String(lev)}
                onChange={(id) => setLevPick(Number(id))}
                options={levPicks.map((v) => ({ id: String(v), label: <span className="num">{v}×</span> }))}
              />
            </div>
            <p className={NOTE}>
              The setting on the market, from 1× to {market.maxLeverage}×. It decides the margin the position must
              hold, and so the room a top-up can restore.
            </p>
          </div>

          <Field label="Position size" htmlFor={sizeId}>
            <MoneyInput id={sizeId} value={sizeText} onChange={setSizeText} />
            <div role="group" aria-label="Common sizes">
              <Segmented
                className="mt-2"
                value={String(notional)}
                onChange={(id) => setSizeText(Number(id).toLocaleString('en-US'))}
                options={SIZE_PRESETS.map((v) => ({ id: String(v), label: <span className="num">{compact(v)}</span> }))}
              />
            </div>
          </Field>

          <Field
            label="Extra collateral"
            aside={<span className="text-[12px] text-ink-500">Optional</span>}
            htmlFor={extraId}
            note="USDC in the account beyond the margin the position requires. It moves liquidation further away. It does not change what a top-up can restore."
          >
            <MoneyInput id={extraId} value={extraText} onChange={setExtraText} placeholder="0" />
          </Field>

          <Field
            className="sm:col-span-2"
            label="Protection pool"
            htmlFor={poolId}
            aside={
              poolText != null && (
                <button
                  type="button"
                  onClick={() => setPoolText(null)}
                  className="rounded-full px-2 text-[12.5px] font-medium text-brand-400 hover:bg-iris"
                >
                  Reset
                </button>
              )
            }
          >
            <div className="grid items-center gap-x-4 gap-y-2 sm:grid-cols-2">
              <MoneyInput
                id={poolId}
                value={poolText ?? Math.round(poolUsd).toLocaleString('en-US')}
                onChange={setPoolText}
              />
              <p className="text-[12.5px] leading-relaxed text-ink-500">
                {poolHint}. Change it to see how the pool’s limits behave.
              </p>
            </div>
          </Field>
        </div>
      </div>

      {/* ------------------------------- results ------------------------------- */}
      <div className="border-t border-paper-700/70 p-5 sm:p-6">
        {!calc ? (
          <p className="py-8 text-center text-[14px] text-ink-500">Enter a position size to see the numbers.</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <Pill tone="warn">Estimate</Pill>
              <span className="num text-[12.5px] text-ink-500">
                {market.coin} {side} · {fmtUsd(notional, { decimals: 0 })} at {lev}×
                {price != null && (
                  <>
                    {' '}
                    · {liveMark != null ? 'live price' : 'example price'} {fmtPx(price, market.pxDecimals)}
                  </>
                )}
              </span>
            </div>

            <div className="mt-4 space-y-5 rounded-[18px] bg-paper-800 p-4 sm:p-5">
              <MeterRow label="At the open" figure={`${fracPct(calc.roomOpen)} of room`}>
                <HealthMeter
                  health={calc.roomOpen / top}
                  trigger={calc.trigger / top}
                  covered={market.covered}
                  refundOnly={market.covered && calc.decision.skip === 'NO_ROOM'}
                />
              </MeterRow>
              {sent && (
                <MeterRow
                  label="After the rescue"
                  figure={`${fracPct(calc.roomBefore)} → ${fracPct(calc.roomAfter)} of room`}
                >
                  <HealthMeter health={calc.roomAfter / top} trigger={calc.trigger / top} covered />
                </MeterRow>
              )}
              <p className="text-[12px] leading-relaxed text-ink-500">
                Room before liquidation, as a share of the position: from 0% at the left to {fracPct(top)} at the
                right. A rescue is tried at {fracPct(calc.trigger)}.
              </p>
            </div>

            <ul className="mt-3 grid gap-3 sm:grid-cols-2">
              <Result
                mark="liq"
                label="Liquidation price"
                value={
                  calc.liqPx == null
                    ? 'None above zero'
                    : price != null
                      ? fmtPx(calc.liqPx, market.pxDecimals)
                      : `${fracPct(calc.liqDist ?? 0)} ${away} entry`
                }
                note={
                  calc.liqPx == null
                    ? 'The margin behind this position is more than it can lose.'
                    : `${price != null ? `${fracPct(calc.liqDist ?? 0)} ${away} entry. ` : ''}The account is liquidated when its value falls to ${fracPct(calc.mmr)} of the position.`
                }
              />
              <Result
                mark="line"
                label="Lift line"
                value={
                  calc.pastLine
                    ? 'Already inside it'
                    : calc.linePx == null
                      ? 'None above zero'
                      : price != null
                        ? fmtPx(calc.linePx, market.pxDecimals)
                        : `${fracPct(calc.lineDist ?? 0)} ${away} entry`
                }
                note={
                  calc.pastLine
                    ? `The position opens with ${fracPct(calc.roomOpen)} of room, which is inside the ${fracPct(calc.trigger)} at which a rescue is tried.`
                    : calc.linePx == null
                      ? 'No price above zero brings the account this close to liquidation.'
                      : `${price != null ? `${fracPct(calc.lineDist ?? 0)} ${away} entry, where ` : 'Where '}${fracPct(calc.trigger)} of room is left.`
                }
              />
              <Result
                label="A top-up can restore"
                value={`${fracPct(calc.restorable)} at most`}
                note={`The gap between the margin the position must hold at ${lev}× (${fracPct(calc.imr)}) and the margin it is liquidated at (${fracPct(calc.mmr)}). A rescue aims for ${pct(cfg.targetBufferPct)}.`}
              />
              <Result
                mark={sent ? 'sent' : undefined}
                label="Top-up sent"
                value={sent ? fmtUsd(calc.decision.grantedUsd) : 'None'}
                note={
                  !market.covered
                    ? 'This market is not covered.'
                    : sent
                      ? calc.decision.capReason === 'none'
                        ? `The full amount. One rescue can be at most ${fmtUsd(calc.paceUsd)}, ${pct(cfg.maxRescuePoolPct)} of the pool.`
                        : `Trimmed by a pool limit from ${fmtUsd(calc.decision.wantedUsd)}. One rescue can be at most ${fmtUsd(calc.paceUsd)}, ${pct(cfg.maxRescuePoolPct)} of the pool.`
                      : calc.decision.skip === 'NO_ROOM'
                        ? 'No room at this leverage setting.'
                        : `One rescue can be at most ${fmtUsd(calc.paceUsd)}, ${pct(cfg.maxRescuePoolPct)} of the pool.`
                }
              />
              <Result
                label="Margin at the open"
                value={fmtUsd(calc.openValue)}
                note={`${fracPct(calc.imr)} of the position at ${lev}×${extra > 0 ? `, plus ${fmtUsd(extra)} extra` : ''}. That leaves ${fracPct(calc.roomOpen)} of room before liquidation.`}
              />
              <Result
                mark="refund"
                label="Refund if liquidated anyway"
                value={!market.covered ? 'None' : refundUsd == null ? 'None' : `About ${fmtUsd(refundUsd)}`}
                note={
                  !market.covered
                    ? 'Liquidations in a market that is not covered are not refunded.'
                    : refundUsd == null
                      ? 'This position cannot be liquidated by a price above zero.'
                      : `The ${fmtUsd(calc.lossUsd)} lost from entry to the liquidation price, plus Orderly’s ${fracPct(market.liquidationFee)} liquidation fee, ${fmtUsd(calc.feeUsd)}, if the whole position is liquidated and no rescue came first. Top-ups from the ${plural(cfg.budgetWindowDays, 'day')} before are taken off.`
                }
              />
            </ul>

            {verdict && (
              <Tile tint={verdictTint} pad="none" role="status" className="mt-3 flex gap-3.5 p-4 sm:p-5">
                <TileBadge tint={verdictTint}>
                  {verdict.tone === 'ok' ? (
                    <CheckIcon size={15} />
                  ) : verdict.tone === 'warn' ? (
                    <WarnIcon size={15} />
                  ) : (
                    <InfoIcon size={15} />
                  )}
                </TileBadge>
                <div className="min-w-0 pt-1">
                  <div
                    className={cx(
                      'text-[14.5px] font-semibold',
                      verdict.tone === 'neutral' ? 'text-ink-100' : TINT_INK[verdictTint],
                    )}
                  >
                    {verdict.title}
                  </div>
                  <p className="mt-1 text-[13.5px] leading-relaxed text-ink-300">{verdict.body}</p>
                </div>
              </Tile>
            )}

            {market.covered && (
              <p className="mt-4 text-[13.5px] leading-relaxed text-ink-400">
                {cfg.minRestoredBufferPct > 0 ? (
                  calc.capHere >= market.maxLeverage ? (
                    <>On {market.coin} at this size a rescue has room at every leverage setting.</>
                  ) : (
                    <>
                      On {market.coin} at this size a rescue is sent up to a setting of{' '}
                      <span className="num font-medium text-ink-100">{calc.capHere}×</span>, and can restore the full{' '}
                      {pct(cfg.targetBufferPct)} up to{' '}
                      <span className="num font-medium text-ink-100">{calc.fullHere}×</span>.
                    </>
                  )
                ) : (
                  <>The rule set has the room check switched off, so a rescue is tried at any leverage setting.</>
                )}
                {verdict?.reach === 'rescue' && calc.largestInFull != null && (
                  <>
                    {' '}
                    With this pool, a position like this is rescued in full up to about{' '}
                    <span className="num font-medium text-ink-100">{fmtUsdCompact(calc.largestInFull)}</span>
                    {calc.largestAtAll != null && (
                      <>
                        , and in part up to about{' '}
                        <span className="num font-medium text-ink-100">{fmtUsdCompact(calc.largestAtAll)}</span>.
                        Anything larger waits for the pool to grow
                      </>
                    )}
                    .
                  </>
                )}
              </p>
            )}
          </>
        )}
      </div>

      <p className="border-t border-paper-700/70 bg-paper-800 px-5 py-4 text-[12.5px] leading-relaxed text-ink-500 sm:px-6">
        An estimate, for one position held alone in a cross account opened at this leverage setting.{' '}
        {example &&
          (failed
            ? 'Orderly’s market list could not be reached, so these are example figures for BTC. '
            : 'Until Orderly’s market list has loaded, these are example figures for BTC. ')}
        A real account has other positions, fees and funding, the payout wallet has its own limit per transfer
        {noDollarCap(r) ? '' : ', a wallet’s dollar limit is not counted here'}, and nothing here is a promise that a
        rescue will be sent.
      </p>
    </Tile>
  );
}

/* ---------------------------------- pieces -------------------------------- */

const FIELD =
  'h-11 w-full rounded-[14px] border border-transparent bg-paper-750 text-ink-100 outline-none transition-colors hover:border-paper-600 focus:border-brand focus:bg-paper-850';
const LABEL = 'text-[12.5px] font-medium text-ink-400';
const NOTE = 'mt-2 text-[12.5px] leading-relaxed text-ink-500';

function Field({
  label,
  htmlFor,
  labelId,
  aside,
  note,
  className,
  children,
}: {
  label: string;
  /** The control the label names. */
  htmlFor?: string;
  /** For a group of buttons, which a label element cannot name: the group points at this id instead. */
  labelId?: string;
  aside?: ReactNode;
  note?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cx('min-w-0', className)}>
      <div className="flex min-h-5 items-center justify-between gap-3">
        {htmlFor ? (
          <label htmlFor={htmlFor} className={LABEL}>
            {label}
          </label>
        ) : (
          <span id={labelId} className={LABEL}>
            {label}
          </span>
        )}
        {aside}
      </div>
      <div className="mt-2">{children}</div>
      {note && <p className={NOTE}>{note}</p>}
    </div>
  );
}

function MoneyInput({
  id,
  value,
  onChange,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (text: string) => void;
  placeholder?: string;
}) {
  return (
    <div className="relative">
      <span className="num pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-ink-500">$</span>
      <input
        id={id}
        inputMode="decimal"
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={cx(FIELD, 'num pr-3.5 pl-7.5 text-[15px]')}
      />
    </div>
  );
}

/** One meter, with what it shows and its reading above it. */
function MeterRow({ label, figure, children }: { label: string; figure: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 text-[12.5px]">
        <span className="font-medium text-ink-400">{label}</span>
        <span className="num font-medium text-ink-100">{figure}</span>
      </div>
      {children}
    </div>
  );
}

type Mark = 'liq' | 'line' | 'sent' | 'refund';

/** The small sign before a result, in the colour the meter gives the same thing. */
function MarkGlyph({ mark }: { mark: Mark }) {
  if (mark === 'line') return <span aria-hidden="true" className="h-3 w-[3px] rounded-full bg-brand" />;
  const fill = { liq: 'bg-rose-ink', sent: 'bg-mint-ink', refund: 'bg-peach-ink' }[mark];
  return <span aria-hidden="true" className={cx('h-2 w-2 rounded-full', fill)} />;
}

function Result({ mark, label, value, note }: { mark?: Mark; label: string; value: string; note: string }) {
  return (
    <li className="min-w-0 rounded-[18px] bg-paper-750 p-4">
      <Figure
        size="sm"
        label={
          <span className="inline-flex items-center gap-2">
            {mark && <MarkGlyph mark={mark} />}
            {label}
          </span>
        }
        value={value}
      />
      <p className="mt-2 text-[12.5px] leading-relaxed text-ink-400">{note}</p>
    </li>
  );
}
