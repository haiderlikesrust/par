'use client';

import { BRAND, type TierId } from '@app/shared';
import { coverStartText } from '@/lib/cover';
import { fmtCompact, fmtUsd, fmtUsdCompact } from '@/lib/format';
import { useToken } from '@/lib/keeper';
import { pct, useRules } from '@/lib/rules';
import { SectionHead } from './Sections';

const TIER_COLOR: Record<TierId, string> = {
  bronze: 'var(--color-bronze)',
  silver: 'var(--color-silver)',
  gold: 'var(--color-gold)',
};

export function Tiers() {
  const { data } = useToken();
  const rules = useRules();
  // The token's own answer carries each tier's size in tokens and dollars; the rule set has the rest.
  const tiers = data?.tiers?.length ? data.tiers : rules.tiers;
  const starts = coverStartText(rules.cfg.minHoldHours, rules.cfg.rampDays);
  const anyCap = tiers.some((t) => t.weeklyCapUsd != null);

  return (
    <section id="tiers" className="mx-auto max-w-6xl scroll-mt-20 px-5 py-24">
      <SectionHead eyebrow="Tiers" title="A bigger bag is answered more times.">
        Each time a position reaches the {BRAND.name} line and can be rescued, the pool tops it up. Your tier
        sets how many times one position is rescued before it is left to the refund queue.
        {!anyCap && ' There is no weekly or monthly limit.'}
      </SectionHead>

      <div className="reveal mt-12 grid gap-4 md:grid-cols-3">
        {tiers.map((t) => {
          const unlimited = t.rescuesPerPosition == null;
          return (
            <article
              key={t.id}
              className="surface lift relative isolate overflow-hidden rounded-lg border border-deep-600 p-6"
            >
              <span
                className="absolute inset-x-0 top-0 h-0.5"
                style={{ background: TIER_COLOR[t.id] }}
                aria-hidden="true"
              />
              {/* a wash of the tier's own colour, falling from the top edge */}
              <span
                className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-44 opacity-[0.13]"
                style={{ background: `radial-gradient(75% 100% at 50% 0%, ${TIER_COLOR[t.id]}, transparent)` }}
                aria-hidden="true"
              />
              <div className="relative flex items-baseline justify-between">
                <h3 className="display text-[22px]" style={{ color: TIER_COLOR[t.id] }}>
                  {t.name}
                </h3>
                {t.holders > 0 && <span className="num text-xs text-chalk-500">{t.holders} holders</span>}
              </div>

              <div className={unlimited ? 'display relative mt-7 text-[2.5rem] leading-[3rem] font-medium text-chalk-100' : 'num relative mt-7 text-5xl text-chalk-100'}>
                {unlimited ? 'Unlimited' : t.rescuesPerPosition}
              </div>
              <div className="mt-1.5 text-[13px] text-chalk-500">
                {unlimited ? 'rescues, for as long as the pool can pay' : 'rescues per position'}
              </div>

              <dl className="mt-7 space-y-3 border-t border-deep-700 pt-5 text-sm">
                <div className="flex justify-between gap-4">
                  <dt className="text-chalk-400">Hold at least</dt>
                  <dd className="font-medium text-chalk-100 tabular-nums">{pct(t.minSupplyPct)} of supply</dd>
                </div>
                {t.minTokens != null && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-chalk-400">That is</dt>
                    <dd className="font-medium text-chalk-100 tabular-nums">
                      {fmtCompact(t.minTokens)} {BRAND.ticker}
                      {t.minUsd != null && <span className="text-chalk-500"> · {fmtUsdCompact(t.minUsd)}</span>}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between gap-4">
                  <dt className="text-chalk-400">Cover starts</dt>
                  <dd className="font-medium text-chalk-100 tabular-nums">{starts}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-chalk-400">Dollar limit</dt>
                  <dd className="font-medium text-chalk-100 tabular-nums">
                    {t.weeklyCapUsd == null ? 'None' : `${fmtUsd(t.weeklyCapUsd, { decimals: 0 })} a week`}
                  </dd>
                </div>
              </dl>
            </article>
          );
        })}
      </div>
      <p className="mt-5 max-w-3xl text-xs leading-relaxed text-chalk-500">
        Every tier is refunded the same way if a position is liquidated. No single rescue takes more than{' '}
        {pct(rules.cfg.maxRescuePoolPct)} of the pool, and a position too large for the pool to move is queued,
        not rescued. Tier numbers come from the keeper&apos;s rule set and may be tuned.
      </p>
    </section>
  );
}
