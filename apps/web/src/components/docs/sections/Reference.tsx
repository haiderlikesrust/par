'use client';

import Link from 'next/link';
import { BRAND } from '@app/shared';
import { Tile } from '@/components/ui/tiles';
import { KEEPER_URL } from '@/lib/env';
import { WarnIcon } from '../icons';
import { fracPct, roomAt, useDocMarket } from '../market';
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
import { noDollarCap, pct, plural, shareWords, type Rules } from '../rules';

/* --------------------------------- public API ------------------------------ */

const ENDPOINTS: { path: string; returns: string }[] = [
  {
    path: '/v1/health',
    returns: 'Whether the keeper is up, its last heartbeat, when it last read every open position, whether payouts are paused and why, and whether rescues are on hold.',
  },
  {
    path: '/v1/config',
    returns: 'The rules in force: tiers, trigger and target, limits, covered markets, the front end id it watches, the payout wallet and the token address.',
  },
  {
    path: '/v1/pool',
    returns: 'Both pool balances, what was sent today, lifetime totals, fees not yet claimed, 30 days of daily income and payments, and whether payouts are paused and why.',
  },
  {
    path: '/v1/token',
    returns: 'Price, market value, volume, holders, pump.fun’s current creator fee, and each tier’s threshold in tokens and dollars.',
  },
  {
    path: '/v1/wallet/{address}',
    returns: 'One wallet: tier, bag, status and reason, whether it has a trading account here, rescues used on its largest position, the account’s room and what a rescue could restore, its open positions, its latest rescues and queue entries, and totals of what it has been paid and is still owed.',
  },
  {
    path: '/v1/positions',
    returns: 'Open positions on the terminal, largest first, as of the keeper’s last look at each, with what the pool can do for each and totals for longs and shorts.',
  },
  {
    path: '/v1/rescues',
    returns: 'Rescues, newest first, each with its Solana transaction and the time Orderly counted it. Paged.',
  },
  {
    path: '/v1/queue',
    returns: 'The refund queue: entries still waiting in payment order, then settled ones, newest first, with a summary. Paged.',
  },
  {
    path: '/v1/activity',
    returns: 'A mixed feed of rescues, refunds, liquidations, arrivals in the pool, pauses and resumes.',
  },
  {
    path: '/v1/proof',
    returns: 'Totals of fees in, rescues and refunds out and what is still owed, then every payment, newest first, with its Solana transaction, and the latest fee arrivals. Paged.',
  },
  {
    path: '/v1/daily',
    returns: 'One row for each UTC day, newest first: fees in, rescues tried and sent, liquidations queued, refunds paid. Up to 90 days with ?days=.',
  },
  {
    path: '/v1/leaders',
    returns: 'The largest rescues and the wallets rescued and refunded the most, for all time or the last ?days=.',
  },
  {
    path: '/v1/alerts',
    returns: 'Whether alerts on Telegram are set up, and the bot to message.',
  },
];

