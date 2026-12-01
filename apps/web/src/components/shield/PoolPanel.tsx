'use client';

import { DEFAULT_CONFIG, type ActivityView, type RescueView } from '@parry/shared';
import { ShieldIcon } from '@/components/ui/icons';
import { Empty, Skeleton, Stat, TierPill } from '@/components/ui/primitives';
import { HL_APP_URL } from '@/lib/env';
import { cx, fmtPct, fmtUsd, fmtUsdCompact, shortAddr, timeAgo } from '@/lib/format';
import { useActivity, usePool, useRescues, useShieldConfig } from '@/lib/keeper';
import { coverStartText, noDailyCap } from '@/lib/shield';
import { BarSeries } from './BarSeries';

export function PoolPanel() {
  const { data, isLoading, isError } = usePool();
  const { data: rules } = useShieldConfig();
  // With no daily limit the whole balance can go, so the line under it says what went out today.
  const unpaced = noDailyCap(rules?.dailyPoolSpendCapPct ?? DEFAULT_CONFIG.dailyPoolSpendCapPct);

  if (isError) {
    return (
      <section className="panel">
        <Empty title="Pool figures are unavailable">The Shield service did not answer. This page retries on its own.</Empty>
      </section>
    );
  }

  const inflow30 = data?.inflowDaily.reduce((s, p) => s + p.usd, 0);
  const spend30 = data?.spendDaily.reduce((s, p) => s + p.usd, 0);

  return (
    <section aria-label="The pool" className="panel">
      {data?.paused && (
        <p className="border-b border-down/30 bg-down-900 px-6 py-3 text-[13px] text-down" role="status">
          The Shield is paused{data.pauseReason ? `: ${data.pauseReason}` : ''}. No transfers are being sent.
        </p>
      )}
      <div className="grid grid-cols-2 gap-x-6 gap-y-7 p-6 lg:grid-cols-4">
        <Stat
          label="Protection pool"
          loading={isLoading}
          value={fmtUsd(data?.protection.balanceUsd)}
          sub={
            data
              ? unpaced
                ? `${fmtUsd(data.protection.spentTodayUsd, { decimals: 0 })} sent in rescues today`
                : `${fmtUsd(data.protection.dailyRemainingUsd, { decimals: 0 })} spendable today`
              : undefined
          }
          valueClassName="text-2xl text-lime"
        />
        <Stat
          label="Refund pool"
          loading={isLoading}
          value={fmtUsd(data?.refund.balanceUsd)}
          sub={data ? `${fmtUsd(data.refund.owedUsd, { decimals: 0 })} still owed to ${data.refund.waiting} in line` : undefined}
          valueClassName="text-2xl"
        />
        <Stat
          label="All-time inflow"
          loading={isLoading}
          value={fmtUsdCompact(data?.totals.inflowUsd)}
          sub="creator fees received"
          valueClassName="text-2xl"
        />
        <Stat
          label="Unclaimed on Elysium"
          loading={isLoading}
          value={data?.unclaimedFees ? `${data.unclaimedFees.hype.toLocaleString('en-US', { maximumFractionDigits: 2 })} HYPE` : '—'}
          sub={
            data?.unclaimedFees?.usd != null
              ? `≈ ${fmtUsd(data.unclaimedFees.usd, { decimals: 0 })}, not in the pool yet`
              : 'fees waiting to be claimed'
          }
          valueClassName="text-2xl"
        />
      </div>

      <div className="grid gap-8 border-t border-ink-700 p-6 md:grid-cols-2">
        {isLoading ? (
          <>
            <Skeleton className="h-48 w-full" />
            <Skeleton className="h-48 w-full" />
          </>
        ) : (
          <>
            <BarSeries title="Fees into the pool, last 30 days" data={data?.inflowDaily ?? []} color="#c8ff2e" total={inflow30} />
            <BarSeries title="Paid out to holders, last 30 days" data={data?.spendDaily ?? []} color="#98a1a9" total={spend30} />
          </>
        )}
      </div>
    </section>
  );
}

