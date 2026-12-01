'use client';

import Link from 'next/link';
import { DEFAULT_CONFIG, triggerHealth, type QueueEntryView, type RescueView, type WalletResponse } from '@parry/shared';
import { buttonClass } from '@/components/ui/Button';
import { Empty, Pill, Skeleton, TierPill } from '@/components/ui/primitives';
import { cx, fmtCompact, fmtDuration, fmtPct, fmtUsd, shortAddr, timeAgo } from '@/lib/format';
import { useAccountRisk } from '@/lib/hl/account';
import { useShieldConfig, useToken, useWalletShield } from '@/lib/keeper';
import { REASON_TEXT, allowanceText, rescuesText, statusPill } from '@/lib/shield';
import { HealthMeter } from './HealthMeter';

function Metric({ label, children, sub }: { label: string; children: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div>
      <dt className="eyebrow">{label}</dt>
      <dd className="num mt-1.5 text-lg text-fog-100">{children}</dd>
      {sub && <dd className="mt-0.5 text-xs text-fog-500">{sub}</dd>}
    </div>
  );
}

function headline(w: WalletResponse): string {
  if (w.reason === 'NOT_LAUNCHED') return '$PARRY has not launched yet.';
  switch (w.status) {
    case 'shielded':
      return 'You are shielded.';
    case 'warming-up':
      return w.coverageStartsAt
        ? `Cover starts in ${fmtDuration(w.coverageStartsAt - w.asOf)}.`
        : 'Cover is warming up.';
    case 'suspended':
      return w.suspendedUntil
        ? `Cover is suspended for ${fmtDuration(w.suspendedUntil - w.asOf)}.`
        : 'Cover is suspended.';
    case 'unsupported':
      return 'This account type is not covered yet.';
    default:
      return 'This wallet is not shielded.';
  }
}

