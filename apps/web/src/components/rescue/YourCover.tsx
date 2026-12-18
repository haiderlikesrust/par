'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { BRAND, type QueueEntryView, type Reach, type RescueView, type WalletResponse } from '@app/shared';
import { refundCard, rescueCard, type CardData } from '@/components/share/card';
import { PnlCardDialog } from '@/components/share/PnlCardDialog';
import { buttonClass } from '@/components/ui/Button';
import { ArrowUpRight, QueueIcon, RescueIcon, ShareIcon } from '@/components/ui/icons';
import { Empty, Skeleton, TierPill } from '@/components/ui/primitives';
import { IconBadge, Meter, Row, TINT_INK, Tile, TileHead, type Tint } from '@/components/ui/tiles';
import {
  REACH_LABEL,
  REACH_TEXT,
  REASON_TEXT,
  allowanceText,
  arrival,
  lineOnMeter,
  rescuesText,
  statusPill,
} from '@/lib/cover';
import { explorerAddress } from '@/lib/env';
import { cx, fmtCompact, fmtDuration, fmtPct, fmtUsd, shortAddr, timeAgo } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useToken, useWalletCover } from '@/lib/keeper';
import { pct, plural, useRules } from '@/lib/rules';
import { RefundIcon } from './glyphs';
import { HealthMeter } from './HealthMeter';
import { TintBadge, TintChip, TxLink } from './parts';

function headline(w: WalletResponse, isOwn: boolean): string {
  if (w.reason === 'NOT_LAUNCHED') return `${BRAND.cashtag} has not launched yet.`;
  switch (w.status) {
    case 'covered':
      if (w.hasAccount === false) return 'Covered, once an account is open.';
      return isOwn ? 'You are covered.' : 'This wallet is covered.';
    case 'warming-up':
      return w.coverageStartsAt ? `Cover starts in ${fmtDuration(w.coverageStartsAt - w.asOf)}.` : 'Cover is warming up.';
    case 'suspended':
      return w.suspendedUntil ? `Cover is suspended for ${fmtDuration(w.suspendedUntil - w.asOf)}.` : 'Cover is suspended.';
    case 'unknown':
      return 'Cover is not known yet.';
    default:
      return isOwn ? 'You are not covered.' : 'This wallet is not covered.';
  }
}

/** The cover tile takes the colour of the state it is in: healthy, waiting, suspended, or nothing at all. */
function coverTint(w: WalletResponse): Tint {
  if (w.reason === 'NOT_LAUNCHED') return 'butter';
  switch (w.status) {
    case 'covered':
      return w.hasAccount === false ? 'butter' : 'mint';
    case 'warming-up':
      return 'butter';
    case 'suspended':
      return 'rose';
    default:
      return 'sand';
  }
}

const REACH_TINT: Record<Reach, Tint> = { rescue: 'mint', refund: 'peach', none: 'sand' };
const REACH_BOX: Record<Reach, string> = { rescue: 'bg-mint', refund: 'bg-peach', none: 'bg-paper-750' };

/** One figure in the cover tile, on a soft white box. */
function Metric({ label, children, sub }: { label: string; children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-[16px] bg-white/65 px-4 py-3">
      <dt className="text-[12px] font-medium text-ink-400">{label}</dt>
      <dd className="num mt-1 truncate text-[18px] font-semibold tracking-[-0.02em] text-ink-100">{children}</dd>
      {sub && <dd className="mt-0.5 truncate text-[12px] text-ink-400">{sub}</dd>}
    </div>
  );
}

/**
 * One wallet's cover, as a bento: the cover itself (tier, what is left of it,
 * its place in the refund line) as the big tile, the trading account and its
 * distance from liquidation beside it, and what the pool has done for it below.
 */
