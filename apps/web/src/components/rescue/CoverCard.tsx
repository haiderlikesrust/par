'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { triggerHealth, type WalletResponse } from '@app/shared';
import { RescueIcon } from '@/components/ui/icons';
import { Pill, TierPill } from '@/components/ui/primitives';
import { IconBadge, Tile, TileHead } from '@/components/ui/tiles';
import { REASON_TEXT, allowanceText, rescuesText, statusPill } from '@/lib/cover';
import { fmtDuration, fmtPct, fmtUsd } from '@/lib/format';
import type { Rules } from '@/lib/rules';
import type { AccountRisk } from '@/lib/venue/risk';
import { HealthMeter } from './HealthMeter';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[12.5px]">
      <span className="text-ink-500">{label}</span>
      <span className="num font-medium text-ink-200">{children}</span>
    </div>
  );
}

/**
 * The account's margin health and what the pool would do about it. Sits
 * beside the order form so the answer to "am I covered?" is always on screen:
 * the status first, then the meter, then the figures behind it.
 */
export function CoverCard({
  address,
  risk,
  cover,
  coverError,
  book,
}: {
  address: string | undefined;
  /** Live margin picture from Orderly. Undefined until trading is enabled. */
  risk: AccountRisk | undefined;
  /** What the keeper says about this wallet. */
  cover: WalletResponse | undefined;
  coverError: boolean;
  book: Rules;
}) {
  const hasCross = (risk?.crossCount ?? 0) > 0;
  const isolated = risk?.isolatedCount ?? 0;
  const covered = cover?.status === 'covered';
  const noRoom = hasCross && risk?.canRescue === false;

  let message: string;
  if (!address) message = 'Connect a wallet to see its margin health and cover.';
  else if (coverError) message = 'Cover status is unavailable right now. Margin health is live from Orderly.';
  else if (!cover) message = 'Checking cover…';
  else if (cover.status === 'warming-up' && cover.coverageStartsAt) {
    message = `Cover starts in ${fmtDuration(cover.coverageStartsAt - cover.asOf)}.`;
  } else if (covered && !hasCross && isolated > 0) message = REASON_TEXT.ISOLATED_ONLY;
  else if (covered && noRoom) message = REASON_TEXT.NO_ROOM;
  else message = REASON_TEXT[cover.reason] ?? REASON_TEXT.OK;

  const pill = cover && !coverError ? statusPill(cover) : null;

  return (
    <Tile as="section" aria-label="Cover" pad="sm">
      <TileHead
        title="Cover"
        icon={
          <IconBadge tint="iris" size="sm">
            <RescueIcon size={14} />
          </IconBadge>
        }
        action={
          (cover?.tier || (address && pill)) && (
            <>
              {cover?.tier && <TierPill tier={cover.tier} />}
              {address && pill && (
                <Pill tone={pill.tone} dot>
                  {pill.label}
                </Pill>
              )}
            </>
          )
        }
      />

      {/* The meter on a soft well of its own, so its three zones read against something calm. */}
      <div className="mt-4 rounded-[16px] bg-paper-750/70 px-3.5 pt-3.5 pb-2.5">
        <HealthMeter
          health={hasCross ? (risk?.health ?? null) : null}
          trigger={triggerHealth(book.cfg, risk?.snapshot ?? undefined)}
          covered={covered}
          refundOnly={noRoom}
        />
      </div>

      <div className="mt-4 space-y-2 px-0.5">
        <Row label="Room before liquidation">
          {hasCross && risk?.buffer != null ? fmtPct(risk.buffer * 100, 2) : '—'}
        </Row>
        <Row label="A rescue could restore">
          {hasCross && risk?.restorable != null
            ? `up to ${fmtPct(Math.min(risk.restorable * 100, book.cfg.targetBufferPct), 1)}`
            : '—'}
        </Row>
        {cover && !coverError && covered && cover.rescueAllowance && (
          <Row label={hasCross ? 'Rescues for this position' : 'Rescues per position'}>
            {hasCross
              ? allowanceText(cover.rescueAllowance.perPosition, cover.rescueAllowance.used)
              : rescuesText(cover.rescueAllowance.perPosition)}
          </Row>
        )}
        {cover && !coverError && cover.budget.weeklyUsd != null && cover.budget.weeklyUsd > 0 && (
          <Row label="Budget left this week">
            {fmtUsd(cover.budget.remainingUsd)}{' '}
            <span className="font-normal text-ink-500">/ {fmtUsd(cover.budget.weeklyUsd, { decimals: 0 })}</span>
          </Row>
        )}
      </div>

      <p className="mt-3.5 px-0.5 text-[12.5px] leading-relaxed text-ink-400">{message}</p>
      {isolated > 0 && hasCross && (
        <p className="mt-2.5 rounded-[14px] bg-butter px-3 py-2.5 text-[12.5px] leading-relaxed text-butter-ink">
          {isolated} isolated position{isolated > 1 ? 's are' : ' is'} not rescued. A liquidation there still joins the
          refund queue.
        </p>
      )}
      <Link
        href="/rescue"
        className="mt-3.5 inline-flex h-8 items-center rounded-full bg-paper-750 px-3.5 text-[12.5px] font-medium text-ink-300 transition-colors hover:bg-paper-700 hover:text-ink-100"
      >
        Cover details
      </Link>
    </Tile>
  );
}
