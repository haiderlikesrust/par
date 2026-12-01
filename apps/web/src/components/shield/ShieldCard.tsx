'use client';

import Link from 'next/link';
import type { WalletResponse } from '@parry/shared';
import { Pill, Skeleton, TierPill } from '@/components/ui/primitives';
import { fmtDuration, fmtPct, fmtUsd } from '@/lib/format';
import type { AccountRisk } from '@/lib/hl/account';
import { REASON_TEXT, STATUS_LABEL, STATUS_TONE, allowanceText, rescuesText } from '@/lib/shield';
import { HealthMeter } from './HealthMeter';

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <span className="text-fog-500">{label}</span>
      <span className="num text-fog-200">{children}</span>
    </div>
  );
}

/**
 * The account's margin health and what Parry would do about it. Sits beside
 * the order form so the answer to "am I covered?" is always on screen.
 */
export function ShieldCard({
  address,
  risk,
  riskLoading,
  shield,
  shieldError,
  trigger,
}: {
  address: string | undefined;
  risk: AccountRisk | undefined;
  riskLoading: boolean;
  shield: WalletResponse | undefined;
  shieldError: boolean;
  /** Rescue point on the 0..1 health scale. */
  trigger: number;
}) {
  const hasCross = (risk?.view.crossPositions.length ?? 0) > 0;
  const hasIsolated = (risk?.view.isolatedPositions.length ?? 0) > 0;
  const unsupported = risk?.mode === 'unsupported';
  const shielded = shield?.status === 'shielded' && !unsupported;

  let message: string;
  if (!address) message = 'Connect a wallet to see its margin health and cover.';
  else if (shieldError) message = 'Cover status is unavailable right now. Your margin health below is live from Hyperliquid.';
  else if (unsupported) message = REASON_TEXT.UNSUPPORTED_ACCOUNT_MODE;
  else if (!shield) message = 'Checking cover…';
  else if (shield.status === 'warming-up' && shield.coverageStartsAt) {
    message = `Cover starts in ${fmtDuration(shield.coverageStartsAt - shield.asOf)}.`;
  } else if (shielded && !hasCross && hasIsolated) message = REASON_TEXT.ISOLATED_ONLY;
  else message = REASON_TEXT[shield.reason] ?? REASON_TEXT.OK;

  return (
    <section aria-label="Shield" className="border-t border-ink-700 p-3.5">
      <div className="flex items-center justify-between">
        <h2 className="text-[13px] font-semibold text-fog-100">Shield</h2>
        <div className="flex items-center gap-1.5">
          {shield?.tier && <TierPill tier={shield.tier} />}
          {address && shield && !shieldError && (
            <Pill tone={unsupported ? 'neutral' : STATUS_TONE[shield.status]} dot>
              {unsupported ? 'Not covered' : STATUS_LABEL[shield.status]}
            </Pill>
          )}
        </div>
      </div>

      <HealthMeter
        className="mt-4"
        health={hasCross ? (risk?.health ?? null) : null}
        trigger={trigger}
        shielded={!!shielded}
      />

      <div className="mt-3 space-y-2">
        <Row label="Account equity">
          {riskLoading ? <Skeleton className="h-3.5 w-16" /> : risk ? fmtUsd(risk.equity) : '—'}
        </Row>
        <Row label="Margin ratio">{hasCross && risk ? fmtPct(risk.ratio * 100, 1) : '—'}</Row>
        <Row label="Room before liquidation">
          {hasCross && risk?.buffer != null ? fmtPct(risk.buffer * 100, 2) : '—'}
        </Row>
        {shield && !shieldError && shielded && shield.rescueAllowance && (
          <Row label={hasCross ? 'Rescues for this position' : 'Rescues per position'}>
            {hasCross
              ? allowanceText(shield.rescueAllowance.perPosition, shield.rescueAllowance.used)
              : rescuesText(shield.rescueAllowance.perPosition)}
          </Row>
        )}
        {shield && !shieldError && shield.budget.weeklyUsd != null && shield.budget.weeklyUsd > 0 && (
          <Row label="Budget left this week">
            {fmtUsd(shield.budget.remainingUsd)}{' '}
            <span className="text-fog-500">/ {fmtUsd(shield.budget.weeklyUsd, { decimals: 0 })}</span>
          </Row>
        )}
      </div>

      <p className="mt-3 text-xs leading-relaxed text-fog-400">{message}</p>
      {hasIsolated && hasCross && (
        <p className="mt-2 text-xs leading-relaxed text-warn">
          {risk!.view.isolatedPositions.length} isolated position
          {risk!.view.isolatedPositions.length > 1 ? 's are' : ' is'} outside the Shield.
        </p>
      )}
      <Link href="/shield" className="mt-3 inline-block text-xs text-lime hover:underline">
        Shield details →
      </Link>
    </section>
  );
}