export function RescueFeed() {
  const { data, isLoading, isError } = useRescues(12);
  return (
    <section aria-label="Latest rescues" className="panel min-w-0 overflow-hidden">
      <h2 className="border-b border-ink-700 px-5 py-4 text-[15px] font-semibold text-fog-100">Latest rescues</h2>
      {isLoading ? (
        <div className="space-y-3 p-5">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-5 w-full" />
          ))}
        </div>
      ) : isError ? (
        <Empty title="Unavailable right now" />
      ) : !data || data.items.length === 0 ? (
        <Empty title="No rescues yet" icon={<ShieldIcon size={20} />}>
          The first top-up shows here the moment it is sent.
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-left text-[13px]">
            <thead>
              <tr className="eyebrow text-[10px]">
                <th className="px-5 py-2.5 font-normal">Wallet</th>
                <th className="px-3 py-2.5 font-normal">Market</th>
                <th className="px-3 py-2.5 text-right font-normal">Room left</th>
                <th className="px-3 py-2.5 text-right font-normal">Sent</th>
                <th className="px-5 py-2.5 text-right font-normal">When</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((r: RescueView) => (
                <tr key={r.id} className="border-t border-ink-700/70 transition-colors hover:bg-white/[0.025]">
                  <td className="px-5 py-2.5">
                    <span className="num text-fog-200">{shortAddr(r.address)}</span>
                    <TierPill tier={r.tier} className="ml-2 align-middle" />
                  </td>
                  <td className="px-3 py-2.5 text-fog-300">{r.coin ?? '—'}</td>
                  <td className="num px-3 py-2.5 text-right text-warn">{fmtPct(r.bufferBeforePct, 2)}</td>
                  <td className="num px-3 py-2.5 text-right text-lime">
                    +{fmtUsd(r.amountUsd)}
                    {r.status !== 'sent' && <span className="ml-1.5 font-sans text-[10px] text-warn">{r.status === 'pending' ? 'pending' : 'dry run'}</span>}
                  </td>
                  <td className="num px-5 py-2.5 text-right text-fog-500">{timeAgo(r.ts)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const EVENT: Record<ActivityView['type'], { label: string; tone: string }> = {
  rescue: { label: 'Rescue', tone: 'text-lime' },
  refund: { label: 'Refund paid', tone: 'text-up' },
  liquidation: { label: 'Liquidation queued', tone: 'text-down' },
  deposit: { label: 'Fees deposited', tone: 'text-fog-100' },
  pause: { label: 'Shield paused', tone: 'text-warn' },
  resume: { label: 'Shield resumed', tone: 'text-fog-100' },
};

export function ActivityFeed() {
  const { data, isLoading, isError } = useActivity(14);
  return (
    <section aria-label="Activity" className="panel min-w-0 overflow-hidden">
      <h2 className="border-b border-ink-700 px-5 py-4 text-[15px] font-semibold text-fog-100">Activity</h2>
      {isLoading ? (
        <div className="space-y-3 p-5">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-5 w-full" />
          ))}
        </div>
      ) : isError ? (
        <Empty title="Unavailable right now" />
      ) : !data || data.items.length === 0 ? (
        <Empty
          title="Nothing has happened yet"
          icon={
            <svg
              width="20"
              height="20"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M1.5 8h3l1.6-4 3 8 1.6-4h3.8" />
            </svg>
          }
        >
          Deposits, rescues and refunds are listed here as they happen.
        </Empty>
      ) : (
        <ul className="divide-y divide-ink-700/70">
          {data.items.map((e) => {
            const meta = EVENT[e.type] ?? { label: e.type, tone: 'text-fog-200' };
            return (
              <li
                key={e.id}
                className="flex items-center justify-between gap-3 px-5 py-2.5 text-[13px] transition-colors hover:bg-white/[0.025]"
              >
                <span className="min-w-0 truncate">
                  <span className={cx('font-medium', meta.tone)}>{meta.label}</span>
                  {e.address && <span className="num ml-2 text-fog-400">{shortAddr(e.address)}</span>}
                  {e.coin && <span className="ml-2 text-fog-500">{e.coin}</span>}
                </span>
                <span className="num shrink-0 text-right">
                  {e.amountUsd != null && <span className="text-fog-100">{fmtUsd(e.amountUsd)}</span>}
                  <span className="ml-3 text-xs text-fog-500">{timeAgo(e.ts)}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function Rules() {
  const { data } = useShieldConfig();
  if (!data) return null;
  const rows: [string, string][] = [
    ['Rescue fires at', `${data.triggerBufferPct}% from liquidation, or margin ratio ${Math.round(data.triggerRatio * 100)}%`],
    ['Rescue restores', `${data.targetBufferPct}% of room, ratio at most ${Math.round(data.targetRatio * 100)}%`],
    [
      'Rescues per position',
      data.tiers.map((t) => `${t.name} ${t.rescuesPerPosition == null ? 'unlimited' : t.rescuesPerPosition}`).join(' · '),
    ],
    [
      'Dollar limit per wallet',
      data.tiers.some((t) => t.weeklyCapUsd != null) || data.bagValueCapPct > 0
        ? [
            data.tiers.some((t) => t.weeklyCapUsd != null) ? 'tier cap' : null,
            data.bagValueCapPct > 0 ? `${data.bagValueCapPct}% of bag value` : null,
          ]
            .filter(Boolean)
            .join(' or ')
        : 'None, weekly or monthly',
    ],
    ['Cover starts', coverStartText(data.minHoldHours, data.rampDays)],
    ['Fee split', `${Math.round(data.protectionShare * 100)}% protection, ${Math.round((1 - data.protectionShare) * 100)}% refunds`],
    [
      'Pacing',
      `One rescue takes at most ${data.maxRescuePoolPct ?? DEFAULT_CONFIG.maxRescuePoolPct}% of the pool; ${
        noDailyCap(data.dailyPoolSpendCapPct) ? 'no daily limit' : `each pool spends at most ${data.dailyPoolSpendCapPct}% a day`
      }`,
    ],
    ['Isolated liquidations', data.refundIsolated ? 'Can join the refund queue' : 'Not refunded'],
    ['Markets covered', data.coveredCoins.includes('*') ? 'All' : data.coveredCoins.join(', ')],
  ];
  return (
    <section aria-label="Rules in force" className="panel">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-ink-700 px-6 py-4">
        <h2 className="text-[15px] font-semibold text-fog-100">Rules in force</h2>
        {data.payoutAddress && (
          <a
            href={`${HL_APP_URL}/explorer/address/${data.payoutAddress}`}
            target="_blank"
            rel="noreferrer"
            className="num text-xs text-fog-400 hover:text-lime"
          >
            Payout wallet {shortAddr(data.payoutAddress)} ↗
          </a>
        )}
      </div>
      <dl className="grid gap-x-10 gap-y-4 p-6 text-[13px] sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-6 border-b border-ink-700/60 pb-3">
            <dt className="shrink-0 text-fog-500">{k}</dt>
            <dd className="text-right text-fog-100">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
