'use client';

import { DEFAULT_CONFIG, type QueueEntryView } from '@parry/shared';
import { useWallet } from '@/lib/wallet';
import { ModeNote } from '@/components/layout/ModeBadge';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { QueueIcon } from '@/components/ui/icons';
import { Empty, Pill, Skeleton, Stat, TierPill } from '@/components/ui/primitives';
import { cx, fmtUsd, fmtUsdCompact, shortAddr, timeAgo } from '@/lib/format';
import { useQueue, useShieldConfig } from '@/lib/keeper';

const STATUS: Record<QueueEntryView['status'], { label: string; tone: 'lime' | 'warn' | 'neutral' | 'down' }> = {
  open: { label: 'Waiting', tone: 'neutral' },
  paused: { label: 'Skipped', tone: 'warn' },
  paid: { label: 'Paid', tone: 'lime' },
  expired: { label: 'Expired', tone: 'down' },
  void: { label: 'Void', tone: 'down' },
};

function Progress({ paid, owed }: { paid: number; owed: number }) {
  const pct = owed > 0 ? Math.min(100, (paid / owed) * 100) : 0;
  return (
    <div className="flex items-center gap-3">
      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-ink-700 sm:w-32" aria-hidden="true">
        <div className="h-full rounded-full bg-lime" style={{ width: `${pct}%` }} />
      </div>
      <span className="num w-10 text-right text-xs text-fog-400">{Math.round(pct)}%</span>
    </div>
  );
}