export function YourCover({ address, isOwn }: { address: string; isOwn: boolean }) {
  const shield = useWalletShield(address);
  const risk = useAccountRisk(address);
  const config = useShieldConfig();
  const token = useToken();
  const w = shield.data;

  const trigger = triggerHealth(
    {
      ...DEFAULT_CONFIG,
      triggerBufferPct: config.data?.triggerBufferPct ?? DEFAULT_CONFIG.triggerBufferPct,
      triggerRatio: config.data?.triggerRatio ?? DEFAULT_CONFIG.triggerRatio,
    },
    risk.data?.snapshot,
  );
  const hasCross = (risk.data?.view.crossPositions.length ?? 0) > 0;
  const isolated = risk.data?.view.isolatedPositions.length ?? 0;
  const unsupported = risk.data?.mode === 'unsupported';
  const shielded = w?.status === 'shielded' && !unsupported;

  const notLaunched = w?.reason === 'NOT_LAUNCHED';
  const holdsTier = !!(w?.tier ?? w?.balanceTier);
  const perPosition = w?.rescueAllowance?.perPosition ?? null;
  const budget = w?.budget.weeklyUsd ?? null;

  // How far to the next tier, when the token is live.
  const tiers = token.data?.tiers ?? [];
  const next = w ? tiers.find((t) => t.minTokens != null && t.minTokens > w.bag.tokens) : undefined;

  return (
    <div className="grid gap-4 lg:grid-cols-[1.35fr_1fr]">
      {/* cover */}
      <section aria-label="Cover" className="panel p-6">
        {shield.isLoading ? (
          <div className="space-y-4" aria-busy="true">
            <Skeleton className="h-7 w-64" />
            <Skeleton className="h-4 w-full max-w-md" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : shield.isError || !w ? (
          <Empty title="Cover status is unavailable">
            The Shield service did not answer. Your margin health on the right is still live from Hyperliquid.
          </Empty>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone={unsupported ? 'neutral' : statusPill(w).tone} dot>
                {unsupported ? 'Not covered' : statusPill(w).label}
              </Pill>
              <TierPill tier={w.tier ?? w.balanceTier} />
              <span className="num ml-auto text-xs text-fog-500">
                {isOwn ? 'Your wallet' : 'Viewing'} {shortAddr(address)}
              </span>
            </div>
            <h2 className="display mt-5 text-3xl text-fog-100 sm:text-4xl">{headline(w)}</h2>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-fog-400">
              {unsupported
                ? REASON_TEXT.UNSUPPORTED_ACCOUNT_MODE
                : notLaunched
                  ? 'No wallet holds a tier yet, so nothing is covered. Cover starts once the token is live and this wallet holds enough of it. The margin health on this page is already live from Hyperliquid.'
                  : REASON_TEXT[w.reason]}
            </p>

            <dl className="mt-7 grid grid-cols-2 gap-x-6 gap-y-6 border-t border-ink-700 pt-6 sm:grid-cols-4">
              <Metric label="Bag" sub={w.bag.usd != null ? fmtUsd(w.bag.usd, { decimals: 0 }) : undefined}>
                {fmtCompact(w.bag.tokens)}
              </Metric>
              <Metric label="Share of supply">{fmtPct(w.bag.sharePct, 3)}</Metric>
              <Metric label="Held for">{w.heldSince ? fmtDuration(w.asOf - w.heldSince) : '—'}</Metric>
              <Metric label="Rescues per position" sub={perPosition == null && holdsTier ? 'no limit' : undefined}>
                {holdsTier ? rescuesText(perPosition) : '—'}
              </Metric>
            </dl>

            <div className="mt-7 border-t border-ink-700 pt-6">
              {holdsTier && hasCross && w.rescueAllowance && perPosition != null && (
                <div className="mb-5">
                  <div className="flex items-baseline justify-between text-[13px]">
                    <span className="text-fog-400">Rescues for the open position</span>
                    <span className="num text-fog-100">{allowanceText(perPosition, w.rescueAllowance.used)}</span>
                  </div>
                  <div className="mt-2.5 flex gap-1.5" aria-hidden="true">
                    {Array.from({ length: perPosition }, (_, i) => (
                      <span
                        key={i}
                        className={cx('h-2 flex-1 rounded-full', i < w.rescueAllowance.used ? 'bg-ink-600' : 'bg-lime')}
                      />
                    ))}
                  </div>
                </div>
              )}

              {budget != null && budget > 0 && (
                <div className="mb-5">
                  <div className="flex items-baseline justify-between text-[13px]">
                    <span className="text-fog-400">Dollar budget this week</span>
                    <span className="num text-fog-100">
                      {fmtUsd(w.budget.remainingUsd)} <span className="text-fog-500">left of {fmtUsd(budget)}</span>
                    </span>
                  </div>
                  <div className="mt-2.5 h-2 overflow-hidden rounded-full bg-ink-700" aria-hidden="true">
                    <div
                      className="h-full rounded-full bg-lime transition-[width] duration-500"
                      style={{ width: `${Math.min(100, ((w.budget.remainingUsd ?? 0) / budget) * 100)}%` }}
                    />
                  </div>
                </div>
              )}

              <p className="text-xs leading-relaxed text-fog-500">
                {holdsTier
                  ? perPosition == null
                    ? 'Your tier has no limit on rescues: a position is topped up for as long as the pool can pay.'
                    : `Your tier rescues each position up to ${perPosition} times. After that it is left to the refund queue.`
                  : notLaunched
                    ? 'The tiers open when the token launches. There is nothing to buy or hold until then.'
                    : 'Hold enough $PARRY to reach Bronze and cover starts at once.'}
                {budget == null && holdsTier && ' There is no weekly or monthly dollar limit.'}
                {w.budget.usedUsd > 0 && ` Received in the last 7 days: ${fmtUsd(w.budget.usedUsd)}.`}
                {next && next.minTokens != null && (
                  <>
                    {' '}
                    {fmtCompact(next.minTokens - w.bag.tokens)} more PARRY reaches {next.name}.
                  </>
                )}
              </p>
            </div>
          </>
        )}
      </section>

      {/* live margin health */}
      <section aria-label="Margin health" className="panel flex flex-col p-6">
        <div className="flex items-center justify-between">
          <h3 className="text-[15px] font-semibold text-fog-100">Margin health</h3>
          <span className="inline-flex items-center gap-1.5 text-[11px] text-fog-500">
            <span className="h-1.5 w-1.5 animate-pulse-soft rounded-full bg-lime" />
            Live from Hyperliquid
          </span>
        </div>

        <HealthMeter className="mt-6" health={hasCross ? (risk.data?.health ?? null) : null} trigger={trigger} shielded={!!shielded} />

        <dl className="mt-5 space-y-2.5 text-[13px]">
          {[
            ['Account equity', risk.data ? fmtUsd(risk.data.equity) : '—'],
            ['Margin ratio', hasCross && risk.data ? fmtPct(risk.data.ratio * 100, 1) : '—'],
            ['Room before liquidation', hasCross && risk.data?.buffer != null ? fmtPct(risk.data.buffer * 100, 2) : '—'],
            ['Cross positions', risk.data ? String(risk.data.view.crossPositions.length) : '—'],
            ['Account type', risk.data ? (risk.data.mode === 'unified' ? 'Unified' : risk.data.mode === 'standard' ? 'Standard' : 'Portfolio margin') : '—'],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between gap-3">
              <dt className="text-fog-500">{k}</dt>
              <dd className="num text-fog-100">{risk.isLoading ? <Skeleton className="h-4 w-14" /> : v}</dd>
            </div>
          ))}
        </dl>

        {!hasCross && !risk.isLoading && (
          <p className="mt-4 text-xs leading-relaxed text-fog-500">
            No cross-margin position open. The meter fills in when there is one.
          </p>
        )}
        {isolated > 0 && (
          <p className="mt-4 rounded-md border border-warn/30 bg-warn-900 p-3 text-xs leading-relaxed text-fog-200">
            {isolated} isolated position{isolated > 1 ? 's' : ''} cannot be topped up. Switch to cross margin to bring
            {isolated > 1 ? ' them' : ' it'} under the Shield.
          </p>
        )}

        <Link
          href={isOwn ? '/trade' : `/trade/BTC?address=${address}`}
          className={cx(buttonClass('secondary', 'md', true), 'mt-auto')}
          style={{ marginTop: 'auto' }}
        >
          {isOwn ? 'Open the terminal' : 'View this account in the terminal'}
        </Link>
      </section>

      {w && (w.rescues.length > 0 || w.queue.length > 0) && (
        <section aria-label="History for this wallet" className="panel overflow-hidden lg:col-span-2">
          <div className="grid divide-ink-700 md:grid-cols-2 md:divide-x">
            <HistoryList title="Rescues received" empty="No rescues yet.">
              {w.rescues.map((r) => (
                <RescueRow key={r.id} r={r} />
              ))}
            </HistoryList>
            <HistoryList title="Refunds" empty="No liquidations queued.">
              {w.queue.map((q) => (
                <QueueRow key={q.id} q={q} />
              ))}
            </HistoryList>
          </div>
        </section>
      )}
    </div>
  );
}