export function Api({ r }: { r: Rules }) {
  const m = useDocMarket(r);
  // A sample answer built from the rules in force, so it never shows a tier or a figure that does not exist.
  const tier = r.tiers[1] ?? r.tiers[0];
  const room = roomAt(m, r.cfg, Math.min(20, m.maxLeverage));
  // Two thirds of the way from liquidation to the most a top-up could restore: an account with room to spare.
  const bufferPct = Number((room.restorable * 100 * (2 / 3)).toFixed(1));
  const example = JSON.stringify(
    {
      mode: 'live',
      asOf: 1796087153706,
      address: 'the address you asked for',
      status: 'covered',
      reason: 'OK',
      hasAccount: true,
      tier: tier?.id ?? null,
      rescueAllowance: { perPosition: tier?.rescuesPerPosition ?? null, used: 1 },
      suspendedUntil: null,
      account: {
        ratio: Number((m.mmr / (m.mmr + bufferPct / 100)).toFixed(2)),
        bufferPct,
        restorablePct: Number((room.restorable * 100).toFixed(2)),
        reach: room.reach,
        crossPositions: 1,
        isolatedPositions: 0,
        lastChecked: 1796087151200,
      },
      rescues: [],
      queue: [],
    },
    null,
    2,
  );

  return (
    <DocSection
      id="api"
      title="Public API"
      lead="Everything the Rescue, Live and Refunds pages show comes from a read-only HTTP API. Anyone can call it."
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
          'Addresses are Solana addresses. Capital and small letters are different characters, so pass one exactly as it is written.',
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
          <code key="p" className="mono text-[13px] text-iris-ink">
            {e.path}
          </code>,
          e.returns,
        ])}
      />
      <P>
        Lists take <InlineCode>limit</InlineCode>: 50 by default, 100 for positions, 200 at most. Paged lists also
        return <InlineCode>nextCursor</InlineCode>: pass it back as <InlineCode>cursor</InlineCode> for the next page,
        and stop when it is <InlineCode>null</InlineCode>.
      </P>
      <P>
        One request is not a read. A <InlineCode>POST</InlineCode> to <InlineCode>/v1/hint</InlineCode> with an
        address asks the keeper to look at that wallet sooner, which the terminal does after you place an order. It
        moves nothing, works only for wallets the keeper already watches, and is limited to 10 a minute for each
        caller.
      </P>

      <H3>Example</H3>
      <Code label="Request">{`curl ${KEEPER_URL}/v1/wallet/YOUR_SOLANA_ADDRESS`}</Code>
      <Code label="Response, shortened">{example}</Code>
      <Small>
        <InlineCode>reason</InlineCode> is one of the codes in <Jump to="statuses">Status messages</Jump>.{' '}
        <InlineCode>rescueAllowance.perPosition</InlineCode> is <InlineCode>null</InlineCode> when the tier has no
        count. <InlineCode>account.reach</InlineCode> is <InlineCode>rescue</InlineCode>,{' '}
        <InlineCode>refund</InlineCode> or <InlineCode>none</InlineCode>: see{' '}
        <Jump to="coverage">What is covered</Jump>.
      </Small>
    </DocSection>
  );
}

/* ---------------------------------- glossary -------------------------------- */

