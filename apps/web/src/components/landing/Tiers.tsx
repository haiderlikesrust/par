'use client';

import { DEFAULT_CONFIG, type TierId, type TierView } from '@parry/shared';
import { fmtCompact, fmtUsd, fmtUsdCompact } from '@/lib/format';
import { useShieldConfig, useToken } from '@/lib/keeper';
import { coverStartText } from '@/lib/shield';
import { SectionHead } from './Sections';

const TIER_COLOR: Record<TierId, string> = {
  bronze: 'var(--color-bronze)',
  silver: 'var(--color-silver)',
  gold: 'var(--color-gold)',
};

/** Until the keeper answers, show the built-in rule set so the page is never empty. */
const FALLBACK: TierView[] = DEFAULT_CONFIG.tiers.map((t) => ({
  id: t.id,
  name: t.name,
  minSupplyPct: t.minSupplyPct,
  minTokens: null,
  minUsd: null,
  rescuesPerPosition: t.rescuesPerPosition,
  weeklyCapUsd: t.weeklyCapUsd > 0 ? t.weeklyCapUsd : null,
  holders: 0,
}));

export function Tiers() {
  const { data } = useToken();
  const config = useShieldConfig();
  const tiers = data?.tiers?.length ? data.tiers : FALLBACK;
  const starts = coverStartText(
    config.data?.minHoldHours ?? DEFAULT_CONFIG.minHoldHours,
    config.data?.rampDays ?? DEFAULT_CONFIG.rampDays,
  );
  const anyCap = tiers.some((t) => t.weeklyCapUsd != null);

  return (
    <section id="tiers" className="mx-auto max-w-6xl scroll-mt-20 px-5 py-24">
      <SectionHead eyebrow="Tiers" title="A bigger bag is saved more times.">
        Each time a position reaches the Parry line, the pool tops it up. Your tier sets how many
        times one position is rescued before it is left to the refund queue.
        {!anyCap && ' There is no weekly or monthly limit.'}
      </SectionHead>

      <div className="reveal mt-12 grid gap-4 md:grid-cols-3">
        {tiers.map((t) => {
          const unlimited = t.rescuesPerPosition == null;
          return (
            <article
              key={t.id}
              className="surface lift relative isolate overflow-hidden rounded-lg border border-ink-600 p-6"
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
                <h3 className="display text-2xl" style={{ color: TIER_COLOR[t.id] }}>
                  {t.name}
                </h3>
                {t.holders > 0 && <span className="num text-xs text-fog-500">{t.holders} holders</span>}
              </div>

              <div className={unlimited ? 'display relative mt-7 text-4xl text-lime' : 'num relative mt-7 text-5xl text-fog-100'}>
                {unlimited ? 'Unlimited' : t.rescuesPerPosition}
              </div>
              <div className="mt-1.5 text-[13px] text-fog-500">
                {unlimited ? 'rescues, for as long as the pool can pay' : 'rescues per position'}
              </div>

              <dl className="mt-7 space-y-3 border-t border-ink-700 pt-5 text-sm">
                <div className="flex justify-between gap-4">
                  <dt className="text-fog-400">Hold at least</dt>
                  <dd className="num text-fog-100">{t.minSupplyPct}% of supply</dd>
                </div>
                {t.minTokens != null && (
                  <div className="flex justify-between gap-4">
                    <dt className="text-fog-400">That is</dt>
                    <dd className="num text-fog-100">
                      {fmtCompact(t.minTokens)} PARRY
                      {t.minUsd != null && <span className="text-fog-500"> · {fmtUsdCompact(t.minUsd)}</span>}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between gap-4">
                  <dt className="text-fog-400">Cover starts</dt>
                  <dd className="num text-fog-100">{starts}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-fog-400">Dollar limit</dt>
                  <dd className="num text-fog-100">
                    {t.weeklyCapUsd == null ? 'None' : `${fmtUsd(t.weeklyCapUsd, { decimals: 0 })} a week`}
                  </dd>
                </div>
              </dl>
            </article>
          );
        })}
      </div>
      <p className="mt-5 max-w-3xl text-xs leading-relaxed text-fog-500">
        Rescues are sized generously and paced so the pool lasts: no single rescue takes more than
        a small share of it. A position too large for the pool to move is not rescued; it goes to
        the refund queue. Tier numbers come from the keeper&apos;s configuration and may be tuned.
      </p>
    </section>
  );
}