function HistoryList({ title, empty, children }: { title: string; empty: string; children: React.ReactNode[] }) {
  return (
    <div className="min-w-0">
      <h3 className="border-b border-ink-700 px-5 py-3.5 text-[13px] font-semibold text-fog-100">{title}</h3>
      {children.length === 0 ? (
        <p className="px-5 py-6 text-[13px] text-fog-500">{empty}</p>
      ) : (
        <ul className="divide-y divide-ink-700/70">{children}</ul>
      )}
    </div>
  );
}

function RescueRow({ r }: { r: RescueView }) {
  return (
    <li className="flex items-center justify-between gap-3 px-5 py-3 text-[13px]">
      <span className="min-w-0">
        <span className="num text-lime">+{fmtUsd(r.amountUsd)}</span>
        <span className="ml-2 text-fog-400">{r.coin ?? 'Account'}</span>
        {r.status !== 'sent' && <span className="ml-2 text-[11px] text-warn">{r.status === 'pending' ? 'Pending' : 'Would send'}</span>}
      </span>
      <span className="num shrink-0 text-xs text-fog-500">
        {fmtPct(r.bufferBeforePct, 2)} left · {timeAgo(r.ts)}
      </span>
    </li>
  );
}

function QueueRow({ q }: { q: QueueEntryView }) {
  const pct = q.owedUsd > 0 ? Math.min(100, (q.paidUsd / q.owedUsd) * 100) : 0;
  return (
    <li className="px-5 py-3 text-[13px]">
      <div className="flex items-center justify-between gap-3">
        <span>
          <span className="num text-fog-100">{fmtUsd(q.paidUsd)}</span>
          <span className="num text-fog-500"> / {fmtUsd(q.owedUsd)}</span>
          <span className="ml-2 text-fog-400">{q.coin ?? ''}</span>
        </span>
        <span className="shrink-0 text-xs text-fog-500">
          {q.position != null ? (
            <Link href="/queue" className="text-lime hover:underline">
              #{q.position} in line
            </Link>
          ) : (
            q.status
          )}
        </span>
      </div>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-ink-700">
        <div className="h-full rounded-full bg-lime" style={{ width: `${pct}%` }} />
      </div>
    </li>
  );
}
