'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { BRAND } from '@app/shared';
import { QueueIcon, RescueIcon, TradeIcon } from '@/components/ui/icons';
import { Tile, type Tint } from '@/components/ui/tiles';
import { coverStartText, rescuesText } from '@/lib/cover';
import { fmtCompact, fmtUsdCompact } from '@/lib/format';
import { coveredWords, fracPct, roomAt, useDocMarket } from '../market';
import { B, Callout, DocSection, Ext, Facts, H3, Jump, P, Steps, TileBadge, docLinkClass } from '../parts';
import { noDollarCap, pct, share, trim, type Rules } from '../rules';

export function Overview({ r }: { r: Rules }) {
  const { cfg } = r;
  const m = useDocMarket(r);
  const uncapped = noDollarCap(r);
  const markets = coveredWords(m);

  const pillars: { title: string; body: string; tint: Tint; icon: ReactNode }[] = [
    {
      title: 'A terminal',
      tint: 'sky',
      icon: <TradeIcon size={16} />,
      body: `Long or short USDC perpetuals on Orderly’s order book, at up to ${m.maxLeverage}× on ${m.ratesFor}. Your collateral sits in your own Orderly account, opened by your Solana wallet.`,
    },
    {
      title: 'A rescue',
      tint: 'iris',
      icon: <RescueIcon size={16} />,
      body: m.roomRule
        ? `When a holder’s cross-margin account is ${pct(cfg.triggerBufferPct)} from liquidation, the pool deposits USDC into it. The money takes about half a minute to count, and it is only sent where the leverage setting leaves room for it${
            m.hasRefundOnly ? `: up to ${m.rescueCap}× on ${m.ratesFor}` : ''
          }.`
        : `When a holder’s cross-margin account is ${pct(cfg.triggerBufferPct)} from liquidation, or closer at a very high leverage setting, the pool deposits USDC into it. The money takes about half a minute to count, and it can only put back what the leverage setting leaves room for.`,
    },
    {
      title: 'A refund',
      tint: 'peach',
      icon: <QueueIcon size={16} />,
      body: 'If a holder is liquidated anyway, the loss joins a queue. It is paid in USDC to the holder’s Solana wallet, first in, first out, as fees arrive.',
    },
  ];

  return (
    <DocSection
      id="overview"
      title={`What ${BRAND.name} is`}
      lead={`${BRAND.name} is a trading terminal for perpetuals on Orderly, used with a Solana wallet, with a pool behind it that is paid for by fees. Hold ${BRAND.cashtag} in the wallet you trade with: the pool tries to add margin when a position runs close to liquidation, and queues a refund if it is liquidated anyway.`}
    >
      <ul className="grid gap-3 md:grid-cols-3">
        {pillars.map((p) => (
          <Tile as="li" key={p.title} tint={p.tint} pad="none" className="p-5">
            <TileBadge tint={p.tint}>{p.icon}</TileBadge>
            <h3 className="mt-4 text-[15px] font-semibold text-ink-100">{p.title}</h3>
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-300">{p.body}</p>
          </Tile>
        ))}
      </ul>

      <Callout tone="warn" title="Three limits to know first">
        <ul className="space-y-2.5">
          <li>
            {m.hasRefundOnly ? (
              <>
                <B>Very high leverage is refund only.</B> A rescue needs room and about half a minute. Both exist up
                to {m.rescueCap}× on {m.ratesFor}, and lower on large positions. Above that leverage setting a
                position is refund only from the moment it opens. <Jump to="leverage">Leverage and cover</Jump> has
                the table.
              </>
            ) : (
              <>
                <B>At high leverage a rescue restores very little.</B> At {m.maxLeverage}× on {m.ratesFor} a top-up
                can put back at most {fracPct(m.imr - m.mmr)} of room, and it needs about half a minute to count.{' '}
                <Jump to="leverage">Leverage and cover</Jump> has the table.
              </>
            )}
          </li>
          <li>
            <B>Rescues are best-effort. Refunds are paid as fees arrive.</B> Neither is guaranteed. This is not
            insurance.
          </li>
          <li>
            <B>Refunds depend on fee income.</B> A quiet market pays slowly.
          </li>
        </ul>
        <p className="mt-3">
          The rest are in <Jump to="risks">Risks and limits</Jump>.
        </p>
      </Callout>

      <P>
        The pool is paid for by fees. {BRAND.cashtag} trades on pump.fun, which pays a creator fee of {pct(r.feePct)} on
        every buy and sell, in SOL, and {BRAND.name} adds a small fee to trades on this terminal. Both end up as USDC
        in a public Solana wallet. Nothing is minted and nothing is borrowed: the pool only spends what it has
        received. More in <Jump to="pool">Where the money comes from</Jump>.
      </P>
      <P>
        <B>Cover applies to the account you open here.</B> An Orderly account belongs to one front end. The pool
        watches the trading account your wallet opens through {BRAND.name}. The same wallet’s account on another
        Orderly front end is a different account, and it is not covered.
      </P>

      <H3>At a glance</H3>
      <Facts
        items={[
          {
            label: 'A rescue fires at',
            value: `${pct(cfg.triggerBufferPct)} from liquidation`,
            note: `Room left in the cross account, as a share of position size. This point is the lift line.`,
            accent: true,
          },
          {
            label: 'A rescue restores',
            value: `Up to ${pct(cfg.targetBufferPct)}`,
            note: 'Of room before liquidation, and never more than the margin your own positions require.',
          },
          {
            label: 'Rescued up to',
            value: m.hasRefundOnly ? `${m.rescueCap}×` : 'Any leverage',
            note: m.hasRefundOnly
              ? `The leverage setting, on ${m.ratesFor}, and lower on large positions. Above it a position is refund only.`
              : m.roomRule
                ? `A top-up has room at every leverage setting on ${m.ratesFor}.`
                : `At ${m.maxLeverage}× on ${m.ratesFor} it is sent ${fracPct(roomAt(m, cfg, m.maxLeverage).line)} from liquidation and restores ${fracPct(m.imr - m.mmr)} at most.`,
          },
          {
            label: 'A top-up takes',
            value: 'About 26 seconds',
            note: 'Typical, measured on real deposits from Solana to Orderly. Never under 19 seconds, 99% under a minute.',
          },
          {
            label: 'Rescues per position',
            value: r.tiers.map((t) => rescuesText(t.rescuesPerPosition)).join(' · '),
            note: r.tiers.map((t) => t.name).join(' · '),
          },
          {
            label: 'Covered markets',
            value: m.everyMarket ? 'All' : m.coins.length <= 4 ? m.coins.join(' · ') : String(m.coins.length),
            note: m.everyMarket
              ? 'Every market on the terminal, on cross margin.'
              : `On cross margin, with at least ${share(cfg.minCoveredNotionalShare)} of the account’s cross exposure in ${m.coins.length <= 4 ? 'them' : markets}.`,
          },
          {
            label: 'Cover starts',
            value: coverStartText(cfg.minHoldHours, cfg.rampDays),
            note: 'No staking, no lock-up, nothing to claim.',
          },
          {
            label: 'Fee split',
            value: `${trim(cfg.protectionShare * 100)} / ${trim((1 - cfg.protectionShare) * 100)}`,
            note: 'Rescues / refunds, on every arrival in the pool’s wallet.',
          },
          {
            label: 'Limit per wallet',
            value: uncapped ? 'None' : 'Set per tier',
            note: uncapped ? 'No dollar limit today. The rules can add one.' : 'See Tiers for each tier’s limit.',
          },
        ]}
      />
    </DocSection>
  );
}