function Table({ items, mine, settled }: { items: QueueEntryView[]; mine: string | undefined; settled?: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] text-left text-[13px]">
        <thead>
          <tr className="eyebrow text-[10px]">
            <th className="w-14 px-5 py-3 font-normal">{settled ? '' : '#'}</th>
            <th className="px-3 py-3 font-normal">Wallet</th>
            <th className="px-3 py-3 font-normal">Market</th>
            <th className="px-3 py-3 text-right font-normal">Loss</th>
            <th className="px-3 py-3 text-right font-normal">Owed</th>
            <th className="px-3 py-3 text-right font-normal">Paid</th>
            <th className="px-3 py-3 font-normal">Progress</th>
            <th className="px-3 py-3 font-normal">Status</th>
            <th className="px-5 py-3 text-right font-normal">Queued</th>
          </tr>
        </thead>
        <tbody>
          {items.map((q) => {
            const own = !!mine && q.address.toLowerCase() === mine;
            return (
              <tr
                key={q.id}
                className={cx('border-t border-ink-700/70 transition-colors', own ? 'bg-lime-900/60' : 'hover:bg-white/[0.025]')}
              >
                <td className="num px-5 py-3 text-fog-100">
                  {q.position != null ? (
                    <span className={cx(q.position === 1 && 'text-lime')}>{q.position}</span>
                  ) : (
                    <span className="text-fog-500">—</span>
                  )}
                </td>
                <td className="px-3 py-3">
                  <span className="num text-fog-200">{shortAddr(q.address)}</span>
                  {own && <span className="ml-2 rounded-xs bg-lime px-1.5 py-0.5 text-[10px] font-semibold text-lime-ink">You</span>}
                  <TierPill tier={q.tier} className="ml-2 align-middle" />
                </td>
                <td className="px-3 py-3 text-fog-300">{q.coin ?? '—'}</td>
                <td className="num px-3 py-3 text-right text-down">{fmtUsd(q.lossUsd)}</td>
                <td className="num px-3 py-3 text-right text-fog-100">{fmtUsd(q.owedUsd)}</td>
                <td className="num px-3 py-3 text-right text-fog-200">{fmtUsd(q.paidUsd)}</td>
                <td className="px-3 py-3">
                  <Progress paid={q.paidUsd} owed={q.owedUsd} />
                </td>
                <td className="px-3 py-3">
                  <Pill tone={STATUS[q.status].tone}>{STATUS[q.status].label}</Pill>
                </td>
                <td className="num px-5 py-3 text-right text-fog-500">{timeAgo(q.ts)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function QueueView() {
  const { data, isLoading, isError } = useQueue(150);
  const { address } = useWallet();
  const config = useShieldConfig();
  const mine = address?.toLowerCase();
  const refundSharePct = Math.round((1 - (config.data?.protectionShare ?? DEFAULT_CONFIG.protectionShare)) * 100);
  /** Top-ups sent this many days before a liquidation are taken off its refund. */
  const offsetDays = config.data?.budgetWindowDays ?? DEFAULT_CONFIG.budgetWindowDays;

  // Skipped entries stay in the line (they keep their turn) but carry no number.
  const inLine = (q: QueueEntryView): boolean => q.status === 'open' || q.status === 'paused';
  const waiting = data?.items.filter(inLine) ?? [];
  const settled = data?.items.filter((q) => !inLine(q)) ?? [];
  const myEntry = mine ? waiting.find((q) => q.address.toLowerCase() === mine) : undefined;
  const s = data?.summary;
  // `owedUsd` is what is still outstanding; `paidUsd` is everything paid so far.
  const remaining = s?.owedUsd ?? 0;
  // A pace, not a promise: last week's refund inflow against what is still owed.
  const paceDays = s && s.inflow7dUsd > 0 && remaining > 0 ? Math.max(0, (remaining - s.refundPoolUsd) / (s.inflow7dUsd / 7)) : null;

  return (
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-6xl px-5 pt-12 pb-24">
        <div className="eyebrow flex items-center gap-2.5 text-lime">
          <span aria-hidden="true" className="h-px w-6 bg-lime/60" />
          Refund queue
        </div>
        <h1 className="display mt-3 max-w-3xl text-5xl text-fog-100 sm:text-6xl">First in, first out. Paid as fees arrive.</h1>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-fog-400">
          When a shielded holder is liquidated, the loss joins this line. {refundSharePct}%
          of every fee deposit goes to the wallet at the front until it is paid in full, then to the next.
        </p>
        <ModeNote className="mt-6 rounded-md border border-warn/30 bg-warn-900 px-4 py-3 text-[13px] text-warn" />

        <section aria-label="Queue summary" className="panel mt-8 grid grid-cols-2 gap-x-6 gap-y-7 p-6 lg:grid-cols-4">
          <Stat label="Waiting" loading={isLoading} value={s ? s.waiting.toLocaleString('en-US') : '—'} sub="wallets in line" valueClassName="text-2xl" />
          <Stat label="Still owed" loading={isLoading} value={s ? fmtUsd(remaining) : '—'} sub={s ? `${fmtUsdCompact(s.paidUsd)} paid so far` : undefined} valueClassName="text-2xl" />
          <Stat label="Refund pool now" loading={isLoading} value={fmtUsd(s?.refundPoolUsd)} sub="ready to pay the front of the line" valueClassName="text-2xl text-lime" />
          <Stat
            label="Recent pace"
            loading={isLoading}
            value={s ? `${fmtUsdCompact(s.inflow7dUsd / 7)}/day` : '—'}
            sub={
              paceDays == null
                ? 'refund inflow, 7-day average'
                : paceDays < 1
                  ? 'enough in the pool to clear the line'
                  : `about ${Math.ceil(paceDays)} days to clear at this pace — an estimate, not a promise`
            }
            valueClassName="text-2xl"
          />
        </section>

        {myEntry && (
          <section aria-label="Your place" className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-md border border-lime/40 bg-lime-900 px-6 py-5">
            <div>
              <div className="eyebrow text-lime">Your place</div>
              <div className="display mt-1.5 text-3xl text-fog-100">
                {myEntry.position != null ? `#${myEntry.position} in line` : 'Skipped for now'}
              </div>
              {myEntry.position == null && (
                <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-fog-300">
                  This wallet no longer holds its tier. Hold it again and your turn comes back; after 30 days it expires.
                </p>
              )}
            </div>
            <div className="num text-right text-sm text-fog-200">
              {fmtUsd(myEntry.paidUsd)} paid of {fmtUsd(myEntry.owedUsd)}
              <div className="mt-2">
                <Progress paid={myEntry.paidUsd} owed={myEntry.owedUsd} />
              </div>
            </div>
          </section>
        )}

        <section aria-label="Waiting" className="panel mt-4 overflow-hidden">
          <h2 className="border-b border-ink-700 px-5 py-4 text-[15px] font-semibold text-fog-100">In line</h2>
          {isLoading ? (
            <div className="space-y-3 p-5" aria-busy="true">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-6 w-full" />
              ))}
            </div>
          ) : isError ? (
            <Empty title="The queue is unavailable right now">The Shield service did not answer. This page retries on its own.</Empty>
          ) : waiting.length === 0 ? (
            <Empty title="Nobody is waiting" icon={<QueueIcon size={20} />}>
              {s && s.settled === 0
                ? 'No liquidation has been queued yet. The first one shows here.'
                : 'Every queued refund has been paid.'}
            </Empty>
          ) : (
            <Table items={waiting} mine={mine} />
          )}
        </section>

        {settled.length > 0 && (
          <section aria-label="Settled" className="panel mt-4 overflow-hidden">
            <h2 className="border-b border-ink-700 px-5 py-4 text-[15px] font-semibold text-fog-100">Recently settled</h2>
            <Table items={settled} mine={mine} settled />
          </section>
        )}

        <section className="mt-12 grid gap-x-10 gap-y-8 sm:grid-cols-3">
          {[
            [
              'What is owed',
              `The loss on the liquidated position at Hyperliquid’s mark price, less any top-ups the pool sent that wallet in the ${offsetDays} days before. A large entry ahead of you is paid in full before the line moves.`,
            ],
            ['Staying in line', 'A wallet must still hold its tier to be paid. If it does not, it is skipped, keeps its place, and expires after 30 days.'],
            ['No guarantees', 'Refunds come only from fee inflow. A quiet market pays slowly, and the pace above can change either way.'],
          ].map(([t, b]) => (
            <div key={t} className="border-t border-ink-600 pt-5">
              <h3 className="text-[15px] font-semibold text-fog-100">{t}</h3>
              <p className="mt-2 text-sm leading-relaxed text-fog-400">{b}</p>
            </div>
          ))}
        </section>
      </main>
    </div>
  );
}
