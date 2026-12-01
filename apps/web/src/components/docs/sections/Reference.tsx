'use client';

import Link from 'next/link';
import { KEEPER_URL } from '@/lib/env';
import {
  Bullets,
  Code,
  DocSection,
  DocTable,
  Faq,
  H3,
  InlineCode,
  Jump,
  P,
  Small,
  Terms,
  docLinkClass,
} from '../parts';
import { accountTypes, noDollarCap, pct, plural, shareWords, type Rules } from '../rules';

/* --------------------------------- public API ------------------------------ */

const ENDPOINTS: { path: string; returns: string }[] = [
  { path: '/v1/health', returns: 'Whether the keeper is up, its last heartbeat and whether it is paused.' },
  {
    path: '/v1/config',
    returns: 'The rules in force: tiers, trigger and target, pacing, covered markets, the payout wallet and the token address.',
  },
  {
    path: '/v1/pool',
    returns: 'Both pool balances, today’s spending, lifetime totals, unclaimed fees, and 30 days of daily income and spending.',
  },
  { path: '/v1/token', returns: 'Price, market cap, volume, holders, and each tier’s threshold in tokens and dollars.' },
  {
    path: '/v1/wallet/{address}',
    returns: 'One wallet: tier, bag, status and reason, rescues used on its largest position, account health, its rescues and its queue entries.',
  },
  {
    path: '/v1/positions',
    returns: 'Open positions of the wallets the keeper watches, largest first, as of its last look at each, with totals for longs and shorts.',
  },
  { path: '/v1/rescues', returns: 'Rescues, newest first. Paged.' },
  { path: '/v1/queue', returns: 'The refund queue in payment order, with a summary. Paged.' },
  { path: '/v1/activity', returns: 'A mixed feed of rescues, refunds, liquidations, deposits and pauses.' },
];

const WALLET_EXAMPLE = `{
  "mode": "live",
  "asOf": 1796087153706,
  "address": "0x…",
  "status": "shielded",
  "reason": "OK",
  "tier": "silver",
  "bag": { "tokens": 3100000, "sharePct": 0.31, "usd": 4120.5 },
  "rescueAllowance": { "perPosition": 5, "used": 1 },
  "account": {
    "ratio": 0.41,
    "bufferPct": 2.9,
    "crossPositions": 1,
    "isolatedPositions": 0,
    "lastChecked": 1796087151200
  },
  "rescues": [],
  "queue": []
}`;

export function Api() {
  return (
    <DocSection
      id="api"
      kicker="Reference"
      title="Public API"
      lead="Everything the Shield and Queue pages show comes from a read-only HTTP API. Anyone can call it."
    >
      <Code label="Base URL">{KEEPER_URL}</Code>
      <Bullets
        items={[
          'Read-only. No request can move funds or change a rule.',
          <>
            Every answer carries <InlineCode>mode</InlineCode> (<InlineCode>demo</InlineCode>,{' '}
            <InlineCode>dry-run</InlineCode> or <InlineCode>live</InlineCode>) and <InlineCode>asOf</InlineCode>, the
            time it was computed in milliseconds. Check <InlineCode>mode</InlineCode> before treating a figure as
            real money.
          </>,
          'Answers are cached for two to five seconds.',
          'Browser requests are accepted only from this site. Requests from servers and scripts work from anywhere.',
          <>
            Errors are JSON, shaped <InlineCode>{'{ "error": { "code", "message" } }'}</InlineCode>.
          </>,
        ]}
      />

      <H3>Endpoints</H3>
      <DocTable
        caption="API endpoints"
        head={['GET', 'Returns']}
        rows={ENDPOINTS.map((e) => [
          <code key="p" className="num text-[13px] text-lime">
            {e.path}
          </code>,
          e.returns,
        ])}
      />
      <P>
        Lists take <InlineCode>limit</InlineCode> (50 by default, 200 at most). Paged lists also return{' '}
        <InlineCode>nextCursor</InlineCode>: pass it back as <InlineCode>cursor</InlineCode> for the next page, and
        stop when it is <InlineCode>null</InlineCode>.
      </P>

      <H3>Example</H3>
      <Code label="Request">{`curl ${KEEPER_URL}/v1/wallet/0xYourAddress`}</Code>
      <Code label="Response, shortened">{WALLET_EXAMPLE}</Code>
      <Small>
        <InlineCode>reason</InlineCode> is one of the codes in <Jump to="statuses">Status messages</Jump>.{' '}
        <InlineCode>rescueAllowance.perPosition</InlineCode> is <InlineCode>null</InlineCode> when the tier has no
        count.
      </Small>
    </DocSection>
  );
}

/* ---------------------------------- glossary -------------------------------- */

