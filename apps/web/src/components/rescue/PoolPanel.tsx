'use client';

import Link from 'next/link';
import { DEFAULT_CONFIG, type ActivityView, type RescueView } from '@app/shared';
import { ArrowUpRight, RescueIcon } from '@/components/ui/icons';
import { Empty, Skeleton, Stat, TierPill } from '@/components/ui/primitives';
import { arrival, coverStartText, noDailyCap } from '@/lib/cover';
import { explorerAddress, explorerTx } from '@/lib/env';
import { cx, fmtPct, fmtUsd, fmtUsdCompact, shortAddr, timeAgo } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useActivity, usePool, useRescues, useRulesConfig } from '@/lib/keeper';
import { pct, plural } from '@/lib/rules';
import { BarSeries } from './BarSeries';

export function PoolPanel() {
  const { data, isLoading, isError } = usePool();
  const { data: rules } = useRulesConfig();
  // With no daily limit the whole balance can go, so the line under it says what went out today.
  const unpaced = noDailyCap(rules?.dailyPoolSpendCapPct ?? DEFAULT_CONFIG.dailyPoolSpendCapPct);

  if (isError) {
    return (
      <section className="panel">
        <Empty title="Pool figures are unavailable">The pool service did not answer. This page retries on its own.</Empty>
      </section>
    );
  }

  const inflow30 = data?.inflowDaily.reduce((s, p) => s + p.usd, 0);
  const spend30 = data?.spendDaily.reduce((s, p) => s + p.usd, 0);

  return (
    <section aria-label="The pool" className="panel">
      {data?.paused && (
        <p className="border-b border-down/30 bg-down-900 px-6 py-3 text-[13px] text-down" role="status">
          Payouts are paused{data.pauseReason ? `: ${data.pauseReason}` : ''}. Nothing is being sent.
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
          valueClassName="text-2xl text-signal"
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
          sub="fees received, in USDC"
          valueClassName="text-2xl"
        />
        <Stat
          label="Unclaimed on Meteora"
          loading={isLoading}
          value={data?.unclaimedFees ? `${data.unclaimedFees.sol.toLocaleString('en-US', { maximumFractionDigits: 3 })} SOL` : '—'}
          sub={
            data?.unclaimedFees?.usd != null
              ? `≈ ${fmtUsd(data.unclaimedFees.usd, { decimals: 0 })}, not in the pool yet`
              : 'trading fees waiting to be claimed'
          }
          valueClassName="text-2xl"
        />
      </div>

      <div className="grid gap-8 border-t border-deep-700 p-6 md:grid-cols-2">
        {isLoading ? (
          <>
            <Skeleton className="h-48 w-full" />
            <Skeleton className="h-48 w-full" />
          </>
        ) : (
          <>
            <BarSeries title="Fees into the pool, last 30 days" data={data?.inflowDaily ?? []} color="#ff5a1f" total={inflow30} />
            <BarSeries title="Paid out to holders, last 30 days" data={data?.spendDaily ?? []} color="#929db0" total={spend30} />
          </>
        )}
      </div>
    </section>
  );
}

export function RescueFeed() {
  const { data, isLoading, isError } = useRescues(12);
  const ticking = useNow(1000);
  const now = ticking ?? data?.asOf ?? 0;
  return (
    <section aria-label="Latest rescues" className="panel min-w-0 overflow-hidden">
      <h2 className="border-b border-deep-700 px-5 py-4 text-[15px] font-semibold text-chalk-100">Latest rescues</h2>
      {isLoading ? (
        <div className="space-y-3 p-5">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-5 w-full" />
          ))}
        </div>
      ) : isError ? (
        <Empty title="Unavailable right now" />
      ) : !data || data.items.length === 0 ? (
        <Empty title="No rescues yet" icon={<RescueIcon size={20} />}>
          The first top-up shows here the moment it is sent.
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[600px] text-left text-[13px]">
            <thead>
              <tr className="eyebrow text-[10px] whitespace-nowrap">
                <th className="px-5 py-2.5 font-normal">Wallet</th>
                <th className="px-3 py-2.5 font-normal">Market</th>
                <th className="px-3 py-2.5 text-right font-normal">Room left</th>
                <th className="px-3 py-2.5 text-right font-normal">Sent</th>
                <th
                  className="cursor-help px-3 py-2.5 text-right font-normal"
                  title="From the keeper sending the deposit on Solana to the exchange counting it in the account."
                >
                  Took
                </th>
                <th className="px-5 py-2.5 text-right font-normal">When</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((r: RescueView) => {
                const took = arrival(r, now);
                return (
                  <tr key={r.id} className="border-t border-deep-700/70 transition-colors hover:bg-white/[0.025]">
                    <td className="px-5 py-2.5 whitespace-nowrap">
                      <Link
                        href={`/rescue?address=${encodeURIComponent(r.address)}`}
                        className="num text-chalk-200 underline decoration-transparent underline-offset-4 hover:decoration-deep-500"
                      >
                        {shortAddr(r.address, 4, 4)}
                      </Link>
                      <TierPill tier={r.tier} className="ml-2 align-middle" />
                    </td>
                    <td className="px-3 py-2.5 text-chalk-300">{r.coin ?? '—'}</td>
                    <td className="num px-3 py-2.5 text-right text-warn">{fmtPct(r.bufferBeforePct, 2)}</td>
                    {/* Orange: this is the pool acting. */}
                    <td className="num px-3 py-2.5 text-right whitespace-nowrap text-signal-400">
                      +{fmtUsd(r.amountUsd)}
                      {r.status !== 'sent' && (
                        <span className="ml-1.5 font-sans text-[10px] text-warn">{r.status === 'pending' ? 'pending' : 'dry run'}</span>
                      )}
                    </td>
                    <td className={cx('num px-3 py-2.5 text-right whitespace-nowrap', took?.pending ? 'text-warn' : 'text-chalk-300')}>
                      {took ? took.text : '—'}
                    </td>
                    <td className="num px-5 py-2.5 text-right whitespace-nowrap text-chalk-500">
                      {r.txHash ? (
                        <a
                          href={explorerTx(r.txHash)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 hover:text-chalk-200"
                          title="Open the transaction on a Solana explorer"
                        >
                          {timeAgo(r.ts, now)}
                          <ArrowUpRight size={11} />
                        </a>
                      ) : (
                        timeAgo(r.ts, now)
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const EVENT: Record<ActivityView['type'], { label: string; tone: string }> = {
  rescue: { label: 'Rescue', tone: 'text-signal-400' },
  refund: { label: 'Refund paid', tone: 'text-up' },
  liquidation: { label: 'Liquidation queued', tone: 'text-down' },
  deposit: { label: 'Fees added', tone: 'text-chalk-100' },
  pause: { label: 'Payouts paused', tone: 'text-warn' },
  resume: { label: 'Payouts resumed', tone: 'text-chalk-100' },
};

export function ActivityFeed() {
  const { data, isLoading, isError } = useActivity(14);
  const ticking = useNow(1000);
  const now = ticking ?? data?.asOf ?? 0;
  return (
    <section aria-label="Activity" className="panel min-w-0 overflow-hidden">
      <h2 className="border-b border-deep-700 px-5 py-4 text-[15px] font-semibold text-chalk-100">Activity</h2>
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
          Fees, rescues and refunds are listed here as they happen.
        </Empty>
      ) : (
        <ul className="divide-y divide-deep-700/70">
          {data.items.map((e) => {
            const meta = EVENT[e.type] ?? { label: e.type, tone: 'text-chalk-200' };
            return (
              <li
                key={e.id}
                className="flex items-center justify-between gap-3 px-5 py-2.5 text-[13px] transition-colors hover:bg-white/[0.025]"
              >
                <span className="min-w-0 truncate">
                  <span className={cx('font-medium', meta.tone)}>{meta.label}</span>
                  {e.address && <span className="num ml-2 text-chalk-400">{shortAddr(e.address, 4, 4)}</span>}
                  {e.coin && <span className="ml-2 text-chalk-500">{e.coin}</span>}
                </span>
                <span className="num shrink-0 text-right">
                  {e.amountUsd != null && <span className="text-chalk-100">{fmtUsd(e.amountUsd)}</span>}
                  <span className="ml-3 text-xs text-chalk-500">{timeAgo(e.ts, now)}</span>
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
  const link = 'num inline-flex items-center gap-1 text-xs text-chalk-400 hover:text-chalk-100';
  return (
    <section aria-label="Rules in force" className="panel">
      <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-b border-deep-700 px-6 py-4">
        <h2 className="text-[15px] font-semibold text-chalk-100">Rules in force</h2>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          {data.tokenAddress && (
            <a href={explorerAddress(data.tokenAddress)} target="_blank" rel="noreferrer" className={link}>
              Token {shortAddr(data.tokenAddress, 4, 4)}
              <ArrowUpRight size={11} />
            </a>
          )}
          {data.payoutAddress && (
            <a href={explorerAddress(data.payoutAddress)} target="_blank" rel="noreferrer" className={link}>
              Payout wallet {shortAddr(data.payoutAddress, 4, 4)}
              <ArrowUpRight size={11} />
            </a>
          )}
        </div>
      </div>
      <dl className="grid gap-x-10 gap-y-4 p-6 text-[13px] sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-6 border-b border-deep-700/60 pb-3">
            <dt className="shrink-0 text-chalk-500">{k}</dt>
            <dd className="text-right text-chalk-100">{v}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
