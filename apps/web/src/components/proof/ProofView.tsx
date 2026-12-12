'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { DayView, FeeInView, PaymentView } from '@app/shared';
import { PageBackdrop } from '@/components/layout/PageBackdrop';
import { StatusLine } from '@/components/layout/StatusLine';
import { Button } from '@/components/ui/Button';
import { ArrowUpRight } from '@/components/ui/icons';
import { Empty, Hint, Pill, Skeleton, Stat } from '@/components/ui/primitives';
import { explorerAddress, explorerTx } from '@/lib/env';
import { cx, fmtUsd, fmtUsdCompact, shortAddr, timeAgo } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useDaily, useProof } from '@/lib/keeper';
import { plural } from '@/lib/rules';

const TH = 'px-2 py-3 font-normal whitespace-nowrap sm:px-3';
const TD = 'px-2 py-2.5 whitespace-nowrap sm:px-3';
/** Columns a phone has no room for. */
const WIDE = 'hidden sm:table-cell';

/** 12 Dec: the day as everyone's calendar has it, in UTC. */
const dayLabel = (ts: number): string =>
  new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

const count = (n: number): string => (n > 0 ? n.toLocaleString('en-US') : '—');
const money = (n: number): string => (n > 0 ? fmtUsd(n) : '—');

/** One day as a card: the three things people ask about first. */
function DayCard({ title, day, loading }: { title: string; day: DayView | undefined; loading: boolean }) {
  const cell = (label: string, value: string, sub?: string, tone?: string) => (
    <div className="min-w-0">
      <dt className="eyebrow">{label}</dt>
      <dd className={cx('num mt-1.5 text-xl', tone ?? 'text-chalk-100')}>{loading ? <Skeleton className="h-6 w-14" /> : value}</dd>
      {sub && <dd className="mt-0.5 text-xs text-chalk-500">{sub}</dd>}
    </div>
  );
  return (
    <section aria-label={title} className="panel p-6">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[15px] font-semibold text-chalk-100">{title}</h3>
        {day && <span className="eyebrow">{dayLabel(day.ts)} · UTC</span>}
      </div>
      <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-4">
        {cell('Rescues tried', day ? String(day.rescuesTried) : '—')}
        {cell('Rescues sent', day ? String(day.rescuesSent) : '—', day && day.rescuedUsd > 0 ? fmtUsd(day.rescuedUsd) : undefined, 'text-signal-400')}
        {cell('Refunds paid', day ? String(day.refundsPaid) : '—', day && day.refundedUsd > 0 ? fmtUsd(day.refundedUsd) : undefined, 'text-up')}
        {cell('Fees in', day ? fmtUsdCompact(day.feesInUsd) : '—')}
      </dl>
    </section>
  );
}

const SHOWN_DAYS = 10;