export function Glossary() {
  return (
    <DocSection id="glossary" kicker="Reference" title="Glossary">
      <Terms
        items={[
          {
            term: 'Account value',
            body: 'What your cross-margin account is worth right now: collateral plus unrealised profit and loss.',
          },
          {
            term: 'API wallet',
            body: 'A key approved to trade for a Hyperliquid account. It cannot withdraw. Also called an agent.',
          },
          {
            term: 'Cross margin',
            body: 'One shared pot of collateral backing all your cross positions. The only mode a rescue can reach.',
          },
          {
            term: 'Isolated margin',
            body: 'Collateral walled off for a single position. Only its owner can add to it.',
          },
          {
            term: 'Keeper',
            body: 'The service that indexes holders, watches accounts and sends rescues and refunds.',
          },
          {
            term: 'Maintenance margin',
            body: 'The least account value Hyperliquid requires for your open positions: half the initial margin at each market’s maximum leverage.',
          },
          { term: 'Margin ratio', body: 'Maintenance margin divided by account value. Liquidation happens at 1.' },
          { term: 'Notional', body: 'The dollar value of a position: size times price.' },
          { term: 'Parry line', body: 'The point at which a rescue fires. Marked on the terminal’s health meter.' },
          {
            term: 'Payout wallet',
            body: 'The public Hyperliquid wallet that holds both pools and sends every transfer.',
          },
          {
            term: 'Price buffer',
            body: 'How far price can move against an account before liquidation, as a share of its position size.',
          },
          { term: 'Protection pool', body: 'The part of the pool that pays for rescues.' },
          { term: 'Refund pool', body: 'The part of the pool that pays the refund queue.' },
          { term: 'Rescue', body: 'A USDC top-up sent to an account that has reached the Parry line.' },
          { term: 'Tier', body: 'Bronze, Silver or Gold, set by the share of $PARRY supply a wallet holds.' },
          {
            term: 'Unified account',
            body: 'A Hyperliquid account mode in which spot balances count as collateral for perps.',
          },
        ]}
      />
    </DocSection>
  );
}

/* ------------------------------- risks and limits --------------------------- */

const RISKS: { title: string; body: string }[] = [
  {
    title: 'Rescues are best-effort',
    body: 'Nothing guarantees that a rescue is sent, or that it arrives in time. A fast move, a paused keeper, an empty pool or a rate limit on a busy day can each mean the liquidation engine gets there first.',
  },
  {
    title: 'A rescue does not fix the trade',
    body: 'A top-up buys room. If price keeps moving against you, you will be back on the Parry line, and once your rescues are used or the pool cannot help, you are liquidated and the top-ups go with the position.',
  },
  {
    title: 'Refunds have no date and no promised amount',
    body: 'The queue is paid only from fee income. Thin trading in $PARRY means slow refunds, and no trading means none. An entry can sit behind a larger one for a long time.',
  },
  {
    title: 'The pool can say no',
    body: 'It holds only what fees have brought in, less what it has paid out. One rescue may take only a small share of it, so a position too large for it is not rescued at all until the pool has grown. On a bad day it can run low and turn positions away.',
  },
  {
    title: 'The rules are run by the team, not by a contract',
    body: 'The keeper is software the Parry team operates, and the pool is a wallet the team controls. The numbers can be tuned and the Shield can be paused. Payments are public; the promise to make them is not enforced on-chain.',
  },
  {
    title: 'It depends on other systems',
    body: 'Hyperliquid, Montra, Elysium and Relay, the bridge that carries fees between them, all have to work. Fees reach the pool a little behind trading, and what they are worth in USDC depends on HYPE’s price at that moment.',
  },
  {
    title: '$PARRY is a volatile token',
    body: 'Its price can fall sharply, including to almost nothing. Buying it to qualify for cover is itself a risk, and may cost you more than the cover is worth.',
  },
  {
    title: 'It is not insurance',
    body: 'Parry is not an insurer and holding $PARRY is not a policy. Nothing on this site is financial advice. Perpetuals are high risk and you can lose your entire margin.',
  },
];

