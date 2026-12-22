'use client';

import { BRAND, DEFAULT_CONFIG, type QueueEntryView } from '@app/shared';
import { useWallet } from '@/lib/wallet';
import { ModeNote } from '@/components/layout/ModeBadge';
import { ClockIcon, RefundIcon, TickIcon } from '@/components/rescue/glyphs';
import { Fit, MODE_NOTE, RowSkeletons, TintBadge, WalletLink } from '@/components/rescue/parts';
import { QueueIcon } from '@/components/ui/icons';
import { Empty, Pill, Skeleton, TierPill } from '@/components/ui/primitives';
import { Figure, IconBadge, Meter, Page, PageHeader, Row, Tile, TileHead } from '@/components/ui/tiles';
import { cx, fmtUsd, fmtUsdCompact, timeAgo } from '@/lib/format';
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

const share = (paid: number, owed: number): number => (owed > 0 ? Math.min(1, paid / owed) : 0);

/** The round chip at the start of a row: the place in line, or how the entry ended. */
function Place({ q, own }: { q: QueueEntryView; own: boolean }) {
  const box = 'flex h-9 min-w-9 shrink-0 items-center justify-center rounded-full px-2 text-[13px] font-semibold';
  if (q.position != null) {
    return (
      <span className={cx('num', box, own ? 'bg-brand text-brand-ink' : 'bg-peach text-peach-ink')}>
        <span className="sr-only">Place </span>
        {q.position}
      </span>
    );
  }
  if (q.status === 'paid') {
    return (
      <span className={cx(box, 'bg-mint text-mint-ink')}>
        <TickIcon size={15} />
      </span>
    );
  }
  return (
    <span className={cx(box, 'bg-paper-750 text-ink-500')} aria-hidden="true">
      –
    </span>
  );
}

/** One entry in the line: its place, the wallet, how much of the refund has been paid, and what is owed. */
function Entry({ q, own, now }: { q: QueueEntryView; own: boolean; now: number }) {
  const paid = share(q.paidUsd, q.owedUsd);
  return (
    <li>
      <Row interactive={!own} className={cx(own && 'bg-iris')}>
        <Place q={q} own={own} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <WalletLink address={q.address} className="text-[13.5px]" />
            {own && (
              <span className="rounded-full bg-brand px-2 py-0.5 text-[10.5px] leading-none font-semibold text-brand-ink">You</span>
            )}
            <span className="hidden sm:inline-flex">
              <TierPill tier={q.tier} />
            </span>
          </div>
          <div className="mt-0.5 truncate text-[12px] text-ink-500">
            {q.coin ?? '—'} · lost <span className="num text-down">{fmtUsd(q.lossUsd)}</span>
            <span className="max-sm:hidden"> · {timeAgo(q.ts, now)}</span>
          </div>
        </div>
        <div className="hidden w-40 shrink-0 md:block">
          {/* Green: money that has reached the holder. */}
          <Meter value={paid} tone="up" />
          <div className="num mt-1.5 flex justify-between text-[11.5px] text-ink-500">
            <span>{fmtUsd(q.paidUsd)} paid</span>
            <span>{Math.round(paid * 100)}%</span>
          </div>
        </div>
        <div className="w-[92px] shrink-0 text-right sm:w-28">
          <div className="num text-[14px] font-semibold text-ink-100">{fmtUsd(q.owedUsd)}</div>
          <div className="mt-0.5 text-[11.5px] text-ink-500">
            {q.status === 'open' ? (
              <>
                <span className="md:hidden">{Math.round(paid * 100)}% paid</span>
                <span className="hidden md:inline">owed</span>
              </>
            ) : (
              <Pill tone={STATUS[q.status].tone}>
                {STATUS[q.status].label}
              </Pill>
            )}
          </div>
        </div>
      </Row>
    </li>
  );
}

