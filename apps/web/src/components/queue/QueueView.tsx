'use client';

import Link from 'next/link';
import { BRAND, DEFAULT_CONFIG, type QueueEntryView } from '@app/shared';
import { useWallet } from '@/lib/wallet';
import { ModeNote } from '@/components/layout/ModeBadge';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { QueueIcon } from '@/components/ui/icons';
import { Empty, Pill, Skeleton, Stat, TierPill } from '@/components/ui/primitives';
import { cx, fmtUsd, fmtUsdCompact, shortAddr, timeAgo } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useQueue, useRulesConfig } from '@/lib/keeper';
import { plural } from '@/lib/rules';

const STATUS: Record<QueueEntryView['status'], { label: string; tone: 'ok' | 'warn' | 'neutral' | 'down' }> = {
  open: { label: 'Waiting', tone: 'neutral' },
  paused: { label: 'Skipped', tone: 'warn' },
  paid: { label: 'Paid', tone: 'ok' },
  expired: { label: 'Expired', tone: 'down' },
  void: { label: 'Void', tone: 'down' },
};

function Progress({ paid, owed }: { paid: number; owed: number }) {
  const pct = owed > 0 ? Math.min(100, (paid / owed) * 100) : 0;
  return (
    <div className="flex items-center gap-3">
      <div className="h-1.5 w-24 overflow-hidden rounded-xs bg-deep-700 sm:w-32" aria-hidden="true">
        {/* Green: money that has reached the holder. */}
        <div className="h-full rounded-xs bg-up" style={{ width: `${pct}%` }} />
      </div>
      <span className="num w-10 text-right text-xs text-chalk-400">{Math.round(pct)}%</span>
    </div>
  );
}