export function Risks() {
  return (
    <DocSection
      id="risks"
      kicker="Before you rely on it"
      title="Risks and limits"
      lead="A protection pool is only worth trusting if its limits are stated up front. These are all of them."
    >
      <ol className="grid gap-x-10 gap-y-8 md:grid-cols-2">
        {RISKS.map((risk, i) => (
          <li key={risk.title} className="border-t border-ink-600 pt-5">
            <div className="num text-xs text-warn">{String(i + 1).padStart(2, '0')}</div>
            <h3 className="mt-3 text-[15px] font-semibold text-fog-100">{risk.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-fog-400">{risk.body}</p>
          </li>
        ))}
      </ol>
    </DocSection>
  );
}

/* ------------------------------------ FAQ ----------------------------------- */

export function FaqSection({ r }: { r: Rules }) {
  const { cfg } = r;
  const lowest = r.tiers[0]?.name ?? 'the lowest tier';
  const uncapped = noDollarCap(r);
  const immediate = cfg.minHoldHours <= 0;

  return (
    <DocSection id="faq" kicker="Before you rely on it" title="FAQ">
      <Faq
        items={[
          {
            q: 'Do I have to trade on Parry to be covered?',
            a: 'No. Cover follows your wallet, not the site. Open the position anywhere on Hyperliquid and it is watched the same way.',
          },
          {
            q: 'Do I need to stake, lock or register anything?',
            a: 'No. Hold the tokens in the wallet you trade with. The keeper reads balances from the chain.',
          },
          {
            q: 'Which wallet has to hold the token?',
            a: 'The same address you trade with on Hyperliquid. Tokens in a different wallet, on an exchange or in a sub-account do not count.',
          },
          {
            q: 'How soon after buying am I covered?',
            a: immediate
              ? `As soon as the purchase confirms and the keeper has indexed it, usually within a couple of minutes. A position still has to be about ${plural(cfg.seasoningMinutes, 'minute')} old before it can be rescued.`
              : `${plural(cfg.minHoldHours, 'hour')} after you reach a tier. A position also has to be about ${plural(cfg.seasoningMinutes, 'minute')} old before it can be rescued.`,
          },
          {
            q: 'Is there a weekly or monthly limit?',
            a: uncapped
              ? 'No. There is no dollar limit per wallet. What bounds a wallet is its tier’s rescues per position and the pool’s pacing.'
              : 'Yes. Each tier has a dollar limit per window, shown in the Tiers table.',
          },
          {
            q: 'Is a rescue a loan? Do I pay it back?',
            a: 'No. It is sent to your account and it is yours. Nothing is repaid and nothing is deducted later.',
          },
          {
            q: 'Can I withdraw the top-up?',
            a: `It is sized to sit inside your required margin, not above it. Withdrawing collateral within ${plural(cfg.postRescueWatchHours, 'hour')} of a rescue suspends your cover for ${plural(cfg.suspensionDays, 'day')}.`,
          },
          {
            q: 'Why was my position not rescued?',
            a: (
              <>
                Open{' '}
                <Link href="/shield" className={docLinkClass}>
                  Shield
                </Link>{' '}
                with your address. It gives the reason in plain words, and{' '}
                <Jump to="statuses">Status messages</Jump> lists every one.
              </>
            ),
          },
          {
            q: 'What happens when a position has used all its rescues?',
            a: 'The keeper stops topping it up. If it is liquidated, the loss joins the refund queue. A new position gets a new count.',
          },
          {
            q: 'I have several positions open. Which one is rescued?',
            a: 'All of them at once. Cross margin is shared, so one top-up lifts the whole account. The rescue is counted against your largest position.',
          },
          {
            q: 'Are isolated positions covered?',
            a: `They cannot be rescued, because Hyperliquid lets only the owner add margin to one.${cfg.refundIsolated ? ' If one is liquidated while you hold a tier, it can still join the refund queue.' : ''}`,
          },
          {
            q: 'Does it work with Hyperliquid unified accounts?',
            a: `Accounts in ${accountTypes(r)} mode are covered. Portfolio-margin accounts are not.`,
          },
          {
            q: 'What if I sell my $PARRY?',
            a: `Cover stops when your balance drops below ${lowest}. Queue entries are skipped while you are below it; they keep their turn, and expire after ${plural(cfg.pausedExpiryDays, 'day')}.`,
          },
          {
            q: 'How long does a refund take?',
            a: 'It depends on fee income and on what is ahead of you. The Queue page shows your place, what is owed in front of you and the refund pool’s income over the last week. There is no promised date.',
          },
          {
            q: 'How big a position can the pool rescue?',
            a: (
              <>
                One rescue can take at most {pct(cfg.maxRescuePoolPct)} of the protection pool
                {cfg.minRescueSharePct > 0 &&
                  `, and it is only sent if that covers at least ${shareWords(cfg.minRescueSharePct)} of what the position needs`}
                . So it depends on the pool that day, and very large positions are not rescued until the pool has
                grown. The <Jump to="calculator">calculator</Jump> shows the limit for any market.
              </>
            ),
          },
          {
            q: 'Does Parry ever hold my funds or my keys?',
            a: 'No. Your margin stays in your Hyperliquid account. The trading key is made and kept in your browser, and it cannot withdraw.',
          },
        ]}
      />
    </DocSection>
  );
}