export function Glossary({ r }: { r: Rules }) {
  const names = r.tiers.map((t) => t.name);
  const tierNames = names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}` : (names[0] ?? 'A tier');

  return (
    <DocSection id="glossary" title="Glossary">
      <Terms
        items={[
          {
            term: 'Account value',
            body: 'What a cross-margin account is worth right now: USDC collateral plus unrealised profit and loss.',
          },
          {
            term: 'Cross margin',
            body: 'One shared pot of collateral behind all your cross positions. The only mode a rescue can reach.',
          },
          {
            term: 'Front end',
            body: `A site that trades on Orderly’s shared order book. ${BRAND.name} is one. An Orderly account belongs to the front end it was opened on.`,
          },
          {
            term: 'Initial margin',
            body: 'What a position must hold at its leverage setting: 1 ÷ the setting, as a share of its size, and more on very large positions. Account value above it is free to withdraw or trade with.',
          },
          {
            term: 'Isolated margin',
            body: 'Collateral set aside for a single position. A top-up to the account does not reach it.',
          },
          {
            term: 'Keeper',
            body: 'The server that reads holders, watches accounts, collects fees and sends rescues and refunds.',
          },
          {
            term: 'Leverage setting',
            body: 'The figure chosen for a market in the terminal, from 1× to the market’s maximum. It sets the initial margin, and so how much room a rescue can restore.',
          },
          {
            term: 'Maintenance margin',
            body: 'The least account value Orderly allows for the open positions. At that level the account is liquidated.',
          },
          { term: 'Margin ratio', body: 'Maintenance margin divided by account value. Liquidation happens at 1.' },
          {
            term: 'Lift line',
            body: 'The point at which a rescue is tried. Marked on the terminal’s health meter, in its positions table and on its chart.',
          },
          { term: 'Notional', body: 'The dollar value of a position: size times price.' },
          {
            term: 'Payout wallet',
            body: 'The public Solana wallet that holds both pools as USDC and sends every rescue and refund.',
          },
          { term: 'Protection pool', body: 'The part of the pool that pays for rescues.' },
          { term: 'Refund pool', body: 'The part of the pool that pays the refund queue.' },
          {
            term: 'Refund only',
            body: 'A position the pool does not rescue but refunds if it is liquidated: isolated margin, or a leverage setting that leaves a top-up no room.',
          },
          {
            term: 'Rescue',
            body: `A USDC top-up deposited into a trading account that has reached the lift line.`,
          },
          {
            term: 'Room',
            body: 'How far the price can move against an account before liquidation, as a share of its position size. The API calls it the buffer.',
          },
          { term: 'Tier', body: `${tierNames}, set by the share of ${BRAND.cashtag} supply a wallet holds.` },
          {
            term: 'Trading key',
            body: 'A key made in your browser that signs orders for your Orderly account. It cannot withdraw.',
          },
        ]}
      />
    </DocSection>
  );
}

/* ------------------------------- risks and limits --------------------------- */

export function Risks({ r }: { r: Rules }) {
  const { cfg } = r;
  const m = useDocMarket(r);
  const top = roomAt(m, cfg, m.maxLeverage);
  const uncapped = noDollarCap(r);

  const risks: { title: string; body: string }[] = [
    m.hasRefundOnly
      ? {
          title: 'Very high leverage is refund only',
          body: `A rescue needs room and about half a minute. Both exist up to a leverage setting of ${m.rescueCap}× on ${m.ratesFor}, and lower on large positions. Above that a position is refund only from the moment it opens.`,
        }
      : {
          title: 'At high leverage a rescue restores very little',
          body: `A rescue needs room and about half a minute. At ${m.maxLeverage}× on ${m.ratesFor} a top-up can restore ${fracPct(top.restorable)} of room at most, and a normal move takes that back.`,
        },
    {
      title: 'Rescues are best-effort. Refunds are paid as fees arrive.',
      body: 'Neither is guaranteed. This is not insurance. A fast move, a slow cross-chain message, a paused keeper or an empty pool can each mean the liquidation comes first.',
    },
    {
      title: 'Refunds depend on fee income',
      body: 'The queue is paid only from fees. A quiet market pays slowly, and no trading pays nothing. An entry can sit behind a larger one for a long time. There is no promised amount and no promised date.',
    },
    {
      title: 'Orderly is a small exchange',
      body: 'Its order books are thinner than on the largest venues, and large orders move the price. Everything here depends on Orderly, and on the cross-chain messaging between Solana and Orderly, working. On Orderly’s test network one deposit took over an hour: messages are delivered in order, so a stuck one holds back those behind it.',
    },
    {
      title: 'The keeper is a server run by the team',
      body: 'It pays from a hot wallet whose key is on that server. When it is down or paused, nothing is sent, and a position that is opened and liquidated while it is down is not refunded: the keeper never saw it. The team can tune the rules and can pause payouts. Payments are public, but the rules are not enforced by a program on Solana.',
    },
    {
      title: 'Not every move can be seen',
      body: 'The keeper sees a withdrawal when USDC leaves Orderly’s vault for a wallet on Solana. Money moved inside Orderly, from one account to another, cannot be seen from outside, so the rules about taking a top-up out cannot catch every way of doing it.',
    },
    uncapped
      ? {
          title: 'No limit per wallet today',
          body: 'The rule set has no dollar limit on what one wallet can receive, so a few large wallets can use much of the pool. The rules can add a limit. The payout wallet’s own caps on a single payment and on one wallet’s day still apply.',
        }
      : {
          title: 'Each wallet has a dollar limit',
          body: 'Rescues and refunds to one wallet stop at its tier’s limit for the window, however large the loss.',
        },
    {
      title: `${BRAND.cashtag} can fall to almost nothing`,
      body: 'Its price is set by trading alone. Buying it to qualify for cover is itself a risk, and can cost more than the cover is ever worth. Holding it is not a claim on the pool.',
    },
    {
      title: 'A rescue does not fix the trade',
      body: `A top-up buys room. If the price keeps moving against you, you are back on the lift line, and once your rescues are used or the pool cannot help, you are liquidated and the top-ups go with the position.`,
    },
    {
      title: 'The pool can say no',
      body: `It holds only what fees have brought in, less what it has paid out. One rescue may take at most ${pct(cfg.maxRescuePoolPct)} of the protection pool, so a position too large for it is not rescued until the pool has grown.`,
    },
    {
      title: 'High leverage can take the whole margin',
      body: `At ${m.maxLeverage}× on ${m.ratesFor}, a position opened with only its required margin is liquidated by a move of about ${fracPct(top.restorable)} against it. You can lose all the margin behind a position. Nothing on this site is financial advice.`,
    },
  ];

  return (
    <DocSection
      id="risks"
      title="Risks and limits"
      lead="A pool like this is only worth relying on if its limits are stated up front. These are the ones known today."
    >
      <Tile as="ul" pad="none" className="divide-y divide-paper-700/60 px-1.5">
        {risks.map((risk) => (
          <li key={risk.title} className="flex gap-3.5 px-3.5 py-4">
            <span
              aria-hidden="true"
              className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-butter text-butter-ink"
            >
              <WarnIcon size={14} />
            </span>
            <div className="min-w-0">
              <h3 className="text-[15px] font-semibold text-ink-100">{risk.title}</h3>
              <p className="mt-1 text-[14px] leading-relaxed text-ink-400">{risk.body}</p>
            </div>
          </li>
        ))}
      </Tile>
    </DocSection>
  );
}

/* ------------------------------------ FAQ ----------------------------------- */

export function FaqSection({ r }: { r: Rules }) {
  const { cfg } = r;
  const m = useDocMarket(r);
  const lowest = r.tiers[0]?.name ?? 'the lowest tier';
  const uncapped = noDollarCap(r);
  const immediate = cfg.minHoldHours <= 0;
  const top = roomAt(m, cfg, m.maxLeverage);
  const seasoned =
    cfg.seasoningMinutes > 0
      ? `A position still has to go ${plural(cfg.seasoningMinutes, 'minute')} without growing before it can be rescued.`
      : 'A position can be rescued within seconds of being opened.';

  return (
    <DocSection id="faq" title="FAQ">
      <Faq
        items={[
          {
            q: `Do I have to trade on ${BRAND.name} to be covered?`,
            a: `Yes. Cover applies to the trading account your wallet opens through ${BRAND.name}. The same wallet’s account on another Orderly front end is a different account, and the pool neither rescues nor refunds it.`,
          },
          {
            q: 'Am I covered at the highest leverage?',
            a: m.hasRefundOnly
              ? `For a refund, yes. For a rescue, no. A rescue is sent up to a leverage setting of ${m.rescueCap}× on ${m.ratesFor}, and lower on large positions. At ${m.maxLeverage}× a top-up could restore ${fracPct(top.restorable)} of room at most, so none is sent and a liquidation goes to the refund queue.`
              : `Yes. At ${m.maxLeverage}× on ${m.ratesFor} a rescue is sent ${fracPct(top.line)} from liquidation and can restore ${fracPct(top.restorable)} of room at most, so a fast move often gets there first. A liquidation still goes to the refund queue.`,
          },
          {
            q: 'Do I need to stake, lock or register anything?',
            a: 'No. Hold the tokens in the wallet you trade with. The keeper reads balances from Solana.',
          },
          {
            q: 'Which wallet has to hold the token?',
            a: 'The Solana wallet that opened your trading account here. Tokens in another wallet, on an exchange or in a liquidity pool do not count.',
          },
          {
            q: 'What do I need in my wallet to start?',
            a: `USDC to deposit, some SOL for the deposit fee, and ${BRAND.cashtag} if you want cover.`,
          },
          {
            q: 'How soon after buying am I covered?',
            a: immediate
              ? `Once the keeper has seen the tokens in your wallet. It reads balances about once a minute. ${seasoned}`
              : `${plural(cfg.minHoldHours, 'hour')} after you reach a tier. ${seasoned}`,
          },
          {
            q: 'Is there a weekly or monthly limit?',
            a: uncapped
              ? 'No. The rule set has no dollar limit per wallet. What bounds a wallet is its tier’s rescues per position and the pool’s limits. The rules can add a limit.'
              : 'Yes. Each tier has a dollar limit per window, shown in the Tiers table.',
          },
          {
            q: 'Is a rescue a loan? Do I pay it back?',
            a: `No. It is added to your trading account and nothing is repaid. If the position is liquidated anyway, top-ups from the ${plural(cfg.budgetWindowDays, 'day')} before are taken off the refund.`,
          },
          {
            q: 'Can I withdraw the top-up?',
            a: `A top-up is sized to stay inside the margin your positions require, so by itself it frees nothing to withdraw. Withdrawing collateral, or raising the leverage setting of a position it topped up, within ${plural(cfg.postRescueWatchHours, 'hour')} of a rescue suspends your cover for ${plural(cfg.suspensionDays, 'day')}.`,
          },
          {
            q: 'Why was my position not rescued?',
            a: (
              <>
                Open{' '}
                <Link href="/rescue" className={docLinkClass}>
                  Rescue
                </Link>{' '}
                with your address. It gives the reason in plain words, and{' '}
                <Jump to="statuses">Status messages</Jump> lists every one.
              </>
            ),
          },
          {
            q: 'What happens when a position has used all its rescues?',
            a: 'The keeper stops topping it up. If it is liquidated, the loss joins the refund queue. Once the keeper has seen a position closed, opening it again starts a new count.',
          },
          {
            q: 'I have several positions open. Which one is rescued?',
            a: 'All the cross ones at once. Cross margin is shared, so one top-up lifts the whole account. The rescue is counted against your largest position.',
          },
          {
            q: 'Are isolated positions covered?',
            a: `They cannot be rescued: a top-up goes to the account and does not reach isolated margin.${cfg.refundIsolated ? ' If one is liquidated while you hold a tier, the loss joins the refund queue.' : ''}`,
          },
          {
            q: `What if I sell my ${BRAND.cashtag}?`,
            a: `Cover stops when your balance drops below ${lowest}. Queue entries are skipped while you are below it. They keep their turn, and expire after ${plural(cfg.pausedExpiryDays, 'day')}.`,
          },
          {
            q: 'Where does a refund arrive?',
            a: 'As USDC in your Solana wallet, the one whose account was liquidated. It is not put into the trading account.',
          },
          {
            q: 'How long does a refund take?',
            a: 'It depends on fee income and on what is ahead of you. The Refunds page shows your place, what is still owed and how fast fees have reached the refund pool over the last week. There is no promised date.',
          },
          {
            q: 'How big a position can the pool rescue?',
            a: (
              <>
                One rescue can take at most {pct(cfg.maxRescuePoolPct)} of the protection pool
                {cfg.minRescueSharePct > 0 &&
                  `, and it is only sent if that covers at least ${shareWords(cfg.minRescueSharePct)} of what the position needs`}
                . So it depends on the pool that day, and large positions are not rescued until the pool has grown.
                The <Jump to="calculator">calculator</Jump> shows the limit for a market and a size.
              </>
            ),
          },
          {
            q: `Does ${BRAND.name} ever hold my funds or my keys?`,
            a: 'No. Your collateral is in your own Orderly account, and only your wallet can withdraw it. The trading key is made and kept in your browser, and it cannot withdraw.',
          },
        ]}
      />
    </DocSection>
  );
}