export function QuickStart({ r }: { r: Rules }) {
  const m = useDocMarket(r);
  const bronze = r.tiers[0];
  const bronzeAmount = bronze
    ? `${trim(bronze.minSupplyPct, 4)}% of supply${
        bronze.minTokens != null
          ? `, which is ${fmtCompact(bronze.minTokens)} ${BRAND.ticker}${bronze.minUsd != null ? ` (about ${fmtUsdCompact(bronze.minUsd)})` : ''} right now`
          : ''
      }`
    : null;

  return (
    <DocSection
      id="quick-start"
      title="Quick start"
      lead="Two short lists: start trading, then get covered. Cover needs both halves: the tokens in your wallet, and a trading account opened here with that same wallet."
    >
      <Steps
        title="Start trading"
        tint="sky"
        icon={<TradeIcon size={15} />}
        items={[
          {
            title: 'Connect a Solana wallet',
            body: (
              <>
                Phantom, Solflare, Backpack or any other Solana wallet your browser has. Pick the one that holds, or
                will hold, your {BRAND.cashtag}. On a phone, open this site inside the wallet app’s own browser.
              </>
            ),
          },
          {
            title: 'Press Enable trading',
            body: (
              <>
                Your wallet asks for two signatures: one opens your Orderly account, one creates a trading key that
                is kept in this browser. No transaction and no fee. More in{' '}
                <Jump to="account">Your trading account</Jump>.
              </>
            ),
          },
          {
            title: 'Deposit USDC',
            body: (
              <>
                Press Deposit in the terminal to move USDC from your wallet into the trading account. It costs a small
                fee in SOL and usually shows within a minute. More in{' '}
                <Jump to="funds">Deposits and withdrawals</Jump>.
              </>
            ),
          },
          {
            title: 'Place an order',
            body: (
              <>
                Market or limit, at the leverage you set, in the{' '}
                <Link href="/trade" className={docLinkClass}>
                  terminal
                </Link>
                . The order form says what the pool would do for that position before you send it.
              </>
            ),
          },
        ]}
      />

      <Steps
        title="Get covered"
        icon={<RescueIcon size={15} />}
        items={[
          {
            title: `Buy ${BRAND.cashtag} with the same wallet`,
            body: (
              <>
                It trades against SOL on pump.fun.{' '}
                {r.buyUrl ? (
                  <Ext href={r.buyUrl}>Buy {BRAND.cashtag}</Ext>
                ) : (
                  <span className="text-ink-500">The buy link appears here when the token launches.</span>
                )}
              </>
            ),
          },
          {
            title: `Hold at least the ${bronze?.name ?? 'lowest'} amount`,
            body: (
              <>
                {bronzeAmount ? `That is ${bronzeAmount}. ` : ''}A bigger bag means more rescues per position: see{' '}
                <Jump to="tiers">Tiers</Jump>.
              </>
            ),
          },
          {
            title: 'Keep the position where a rescue can reach it',
            body: (
              <>
                Cross margin, on {coveredWords(m)}
                {m.hasRefundOnly ? `, at a leverage setting a rescue can reach (${m.rescueCap}× or less on ${m.ratesFor})` : ''}. On isolated margin
                {m.hasRefundOnly ? ', or at a higher setting,' : ''} the position is refund only:{' '}
                <Jump to="leverage">Leverage and cover</Jump>.
              </>
            ),
          },
          {
            title: 'Check your cover',
            body: (
              <>
                Open{' '}
                <Link href="/rescue" className={docLinkClass}>
                  Rescue
                </Link>{' '}
                and connect, or paste any address. It shows the tier, the rescues a position has left, and what is
                holding cover back if anything is.
              </>
            ),
          },
        ]}
      />

      <Callout tone="rule" title="One wallet, one account">
        Tiers are read from the Solana wallet that holds {BRAND.cashtag}. Cover applies to the trading account that
        same wallet opened on {BRAND.name}. Tokens kept in another wallet or on an exchange do not count, and an
        account the wallet opened on another Orderly front end is a different account that the pool does not watch.
      </Callout>
    </DocSection>
  );
}