function Table({
  items,
  mine,
  now,
  settled,
}: {
  items: QueueEntryView[];
  mine: string | undefined;
  now: number;
  settled?: boolean;
}) {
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
            // A Solana address is compared as it is written: its capitals are part of it.
            const own = !!mine && q.address === mine;
            return (
              <tr
                key={q.id}
                className={cx('border-t border-deep-700/70 transition-colors', own ? 'bg-signal-900/60' : 'hover:bg-white/[0.025]')}
              >
                <td className="num px-5 py-3 text-chalk-100">
                  {q.position != null ? (
                    <span className={cx(q.position === 1 && 'text-signal')}>{q.position}</span>
                  ) : (
                    <span className="text-chalk-500">—</span>
                  )}
                </td>
                <td className="px-3 py-3 whitespace-nowrap">
                  <Link
                    href={`/rescue?address=${encodeURIComponent(q.address)}`}
                    className="num text-chalk-200 underline decoration-transparent underline-offset-4 hover:decoration-deep-500"
                    title="See this wallet’s cover"
                  >
                    {shortAddr(q.address, 4, 4)}
                  </Link>
                  {own && <span className="ml-2 rounded-xs bg-signal px-1.5 py-0.5 text-[10px] font-semibold text-signal-ink">You</span>}
                  <TierPill tier={q.tier} className="ml-2 align-middle" />
                </td>
                <td className="px-3 py-3 text-chalk-300">{q.coin ?? '—'}</td>
                <td className="num px-3 py-3 text-right text-down">{fmtUsd(q.lossUsd)}</td>
                <td className="num px-3 py-3 text-right text-chalk-100">{fmtUsd(q.owedUsd)}</td>
                <td className="num px-3 py-3 text-right text-chalk-200">{fmtUsd(q.paidUsd)}</td>
                <td className="px-3 py-3">
                  <Progress paid={q.paidUsd} owed={q.owedUsd} />
                </td>
                <td className="px-3 py-3">
                  <Pill tone={STATUS[q.status].tone}>{STATUS[q.status].label}</Pill>
                </td>
                <td className="num px-5 py-3 text-right whitespace-nowrap text-chalk-500">{timeAgo(q.ts, now)}</td>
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
  const { address: mine } = useWallet();
  const config = useRulesConfig();
  const ticking = useNow(1000);
  const now = ticking ?? data?.asOf ?? 0;
  const refundSharePct = Math.round((1 - (config.data?.protectionShare ?? DEFAULT_CONFIG.protectionShare)) * 100);
  /** Top-ups sent this many days before a liquidation are taken off its refund. */
  const offsetDays = config.data?.budgetWindowDays ?? DEFAULT_CONFIG.budgetWindowDays;
  const expiryDays = config.data?.pausedExpiryDays ?? DEFAULT_CONFIG.pausedExpiryDays;
  /** The payout wallet's own cap on what one wallet is sent in 24 hours, once the keeper has said. */
  const walletCapUsd = config.data?.limits?.maxDestDailyUsd ?? null;

  // Skipped entries stay in the line (they keep their turn) but carry no number.
  const inLine = (q: QueueEntryView): boolean => q.status === 'open' || q.status === 'paused';
  const waiting = data?.items.filter(inLine) ?? [];
  const settled = data?.items.filter((q) => !inLine(q)) ?? [];
  const myEntry = mine ? waiting.find((q) => q.address === mine) : undefined;
  const s = data?.summary;
  // `owedUsd` is what is still outstanding; `paidUsd` is everything paid so far.
  const remaining = s?.owedUsd ?? 0;
  // A pace, not a promise: last week's refund inflow against what is still owed. Fees arrive round the
  // clock and are paid out as they do, so the pace is counted by the hour.
  const perHour = s ? s.inflow7dUsd / (7 * 24) : 0;
  const paceHours = s && perHour > 0 && remaining > 0 ? Math.max(0, (remaining - s.refundPoolUsd) / perHour) : null;

  return (
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-6xl px-5 pt-12 pb-24">
        <div className="eyebrow flex items-center gap-2.5 text-signal">
          <span aria-hidden="true" className="h-px w-6 bg-signal/60" />
          Refund queue
        </div>
        <h1 className="display mt-3 max-w-3xl text-4xl text-chalk-100 sm:text-5xl">First in, first out. Paid as fees arrive.</h1>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-chalk-400">
          When a covered holder is liquidated, the loss joins this line. {refundSharePct}% of the fees that reach
          the pool go to the wallet at the front until it is paid in full, then to the next. Refunds are sent in
          USDC, straight to the holder’s Solana wallet.
          {walletCapUsd != null && (
            <>
              {' '}
              One wallet is sent at most {fmtUsd(walletCapUsd, { decimals: 0 })} in 24 hours. A larger refund is
              paid in parts, its money is kept aside, and the wallets behind it are still paid.
            </>
          )}
        </p>
        <ModeNote className="mt-6 rounded-lg bg-warn/10 px-4 py-3 text-[13px] text-warn" />

        <section aria-label="Queue summary" className="panel mt-8 grid grid-cols-2 gap-x-6 gap-y-7 p-6 lg:grid-cols-4">
          <Stat label="Waiting" loading={isLoading} value={s ? s.waiting.toLocaleString('en-US') : '—'} sub="wallets in line" valueClassName="text-2xl" />
          <Stat label="Still owed" loading={isLoading} value={s ? fmtUsd(remaining) : '—'} sub={s ? `${fmtUsdCompact(s.paidUsd)} paid so far` : undefined} valueClassName="text-2xl" />
          <Stat label="Refund pool now" loading={isLoading} value={fmtUsd(s?.refundPoolUsd)} sub="ready to pay the front of the line" valueClassName="text-2xl text-signal" />
          <Stat
            label="Recent pace"
            loading={isLoading}
            value={s ? `${fmtUsdCompact(perHour)}/hour` : '—'}
            sub={
              paceHours == null
                ? 'refund inflow, 7-day average'
                : paceHours < 1
                  ? 'enough in the pool to clear the line'
                  : `about ${
                      paceHours < 72 ? plural(Math.ceil(paceHours), 'hour') : plural(Math.ceil(paceHours / 24), 'day')
                    } to clear at this pace: an estimate, not a promise`
            }
            valueClassName="text-2xl"
          />
        </section>

        {myEntry && (
          <section aria-label="Your place" className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-xl bg-signal/10 px-6 py-5">
            <div>
              <div className="eyebrow text-signal">Your place</div>
              <div className="display mt-1.5 text-2xl text-chalk-100">
                {myEntry.position != null ? `#${myEntry.position} in line` : 'Skipped for now'}
              </div>
              {myEntry.position == null && (
                <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-chalk-300">
                  This wallet no longer holds a tier. Hold one again and your turn comes back; after{' '}
                  {plural(expiryDays, 'day')} it expires.
                </p>
              )}
            </div>
            <div className="num text-right text-sm text-chalk-200">
              {fmtUsd(myEntry.paidUsd)} paid of {fmtUsd(myEntry.owedUsd)}
              <div className="mt-2">
                <Progress paid={myEntry.paidUsd} owed={myEntry.owedUsd} />
              </div>
            </div>
          </section>
        )}

        <section aria-label="Waiting" className="panel mt-4 overflow-hidden">
          <h2 className="border-b border-deep-700 px-5 py-4 text-[15px] font-semibold text-chalk-100">In line</h2>
          {isLoading ? (
            <div className="space-y-3 p-5" aria-busy="true">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-6 w-full" />
              ))}
            </div>
          ) : isError ? (
            <Empty title="The queue is unavailable right now">The pool service did not answer. This page retries on its own.</Empty>
          ) : waiting.length === 0 ? (
            <Empty title="Nobody is waiting" icon={<QueueIcon size={20} />}>
              {s && s.settled === 0
                ? 'No liquidation has been queued yet. The first one shows here.'
                : 'Every queued refund has been paid.'}
            </Empty>
          ) : (
            <Table items={waiting} mine={mine} now={now} />
          )}
        </section>

        {settled.length > 0 && (
          <section aria-label="Settled" className="panel mt-4 overflow-hidden">
            <h2 className="border-b border-deep-700 px-5 py-4 text-[15px] font-semibold text-chalk-100">Recently settled</h2>
            <Table items={settled} mine={mine} now={now} settled />
          </section>
        )}

        <section className="mt-12 grid gap-x-10 gap-y-8 sm:grid-cols-3">
          {[
            [
              'What is owed',
              `The loss on the liquidated size, from its average entry to the price it was liquidated at, plus Orderly’s liquidation fee, less any top-ups ${BRAND.name} sent that wallet in the ${plural(offsetDays, 'day')} before. A large entry ahead of you is paid in full before the line moves.`,
            ],
            [
              'Staying in line',
              `A wallet must still hold a tier to be paid. If it does not, it is skipped, keeps its place, and expires after ${plural(expiryDays, 'day')}.`,
            ],
            [
              'No guarantees',
              'Refunds come only from fee income, and are paid as it arrives. A quiet market pays slowly, and the pace above can change either way.',
            ],
          ].map(([t, b]) => (
            <div key={t} className="border-t border-deep-600 pt-5">
              <h3 className="text-[15px] font-semibold text-chalk-100">{t}</h3>
              <p className="mt-2 text-sm leading-relaxed text-chalk-400">{b}</p>
            </div>
          ))}
        </section>
      </main>
    </div>
  );
}