export function YourCover({ address, isOwn }: { address: string; isOwn: boolean }) {
  const cover = useWalletCover(address);
  const token = useToken();
  const { cfg } = useRules();
  const now = useNow(1000);
  const [card, setCard] = useState<CardData | null>(null);
  const w = cover.data;
  const a = w?.account ?? null;

  const hasCross = (a?.crossPositions ?? 0) > 0;
  const isolated = a?.isolatedPositions ?? 0;
  const covered = w?.status === 'covered';
  const notLaunched = w?.reason === 'NOT_LAUNCHED';
  const holdsTier = !!(w?.tier ?? w?.balanceTier);
  const perPosition = w?.rescueAllowance?.perPosition ?? null;
  const budget = w?.budget.weeklyUsd ?? null;
  // Covered, but nowhere for the cover to apply yet: say that, whatever else the keeper found.
  const reason = w && covered && w.hasAccount === false ? 'NO_ACCOUNT' : w?.reason;
  // Where this wallet stands in the refund line, if it is waiting in it.
  const place = w?.queue.find((q) => q.position != null);

  // How far to the next tier, when the token is live.
  const tiers = token.data?.tiers ?? [];
  const next = w ? tiers.find((t) => t.minTokens != null && t.minTokens > w.bag.tokens) : undefined;

  const restorable = a?.restorablePct ?? null;
  const restoreText =
    restorable == null
      ? '—'
      : cfg.minRestoredBufferPct > 0 && restorable < cfg.minRestoredBufferPct
        ? `${fmtPct(restorable, 1)}, under the ${pct(cfg.minRestoredBufferPct)} needed`
        : `up to ${fmtPct(Math.min(restorable, cfg.targetBufferPct), 1)}`;

  const tint: Tint = w && !cover.isError ? coverTint(w) : 'white';
  const ink = TINT_INK[tint];

  return (
    <div className="grid gap-3 sm:gap-4 lg:grid-cols-12">
      {/* cover */}
      <Tile as="section" aria-label="Cover" tint={tint} pad="lg" className="flex flex-col lg:col-span-7">
        {cover.isLoading ? (
          <div className="space-y-4" aria-busy="true">
            <Skeleton className="h-6 w-40 rounded-full" />
            <Skeleton className="h-8 w-72" />
            <Skeleton className="h-4 w-full max-w-md" />
            <div className="grid grid-cols-2 gap-2.5 pt-2 sm:grid-cols-4">
              {Array.from({ length: 4 }, (_, i) => (
                <Skeleton key={i} className="h-[74px] w-full rounded-[16px]" />
              ))}
            </div>
          </div>
        ) : cover.isError || !w ? (
          <Empty
            title="Cover status is unavailable"
            icon={
              <IconBadge tint="sand" size="lg">
                <RescueIcon size={20} />
              </IconBadge>
            }
          >
            The pool service did not answer. This page retries on its own.
          </Empty>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <TintChip ink={ink} dot>
                {statusPill(w).label}
              </TintChip>
              <TierPill tier={w.tier ?? w.balanceTier} />
              <a
                href={explorerAddress(address)}
                target="_blank"
                rel="noreferrer"
                className="num ml-auto inline-flex items-center gap-1 text-[12.5px] text-ink-400 transition-colors hover:text-ink-100"
                title="Open this wallet on a Solana explorer"
              >
                {isOwn ? 'Your wallet' : 'Viewing'} {shortAddr(address, 4, 4)}
                <ArrowUpRight size={11} />
              </a>
            </div>

            <div className="mt-6 flex items-start gap-4">
              <span className="hidden sm:block">
                <TintBadge ink={ink} size="lg">
                  <RescueIcon size={22} />
                </TintBadge>
              </span>
              <div className="min-w-0">
                <h2 className="text-[22px] leading-tight font-semibold tracking-[-0.02em] text-ink-100 sm:text-[26px]">
                  {headline(w, isOwn)}
                </h2>
                <p className="mt-2 max-w-xl text-[14px] leading-relaxed text-ink-300">
                  {notLaunched
                    ? 'No wallet holds a tier yet, so nothing is covered. Cover starts once the token is live and this wallet holds enough of it.'
                    : (REASON_TEXT[reason ?? 'OK'] ?? REASON_TEXT.OK)}
                </p>
              </div>
            </div>

            <dl className="mt-6 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <Metric label="Bag" sub={w.bag.usd != null ? fmtUsd(w.bag.usd, { decimals: 0 }) : undefined}>
                {fmtCompact(w.bag.tokens)}
              </Metric>
              <Metric label="Share of supply">{fmtPct(w.bag.sharePct, 3)}</Metric>
              <Metric label="Held for">{w.heldSince ? fmtDuration(w.asOf - w.heldSince) : '—'}</Metric>
              <Metric label="Rescues per position" sub={perPosition == null && holdsTier ? 'no limit' : undefined}>
                {holdsTier ? rescuesText(perPosition) : '—'}
              </Metric>
            </dl>

            {((holdsTier && hasCross && w.rescueAllowance && perPosition != null) || (budget != null && budget > 0)) && (
              <div className="mt-2.5 space-y-4 rounded-[16px] bg-white/65 px-4 py-3.5">
                {holdsTier && hasCross && w.rescueAllowance && perPosition != null && (
                  <div>
                    <div className="flex items-baseline justify-between gap-3 text-[13px]">
                      <span className="text-ink-400">Rescues left for the open position</span>
                      <span className="num font-medium text-ink-100">{allowanceText(perPosition, w.rescueAllowance.used)}</span>
                    </div>
                    <div className="mt-2.5 flex gap-1.5" aria-hidden="true">
                      {Array.from({ length: perPosition }, (_, i) => (
                        <span
                          key={i}
                          className={cx('h-2 flex-1 rounded-full', i < w.rescueAllowance.used ? 'bg-paper-600' : 'bg-brand')}
                        />
                      ))}
                    </div>
                  </div>
                )}
                {budget != null && budget > 0 && (
                  <div>
                    <div className="flex items-baseline justify-between gap-3 text-[13px]">
                      <span className="text-ink-400">Dollar budget this week</span>
                      <span className="num font-medium text-ink-100">
                        {fmtUsd(w.budget.remainingUsd)} <span className="font-normal text-ink-500">left of {fmtUsd(budget)}</span>
                      </span>
                    </div>
                    <Meter className="mt-2.5" value={(w.budget.remainingUsd ?? 0) / budget} />
                  </div>
                )}
              </div>
            )}

            {place && place.position != null && (
              <Link
                href="/queue"
                className="mt-2.5 flex items-center gap-3 rounded-[16px] bg-white/65 px-4 py-3 transition-colors hover:bg-white/90"
              >
                <IconBadge tint="peach" size="sm">
                  <QueueIcon size={14} />
                </IconBadge>
                <span className="min-w-0 flex-1 text-[13px] text-ink-300">
                  <span className="font-semibold text-ink-100">#{place.position} in the refund line</span>
                  <span className="num ml-2 text-ink-500">
                    {fmtUsd(place.paidUsd)} of {fmtUsd(place.owedUsd)} paid
                  </span>
                </span>
                <ArrowUpRight size={12} className="shrink-0 text-ink-500" />
              </Link>
            )}

            {/* What the pool has done for this wallet so far. In a rehearsal: what would have moved. */}
            {(w.totals.rescues > 0 || w.totals.refundedUsd > 0 || w.totals.owedUsd > 0) && (
              <dl className="mt-2.5 grid grid-cols-3 gap-2.5">
                <Metric label="Rescued" sub={plural(w.totals.rescues, 'rescue')}>
                  {fmtUsd(w.totals.rescuedUsd, { decimals: 0 })}
                </Metric>
                <Metric label="Refunded">{fmtUsd(w.totals.refundedUsd, { decimals: 0 })}</Metric>
                <Metric label="Still owed">{fmtUsd(w.totals.owedUsd, { decimals: 0 })}</Metric>
              </dl>
            )}

            <p className="mt-auto pt-5 text-[12.5px] leading-relaxed text-ink-400">
              {holdsTier
                ? perPosition == null
                  ? 'This tier has no limit on rescues: a position is topped up for as long as the pool can pay and there is room to add margin.'
                  : `This tier rescues each position up to ${perPosition} times. After that it is left to the refund queue.`
                : notLaunched
                  ? 'The tiers open when the token launches. There is nothing to buy or hold until then.'
                  : cfg.minHoldHours > 0
                    ? `Hold enough ${BRAND.cashtag} to reach Bronze and cover starts after ${cfg.minHoldHours} hours of holding.`
                    : `Hold enough ${BRAND.cashtag} to reach Bronze and cover starts at once.`}
              {budget == null && holdsTier && ' There is no weekly or monthly dollar limit.'}
              {w.budget.usedUsd > 0 && ` Received in the last ${cfg.budgetWindowDays} days: ${fmtUsd(w.budget.usedUsd)}.`}
              {next && next.minTokens != null && (
                <>
                  {' '}
                  {fmtCompact(next.minTokens - w.bag.tokens)} more {BRAND.ticker} reaches {next.name}.
                </>
              )}
            </p>
          </>
        )}
      </Tile>

      {/* the trading account, as the keeper last read it */}
      <Tile as="section" aria-label="Trading account" className="flex flex-col lg:col-span-5">
        <TileHead
          title="Trading account"
          action={
            a?.lastChecked != null && now != null ? (
              <span className="text-[12px] text-ink-500">Read {timeAgo(a.lastChecked, now)}</span>
            ) : undefined
          }
        />

        {cover.isLoading ? (
          <div className="mt-6 space-y-4" aria-busy="true">
            <Skeleton className="h-4 w-full rounded-full" />
            <Skeleton className="h-16 w-full rounded-[16px]" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        ) : cover.isError || !w ? (
          <Empty title="Unavailable right now" className="flex-1" />
        ) : w.hasAccount === false ? (
          <Empty
            title={`No account on ${BRAND.name} yet`}
            icon={
              <IconBadge tint="iris" size="lg">
                <RescueIcon size={20} />
              </IconBadge>
            }
            className="flex-1"
          >
            {isOwn
              ? 'Open one from the terminal: connect, sign once and deposit USDC. Cover applies to that account.'
              : `This wallet has not opened a trading account here. Cover applies only to an account opened through ${BRAND.name}.`}
          </Empty>
        ) : !a || (!hasCross && isolated === 0) ? (
          <Empty title="Nothing open" className="flex-1">
            The keeper sees no open position for this wallet. Its margin health shows here when there is one.
          </Empty>
        ) : (
          <>
            <HealthMeter
              className="mt-6"
              health={hasCross ? Math.min(1, Math.max(0, 1 - a.ratio)) : null}
              trigger={lineOnMeter(cfg, a)}
              covered={covered && a.reach !== 'none'}
              refundOnly={hasCross && a.reach === 'refund'}
            />

            <div className={cx('mt-5 rounded-[16px] px-4 py-3', REACH_BOX[a.reach])}>
              <div className={cx('text-[13px] font-semibold', TINT_INK[REACH_TINT[a.reach]])}>{REACH_LABEL[a.reach]}</div>
              <p className="mt-0.5 text-[12.5px] leading-relaxed text-ink-300">
                {!hasCross && isolated > 0 && a.reach !== 'none' ? REASON_TEXT.ISOLATED_ONLY : REACH_TEXT[a.reach]}
              </p>
            </div>

            <dl className="mt-4 divide-y divide-paper-700/60 text-[13px]">
              {[
                ['Margin ratio', hasCross ? fmtPct(a.ratio * 100, 1) : '—'],
                ['Room before liquidation', hasCross && a.bufferPct != null ? fmtPct(a.bufferPct, 2) : '—'],
                // What a rescue could do is only worth saying where the pool would send one.
                ...(a.reach === 'none' ? [] : [['A rescue could restore', hasCross ? restoreText : '—']]),
                ['Cross positions', String(a.crossPositions)],
                ['Isolated positions', String(a.isolatedPositions)],
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3 py-2.5">
                  <dt className="shrink-0 text-ink-500">{k}</dt>
                  <dd className="num text-right font-medium text-ink-100">{v}</dd>
                </div>
              ))}
            </dl>

            {isolated > 0 && hasCross && (
              <p className="mt-3 rounded-[16px] bg-butter px-4 py-3 text-[12.5px] leading-relaxed text-butter-ink">
                {isolated} isolated position{isolated > 1 ? 's keep their' : ' keeps its'} own margin, which a top-up to the
                account does not reach. {isolated > 1 ? 'They are' : 'It is'} not rescued; a liquidation there still joins
                the refund queue.
              </p>
            )}
            <p className="mt-4 text-[12px] leading-relaxed text-ink-500">
              Margin ratio is maintenance margin over account value: liquidation is at 100%. These are the keeper’s
              figures from its last look, not tick by tick.
            </p>
          </>
        )}

        {/* Pinned to the bottom of the tile, with a gap above it however tall the tile's content is. */}
        <div className="mt-auto pt-6">
          <Link href={isOwn ? '/trade' : '/radar'} className={buttonClass('secondary', 'md', true)}>
            {isOwn ? 'Open the terminal' : 'See every open position'}
          </Link>
        </div>
      </Tile>

      {w && (w.rescues.length > 0 || w.queue.length > 0) && (
        <>
          <HistoryList title="Rescues received" empty="No rescues yet." className="lg:col-span-6">
            {w.rescues.map((r) => (
              <RescueRow key={r.id} r={r} now={now ?? w.asOf} onShare={setCard} />
            ))}
          </HistoryList>
          <HistoryList title="Refunds" empty="No liquidations queued." className="lg:col-span-6">
            {w.queue.map((q) => (
              <QueueRow key={q.id} q={q} onShare={setCard} />
            ))}
          </HistoryList>
        </>
      )}
      <PnlCardDialog data={card} onClose={() => setCard(null)} />
    </div>
  );
}

