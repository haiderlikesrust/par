'use client';

import { DEFAULT_CONFIG } from '@app/shared';
import { ArrowUpRight } from '@/components/ui/icons';
import { IconBadge, Tile, TileHead } from '@/components/ui/tiles';
import { coverStartText, noDailyCap } from '@/lib/cover';
import { explorerAddress } from '@/lib/env';
import { cx, shortAddr } from '@/lib/format';
import { useRulesConfig } from '@/lib/keeper';
import { pct, plural } from '@/lib/rules';
import { RulesIcon } from './glyphs';

const LINK =
  'num inline-flex h-8 items-center gap-1 rounded-full bg-paper-750 px-3 text-[12px] font-medium text-ink-300 transition-colors hover:bg-paper-700 hover:text-ink-100';

/** The rules the keeper is running with, one short pair of words each. */
export function Rules({ className }: { className?: string }) {
  const { data } = useRulesConfig();
  if (!data) return null;
  const capped = data.tiers.some((t) => t.weeklyCapUsd != null) || data.bagValueCapPct > 0;
  const rows: [string, string][] = [
    [
      'Rescue fires at',
      `${pct(data.triggerBufferPct)} from liquidation, or margin ratio ${Math.round(data.triggerRatio * 100)}%${
        data.minRestoredBufferPct > 0 ? '' : '. At very high leverage: when half the room a top-up can restore is left'
      }`,
    ],
    ['Rescue restores', `Up to ${pct(data.targetBufferPct)} of room, never past the margin the account must hold`],
    [
      'Refund only when',
      data.minRestoredBufferPct > 0
        ? `A top-up could restore less than ${pct(data.minRestoredBufferPct)}, or the margin is isolated`
        : 'The margin is isolated',
    ],
    [
      'Rescues per position',
      data.tiers.map((t) => `${t.name} ${t.rescuesPerPosition == null ? 'unlimited' : t.rescuesPerPosition}`).join(' · '),
    ],
    [
      'Dollar limit per wallet',
      capped
        ? [
            data.tiers.some((t) => t.weeklyCapUsd != null) ? 'tier cap' : null,
            data.bagValueCapPct > 0 ? `${pct(data.bagValueCapPct)} of bag value` : null,
          ]
            .filter(Boolean)
            .join(' or ')
        : 'None, weekly or monthly',
    ],
    ['Cover starts', coverStartText(data.minHoldHours, data.rampDays)],
    [
      'After a rescue',
      `Withdrawing or raising leverage within ${plural(data.postRescueWatchHours, 'hour')} suspends cover for ${plural(data.suspensionDays, 'day')}`,
    ],
    ['Fee split', `${Math.round(data.protectionShare * 100)}% protection, ${Math.round((1 - data.protectionShare) * 100)}% refunds`],
    [
      'Pacing',
      `One rescue takes at most ${pct(data.maxRescuePoolPct ?? DEFAULT_CONFIG.maxRescuePoolPct)} of the pool; ${
        noDailyCap(data.dailyPoolSpendCapPct) ? 'no daily limit' : `each pool spends at most ${pct(data.dailyPoolSpendCapPct)} a day`
      }`,
    ],
    ['Isolated liquidations', data.refundIsolated ? 'Can join the refund queue' : 'Not refunded'],
    ['Markets covered', data.coveredCoins.includes('*') ? 'All' : data.coveredCoins.join(', ')],
  ];
  return (
    <Tile as="section" aria-label="Rules in force" className={cx('min-w-0', className)}>
      <TileHead
        title="Rules in force"
        sub="What the keeper runs with right now."
        icon={
          <IconBadge tint="butter">
            <RulesIcon size={16} />
          </IconBadge>
        }
      />
      {(data.tokenAddress || data.payoutAddress) && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {data.tokenAddress && (
            <a href={explorerAddress(data.tokenAddress)} target="_blank" rel="noreferrer" className={LINK}>
              Token {shortAddr(data.tokenAddress, 4, 4)}
              <ArrowUpRight size={11} />
            </a>
          )}
          {data.payoutAddress && (
            <a href={explorerAddress(data.payoutAddress)} target="_blank" rel="noreferrer" className={LINK}>
              Payout wallet {shortAddr(data.payoutAddress, 4, 4)}
              <ArrowUpRight size={11} />
            </a>
          )}
        </div>
      )}
      <dl className="mt-5 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map(([k, v]) => (
          <div key={k} className="rounded-[16px] bg-paper-750/70 px-4 py-3">
            <dt className="text-[12px] font-medium text-ink-500">{k}</dt>
            <dd className="mt-1 text-[13.5px] leading-snug text-ink-100">{v}</dd>
          </div>
        ))}
      </dl>
    </Tile>
  );
}