function Line({ items, mine, now }: { items: QueueEntryView[]; mine: string | undefined; now: number }) {
  return (
    <ul className="space-y-0.5">
      {items.map((q) => (
        // A Solana address is compared as it is written: its capitals are part of it.
        <Entry key={q.id} q={q} own={!!mine && q.address === mine} now={now} />
      ))}
    </ul>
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
  const paidShare = s ? share(s.paidUsd, s.paidUsd + remaining) : 0;
  const figure = (v: string, size = 'h-8 w-28') => (isLoading ? <Skeleton className={size} /> : v);

  return (
    <Page>
      <PageHeader
        icon={
          <IconBadge tint="peach" size="lg">
            <QueueIcon size={20} />
          </IconBadge>
        }
        title="Refunds"
        description="Positions the pool could not save are paid back in order, as fees arrive."
      />
      <ModeNote className={MODE_NOTE} />

      <div className="grid gap-3 sm:gap-4 lg:grid-cols-12">
        {myEntry && (
          <Tile as="section" aria-label="Your place" tint="iris" className="flex flex-wrap items-center gap-x-6 gap-y-4 lg:col-span-12">
            <div className="flex min-w-0 items-center gap-4">
              <span className="num flex h-14 min-w-14 items-center justify-center rounded-full bg-white/75 dark:bg-white/[0.07] px-3 text-[22px] font-semibold text-iris-ink">
                {myEntry.position ?? '–'}
              </span>
              <div className="min-w-0">
                <div className="text-[12.5px] font-semibold text-iris-ink">Your place</div>
                <div className="mt-0.5 text-[20px] leading-tight font-semibold tracking-[-0.02em] text-ink-100">
                  {myEntry.position != null ? `#${myEntry.position} in line` : 'Skipped for now'}
                </div>
                {myEntry.position == null && (
                  <p className="mt-1 max-w-sm text-[12.5px] leading-relaxed text-ink-300">
                    This wallet no longer holds a tier. Hold one again and your turn comes back; after{' '}
                    {plural(expiryDays, 'day')} it expires.
                  </p>
                )}
              </div>
            </div>
            <div className="w-full sm:ml-auto sm:w-80">
              <div className="num flex justify-between text-[13px] text-ink-300">
                <span>{fmtUsd(myEntry.paidUsd)} paid</span>
                <span className="text-ink-100">of {fmtUsd(myEntry.owedUsd)}</span>
              </div>
              <Meter className="mt-2" value={share(myEntry.paidUsd, myEntry.owedUsd)} tone="up" />
            </div>
          </Tile>
        )}

        {/* owed against paid: the line's whole story in one tile */}
        <Tile as="section" aria-label="Owed and paid" tint="peach" pad="lg" className="flex flex-col lg:col-span-7">
          <div className="flex items-center gap-2.5">
            <TintBadge ink="text-peach-ink" size="sm">
              <RefundIcon size={14} />
            </TintBadge>
            <span className="text-[13px] font-semibold text-peach-ink">Still owed</span>
          </div>
          <Figure className="mt-6" size="lg" value={figure(s ? fmtUsd(remaining) : '—', 'h-10 w-44')} />
          <div className="mt-6">
            <div className="h-3 overflow-hidden rounded-full bg-white/70 dark:bg-white/[0.07]">
              <div
                role="meter"
                aria-label="Share of refunds paid"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(paidShare * 100)}
                className="h-full rounded-full bg-up transition-[width] duration-500"
                style={{ width: `${paidShare * 100}%` }}
              />
            </div>
            <div className="num mt-2 flex flex-wrap justify-between gap-x-4 text-[13px]">
              <span className="font-medium text-mint-ink">{s ? `${fmtUsdCompact(s.paidUsd)} paid so far` : '\u00a0'}</span>
              <span className="text-ink-400">{s ? `${fmtUsdCompact(remaining)} to go` : ''}</span>
            </div>
          </div>
          <p className="mt-auto pt-6 text-[13px] leading-relaxed text-ink-300">
            When a covered holder is liquidated, the loss joins this line. {refundSharePct}% of the fees that reach the
            pool go to the wallet at the front until it is paid in full, then to the next. Refunds are sent in USDC,
            straight to the holder’s Solana wallet.
            {walletCapUsd != null && (
              <>
                {' '}
                One wallet is sent at most {fmtUsd(walletCapUsd, { decimals: 0 })} in 24 hours. A larger refund is paid in
                parts, its money is kept aside, and the wallets behind it are still paid.
              </>
            )}
          </p>
        </Tile>

        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:col-span-5">
          <Tile>
            <Figure
              label="Waiting"
              value={figure(s ? s.waiting.toLocaleString('en-US') : '—', 'h-8 w-12')}
              sub="wallets in line"
            />
          </Tile>
          <Tile tint="iris">
            <Figure
              label={<span className="text-iris-ink">Refund pool now</span>}
              value={
                isLoading ? (
                  <Skeleton className="h-8 w-28" />
                ) : (
                  <Fit full={fmtUsd(s?.refundPoolUsd)} short={fmtUsdCompact(s?.refundPoolUsd)} />
                )
              }
              sub={<span className="text-ink-400">ready for the front of the line</span>}
            />
          </Tile>
          <Tile className="col-span-2 flex items-start gap-4">
            <IconBadge tint="sand">
              <ClockIcon size={16} />
            </IconBadge>
            <Figure
              label="Recent pace"
              value={figure(s ? `${fmtUsdCompact(perHour)}/hour` : '—', 'h-8 w-32')}
              sub={
                paceHours == null
                  ? 'refund inflow, 7-day average'
                  : paceHours < 1
                    ? 'enough in the pool to clear the line'
                    : `about ${
                        paceHours < 72 ? plural(Math.ceil(paceHours), 'hour') : plural(Math.ceil(paceHours / 24), 'day')
                      } to clear at this pace: an estimate, not a promise`
              }
            />
          </Tile>
        </div>
      </div>

      <Tile as="section" aria-label="Waiting" pad="sm" className="mt-3 sm:mt-4">
        <TileHead
          className="px-2 pt-1 pb-2"
          title="In line"
          sub="Front of the line first. Each is paid in full before the next."
          action={s && s.waiting > 0 ? <span className="num text-[12.5px] text-ink-500">{plural(s.waiting, 'wallet')}</span> : undefined}
        />
        {isLoading ? (
          <RowSkeletons count={6} />
        ) : isError ? (
          <Empty title="The queue is unavailable right now">The pool service did not answer. This page retries on its own.</Empty>
        ) : waiting.length === 0 ? (
          <Empty
            title="Nobody is waiting"
            icon={
              <IconBadge tint="mint" size="lg">
                <TickIcon size={20} />
              </IconBadge>
            }
          >
            {s && s.settled === 0 ? 'No liquidation has been queued yet. The first one shows here.' : 'Every queued refund has been paid.'}
          </Empty>
        ) : (
          <Line items={waiting} mine={mine} now={now} />
        )}
      </Tile>

      {settled.length > 0 && (
        <Tile as="section" aria-label="Settled" pad="sm" className="mt-3 sm:mt-4">
          <TileHead className="px-2 pt-1 pb-2" title="Recently settled" />
          <Line items={settled} mine={mine} now={now} />
        </Tile>
      )}

      <div className="mt-3 grid gap-3 sm:mt-4 sm:grid-cols-3 sm:gap-4">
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
          <Tile key={t} tint="sand">
            <h3 className="text-[14.5px] font-semibold text-ink-100">{t}</h3>
            <p className="mt-2 text-[13px] leading-relaxed text-ink-400">{b}</p>
          </Tile>
        ))}
      </div>
    </Page>
  );
}