/** Makes a picture of one rescue or refund to post. Only offered for money that really moved. */
function ShareButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title="Share as a picture"
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-400 transition-colors hover:bg-paper-700 hover:text-ink-100"
    >
      <ShareIcon size={14} />
    </button>
  );
}

function HistoryList({
  title,
  empty,
  className,
  children,
}: {
  title: string;
  empty: string;
  className?: string;
  children: ReactNode[];
}) {
  return (
    <Tile as="section" aria-label={title} pad="sm" className={cx('min-w-0', className)}>
      <TileHead className="px-2 pt-1 pb-2" title={title} />
      {children.length === 0 ? (
        <p className="mx-1 mt-1 mb-1 rounded-[16px] bg-paper-750/70 px-4 py-5 text-center text-[13px] text-ink-500">{empty}</p>
      ) : (
        <ul>{children}</ul>
      )}
    </Tile>
  );
}

function RescueRow({ r, now, onShare }: { r: RescueView; now: number; onShare: (card: CardData) => void }) {
  const took = arrival(r, now);
  const when = `${fmtPct(r.bufferBeforePct, 2)} left · ${timeAgo(r.ts, now)}`;
  return (
    <li>
      <Row interactive>
        <IconBadge tint="iris" size="sm">
          <RescueIcon size={14} />
        </IconBadge>
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px]">
            {/* Iris: this is the pool acting. */}
            <span className="num font-semibold text-brand-400">+{fmtUsd(r.amountUsd)}</span>
            <span className="ml-2 text-ink-400">{r.coin ?? 'Account'}</span>
            {r.status === 'would-send' && <span className="ml-2 text-[11.5px] font-medium text-warn">Would send</span>}
          </div>
          <div className="mt-0.5 flex flex-wrap gap-x-2 text-[12px] text-ink-500">
            <TxLink sig={r.txHash} label={when} />
            {took && <span className={took.pending ? 'text-warn' : undefined}>{took.pending ? took.text : `counted in ${took.text}`}</span>}
          </div>
        </div>
        {/* A rehearsal moved nothing, so there is nothing to show off. */}
        {r.status === 'sent' && <ShareButton label="Share this rescue as a picture" onClick={() => onShare(rescueCard(r))} />}
      </Row>
    </li>
  );
}

