'use client';

import { BRAND, type TierId } from '@app/shared';
import type { Tint } from '@/components/ui/tiles';
import { coverStartText } from '@/lib/cover';
import { cx, fmtCompact, fmtUsd, fmtUsdCompact } from '@/lib/format';
import { useToken } from '@/lib/keeper';
import { pct, useRules } from '@/lib/rules';
import { Band, BandHead } from './parts';

const TIER: Record<TierId, { tint: Tint; bg: string; dot: string; rise: string }> = {
  bronze: { tint: 'peach', bg: 'bg-peach', dot: 'var(--color-bronze)', rise: 'lg:min-h-[340px]' },
  silver: { tint: 'sky', bg: 'bg-sky', dot: 'var(--color-silver)', rise: 'lg:min-h-[390px]' },
  gold: { tint: 'butter', bg: 'bg-butter', dot: 'var(--color-gold)', rise: 'lg:min-h-[440px]' },
};

/**
 * The three tiers as steps that rise: a bigger bag stands taller and is
 * lifted more times. On a phone they stack, all the same height.
 */
export function Tiers() {
  const { data } = useToken();
  const rules = useRules();
  // The token's own answer carries each tier's size in tokens and dollars; the rule set has the rest.
  const tiers = data?.tiers?.length ? data.tiers : rules.tiers;
  const starts = coverStartText(rules.cfg.minHoldHours, rules.cfg.rampDays);
  const anyCap = tiers.some((t) => t.weeklyCapUsd != null);

  return (
    <Band id="tiers">
      <BandHead title="Hold more, get lifted more often">
        The {BRAND.cashtag} in your wallet sets your tier, and your tier sets how many times one position can be
        rescued before it is left to the refund line.{!anyCap && ' There is no weekly or monthly limit.'}
      </BandHead>

      <div className="reveal grid gap-4 lg:grid-cols-3 lg:items-end">
        {tiers.map((t) => {
          const look = TIER[t.id];
          const unlimited = t.rescuesPerPosition == null;
          return (
            <article key={t.id} className={cx('flex flex-col rounded-tile p-6 sm:p-7', look.bg, look.rise)}>
              <div className="flex items-center justify-between">
                <h3 className="inline-flex items-center gap-2.5 text-[16px] font-semibold text-ink-100">
                  <span aria-hidden="true" className="h-3 w-3 rounded-full ring-4 ring-paper-850/70" style={{ background: look.dot }} />
                  {t.name}
                </h3>
                {t.holders > 0 && <span className="num text-[12px] text-ink-500">{t.holders} holders</span>}
              </div>

              <div className="mt-8">
                <div className={cx('num leading-none font-semibold tracking-[-0.04em] text-ink-100', unlimited ? 'text-[40px]' : 'text-[56px]')}>
                  {unlimited ? 'Unlimited' : t.rescuesPerPosition}
                </div>
                <div className="mt-2 text-[13.5px] text-ink-400">
                  {unlimited ? 'rescues, for as long as the pool can pay' : 'rescues per position'}
                </div>
              </div>

              <dl className="mt-auto space-y-2 pt-8 text-[13.5px]">
                <div className="flex justify-between gap-4 rounded-[14px] bg-paper-850/70 px-3.5 py-2.5">
                  <dt className="text-ink-400">Hold at least</dt>
                  <dd className="num font-semibold text-ink-100">{pct(t.minSupplyPct)} of supply</dd>
                </div>
                {t.minTokens != null && (
                  <div className="flex justify-between gap-4 rounded-[14px] bg-paper-850/70 px-3.5 py-2.5">
                    <dt className="text-ink-400">That is</dt>
                    <dd className="num text-right font-semibold text-ink-100">
                      {fmtCompact(t.minTokens)} {BRAND.ticker}
                      {t.minUsd != null && <span className="font-normal text-ink-500"> · {fmtUsdCompact(t.minUsd)}</span>}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between gap-4 rounded-[14px] bg-paper-850/70 px-3.5 py-2.5">
                  <dt className="text-ink-400">Cover starts</dt>
                  <dd className="num text-right font-semibold text-ink-100">{starts}</dd>
                </div>
                <div className="flex justify-between gap-4 rounded-[14px] bg-paper-850/70 px-3.5 py-2.5">
                  <dt className="text-ink-400">Dollar limit</dt>
                  <dd className="num font-semibold text-ink-100">
                    {t.weeklyCapUsd == null ? 'None' : `${fmtUsd(t.weeklyCapUsd, { decimals: 0 })} a week`}
                  </dd>
                </div>
              </dl>
            </article>
          );
        })}
      </div>
      <p className="mt-5 max-w-3xl text-[12.5px] leading-relaxed text-ink-500">
        Every tier is refunded the same way if a position is liquidated. No single rescue takes more than{' '}
        {pct(rules.cfg.maxRescuePoolPct)} of the pool, and a position too large for the pool to move is queued, not
        rescued. Tier numbers come from the keeper&apos;s rule set and may be tuned.
      </p>
    </Band>
  );
}
