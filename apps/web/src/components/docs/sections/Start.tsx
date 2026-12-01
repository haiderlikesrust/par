'use client';

import Link from 'next/link';
import { HL_APP_URL } from '@/lib/env';
import { fmtCompact, fmtUsdCompact } from '@/lib/format';
import { coverStartText, rescuesText } from '@/lib/shield';
import { B, Callout, DocSection, Ext, Facts, H3, Jump, P, Steps, docLinkClass } from '../parts';
import { coversEveryMarket, noDollarCap, pct, share, trim, type Rules } from '../rules';

const PILLARS: { title: string; body: string }[] = [
  {
    title: 'A terminal',
    body: 'Long or short on Hyperliquid’s order book. Your margin stays in your own Hyperliquid account; Parry never holds it.',
  },
  {
    title: 'The Shield',
    body: 'When a holder’s cross-margin position is about to be liquidated, the pool sends USDC to their account to give it room. That is a rescue.',
  },
  {
    title: 'The refund queue',
    body: 'If a holder is liquidated anyway, the loss is queued and paid back first in, first out as fees arrive.',
  },
];

export function Overview({ r }: { r: Rules }) {
  const { cfg } = r;
  const coins = cfg.coveredCoins;
  const everyMarket = coversEveryMarket(r);
  const uncapped = noDollarCap(r);

  return (
    <DocSection
      id="overview"
      kicker="Start here"
      title="What Parry is"
      lead="Parry is a trading terminal for Hyperliquid perps with a protection pool behind it. Hold $PARRY in the wallet you trade with, and the pool works to keep your positions from being liquidated."
    >
      <ul className="grid gap-px overflow-hidden rounded-lg border border-ink-700 bg-ink-700 md:grid-cols-3">
        {PILLARS.map((p, i) => (
          <li key={p.title} className="bg-ink-850 p-5">
            <div className="num text-xs text-lime">0{i + 1}</div>
            <h3 className="mt-4 text-base font-semibold text-fog-100">{p.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-fog-400">{p.body}</p>
          </li>
        ))}
      </ul>

      <P>
        The pool is paid for by trading in $PARRY itself. The token’s pool on Montra charges a {pct(r.feePct)} fee on
        every buy and sell, and the creator share of that fee is what funds rescues and refunds. Nothing is minted
        and nothing is borrowed.
      </P>
      <P>
        <B>You do not have to trade on this site.</B> Hyperliquid accounts are public, so the Shield sees your
        position whether you opened it here, in Hyperliquid’s own app, or through a bot. Cover follows the wallet,
        not the website.
      </P>

      <H3>At a glance</H3>
      <Facts
        items={[
          {
            label: 'A rescue fires at',
            value: `${pct(cfg.triggerBufferPct)} buffer`,
            note: `That is the distance left to liquidation. Or sooner, when maintenance margin reaches ${share(cfg.triggerRatio)} of account value.`,
            accent: true,
          },
          {
            label: 'Rescues per position',
            value: r.tiers.map((t) => rescuesText(t.rescuesPerPosition)).join(' · '),
            note: r.tiers.map((t) => t.name).join(' · '),
          },
          {
            label: 'Cover starts',
            value: coverStartText(cfg.minHoldHours, cfg.rampDays),
            note: 'No staking, no lock-up, nothing to claim.',
          },
          {
            label: 'Dollar limit per wallet',
            value: uncapped ? 'None' : 'Set per tier',
            note: uncapped ? 'No weekly or monthly limit. The pool is the only budget.' : 'See Tiers for each tier’s limit.',
          },
          {
            label: 'Fee split',
            value: `${trim(cfg.protectionShare * 100)} / ${trim((1 - cfg.protectionShare) * 100)}`,
            note: 'Live protection / refund queue.',
          },
          {
            label: 'Covered markets',
            value: everyMarket ? 'All' : String(coins.length),
            note: everyMarket
              ? 'Every Hyperliquid perp market.'
              : `${coins.slice(0, 4).join(', ')}${coins.length > 4 ? ` and ${coins.length - 4} more` : ''}.`,
          },
        ]}
      />

      <Callout tone="warn" title="Not a guarantee">
        Rescues are best-effort and refunds are paid only as fees arrive. Read{' '}
        <Jump to="risks">Risks and limits</Jump> before you size a trade around either.
      </Callout>
    </DocSection>
  );
}

export function QuickStart({ r }: { r: Rules }) {
  const bronze = r.tiers[0];
  const bronzeAmount = bronze
    ? `${trim(bronze.minSupplyPct, 4)}% of supply${
        bronze.minTokens != null
          ? `, which is ${fmtCompact(bronze.minTokens)} PARRY${bronze.minUsd != null ? ` (about ${fmtUsdCompact(bronze.minUsd)})` : ''} right now`
          : ''
      }`
    : null;

  return (
    <DocSection
      id="quick-start"
      kicker="Start here"
      title="Quick start"
      lead="Two short paths: getting covered, and trading here. You can do the first without ever doing the second."
    >
      <H3>Get covered</H3>
      <Steps
        items={[
          {
            title: 'Buy $PARRY on Montra',
            body: (
              <>
                Use the wallet you trade with. The token lives on Elysium and is paired with HYPE.{' '}
                {r.buyUrl ? (
                  <Ext href={r.buyUrl}>Buy on Montra</Ext>
                ) : (
                  <span className="text-fog-500">The buy link appears here when the token launches.</span>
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
            title: 'Trade with cross margin on a covered market',
            body: (
              <>
                Here or on Hyperliquid, it makes no difference. Isolated positions cannot be rescued:{' '}
                <Jump to="coverage">what is covered</Jump>.
              </>
            ),
          },
          {
            title: 'Check your cover',
            body: (
              <>
                Open{' '}
                <Link href="/shield" className={docLinkClass}>
                  Shield
                </Link>{' '}
                and connect, or paste any address. It shows your tier, the rescues your position has left, and what
                is holding cover back if anything is.
              </>
            ),
          },
        ]}
      />

      <Callout title="The same address on both sides">
        Tiers are read from the address that holds $PARRY on Elysium, and cover applies to the Hyperliquid account
        at that same address. Tokens kept in another wallet, on an exchange or in a sub-account do not count.
      </Callout>

      <H3>Trade on Parry</H3>
      <Steps
        items={[
          {
            title: 'Connect your wallet',
            body: 'Any browser wallet works. Parry never asks it to switch networks.',
          },
          {
            title: 'Fund your Hyperliquid account',
            body: (
              <>
                Deposits and withdrawals happen on <Ext href={HL_APP_URL}>Hyperliquid</Ext>, not here. USDC you
                deposit there shows up in the terminal straight away.
              </>
            ),
          },
          {
            title: 'Press Enable trading',
            body: (
              <>
                One signature approves a trading key that lives in your browser. After that, orders need no wallet
                pop-ups. More in <Jump to="agent">Enable trading</Jump>.
              </>
            ),
          },
          {
            title: 'Place an order',
            body: (
              <>
                Market or limit, at the leverage you choose, in the{' '}
                <Link href="/trade" className={docLinkClass}>
                  terminal
                </Link>
                . Keep the margin mode on Cross to stay shielded.
              </>
            ),
          },
        ]}
      />
    </DocSection>
  );
}