function Days({ days }: { days: DayView[] }) {
  const [all, setAll] = useState(false);
  const rows = all ? days : days.slice(0, SHOWN_DAYS);
  return (
    <section aria-label="Day by day" className="panel overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-deep-700 px-5 py-4">
        <h3 className="text-[15px] font-semibold text-chalk-100">Day by day</h3>
        <span className="text-xs text-chalk-500">Days are UTC. The top row is today so far.</span>
      </div>
      <div className="overflow-x-auto">
        {/* On a phone the counts move under the amounts, so the table fits and nothing scrolls sideways. */}
        <table className="w-full text-left text-[13px] sm:min-w-[720px]">
          <thead>
            <tr className="eyebrow text-[10px]">
              <th className={cx(TH, 'pl-5')}>Day</th>
              <th className={cx(TH, 'text-right')}>Fees in</th>
              <th className={cx(TH, WIDE, 'text-right')}>
                <span className="inline-flex items-center gap-1.5">
                  Rescues tried
                  <Hint>Top-ups the keeper set out to send. One can fail to land, for example when the chain is congested.</Hint>
                </span>
              </th>
              <th className={cx(TH, WIDE, 'text-right')}>
                <span className="inline-flex items-center gap-1.5">
                  Rescues sent
                  <Hint>
                    Top-ups that landed in the trader’s account. Whether the position then held is up to the market: a
                    rescue buys room, not a result.
                  </Hint>
                </span>
              </th>
              <th className={cx(TH, 'text-right')}>Rescued</th>
              <th className={cx(TH, WIDE, 'text-right')}>Liquidations queued</th>
              <th className={cx(TH, WIDE, 'text-right')}>Refunds paid</th>
              <th className={cx(TH, 'pr-5 text-right')}>Refunded</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d, i) => (
              <tr key={d.ts} className="border-t border-deep-700/70 transition-colors hover:bg-white/[0.025]">
                <td className={cx(TD, 'pl-5 text-chalk-200')}>
                  {dayLabel(d.ts)}
                  {i === 0 && <span className="ml-2 hidden text-[11px] text-chalk-500 sm:inline">today</span>}
                </td>
                <td className={cx(TD, 'num text-right text-chalk-100')}>{money(d.feesInUsd)}</td>
                <td className={cx(TD, WIDE, 'num text-right text-chalk-300')}>{count(d.rescuesTried)}</td>
                <td className={cx(TD, WIDE, 'num text-right text-chalk-100')}>{count(d.rescuesSent)}</td>
                <td className={cx(TD, 'num text-right text-signal-400')}>
                  {money(d.rescuedUsd)}
                  {d.rescuesTried > 0 && (
                    <span className="block font-sans text-[10px] text-chalk-500 sm:hidden">
                      {d.rescuesSent} sent of {d.rescuesTried}
                    </span>
                  )}
                </td>
                <td className={cx(TD, WIDE, 'num text-right text-chalk-300')}>{count(d.liquidations)}</td>
                <td className={cx(TD, WIDE, 'num text-right text-chalk-100')}>{count(d.refundsPaid)}</td>
                <td className={cx(TD, 'num pr-5 text-right text-up')}>
                  {money(d.refundedUsd)}
                  {d.refundsPaid > 0 && (
                    <span className="block font-sans text-[10px] text-chalk-500 sm:hidden">{plural(d.refundsPaid, 'payment')}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {days.length > SHOWN_DAYS && (
        <div className="border-t border-deep-700 px-5 py-3">
          <button
            type="button"
            onClick={() => setAll((v) => !v)}
            aria-expanded={all}
            className="text-[13px] text-chalk-300 underline decoration-deep-500 underline-offset-4 hover:text-chalk-100 hover:decoration-signal"
          >
            {all ? `Show the last ${SHOWN_DAYS} days` : `Show all ${plural(days.length, 'day')}`}
          </button>
        </div>
      )}
    </section>
  );
}

const STATE: Record<PaymentView['status'], { label: string; tone: 'ok' | 'warn' | 'neutral' }> = {
  sent: { label: 'Landed', tone: 'ok' },
  pending: { label: 'On its way', tone: 'warn' },
  rehearsal: { label: 'Rehearsal', tone: 'neutral' },
};

function TxLink({ sig }: { sig: string | null }) {
  if (!sig) return <span className="text-chalk-500">—</span>;
  return (
    <a
      href={explorerTx(sig)}
      target="_blank"
      rel="noreferrer"
      className="num inline-flex items-center gap-1 text-chalk-300 hover:text-chalk-100"
      title="Open the transaction on a Solana explorer"
    >
      {shortAddr(sig, 6, 4)}
      <ArrowUpRight size={11} />
    </a>
  );
}

/** The payments on a phone: two lines each, the amount and the transaction on the right. */
function PaymentRows({ items, now }: { items: PaymentView[]; now: number }) {
  return (
    <ul className="divide-y divide-deep-700/70 sm:hidden">
      {items.map((p) => (
        <li key={p.id} className="px-5 py-3">
          <div className="flex items-baseline justify-between gap-3 text-[13px]">
            <span className={cx('font-medium', p.kind === 'rescue' ? 'text-signal-400' : 'text-up')}>
              {p.kind === 'rescue' ? 'Rescue' : 'Refund'}
              {p.coin && <span className="ml-1.5 font-normal text-chalk-500">{p.coin}</span>}
              {p.status !== 'sent' && <span className="ml-1.5 font-normal text-warn">· {STATE[p.status].label.toLowerCase()}</span>}
            </span>
            <span className="num text-chalk-100">{fmtUsd(p.amountUsd)}</span>
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-3 text-[11px] text-chalk-500">
            <span>
              <Link href={`/rescue?address=${encodeURIComponent(p.address)}`} className="num text-chalk-400">
                {shortAddr(p.address, 4, 4)}
              </Link>{' '}
              · {timeAgo(p.ts, now)}
            </span>
            <TxLink sig={p.txHash} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function Payments({ items, now }: { items: PaymentView[]; now: number }) {
  return (
    <div className="hidden overflow-x-auto sm:block">
      <table className="w-full min-w-[600px] text-left text-[13px]">
        <thead>
          <tr className="eyebrow text-[10px]">
            <th className={cx(TH, 'pl-5')}>When</th>
            <th className={TH}>What</th>
            <th className={TH}>To</th>
            <th className={cx(TH, 'text-right')}>Amount</th>
            <th className={TH}>Status</th>
            <th className={cx(TH, 'pr-5 text-right')}>Transaction</th>
          </tr>
        </thead>
        <tbody>
          {items.map((p) => (
            <tr key={p.id} className="border-t border-deep-700/70 transition-colors hover:bg-white/[0.025]">
              <td className={cx(TD, 'num pl-5 text-chalk-400')}>{timeAgo(p.ts, now)}</td>
              {/* Orange is the pool stepping in; green is money back in a holder's wallet. */}
              <td className={cx(TD, 'font-medium', p.kind === 'rescue' ? 'text-signal-400' : 'text-up')}>
                {p.kind === 'rescue' ? 'Rescue' : 'Refund'}
                {p.coin && <span className="ml-1.5 font-normal text-chalk-500">{p.coin}</span>}
              </td>
              <td className={TD}>
                <Link
                  href={`/rescue?address=${encodeURIComponent(p.address)}`}
                  className="num text-chalk-200 underline decoration-transparent underline-offset-4 hover:decoration-deep-500"
                  title="See this wallet’s cover"
                >
                  {shortAddr(p.address, 4, 4)}
                </Link>
              </td>
              <td className={cx(TD, 'num text-right text-chalk-100')}>{fmtUsd(p.amountUsd)}</td>
              <td className={TD}>
                <Pill tone={STATE[p.status].tone}>{STATE[p.status].label}</Pill>
              </td>
              <td className={cx(TD, 'pr-5 text-right')}>
                <TxLink sig={p.txHash} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FeesIn({ items, now }: { items: FeeInView[]; now: number }) {
  return (
    <ul className="divide-y divide-deep-700/70">
      {items.map((f) => (
        <li key={`${f.ts}:${f.txHash ?? ''}`} className="flex items-center justify-between gap-3 px-5 py-2.5 text-[13px]">
          <span className="num text-chalk-100">+{fmtUsd(f.amountUsd)}</span>
          <span className="flex items-center gap-4">
            <span className="num text-xs text-chalk-500">{timeAgo(f.ts, now)}</span>
            <TxLink sig={f.txHash} />
          </span>
        </li>
      ))}
    </ul>
  );
}

const STEP = 50;
/** The most the API hands out in one answer. */
const MOST = 200;

export function ProofView() {
  const [limit, setLimit] = useState(STEP);
  const proof = useProof(limit);
  const daily = useDaily(30);
  const ticking = useNow(1000);
  const p = proof.data;
  const now = ticking ?? p?.asOf ?? 0;
  const t = p?.totals;
  const days = daily.data?.days ?? [];

  return (
    <div className="relative isolate">
      <PageBackdrop />
      <main className="mx-auto w-full max-w-6xl px-5 pt-12 pb-24">
        <div className="eyebrow flex items-center gap-2.5 text-signal">
          <span aria-hidden="true" className="h-px w-6 bg-signal/60" />
          Proof
        </div>
        <h1 className="display mt-3 max-w-3xl text-4xl text-chalk-100 sm:text-5xl">Every dollar in. Every dollar out.</h1>
        <p className="mt-5 max-w-2xl text-base leading-relaxed text-chalk-400">
          Trading fees reach one public Solana wallet. Rescues and refunds are paid from it and from nothing else.
          Each payment below is a transaction anyone can open, so none of this has to be taken on trust.
        </p>
        {/* The status line says what mode the site is in, so this page needs no separate note for it. */}
        <section aria-label="Status" className="panel mt-8 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-6 py-4">
          <StatusLine />
          {p?.payoutAddress && (
            <a
              href={explorerAddress(p.payoutAddress)}
              target="_blank"
              rel="noreferrer"
              className="num inline-flex shrink-0 items-center gap-1 text-xs text-chalk-400 hover:text-chalk-100"
              title="Open the payout wallet on a Solana explorer"
            >
              Payout wallet {shortAddr(p.payoutAddress, 4, 4)}
              <ArrowUpRight size={11} />
            </a>
          )}
        </section>

        <section aria-label="Totals" className="panel mt-4 grid grid-cols-2 gap-x-6 gap-y-7 p-6 lg:grid-cols-5">
          <Stat label="Fees in" loading={proof.isLoading} value={fmtUsd(t?.feesInUsd)} sub="all time, in USDC" valueClassName="text-2xl" />
          <Stat
            label="Paid in rescues"
            loading={proof.isLoading}
            value={fmtUsd(t?.rescuedUsd)}
            sub="margin added to accounts"
            valueClassName="text-2xl text-signal"
          />
          <Stat
            label="Paid in refunds"
            loading={proof.isLoading}
            value={fmtUsd(t?.refundedUsd)}
            sub="sent to holders’ wallets"
            valueClassName="text-2xl text-up"
          />
          <Stat
            label="Still owed"
            loading={proof.isLoading}
            value={fmtUsd(t?.owedUsd)}
            sub={t ? (t.waiting > 0 ? `to ${plural(t.waiting, 'wallet')} in line` : 'nobody is waiting') : undefined}
            valueClassName="text-2xl"
          />
          <Stat label="In the pool now" loading={proof.isLoading} value={fmtUsd(t?.poolUsd)} sub="not yet paid out" valueClassName="text-2xl" />
        </section>

        <h2 className="display mt-14 text-2xl text-chalk-100">Daily numbers</h2>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-chalk-400">
          What the pool did each day. A rescue that was sent bought a position room; it did not decide how the trade
          ended.
        </p>
        <div className="mt-6 grid gap-4 md:grid-cols-2">
          <DayCard title="Today" day={days[0]} loading={daily.isLoading} />
          <DayCard title="Yesterday" day={days[1]} loading={daily.isLoading} />
        </div>
        <div className="mt-4">
          {daily.isError ? (
            <section className="panel">
              <Empty title="The daily numbers are unavailable right now">The pool service did not answer. This page retries on its own.</Empty>
            </section>
          ) : daily.isLoading ? (
            <section className="panel space-y-3 p-5" aria-busy="true">
              {Array.from({ length: 6 }, (_, i) => (
                <Skeleton key={i} className="h-6 w-full" />
              ))}
            </section>
          ) : (
            <Days days={days} />
          )}
        </div>

        <h2 className="display mt-14 text-2xl text-chalk-100">Every payment</h2>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-chalk-400">
          Newest first. A rescue goes into the trader’s own account at the exchange; a refund goes to the holder’s
          own wallet. The totals above are the sum of these rows.
        </p>
        <div className="mt-6 grid gap-4 xl:grid-cols-[1.7fr_1fr]">
          <section aria-label="Payments out" className="panel min-w-0 overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-deep-700 px-5 py-4">
              <h3 className="text-[15px] font-semibold text-chalk-100">Out of the pool</h3>
              {t && <span className="num text-xs text-chalk-500">{plural(t.payments, 'payment')}</span>}
            </div>
            {proof.isLoading ? (
              <div className="space-y-3 p-5" aria-busy="true">
                {Array.from({ length: 6 }, (_, i) => (
                  <Skeleton key={i} className="h-6 w-full" />
                ))}
              </div>
            ) : proof.isError || !p ? (
              <Empty title="The payments are unavailable right now">The pool service did not answer. This page retries on its own.</Empty>
            ) : p.payments.length === 0 ? (
              <Empty title="Nothing has been paid yet">The first rescue or refund is listed here the moment it is sent.</Empty>
            ) : (
              <>
                <PaymentRows items={p.payments} now={now} />
                <Payments items={p.payments} now={now} />
                {p.nextCursor !== null && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-deep-700 px-5 py-3">
                    {limit < MOST ? (
                      <Button size="sm" variant="secondary" onClick={() => setLimit((n) => Math.min(MOST, n + STEP))} loading={proof.isFetching}>
                        Show more
                      </Button>
                    ) : (
                      <span className="text-xs text-chalk-500">
                        These are the newest {MOST}. The rest are on the payout wallet’s own page
                        {p.payoutAddress ? ', linked above.' : '.'}
                      </span>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          <section aria-label="Fees in" className="panel min-w-0 overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-deep-700 px-5 py-4">
              <h3 className="text-[15px] font-semibold text-chalk-100">Into the pool</h3>
              <span className="text-xs text-chalk-500">latest fee arrivals</span>
            </div>
            {proof.isLoading ? (
              <div className="space-y-3 p-5" aria-busy="true">
                {Array.from({ length: 5 }, (_, i) => (
                  <Skeleton key={i} className="h-5 w-full" />
                ))}
              </div>
            ) : proof.isError || !p ? (
              <Empty title="Unavailable right now" />
            ) : p.feesIn.length === 0 ? (
              <Empty title="No fees have arrived yet">Fees are claimed from the token’s pool and swapped to USDC. Each arrival shows here.</Empty>
            ) : (
              <FeesIn items={p.feesIn} now={now} />
            )}
          </section>
        </div>

        <section className="mt-12 grid gap-x-10 gap-y-8 sm:grid-cols-3">
          {[
            [
              'Check it yourself',
              'Open the payout wallet on a Solana explorer and compare. Every rescue and refund here is a transfer out of that wallet, and every fee arrival is a transfer into it.',
            ],
            [
              'What a rescue is',
              'A top-up of margin, sent when a covered position runs close to liquidation. It is best effort: it can arrive too late, or not be enough if the price keeps moving.',
            ],
            [
              'What a refund is',
              'When a covered holder is liquidated anyway, the loss joins a line. Refunds are paid from fees as they arrive, front of the line first. A quiet market pays slowly.',
            ],
          ].map(([title, body]) => (
            <div key={title} className="border-t border-deep-600 pt-5">
              <h3 className="text-[15px] font-semibold text-chalk-100">{title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-chalk-400">{body}</p>
            </div>
          ))}
        </section>
      </main>
    </div>
  );
}
