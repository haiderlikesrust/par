'use client';

import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { BRAND, type QueueEntryView, type RescueView, type WalletResponse } from '@app/shared';
import { refundCard, rescueCard, type CardData } from '@/components/share/card';
import { PnlCardDialog } from '@/components/share/PnlCardDialog';
import { buttonClass } from '@/components/ui/Button';
import { ArrowUpRight, RescueIcon, ShareIcon } from '@/components/ui/icons';
import { Empty, Pill, Skeleton, TierPill } from '@/components/ui/primitives';
import {
  REACH_LABEL,
  REACH_TEXT,
  REACH_TONE,
  REASON_TEXT,
  allowanceText,
  arrival,
  lineOnMeter,
  rescuesText,
  statusPill,
} from '@/lib/cover';
import { explorerAddress, explorerTx } from '@/lib/env';
import { cx, fmtCompact, fmtDuration, fmtPct, fmtUsd, shortAddr, timeAgo } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { useToken, useWalletCover } from '@/lib/keeper';
import { pct, useRules } from '@/lib/rules';
import { HealthMeter } from './HealthMeter';

function Metric({ label, children, sub }: { label: string; children: ReactNode; sub?: ReactNode }) {
  return (
    <div>
      <dt className="eyebrow">{label}</dt>
      <dd className="num mt-1.5 text-lg text-chalk-100">{children}</dd>
      {sub && <dd className="mt-0.5 text-xs text-chalk-500">{sub}</dd>}
    </div>
  );
}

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

  return (
    <div className="grid gap-4 lg:grid-cols-[1.35fr_1fr]">
      {/* cover */}
      <section aria-label="Cover" className="panel p-6">
        {cover.isLoading ? (
          <div className="space-y-4" aria-busy="true">
            <Skeleton className="h-7 w-64" />
            <Skeleton className="h-4 w-full max-w-md" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : cover.isError || !w ? (
          <Empty title="Cover status is unavailable">The pool service did not answer. This page retries on its own.</Empty>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone={statusPill(w).tone} dot>
                {statusPill(w).label}
              </Pill>
              <TierPill tier={w.tier ?? w.balanceTier} />
              <a
                href={explorerAddress(address)}
                target="_blank"
                rel="noreferrer"
                className="num ml-auto inline-flex items-center gap-1 text-xs text-chalk-500 hover:text-chalk-200"
                title="Open this wallet on a Solana explorer"
              >
                {isOwn ? 'Your wallet' : 'Viewing'} {shortAddr(address, 4, 4)}
                <ArrowUpRight size={11} />
              </a>
            </div>
            <h2 className="display mt-5 text-2xl text-chalk-100 sm:text-3xl">{headline(w, isOwn)}</h2>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-chalk-400">
              {notLaunched
                ? 'No wallet holds a tier yet, so nothing is covered. Cover starts once the token is live and this wallet holds enough of it.'
                : (REASON_TEXT[reason ?? 'OK'] ?? REASON_TEXT.OK)}
            </p>

            <dl className="mt-7 grid grid-cols-2 gap-x-6 gap-y-6 border-t border-deep-700 pt-6 sm:grid-cols-4">
              <Metric label="Bag" sub={w.bag.usd != null ? fmtUsd(w.bag.usd, { decimals: 0 }) : undefined}>
                {fmtCompact(w.bag.tokens)}
              </Metric>
              <Metric label="Share of supply">{fmtPct(w.bag.sharePct, 3)}</Metric>
              <Metric label="Held for">{w.heldSince ? fmtDuration(w.asOf - w.heldSince) : '—'}</Metric>
              <Metric label="Rescues per position" sub={perPosition == null && holdsTier ? 'no limit' : undefined}>
                {holdsTier ? rescuesText(perPosition) : '—'}
              </Metric>
            </dl>

            <div className="mt-7 border-t border-deep-700 pt-6">
              {holdsTier && hasCross && w.rescueAllowance && perPosition != null && (
                <div className="mb-5">
                  <div className="flex items-baseline justify-between text-[13px]">
                    <span className="text-chalk-400">Rescues for the open position</span>
                    <span className="num text-chalk-100">{allowanceText(perPosition, w.rescueAllowance.used)}</span>
                  </div>
                  <div className="mt-2.5 flex gap-1.5" aria-hidden="true">
                    {Array.from({ length: perPosition }, (_, i) => (
                      <span key={i} className={cx('h-2 flex-1 rounded-xs', i < w.rescueAllowance.used ? 'bg-deep-600' : 'bg-signal')} />
                    ))}
                  </div>
                </div>
              )}

              {budget != null && budget > 0 && (
                <div className="mb-5">
                  <div className="flex items-baseline justify-between text-[13px]">
                    <span className="text-chalk-400">Dollar budget this week</span>
                    <span className="num text-chalk-100">
                      {fmtUsd(w.budget.remainingUsd)} <span className="text-chalk-500">left of {fmtUsd(budget)}</span>
                    </span>
                  </div>
                  <div className="mt-2.5 h-2 overflow-hidden rounded-xs bg-deep-700" aria-hidden="true">
                    <div
                      className="h-full rounded-xs bg-signal transition-[width] duration-500"
                      style={{ width: `${Math.min(100, ((w.budget.remainingUsd ?? 0) / budget) * 100)}%` }}
                    />
                  </div>
                </div>
              )}

              <p className="text-xs leading-relaxed text-chalk-500">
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
            </div>
          </>
        )}
      </section>

      {/* the trading account, as the keeper last read it */}
      <section aria-label="Trading account" className="panel flex flex-col p-6">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-[15px] font-semibold text-chalk-100">Trading account</h3>
          {a?.lastChecked != null && now != null && <span className="eyebrow">Read {timeAgo(a.lastChecked, now)}</span>}
        </div>

        {cover.isLoading ? (
          <div className="mt-6 space-y-4" aria-busy="true">
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        ) : cover.isError || !w ? (
          <Empty title="Unavailable right now" className="flex-1" />
        ) : w.hasAccount === false ? (
          <Empty title={`No account on ${BRAND.name} yet`} icon={<RescueIcon size={20} />} className="flex-1">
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

            <div className="mt-5 flex items-start gap-3 rounded-sm border border-deep-700 bg-deep-900/60 p-3">
              <Pill tone={REACH_TONE[a.reach]} dot className="mt-px shrink-0">
                {REACH_LABEL[a.reach]}
              </Pill>
              <p className="text-xs leading-relaxed text-chalk-400">
                {!hasCross && isolated > 0 && a.reach !== 'none' ? REASON_TEXT.ISOLATED_ONLY : REACH_TEXT[a.reach]}
              </p>
            </div>

            <dl className="mt-5 space-y-2.5 text-[13px]">
              {[
                ['Margin ratio', hasCross ? fmtPct(a.ratio * 100, 1) : '—'],
                ['Room before liquidation', hasCross && a.bufferPct != null ? fmtPct(a.bufferPct, 2) : '—'],
                // What a rescue could do is only worth saying where the pool would send one.
                ...(a.reach === 'none' ? [] : [['A rescue could restore', hasCross ? restoreText : '—']]),
                ['Cross positions', String(a.crossPositions)],
                ['Isolated positions', String(a.isolatedPositions)],
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3">
                  <dt className="shrink-0 text-chalk-500">{k}</dt>
                  <dd className="num text-right text-chalk-100">{v}</dd>
                </div>
              ))}
            </dl>

            {isolated > 0 && hasCross && (
              <p className="mt-4 rounded-sm border border-warn/30 bg-warn-900 p-3 text-xs leading-relaxed text-chalk-200">
                {isolated} isolated position{isolated > 1 ? 's keep their' : ' keeps its'} own margin, which a top-up to the
                account does not reach. {isolated > 1 ? 'They are' : 'It is'} not rescued; a liquidation there still joins
                the refund queue.
              </p>
            )}
            <p className="mt-4 text-xs leading-relaxed text-chalk-500">
              Margin ratio is maintenance margin over account value: liquidation is at 100%. These are the keeper’s
              figures from its last look, not tick by tick.
            </p>
          </>
        )}

        {/* Pinned to the bottom of the panel, with a gap above it however tall the panel's content is. */}
        <div className="mt-auto pt-6">
          <Link href={isOwn ? '/trade' : '/radar'} className={buttonClass('secondary', 'md', true)}>
            {isOwn ? 'Open the terminal' : 'See every open position'}
          </Link>
        </div>
      </section>

      {w && (w.rescues.length > 0 || w.queue.length > 0) && (
        <section aria-label="History for this wallet" className="panel overflow-hidden lg:col-span-2">
          <div className="grid divide-deep-700 max-md:divide-y md:grid-cols-2 md:divide-x">
            <HistoryList title="Rescues received" empty="No rescues yet.">
              {w.rescues.map((r) => (
                <RescueRow key={r.id} r={r} now={now ?? w.asOf} onShare={setCard} />
              ))}
            </HistoryList>
            <HistoryList title="Refunds" empty="No liquidations queued.">
              {w.queue.map((q) => (
                <QueueRow key={q.id} q={q} onShare={setCard} />
              ))}
            </HistoryList>
          </div>
        </section>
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
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-xs border border-deep-600 text-chalk-400 transition-colors hover:border-deep-500 hover:text-chalk-100"
    >
      <ShareIcon size={12} />
    </button>
  );
}

function HistoryList({ title, empty, children }: { title: string; empty: string; children: ReactNode[] }) {
  return (
    <div className="min-w-0">
      <h3 className="border-b border-deep-700 px-5 py-3.5 text-[13px] font-semibold text-chalk-100">{title}</h3>
      {children.length === 0 ? (
        <p className="px-5 py-6 text-[13px] text-chalk-500">{empty}</p>
      ) : (
        <ul className="divide-y divide-deep-700/70">{children}</ul>
      )}
    </div>
  );
}

function RescueRow({ r, now, onShare }: { r: RescueView; now: number; onShare: (card: CardData) => void }) {
  const took = arrival(r, now);
  const when = `${fmtPct(r.bufferBeforePct, 2)} left · ${timeAgo(r.ts, now)}`;
  return (
    // Two pieces that never break inside: where both do not fit on a line, the second drops below the first.
    <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-5 py-3 text-[13px]">
      <span className="whitespace-nowrap">
        {/* Orange: this is the pool acting. */}
        <span className="num text-signal-400">+{fmtUsd(r.amountUsd)}</span>
        <span className="ml-2 text-chalk-400">{r.coin ?? 'Account'}</span>
        {r.status === 'would-send' && <span className="ml-2 text-[11px] text-warn">Would send</span>}
        {took && (
          <span className={cx('ml-2 text-[11px]', took.pending ? 'text-warn' : 'text-chalk-500')}>
            {took.pending ? took.text : `counted in ${took.text}`}
          </span>
        )}
      </span>
      <span className="inline-flex items-center gap-2.5">
        {r.txHash ? (
          <a
            href={explorerTx(r.txHash)}
            target="_blank"
            rel="noreferrer"
            className="num inline-flex items-center gap-1 text-xs whitespace-nowrap text-chalk-500 hover:text-chalk-200"
            title="Open the transaction on a Solana explorer"
          >
            {when}
            <ArrowUpRight size={11} />
          </a>
        ) : (
          <span className="num text-xs whitespace-nowrap text-chalk-500">{when}</span>
        )}
        {/* A rehearsal moved nothing, so there is nothing to show off. */}
        {r.status === 'sent' && <ShareButton label="Share this rescue as a picture" onClick={() => onShare(rescueCard(r))} />}
      </span>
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
  const paid = q.owedUsd > 0 ? Math.min(100, (q.paidUsd / q.owedUsd) * 100) : 0;
  return (
    <li className="px-5 py-3 text-[13px]">
      <div className="flex items-center justify-between gap-3">
        <span>
          <span className="num text-chalk-100">{fmtUsd(q.paidUsd)}</span>
          <span className="num text-chalk-500"> / {fmtUsd(q.owedUsd)}</span>
          <span className="ml-2 text-chalk-400">{q.coin ?? ''}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-2.5 text-xs text-chalk-500">
          {q.position != null ? (
            <Link href="/queue" className="text-chalk-200 underline decoration-deep-500 underline-offset-4 hover:decoration-signal">
              #{q.position} in line
            </Link>
          ) : (
            QUEUE_STATUS[q.status]
          )}
          {q.paidUsd > 0 && <ShareButton label="Share this refund as a picture" onClick={() => onShare(refundCard(q))} />}
        </span>
      </div>
      <div className="mt-2 h-1 overflow-hidden rounded-xs bg-deep-700">
        <div className="h-full rounded-xs bg-up" style={{ width: `${paid}%` }} />
      </div>
    </li>
  );
}