const QUEUE_STATUS: Record<QueueEntryView['status'], string> = {
  open: 'Waiting',
  paused: 'Skipped',
  paid: 'Paid',
  expired: 'Expired',
  void: 'Void',
};

function QueueRow({ q, onShare }: { q: QueueEntryView; onShare: (card: CardData) => void }) {
  const paid = q.owedUsd > 0 ? q.paidUsd / q.owedUsd : 0;
  return (
    <li>
      <Row interactive>
        <IconBadge tint={q.status === 'paid' ? 'mint' : 'peach'} size="sm">
          <RefundIcon size={14} />
        </IconBadge>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-3 text-[13.5px]">
            <span className="min-w-0 truncate">
              <span className="num font-semibold text-ink-100">{fmtUsd(q.paidUsd)}</span>
              <span className="num text-ink-500"> / {fmtUsd(q.owedUsd)}</span>
              <span className="ml-2 text-ink-400">{q.coin ?? ''}</span>
            </span>
            <span className="shrink-0 text-[12px] text-ink-500">
              {q.position != null ? (
                <Link
                  href="/queue"
                  className="font-medium text-peach-ink underline decoration-peach-ink/30 underline-offset-4 hover:decoration-peach-ink"
                >
                  #{q.position} in line
                </Link>
              ) : (
                QUEUE_STATUS[q.status]
              )}
            </span>
          </div>
          <Meter className="mt-2" value={paid} tone="up" />
        </div>
        {q.paidUsd > 0 && <ShareButton label="Share this refund as a picture" onClick={() => onShare(refundCard(q))} />}
      </Row>
    </li>
  );
}
