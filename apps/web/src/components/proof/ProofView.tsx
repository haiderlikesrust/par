'use client';

import { useState, type ReactNode } from 'react';
import type { DayView, FeeInView, PaymentView } from '@app/shared';
import { StatusLine } from '@/components/layout/StatusLine';
import { InflowIcon, RefundIcon } from '@/components/rescue/glyphs';
import { Fit, RowSkeletons, TintBadge, TxLink, WalletLink } from '@/components/rescue/parts';
import { Button, buttonClass } from '@/components/ui/Button';
import { ArrowUpRight, ProofIcon, RescueIcon } from '@/components/ui/icons';
import { Empty, Hint, Pill, Segmented, Skeleton } from '@/components/ui/primitives';
import { Figure, IconBadge, Page, PageHeader, Row, SectionTitle, Tile, TileHead } from '@/components/ui/tiles';
import { explorerAddress } from '@/lib/env';
import { cx, fmtUsd, fmtUsdCompact, shortAddr, timeAgo } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useDaily, useProof } from '@/lib/keeper';
import { plural } from '@/lib/rules';

const TH = 'px-2 py-3 text-[12px] font-medium whitespace-nowrap text-ink-500 sm:px-3';
const TD = 'px-2 py-2.5 whitespace-nowrap sm:px-3';
/** Columns a phone has no room for. */
const WIDE = 'hidden sm:table-cell';

const DAY_MS = 86_400_000;

/** 12 Dec: the day as everyone's calendar has it, in UTC. */
const dayLabel = (ts: number): string =>
  new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

const count = (n: number): string => (n > 0 ? n.toLocaleString('en-US') : '—');
const money = (n: number): string => (n > 0 ? fmtUsd(n) : '—');

/* ------------------------------- one day -------------------------------- */

/** One day as a tile: the four things people ask about first. */
function DayCard({ title, day, loading }: { title: string; day: DayView | undefined; loading: boolean }) {
  const cell = (label: string, value: string, sub?: string, tone?: string) => (
    <div className="min-w-0 rounded-[16px] bg-paper-750/70 px-4 py-3">
      <dt className="text-[12px] font-medium text-ink-500">{label}</dt>
      <dd className={cx('num mt-1 text-[20px] font-semibold tracking-[-0.02em]', tone ?? 'text-ink-100')}>
        {loading ? <Skeleton className="h-6 w-14" /> : value}
      </dd>
      {sub && <dd className="num mt-0.5 text-[12px] text-ink-500">{sub}</dd>}
    </div>
  );
  return (
    <Tile as="section" aria-label={title}>
      <TileHead
        title={title}
        action={day ? <span className="num text-[12px] text-ink-500">{dayLabel(day.ts)} · UTC</span> : undefined}
      />
      <dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {cell('Rescues tried', day ? String(day.rescuesTried) : '—')}
        {cell('Rescues sent', day ? String(day.rescuesSent) : '—', day && day.rescuedUsd > 0 ? fmtUsd(day.rescuedUsd) : undefined, 'text-brand-400')}
        {cell('Refunds paid', day ? String(day.refundsPaid) : '—', day && day.refundedUsd > 0 ? fmtUsd(day.refundedUsd) : undefined, 'text-up')}
        {cell('Fees in', day ? fmtUsdCompact(day.feesInUsd) : '—')}
      </dl>
    </Tile>
  );
}

const SHOWN_DAYS = 10;

function Days({ days }: { days: DayView[] }) {
  const [all, setAll] = useState(false);
  const rows = all ? days : days.slice(0, SHOWN_DAYS);
  return (
    <Tile as="section" aria-label="Day by day" pad="none" className="overflow-hidden">
      <TileHead className="px-5 pt-5 pb-2 sm:px-6" title="Day by day" sub="Days are UTC. The top row is today so far." />
      <div className="overflow-x-auto px-2 pb-2 sm:px-3">
        {/* On a phone the counts move under the amounts, so the table fits and nothing scrolls sideways. */}
        <table className="w-full text-left text-[13px] sm:min-w-[720px]">
          <thead>
            <tr>
              <th className={cx(TH, 'pl-3')}>Day</th>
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
              <th className={cx(TH, 'pr-3 text-right')}>Refunded</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-paper-700/60">
            {rows.map((d, i) => (
              <tr key={d.ts} className="transition-colors hover:bg-paper-800">
                <td className={cx(TD, 'pl-3 text-ink-200')}>
                  {dayLabel(d.ts)}
                  {i === 0 && <span className="ml-2 hidden text-[11.5px] text-ink-500 sm:inline">today</span>}
                </td>
                <td className={cx(TD, 'num text-right text-ink-100')}>{money(d.feesInUsd)}</td>
                <td className={cx(TD, WIDE, 'num text-right text-ink-400')}>{count(d.rescuesTried)}</td>
                <td className={cx(TD, WIDE, 'num text-right text-ink-100')}>{count(d.rescuesSent)}</td>
                <td className={cx(TD, 'num text-right text-brand-400')}>
                  {money(d.rescuedUsd)}
                  {d.rescuesTried > 0 && (
                    <span className="block font-sans text-[10.5px] text-ink-500 sm:hidden">
                      {d.rescuesSent} sent of {d.rescuesTried}
                    </span>
                  )}
                </td>
                <td className={cx(TD, WIDE, 'num text-right text-ink-400')}>{count(d.liquidations)}</td>
                <td className={cx(TD, WIDE, 'num text-right text-ink-100')}>{count(d.refundsPaid)}</td>
                <td className={cx(TD, 'num pr-3 text-right text-up')}>
                  {money(d.refundedUsd)}
                  {d.refundsPaid > 0 && (
                    <span className="block font-sans text-[10.5px] text-ink-500 sm:hidden">{plural(d.refundsPaid, 'payment')}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {days.length > SHOWN_DAYS && (
        <div className="px-5 pb-5 sm:px-6">
          <Button size="sm" variant="secondary" onClick={() => setAll((v) => !v)} aria-expanded={all}>
            {all ? `Show the last ${SHOWN_DAYS} days` : `Show all ${plural(days.length, 'day')}`}
          </Button>
        </div>
      )}
    </Tile>
  );
}

/* ------------------------------- payments ------------------------------- */

const STATE: Record<PaymentView['status'], { label: string; tone: 'ok' | 'warn' | 'neutral' }> = {
  sent: { label: 'Landed', tone: 'ok' },
  pending: { label: 'On its way', tone: 'warn' },
  rehearsal: { label: 'Rehearsal', tone: 'neutral' },
};

type Kind = 'all' | PaymentView['kind'];

/** Today, Yesterday, or the date: the heading over a day's payments. */
function dayHeading(ts: number, now: number): string {
  const day = Math.floor(ts / DAY_MS);
  const today = Math.floor(now / DAY_MS);
  if (day === today) return 'Today';
  if (day === today - 1) return 'Yesterday';
  return dayLabel(ts);
}

/** Newest first, in runs of one UTC day each. */
function byDay<T extends { ts: number }>(items: T[], now: number): { label: string; items: T[] }[] {
  const out: { label: string; items: T[] }[] = [];
  for (const item of items) {
    const label = dayHeading(item.ts, now);
    const last = out[out.length - 1];
    if (last && last.label === label) last.items.push(item);
    else out.push({ label, items: [item] });
  }
  return out;
}

/** One payment out of the pool: what it was, to whom, how much, and its transaction. */
function Payment({ p, now }: { p: PaymentView; now: number }) {
  const rescue = p.kind === 'rescue';
  return (
    <li>
      <Row interactive>
        {/* Iris is the pool stepping in; mint is money back in a holder's wallet. */}
        <IconBadge tint={rescue ? 'iris' : 'mint'}>{rescue ? <RescueIcon size={16} /> : <RefundIcon size={16} />}</IconBadge>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2 text-[13.5px]">
            <span className="font-medium text-ink-100">{rescue ? 'Rescue' : 'Refund'}</span>
            {p.coin && <span className="text-ink-500">{p.coin}</span>}
            <Pill tone={STATE[p.status].tone} className={cx(p.status === 'sent' && 'max-sm:hidden')}>
              {STATE[p.status].label}
            </Pill>
          </div>
          <div className="mt-0.5 truncate text-[12px] text-ink-500">
            {rescue ? 'to the account of ' : 'to '}
            <WalletLink address={p.address} quiet /> · {timeAgo(p.ts, now)}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className={cx('num text-[14px] font-semibold', rescue ? 'text-brand-400' : 'text-up')}>{fmtUsd(p.amountUsd)}</div>
          <TxLink sig={p.txHash} className="mt-0.5 text-[12px]" />
        </div>
      </Row>
    </li>
  );
}

function FeesIn({ items, now }: { items: FeeInView[]; now: number }) {
  return (
    <ul className="space-y-0.5">
      {items.map((f) => (
        <li key={`${f.ts}:${f.txHash ?? ''}`}>
          <Row>
            <IconBadge tint="iris" size="sm">
              <InflowIcon size={14} />
            </IconBadge>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="num truncate text-[13.5px] font-medium text-ink-100">+{fmtUsd(f.amountUsd)}</span>
              <span className="num truncate text-[11.5px] text-ink-500">{timeAgo(f.ts, now)}</span>
            </span>
            <span className="shrink-0 text-right text-[12px]">
              <TxLink sig={f.txHash} />
            </span>
          </Row>
        </li>
      ))}
    </ul>
  );
}

/* --------------------------------- page ---------------------------------- */

const STEP = 50;
/** The most the API hands out in one answer. */
const MOST = 200;

/** A small figure tile in the totals bento. */
function Total({
  label,
  value,
  sub,
  loading,
  tint,
  ink,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  loading: boolean;
  tint?: 'iris' | 'peach';
  ink?: string;
}) {
  return (
    <Tile tint={tint ?? 'white'} className="flex flex-col">
      <div className={cx('text-[12.5px] font-medium', ink ?? 'text-ink-500')}>{label}</div>
      <Figure
        className="mt-auto pt-5"
        value={loading ? <Skeleton className="h-8 w-28" /> : value}
        sub={sub != null ? <span className={tint ? 'text-ink-400' : undefined}>{sub}</span> : undefined}
      />
    </Tile>
  );
}

export function ProofView() {
  const [limit, setLimit] = useState(STEP);
  const [kind, setKind] = useState<Kind>('all');
  const proof = useProof(limit);
  const daily = useDaily(30);
  const ticking = useNow(1000);
  const p = proof.data;
  const now = ticking ?? p?.asOf ?? 0;
  const t = p?.totals;
  const days = daily.data?.days ?? [];
  const paidOut = t ? t.rescuedUsd + t.refundedUsd : 0;
  const rescueShare = paidOut > 0 && t ? t.rescuedUsd / paidOut : 0;
  const shown = p ? (kind === 'all' ? p.payments : p.payments.filter((x) => x.kind === kind)) : [];

  return (
    <Page>
      <PageHeader
        icon={
          <IconBadge tint="mint" size="lg">
            <ProofIcon size={20} />
          </IconBadge>
        }
        title="Payments"
        description="Every rescue and refund the pool has sent, each with its Solana transaction."
        actions={
          p?.payoutAddress ? (
            <a
              href={explorerAddress(p.payoutAddress)}
              target="_blank"
              rel="noreferrer"
              className={cx(buttonClass('secondary', 'sm'), 'num')}
              title="Open the payout wallet on a Solana explorer"
            >
              Payout wallet {shortAddr(p.payoutAddress, 4, 4)}
              <ArrowUpRight size={12} />
            </a>
          ) : undefined
        }
      />
      {/* The status line says what mode the site is in, so this page needs no separate note for it. */}
      <div className="mb-4 w-fit max-w-full rounded-[16px] bg-paper-750 px-4 py-2 sm:mb-5">
        <StatusLine />
      </div>

      <div className="grid gap-3 sm:gap-4 lg:grid-cols-12">
        <Tile as="section" aria-label="Paid out" tint="mint" pad="lg" className="flex flex-col lg:col-span-6">
          <div className="flex items-center gap-2.5">
            <TintBadge ink="text-mint-ink" size="sm">
              <ProofIcon size={14} />
            </TintBadge>
            <span className="text-[13px] font-semibold text-mint-ink">Paid out, all time</span>
          </div>
          <Figure
            className="mt-6"
            size="lg"
            value={proof.isLoading ? <Skeleton className="h-10 w-44" /> : t ? fmtUsd(paidOut) : '—'}
          />
          <div className="mt-auto pt-6">
            <div className="flex h-3 gap-1 overflow-hidden rounded-full bg-white/70 dark:bg-white/[0.07]" aria-hidden="true">
              {t && t.rescuedUsd > 0 && (
                <span className="h-full rounded-full bg-brand" style={{ flexBasis: `${rescueShare * 100}%` }} />
              )}
              {t && t.refundedUsd > 0 && <span className="h-full flex-1 rounded-full bg-up" />}
            </div>
            <dl className="mt-4 grid grid-cols-2 gap-2">
              <div className="rounded-[16px] bg-white/65 dark:bg-white/[0.07] px-4 py-3">
                <dt className="flex items-center gap-2 text-[12px] font-medium text-ink-400">
                  <span className="h-2 w-2 rounded-full bg-brand" aria-hidden="true" />
                  In rescues
                </dt>
                <dd className="num mt-1 text-[17px] font-semibold text-ink-100">{fmtUsd(t?.rescuedUsd)}</dd>
                <dd className="mt-0.5 text-[12px] text-ink-400">margin added to accounts</dd>
              </div>
              <div className="rounded-[16px] bg-white/65 dark:bg-white/[0.07] px-4 py-3">
                <dt className="flex items-center gap-2 text-[12px] font-medium text-ink-400">
                  <span className="h-2 w-2 rounded-full bg-up" aria-hidden="true" />
                  In refunds
                </dt>
                <dd className="num mt-1 text-[17px] font-semibold text-ink-100">{fmtUsd(t?.refundedUsd)}</dd>
                <dd className="mt-0.5 text-[12px] text-ink-400">sent to holders’ wallets</dd>
              </div>
            </dl>
          </div>
        </Tile>

        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:col-span-6">
          <Total
            label="Fees in"
            value={<Fit full={fmtUsd(t?.feesInUsd)} short={fmtUsdCompact(t?.feesInUsd)} />}
            sub="all time, in USDC"
            loading={proof.isLoading}
          />
          <Total
            label="In the pool now"
            value={<Fit full={fmtUsd(t?.poolUsd)} short={fmtUsdCompact(t?.poolUsd)} />}
            sub="not yet paid out"
            loading={proof.isLoading}
            tint="iris"
            ink="text-iris-ink"
          />
          <Total
            label="Still owed"
            value={<Fit full={fmtUsd(t?.owedUsd)} short={fmtUsdCompact(t?.owedUsd)} />}
            sub={t ? (t.waiting > 0 ? `to ${plural(t.waiting, 'wallet')} in line` : 'nobody is waiting') : undefined}
            loading={proof.isLoading}
            tint="peach"
            ink="text-peach-ink"
          />
          <Total
            label="Payments"
            value={t ? t.payments.toLocaleString('en-US') : '—'}
            sub="rescues and refunds sent"
            loading={proof.isLoading}
          />
        </div>
      </div>

      <div className="mt-3 grid gap-3 sm:mt-4 sm:gap-4 lg:grid-cols-12">
        <Tile as="section" aria-label="Payments out" pad="sm" className="min-w-0 lg:col-span-8">
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-2 pt-1 pb-1">
            <div className="min-w-0">
              <h2 className="text-[14.5px] font-semibold text-ink-100">Out of the pool</h2>
              <p className="mt-0.5 max-w-sm text-[12.5px] leading-snug text-ink-500">
                Newest first. A rescue goes into the trader’s own account at the exchange; a refund goes to the
                holder’s own wallet.
              </p>
            </div>
            <Segmented<Kind>
              className="w-full sm:w-[240px]"
              value={kind}
              onChange={setKind}
              options={[
                { id: 'all', label: 'All' },
                { id: 'rescue', label: 'Rescues' },
                { id: 'refund', label: 'Refunds' },
              ]}
            />
          </div>
          {proof.isLoading ? (
            <RowSkeletons count={7} />
          ) : proof.isError || !p ? (
            <Empty title="The payments are unavailable right now">The pool service did not answer. This page retries on its own.</Empty>
          ) : p.payments.length === 0 ? (
            <Empty
              title="Nothing has been paid yet"
              icon={
                <IconBadge tint="mint" size="lg">
                  <ProofIcon size={20} />
                </IconBadge>
              }
            >
              The first rescue or refund is listed here the moment it is sent.
            </Empty>
          ) : (
            <>
              {shown.length === 0 ? (
                <Empty title={kind === 'rescue' ? 'No rescues among these' : 'No refunds among these'}>
                  None of the newest {plural(p.payments.length, 'payment')} is one. Show more to look further back.
                </Empty>
              ) : (
                byDay(shown, now).map((g) => (
                  <div key={g.label}>
                    <h3 className="px-3 pt-4 pb-1 text-[12px] font-medium text-ink-500">{g.label}</h3>
                    <ul className="space-y-0.5">
                      {g.items.map((x) => (
                        <Payment key={x.id} p={x} now={now} />
                      ))}
                    </ul>
                  </div>
                ))
              )}
              {p.nextCursor !== null && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-2 pt-4 pb-2">
                  {limit < MOST ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setLimit((n) => Math.min(MOST, n + STEP))}
                      loading={proof.isFetching}
                    >
                      Show more
                    </Button>
                  ) : (
                    <span className="text-[12.5px] text-ink-500">
                      These are the newest {MOST}. The rest are on the payout wallet’s own page
                      {p.payoutAddress ? ', linked above.' : '.'}
                    </span>
                  )}
                </div>
              )}
            </>
          )}
        </Tile>

        <Tile as="section" aria-label="Fees in" pad="sm" className="min-w-0 self-start lg:col-span-4">
          <TileHead className="px-2 pt-1 pb-2" title="Into the pool" sub="Latest fee arrivals" />
          {proof.isLoading ? (
            <RowSkeletons count={5} />
          ) : proof.isError || !p ? (
            <Empty title="Unavailable right now" />
          ) : p.feesIn.length === 0 ? (
            <Empty title="No fees have arrived yet">Fees are claimed from the token’s pool and swapped to USDC. Each arrival shows here.</Empty>
          ) : (
            <FeesIn items={p.feesIn} now={now} />
          )}
        </Tile>
      </div>

      <SectionTitle
        title="Day by day"
        sub="What the pool did each day. A rescue that was sent bought a position room; it did not decide how the trade ended."
      />
      <div className="grid gap-3 sm:gap-4 md:grid-cols-2">
        <DayCard title="Today" day={days[0]} loading={daily.isLoading} />
        <DayCard title="Yesterday" day={days[1]} loading={daily.isLoading} />
      </div>
      <div className="mt-3 sm:mt-4">
        {daily.isError ? (
          <Tile>
            <Empty title="The daily numbers are unavailable right now">The pool service did not answer. This page retries on its own.</Empty>
          </Tile>
        ) : daily.isLoading ? (
          <Tile pad="sm">
            <RowSkeletons count={6} />
          </Tile>
        ) : (
          <Days days={days} />
        )}
      </div>

      <div className="mt-3 grid gap-3 sm:mt-4 sm:grid-cols-3 sm:gap-4">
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
          <Tile key={title} tint="sand">
            <h3 className="text-[14.5px] font-semibold text-ink-100">{title}</h3>
            <p className="mt-2 text-[13px] leading-relaxed text-ink-400">{body}</p>
          </Tile>
        ))}
      </div>
    </Page>
  );
}
