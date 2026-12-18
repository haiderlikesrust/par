'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { BRAND, rescueLeverageCap, type ReasonCode } from '@app/shared';
import { QueueIcon } from '@/components/ui/icons';
import { Pill, TierPill } from '@/components/ui/primitives';
import { TINT_INK, Tile, type Tint } from '@/components/ui/tiles';
import { REACH_LABEL, REACH_TONE, REASON_TEXT, noDailyCap } from '@/lib/cover';
import { cx, fmtCompact, fmtUsd, fmtUsdCompact } from '@/lib/format';
import { usePublicRules } from '@/lib/venue/public';
import { RescueCalculator } from '../RescueCalculator';
import { CheckIcon, CrossIcon } from '../icons';
import { coveredWords, fracPct, listCoins, opensInsideFrom, ratesRiseFrom, roomAt, useDocMarket } from '../market';
import {
  B,
  Bullets,
  Callout,
  DocSection,
  DocTable,
  Facts,
  Formula,
  H3,
  InlineCode,
  Jump,
  N,
  P,
  Small,
  Terms,
  TileBadge,
  docLinkClass,
} from '../parts';
import { noDollarCap, pct, plural, share, shareWords, trim, type Rules } from '../rules';

/** "$2M", "$900K": a size in round words, for prose. */
const sizeWords = (usd: number): string =>
  usd >= 1e6 ? `$${trim(usd / 1e6, 1)}M` : usd >= 1e3 ? `$${Math.round(usd / 1e3)}K` : `$${Math.round(usd)}`;

/** The top of one of the three groups a position can fall in. */
function ReachHead({ tint, icon, title, sub }: { tint: Tint; icon: ReactNode; title: string; sub: string }) {
  return (
    <div className="flex items-center gap-3">
      <TileBadge tint={tint}>{icon}</TileBadge>
      <div className="min-w-0">
        <h3 className={cx('text-[14.5px] font-semibold', tint === 'sand' ? 'text-ink-100' : TINT_INK[tint])}>{title}</h3>
        <p className="text-[12.5px] text-ink-400">{sub}</p>
      </div>
    </div>
  );
}

/* ---------------------------- how a rescue works --------------------------- */

export function Rescues({ r }: { r: Rules }) {
  const { cfg } = r;
  const m = useDocMarket(r);
  // The ratio test, written as room: how far from liquidation it fires on its own.
  const ratioAsRoom = m.mmr * (1 / cfg.triggerRatio - 1);
  const bufferFirst = cfg.triggerBufferPct / 100 >= ratioAsRoom;
  const mid = roomAt(m, cfg, Math.min(20, m.maxLeverage));
  const top = roomAt(m, cfg, m.maxLeverage);

  return (
    <DocSection
      id="rescues"
      title="How a rescue works"
      lead="A rescue is a deposit of USDC from the pool’s Solana wallet into your trading account on Orderly, sent when the account runs close to liquidation. It needs about half a minute to count, so it is sent early, and only where it can do enough."
    >
      <H3>What the keeper watches</H3>
      <P>
        The keeper is the server that runs the pool. Every few seconds it reads every open position on {BRAND.name}{' '}
        from Orderly’s public data, and it reads an account on its own once that account is near the line. For each
        holder’s cross-margin account it works out four numbers:
      </P>
      <Terms
        items={[
          { term: 'Account value', body: 'Your USDC collateral plus unrealised profit and loss.' },
          {
            term: 'Maintenance margin',
            body: `The least the account may hold for its open positions: ${fracPct(m.mmr)} of a position on ${m.ratesFor}. When account value falls to it, Orderly liquidates.`,
          },
          {
            term: 'Initial margin',
            body: `What the positions must hold at your leverage setting: ${fracPct(mid.margin)} of a position at ${mid.leverage}×${
              top.leverage > mid.leverage ? `, ${fracPct(top.margin)} at ${top.leverage}×` : ''
            }. Account value above it is free to withdraw or to trade with.`,
          },
          { term: 'Position size', body: 'The dollar value of the open cross positions, also called notional.' },
        ]}
      />
      <P>Three measures come from those:</P>
      <Formula
        rows={[
          { name: 'room', equals: '(account value − maintenance margin) ÷ position size' },
          { name: 'can restore', equals: '(initial margin − maintenance margin) ÷ position size' },
          { name: 'margin ratio', equals: 'maintenance margin ÷ account value' },
        ]}
      />
      <P>
        <B>Room</B> is how far the market can still move against you before liquidation, as a share of the position.
        The terminal shows it as “Room before liquidation”. <B>Can restore</B> is the most room a top-up is allowed
        to put back, and it is set by your leverage: see <Jump to="leverage">Leverage and cover</Jump>. The margin
        ratio climbs toward 1, and liquidation happens when it gets there.
      </P>

      <H3>When it fires</H3>
      <P>A rescue is tried as soon as either of these is true:</P>
      <Bullets
        items={[
          <>
            room is <N>{pct(cfg.triggerBufferPct)}</N> or less
          </>,
          <>
            the margin ratio is <N>{trim(cfg.triggerRatio)}</N> or more
          </>,
        ]}
      />
      <P>
        That point is the <B>lift line</B>. The terminal marks it on the health meter, as a price in the
        positions table and as a dashed line on the chart.{' '}
        {bufferFirst
          ? `On ${m.ratesFor} the first test is the one that fires: a ratio of ${trim(cfg.triggerRatio)} is only ${fracPct(ratioAsRoom)} from liquidation there. The second matters on a market with a much higher maintenance rate.`
          : `On ${m.ratesFor} the second test fires first, ${fracPct(ratioAsRoom)} from liquidation.`}
      </P>
      {!m.roomRule && top.line < cfg.triggerBufferPct / 100 && (
        <P>
          At a very high leverage setting the line moves in. Where a top-up could restore less than{' '}
          <N>{pct(cfg.triggerBufferPct * 2)}</N> of room, the rescue waits until half of that room is left, so that the
          top-up puts back at least as much again. At {m.maxLeverage}× on {m.ratesFor} that is{' '}
          <N>{fracPct(top.line)}</N> from liquidation.
        </P>
      )}
      <P>
        The line sits well clear of liquidation because a top-up needs about half a minute to count, and the price
        keeps moving while it is on its way. The team can tune the figure. This page shows the one in force.
      </P>

      <H3>How it gets there</H3>
      <P>
        A top-up takes the same road as your own deposits. USDC leaves the pool’s wallet in a Solana transaction
        that names your trading account, a cross-chain message carries it to Orderly, and Orderly credits the
        account. It counts as margin once it is credited, not before.
      </P>
      <Facts
        cols={3}
        items={[
          { label: 'Typical', value: 'About 26 seconds', note: 'Half of the deposits measured arrived sooner.' },
          { label: 'Fastest', value: '19 seconds', note: 'None arrived sooner than that.' },
          { label: 'Slow tail', value: 'Under a minute', note: '99% of them. The slowest took 136 seconds.' },
        ]}
      />
      <Small>
        Measured on 861 deposits from Solana to Orderly over two weeks. They were ordinary deposits on the same
        road, not rescues sent by the pool.
      </Small>
      <P>
        One top-up at a time goes to an account. While one is on its way the keeper does not send another, and it
        sizes the next only on a reading of the account taken after the last one arrived.
      </P>

      <H3>How much is sent</H3>
      <P>Enough to restore real room. A top-up aims for whichever of these asks for more:</P>
      <Bullets
        items={[
          <>
            room of <N>{pct(cfg.targetBufferPct)}</N>
          </>,
          <>
            a margin ratio of <N>{trim(cfg.targetRatio)}</N>
          </>,
        ]}
      />
      <P>
        There is one ceiling: a top-up never lifts the account above the{' '}
        <B>initial margin its own positions require</B>. Anything above that could be withdrawn or used to open more
        size, and the pool pays to keep a position open, not to fund a new one.
      </P>
      <P>
        So the most a rescue can restore is the gap between the margin your leverage setting requires and the margin
        at which you are liquidated. At {mid.leverage}× on {m.ratesFor} that gap is {fracPct(mid.margin)} −{' '}
        {fracPct(m.mmr)} = <N>{fracPct(mid.restorable)}</N>
        {mid.reach === 'rescue' ? `, and a rescue restores ${fracPct(mid.restored)}` : ''}.
        {top.leverage > mid.leverage && (
          <>
            {' '}
            At {top.leverage}× it is {fracPct(top.margin)} − {fracPct(m.mmr)} = <N>{fracPct(top.restorable)}</N>
            {top.reach === 'refund' ? ', too little to be worth sending, so nothing is sent' : ''}.
          </>
        )}
      </P>
      <P>
        Top-ups below {fmtUsd(cfg.minTopUpUsd, { decimals: 0 })} are not sent. The pool’s own limits can trim a
        rescue or stop it: see <Jump to="limits">Pool limits</Jump>. The <Jump to="calculator">calculator</Jump>{' '}
        works a position through all of it.
      </P>

      <H3>Where it lands</H3>
      <P>
        The USDC is added to your trading account’s collateral on Orderly. That raises the account’s value and moves
        the liquidation price away. <B>It is not a loan</B>: nothing is owed back.
      </P>
      <Bullets
        items={[
          <>
            If the account is liquidated anyway, the top-ups it received in the {plural(cfg.budgetWindowDays, 'day')}{' '}
            before are taken off the refund, so the pool does not pay for the same loss twice.
          </>,
          'A top-up cannot be recalled. If the liquidation comes while it is on its way, the top-up still lands and stays in your account, and it is taken off the refund in the same way.',
          <>
            Taking the money out afterwards, by withdrawing or by raising the leverage setting, costs the wallet its
            cover for {plural(cfg.suspensionDays, 'day')}: see{' '}
            <Jump to="withdrawals">Withdrawals and leverage</Jump>.
          </>,
        ]}
      />

      <Callout tone="warn" title="A fast move can beat a rescue">
        The line is {pct(cfg.triggerBufferPct)} from liquidation
        {!m.roomRule && top.line < cfg.triggerBufferPct / 100 ? ` (${fracPct(top.line)} at ${m.maxLeverage}×)` : ''} and a
        top-up needs about half a minute. A fast move can cover that distance first. Then the account is liquidated, and the loss goes to the{' '}
        <Jump to="queue">refund queue</Jump> instead. Rescues are best-effort.
      </Callout>
    </DocSection>
  );
}

/* ----------------------------- leverage and cover -------------------------- */

export function Leverage({ r }: { r: Rules }) {
  const { cfg } = r;
  const m = useDocMarket(r);
  const { rulesOf } = usePublicRules();
  const top = roomAt(m, cfg, m.maxLeverage);
  const rows = [...new Set([5, 10, 20, m.fullCap, m.rescueCap, 50, m.maxLeverage])]
    .filter((v) => v >= 1 && v <= m.maxLeverage)
    .sort((a, b) => a - b)
    .map((lev) => roomAt(m, cfg, lev));
  const insideFrom = opensInsideFrom(m, cfg);
  // Where each covered market's margin rates start to rise with size.
  const steps = (m.coins.length > 0 ? m.coins : m.sameAs).flatMap((coin) => {
    const spec = rulesOf(coin) ?? (coin === m.coin ? m.spec : undefined);
    const from = spec ? ratesRiseFrom(spec) : Number.POSITIVE_INFINITY;
    return Number.isFinite(from) ? [`${sizeWords(from)} on ${coin}`] : [];
  });

  return (
    <DocSection
      id="leverage"
      title="Leverage and cover"
      lead={
        m.hasRefundOnly
          ? 'Your leverage setting decides how much room a rescue is allowed to restore. Set it high enough and there is none left: the position is refund only from the moment it opens.'
          : 'Your leverage setting decides how much room a rescue is allowed to restore. The higher the setting, the less there is.'
      }
    >
      <Callout
        tone="warn"
        title={
          m.hasRefundOnly
            ? 'Very high leverage gets a refund, not a rescue'
            : 'At high leverage a rescue restores very little'
        }
      >
        {m.hasRefundOnly ? (
          <>
            A rescue needs room and about half a minute. At {m.maxLeverage}× on {m.ratesFor} a top-up could restore{' '}
            {fracPct(top.restorable)} of room at most, and the market can take that back before another top-up
            arrives. So a rescue is sent up to a setting of <B>{m.rescueCap}×</B>
            {m.fullCap < m.rescueCap && (
              <>
                , and restores the full {pct(cfg.targetBufferPct)} up to <B>{m.fullCap}×</B>
              </>
            )}
            . Above {m.rescueCap}× nothing is sent before a liquidation. The loss is refunded from the queue
            afterwards, as fees arrive.
          </>
        ) : m.roomRule ? (
          <>
            On {m.ratesFor} a top-up has room at every leverage setting. At {m.maxLeverage}× it can restore{' '}
            {fracPct(top.restorable)} at most.
          </>
        ) : (
          <>
            A rescue is tried at every leverage setting. At {m.maxLeverage}× on {m.ratesFor} it is sent{' '}
            {fracPct(top.line)} from liquidation and can restore {fracPct(top.restorable)} of room at most. A move that
            small often happens inside the half minute a top-up takes, so many of these end in the refund queue.
          </>
        )}
      </Callout>

      <H3>What each setting leaves</H3>
      <DocTable
        caption={`What a rescue can do at each leverage setting on ${m.coin}`}
        phone="pairs"
        head={['Leverage setting', 'Margin you post', 'The pool steps in at', 'A top-up can restore', 'A rescue restores', 'Cover']}
        rows={rows.map((row) => [
          <N key="l">{row.leverage}×</N>,
          <N key="m">{fracPct(row.margin)}</N>,
          row.reach === 'rescue' ? <N key="t">{fracPct(row.line)}</N> : 'Nowhere',
          <N key="r">{fracPct(row.restorable)}</N>,
          row.reach === 'rescue' ? <N key="s">{fracPct(row.restored)}</N> : 'Nothing is sent',
          <Pill key="c" tone={REACH_TONE[row.reach]}>
            {REACH_LABEL[row.reach]}
          </Pill>,
        ])}
      />
      <Small>
        For a cross position of ordinary size on {m.ratesFor}, as a share of the position. “A top-up can restore” is
        the margin you post less the {fracPct(m.mmr)} at which the position is liquidated. “The pool steps in at” is how
        far from liquidation the rescue is sent.{' '}
        {m.live
          ? 'The margin rates are read from Orderly.'
          : 'These are example margin rates, shown until Orderly’s market list has loaded.'}
      </Small>

      <H3>{m.roomRule ? 'Why there is a minimum' : 'Why high leverage leaves so little room'}</H3>
      <P>
        A top-up may not lift an account above the margin its positions require, and at a high setting that margin
        sits just above the liquidation level. The top-up would buy a sliver of room, the account would be back on
        the line before another could arrive, and the money would be lost with the position.
        {m.roomRule && (
          <>
            {' '}
            So the rule set asks that a rescue can restore at least <N>{pct(cfg.minRestoredBufferPct)}</N> of room.
            Where it cannot, none is sent, and the money stays in the pool for rescues that can work.
          </>
        )}
        {!m.roomRule && (
          <>
            {' '}
            The rule set sends a rescue all the same, at every setting. So that it is not spent a few dollars at a time,
            the rescue waits at those settings until half of that room is left, and then puts all of it back.
          </>
        )}
      </P>

      <H3>Leverage counts, not your balance</H3>
      <P>
        What a top-up can restore depends on the leverage setting of the market, not on how much collateral the
        account holds. A position at {m.maxLeverage}× with spare collateral behind it is further from liquidation,
        but when it does reach the line a top-up could still restore only {fracPct(top.restorable)}
        {m.hasRefundOnly ? ', so it is refund only' : ''}.
      </P>
      <P>
        {m.hasRefundOnly
          ? `To be within reach of a rescue, lower the setting. The terminal’s leverage dialog marks where rescues stop (“Refund only · above ${m.rescueCap}×”), and the order form says which applies before you send an order.`
          : 'For a rescue that can restore more, lower the setting. The order form says what the pool can do at the setting you chose before you send an order.'} Lowering the setting raises the margin the position must hold. On an open position
        nothing else is needed: the keeper’s next reading finds the room.
      </P>

      <H3>Several positions, and large ones</H3>
      <Bullets
        items={[
          'With several cross positions open, the account is judged as a whole: the margin all of them require against the margin at which the account is liquidated. One position at a high setting lowers the room for all of them.',
          ...(steps.length > 0
            ? [
                <>
                  Orderly raises both margin rates on large positions, and that lowers the highest setting a rescue
                  reaches. The rise starts at about {listCoins(steps)}. The <Jump to="calculator">calculator</Jump>{' '}
                  gives the setting for a size.
                </>,
              ]
            : []),
          ...(insideFrom != null
            ? [
                `A position opened at ${insideFrom}× or more with only its required margin has ${pct(cfg.triggerBufferPct)} of room or less from the first second, so it starts inside the lift line.`,
              ]
            : []),
        ]}
      />
    </DocSection>
  );
}

/* -------------------------------- calculator ------------------------------- */

export function CalculatorSection({ r }: { r: Rules }) {
  return (
    <DocSection
      id="calculator"
      title="Rescue calculator"
      lead={`Put in a position and see its liquidation price, where the lift line sits, what a rescue would send and what a refund would be. It runs the margin formulas and the sizing function the keeper uses.`}
    >
      <RescueCalculator r={r} />
    </DocSection>
  );
}

/* ---------------------------------- tiers ---------------------------------- */

export function Tiers({ r }: { r: Rules }) {
  const { cfg } = r;
  const uncapped = noDollarCap(r);
  const anyUnlimited = r.tiers.some((t) => t.rescuesPerPosition == null);
  const amountsKnown = r.tiers.some((t) => t.minTokens != null);
  const lowest = r.tiers[0]?.name ?? 'the lowest tier';
  const immediate = cfg.minHoldHours <= 0;

  return (
    <DocSection
      id="tiers"
      title="Tiers"
      lead={
        uncapped
          ? `Your tier is set by how much ${BRAND.cashtag} the wallet holds. It decides one thing: how many times a single position is rescued before it is left to the refund queue.`
          : `Your tier is set by how much ${BRAND.cashtag} the wallet holds. It decides how many times a single position is rescued before it is left to the refund queue, and the wallet’s dollar limit.`
      }
    >
      <DocTable
        caption="Tiers"
        phone="pairs"
        head={['Tier', 'Hold at least', 'Rescues per position', 'Dollar limit']}
        rows={r.tiers.map((t) => [
          <TierPill key="t" tier={t.id} />,
          <span key="h">
            <N>{trim(t.minSupplyPct, 4)}%</N> of supply
            {t.minTokens != null && (
              <span className="block text-[13px] text-ink-500">
                {fmtCompact(t.minTokens)} {BRAND.ticker}
                {t.minUsd != null ? ` · ${fmtUsdCompact(t.minUsd)}` : ''}
              </span>
            )}
          </span>,
          t.rescuesPerPosition == null ? (
            <span key="r" className="font-medium text-mint-ink">
              Unlimited
            </span>
          ) : (
            <N key="r">{t.rescuesPerPosition}</N>
          ),
          t.weeklyCapUsd == null ? (
            'None'
          ) : (
            <N key="c">
              {fmtUsd(t.weeklyCapUsd, { decimals: 0 })} per {plural(cfg.budgetWindowDays, 'day')}
            </N>
          ),
        ])}
      />
      <Small>
        {amountsKnown
          ? 'Token amounts follow supply and dollar values follow price, so both move. The share of supply is the rule.'
          : 'Exact token amounts appear here once the token is live. The share of supply is the rule.'}{' '}
        The team can tune these numbers. This table shows the ones in force.
      </Small>

      <H3>What counts as one position</H3>
      <Bullets
        items={[
          'A position is one market in one trading account: your BTC position, your ETH position.',
          'The count starts when the keeper first sees the position. Once the keeper has seen it closed, opening it again starts a new count. So does flipping it from long to short.',
          'A rescue tops up the whole cross account, so with several positions open it is counted against the largest one.',
          <>
            When a position has used its rescues the keeper stops topping it up. If it is then liquidated, the loss
            joins the <Jump to="queue">refund queue</Jump>.
          </>,
          ...(anyUnlimited
            ? [
                <>
                  Unlimited means no count, not no limit: every rescue still has to fit the{' '}
                  <Jump to="limits">pool’s limits</Jump> and the <Jump to="leverage">leverage rule</Jump>.
                </>,
              ]
            : []),
        ]}
      />

      <H3>How your tier is read</H3>
      <P>
        Straight from Solana. The keeper adds up the {BRAND.cashtag} in each wallet’s own token accounts, so it
        knows every wallet’s balance. There is nothing to stake, register or claim.
      </P>
      <Bullets
        items={[
          immediate ? (
            <>
              <B>Cover starts immediately.</B> Once the keeper has seen the tokens in your wallet you hold the tier,
              with no waiting period. It reads balances about once a minute.
            </>
          ) : (
            <>
              <B>Cover starts {plural(cfg.minHoldHours, 'hour')} after you reach a tier.</B> Dropping below the tier,
              even briefly, restarts that clock.
            </>
          ),
          ...(cfg.rampDays > 0 && !uncapped
            ? [`A wallet’s dollar limit grows from zero to full over its first ${plural(cfg.rampDays, 'day')} of holding.`]
            : []),
          `Selling or moving tokens changes your tier. The keeper reads the wallet’s balance from the chain again right before it sends anything. A rescue is sent only if the wallet still holds its tier, and a refund only if it still holds ${lowest}. Drop below ${lowest} and cover stops.`,
          'Only tokens in the wallet itself count. Tokens held by a program, such as a liquidity pool, or by an exchange are not in your wallet.',
          uncapped ? (
            <>
              <B>The rule set has no dollar limit per wallet.</B> What a wallet can receive is bounded by its rescue
              count and the <Jump to="limits">pool’s limits</Jump>. The rules can add a limit later.
            </>
          ) : (
            <>
              Rescues and refunds to one wallet share a dollar limit per {plural(cfg.budgetWindowDays, 'day')}
              {cfg.bagValueCapPct > 0 ? `, and never more than ${pct(cfg.bagValueCapPct)} of the bag’s value` : ''}.
            </>
          ),
        ]}
      />
    </DocSection>
  );
}

/* ------------------------------ what is covered ---------------------------- */

export function Coverage({ r }: { r: Rules }) {
  const { cfg } = r;
  const m = useDocMarket(r);
  const lowest = r.tiers[0]?.name ?? 'lowest';
  const markets = coveredWords(m);
  const { all } = usePublicRules();
  // Markets outside the named ones where a rescue stops below the top leverage setting, by the setting it stops at.
  const stops = new Map<number, string[]>();
  for (const x of all) {
    const cap = rescueLeverageCap(x, cfg.minRestoredBufferPct / 100);
    if (m.sameAs.includes(x.coin) || cap >= x.maxLeverage) continue;
    stops.set(cap, [...(stops.get(cap) ?? []), x.coin]);
  }
  const otherStops = [...stops].sort((a, b) => a[0] - b[0]).map(([cap, coins]) => `${cap}× on ${listCoins(coins.sort())}`);

  return (
    <DocSection
      id="coverage"
      title="What is covered"
      lead="What the pool does for a position depends on four things: the wallet’s tier, the market, the margin mode and the leverage setting. Every position ends up in one of three groups."
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Tile tint="mint" pad="none" className="p-5 sm:col-span-2">
          <ReachHead tint="mint" icon={<CheckIcon size={15} />} title={REACH_LABEL.rescue} sub="All of these at once:" />
          <div className="mt-4">
            <Bullets
              mark="yes"
              size="sm"
              onTint
              className="sm:grid sm:grid-cols-2 sm:gap-x-6 sm:gap-y-2 sm:space-y-0"
              items={[
                `The wallet holds ${lowest} or more`,
                `The trading account it opened on ${BRAND.name}`,
                'Cross margin',
                m.everyMarket ? 'Any market on the terminal' : `A covered market: ${markets}`,
                m.hasRefundOnly
                  ? `A leverage setting a rescue can reach: ${m.rescueCap}× or less on ${m.ratesFor}`
                  : 'Any leverage setting',
              ]}
            />
          </div>
        </Tile>
        <Tile tint="peach" pad="none" className="p-5">
          <ReachHead
            tint="peach"
            icon={<QueueIcon size={15} />}
            title={REACH_LABEL.refund}
            sub="The same wallet and account, but:"
          />
          <div className="mt-4">
            <Bullets
              size="sm"
              items={[
                ...(cfg.refundIsolated ? ['Isolated margin'] : []),
                ...(m.hasRefundOnly ? [`A higher leverage setting: above ${m.rescueCap}× on ${m.ratesFor}`] : []),
                'A position that has used its tier’s rescues',
                'A position too large for the pool to rescue',
              ]}
            />
          </div>
        </Tile>
        <Tile tint="sand" pad="none" className="p-5">
          <ReachHead tint="sand" icon={<CrossIcon size={15} />} title={REACH_LABEL.none} sub="Any one of these:" />
          <div className="mt-4">
            <Bullets
              mark="no"
              size="sm"
              onTint
              items={[
                `A wallet below ${lowest}`,
                'A wallet whose cover is suspended',
                ...(m.everyMarket ? [] : ['A market that is not covered']),
                ...(cfg.refundIsolated ? [] : ['Isolated margin']),
                'The same wallet’s account on another Orderly front end',
              ]}
            />
          </div>
        </Tile>
      </div>
      <Small>
        Refund only means nothing is sent before a liquidation, and the loss joins the{' '}
        <Jump to="queue">refund queue</Jump> after it. The terminal says which applies: on the order form before you
        send, and in the positions table, where a position no rescue can reach shows “Refund only” in place of the
        line’s price.
      </Small>

      {!m.everyMarket && (
        <>
          <H3>Covered markets</H3>
          <ul className="flex flex-wrap gap-2">
            {m.coins.map((c) => (
              <li key={c}>
                <Link
                  href={`/trade/${c}`}
                  className="num inline-flex h-9 items-center rounded-full border border-paper-700/80 bg-paper-850 px-4 text-[13.5px] font-medium text-ink-100 shadow-soft transition-colors hover:border-paper-600 hover:bg-paper-800"
                >
                  {c}
                </Link>
              </li>
            ))}
          </ul>
          <P>
            Only deep markets are covered. A thin order book can be pushed around, and if the pool covered every
            market someone could move a small one against their own position and be paid for it.
          </P>
          <P>
            Positions in other markets are fine to hold, as long as at least {share(cfg.minCoveredNotionalShare)} of
            the account’s cross exposure is in covered ones. Below that share the account is not rescued. A loss in a
            market that is not covered is not refunded.
          </P>
        </>
      )}

      {m.everyMarket && (
        <>
          <H3>Every market is covered</H3>
          <P>
            Every market on the terminal is covered: coins, stocks, indexes, metals, oil and currencies.
            {m.hasRefundOnly && (
              <>
                {' '}
                A rescue reaches positions up to {m.rescueCap}× on {m.ratesFor}
                {otherStops.length > 0 ? `, and up to ${listCoins(otherStops)}` : ''}
                {all.length > 0 ? '. On the other markets it reaches every setting they offer, at ordinary sizes' : ''}.
              </>
            )}
          </P>
          <P>
            A rescue is less likely to arrive in time on a small market. Its price can jump past the{' '}
            {pct(cfg.triggerBufferPct)} the pool works with. Stocks and indexes can do the same when their exchange
            opens after a night, a weekend or a holiday. The loss then goes to the refund queue.
          </P>
        </>
      )}

      <H3>Why isolated positions are not rescued</H3>
      <P>
        An isolated position keeps its own margin. A top-up goes to the account and reaches cross positions only, so
        there is nothing a rescue can do for it.
        {cfg.refundIsolated
          ? ' If it is liquidated, the loss still joins the refund queue.'
          : ' Liquidated isolated positions are not refunded either.'}
      </P>

      {cfg.seasoningMinutes > 0 ? (
        <>
          <H3>The {trim(cfg.seasoningMinutes)}-minute rule</H3>
          <P>
            A position has to be seen by the keeper at least {plural(cfg.seasoningPolls, 'time')} and go{' '}
            {plural(cfg.seasoningMinutes, 'minute')} without growing before it can be rescued. Adding size, or
            switching its margin mode, restarts the clock. It stops a position being opened at the edge of
            liquidation just to draw a top-up. The rule delays rescues only.
          </P>
        </>
      ) : (
        <>
          <H3>A new position</H3>
          <P>
            There is no waiting time. A position can be rescued once the keeper has seen it{' '}
            {plural(cfg.seasoningPolls, 'time')} at its current size, and it looks every few seconds. Adding size,
            or switching its margin mode, starts that count again.
          </P>
        </>
      )}

      <H3>One front end, one account</H3>
      <P>
        Orderly is an order book shared by many front ends, and an account belongs to one of them: its id is made
        from the wallet address and the front end’s id. The pool watches the accounts opened through {BRAND.name}. If
        the same wallet trades through another Orderly front end, that is a different account with its own collateral
        and positions, and the pool neither rescues nor refunds it.
      </P>
    </DocSection>
  );
}

/* -------------------------------- pool limits ------------------------------ */

export function Limits({ r }: { r: Rules }) {
  const { cfg } = r;
  const m = useDocMarket(r);
  const uncapped = noDollarCap(r);
  const halfRule = cfg.minRescueSharePct > 0;
  // The most a position can need, as a share of the pool, and still be rescued.
  const largestNeedPct = halfRule ? (cfg.maxRescuePoolPct * 100) / cfg.minRescueSharePct : 0;
  const unpaced = noDailyCap(cfg.dailyPoolSpendCapPct);
  const caps = r.payoutLimits;
  const capUsd = (n: number) => fmtUsd(n, { decimals: 0 });

  return (
    <DocSection
      id="limits"
      title="Pool limits"
      lead={
        unpaced
          ? 'Rescues are sized generously, so each one may take only a small share of the pool. One large position cannot take it. There is no daily limit, so a day with many rescues can use most of it.'
          : 'Rescues are sized generously, so the pool is paced. One bad hour cannot empty it, and one large position cannot take it.'
      }
    >
      <DocTable
        caption="Limits on what the pool sends"
        head={['Limit', 'Value', 'What it does']}
        rows={[
          [
            'One rescue',
            <N key="v">{pct(cfg.maxRescuePoolPct)} of the protection pool</N>,
            'Keeps any single position from taking the pool.',
          ],
          unpaced
            ? ['One day', 'No limit', 'Each pool can pay out all it holds. Nothing is kept back for a later day.']
            : [
                'One day',
                <N key="v">{pct(cfg.dailyPoolSpendCapPct)} of each pool</N>,
                'Measured against the balance at the start of the day (UTC). Rescues and refunds are counted separately.',
              ],
          ...(halfRule
            ? [
                [
                  'A trimmed rescue',
                  <N key="v">at least {shareWords(cfg.minRescueSharePct)} of the full top-up</N>,
                  'A rescue that a limit has cut down is sent only if it still does that much of the job.',
                ],
              ]
            : []),
          ...(m.roomRule
            ? [
                [
                  'Room to restore',
                  <N key="v">at least {pct(cfg.minRestoredBufferPct)}</N>,
                  <>
                    A rescue is sent only where the leverage setting leaves it this much room: see{' '}
                    <Jump to="leverage">Leverage and cover</Jump>.
                  </>,
                ],
              ]
            : []),
          ['Smallest top-up', <N key="v">{fmtUsd(cfg.minTopUpUsd, { decimals: 0 })}</N>, 'Anything smaller is not sent.'],
          [
            'Rescues per position',
            'By tier',
            <>
              See <Jump to="tiers">Tiers</Jump>.
            </>,
          ],
          [
            'Per wallet',
            uncapped ? 'None' : 'Set per tier',
            uncapped ? (
              'The rule set has no dollar limit per wallet. The rules can add one.'
            ) : (
              <>
                See <Jump to="tiers">Tiers</Jump>.
              </>
            ),
          ],
          [
            'Payout wallet',
            caps ? (
              <N key="v">
                {capUsd(caps.maxSendUsd)} a payment, {capUsd(caps.maxDestDailyUsd)} to one wallet in 24 hours
                {caps.maxAllDailyUsd != null && <>, {capUsd(caps.maxAllDailyUsd)} to everyone in 24 hours</>}
              </N>
            ) : (
              'Set by the team'
            ),
            'Hard caps enforced where payments are signed, whatever the rules say. A rescue larger than a cap is trimmed. A refund larger than a cap is paid in parts as the cap reopens: its money is kept aside for it, and the wallets behind it are still paid.',
          ],
        ]}
      />

      <H3>A cut-down rescue must still help</H3>
      <P>
        When a limit trims a rescue, the keeper checks whether what is left is still worth sending.{' '}
        <B>Nothing is sent</B> if it is{' '}
        {halfRule && <>less than {shareWords(cfg.minRescueSharePct)} of the full top-up, or if it is </>}so small that
        the account would still be on the lift line afterwards. That money would buy a few seconds and then
        be gone. The position is left to the refund queue, and its status says so.
      </P>

      <H3>Large positions wait for a bigger pool</H3>
      <P>
        {halfRule ? (
          <>
            One rescue can be at most {pct(cfg.maxRescuePoolPct)} of the protection pool, and it has to cover at
            least {shareWords(cfg.minRescueSharePct)} of what the position needs. So a position that needs more than{' '}
            <N>{pct(largestNeedPct)}</N> of the pool is <B>not rescued until the pool has grown</B>. It is not
            turned away for good: as fees come in, the size the pool can handle rises with it.
          </>
        ) : (
          <>
            One rescue can be at most {pct(cfg.maxRescuePoolPct)} of the protection pool, so a position much larger
            than the pool is <B>not rescued until the pool has grown</B>.
          </>
        )}{' '}
        The <Jump to="calculator">calculator</Jump> shows the largest position the pool can rescue right now.
      </P>

      <H3>When payouts pause</H3>
      <P>The keeper stops sending, and the Rescue page says so, when:</P>
      <Bullets
        items={[
          'its two pools do not add up to the USDC in the payout wallet',
          `its list of ${BRAND.cashtag} holders does not add up to the token’s supply`,
          'a payment has had no definite outcome for ten minutes',
          'the payout wallet is running short of SOL for transaction fees',
          'the team has switched payouts off',
        ]}
      />
      <P>
        Two narrower stops exist. Nothing is sized on stale price or account data from Orderly: the keeper waits for
        a fresh reading. And if a top-up has landed on Solana but Orderly has not shown it in the account after five
        minutes, every rescue is put on hold while refunds go on. Accounts are still watched during a pause. Only
        payments stop.
      </P>
    </DocSection>
  );
}

/* -------------------------- withdrawals and leverage ----------------------- */

export function Withdrawals({ r }: { r: Rules }) {
  const { cfg } = r;
  return (
    <DocSection
      id="withdrawals"
      title="Withdrawals and leverage"
      lead="The pool replaces margin the market took. It does not replace margin you took out yourself, and it does not pay for a top-up to be taken out."
    >
      <DocTable
        caption="How withdrawals and leverage changes affect cover"
        head={['If you', 'Then']}
        minWidth="30rem"
        rows={[
          [
            <span key="a" className="whitespace-normal">
              withdraw collateral in the {plural(cfg.outflowLookbackHours, 'hour')} before a rescue
            </span>,
            'The amount is subtracted from the top-up. If you took out more than the rescue would send, nothing is sent.',
          ],
          [
            <span key="b" className="whitespace-normal">
              withdraw collateral in the {plural(cfg.postRescueWatchHours, 'hour')} after a rescue
            </span>,
            <>
              Cover is <B>suspended for {plural(cfg.suspensionDays, 'day')}</B>.
            </>,
          ],
          [
            <span key="c" className="whitespace-normal">
              raise the leverage setting of a cross position that a rescue topped up, in the{' '}
              {plural(cfg.postRescueWatchHours, 'hour')} after it
            </span>,
            <>
              The same: cover is <B>suspended for {plural(cfg.suspensionDays, 'day')}</B>. A higher setting lowers
              the margin the position must hold, which frees the top-up to be withdrawn or traded with.
            </>,
          ],
        ]}
      />
      <P>
        During a suspension the wallet is not rescued, and liquidations that happen in it are not queued for a
        refund. Neither action is blocked: the terminal lets you withdraw or raise leverage and warns you first. The
        price is the suspension.
      </P>
      <P>
        A withdrawal here means USDC leaving Orderly for your Solana wallet. The keeper sees it on the chain, as a
        payment from Orderly’s vault to the wallet. Trading losses, fees and funding are not withdrawals, and
        neither is anything coming in. Money moved inside Orderly, from one account to another, cannot be seen from
        outside.
      </P>
      <Callout tone="note" title="If you need the money">
        Close or reduce the position first. An account with no position at risk is not being rescued, so there is
        nothing for a withdrawal to offset.
      </Callout>
    </DocSection>
  );
}

/* ------------------------------ status messages ---------------------------- */

/**
 * One row per code the keeper can give, in the order they are shown. The type
 * makes a missing or a stray code a compile error.
 */
const STATUS: Record<ReasonCode, { name: string; todo: string }> = {
  OK: { name: 'Covered', todo: 'Nothing. The account is being watched.' },
  NOT_LAUNCHED: {
    name: 'Token not launched',
    todo: `Nothing yet. Cover starts when ${BRAND.cashtag} is live and the wallet holds a tier.`,
  },
  NOT_HOLDER: { name: 'Not a holder', todo: 'Hold at least the lowest tier’s amount in the wallet you trade with.' },
  HOLD_TOO_SHORT: { name: 'Warming up', todo: 'Wait. The Rescue page shows how long is left.' },
  NO_ACCOUNT: {
    name: 'No trading account here',
    todo: 'Open the terminal with this wallet and press Enable trading. An account on another Orderly front end does not count.',
  },
  ISOLATED_ONLY: {
    name: 'Isolated only',
    todo: 'Switch the market to cross margin to be within reach of a rescue.',
  },
  NO_ROOM: { name: 'Refund only', todo: 'Lower the leverage setting to be within reach of a rescue.' },
  UNCOVERED_MARKETS: { name: 'Uncovered markets', todo: 'Keep most of the account’s cross exposure in covered markets.' },
  UNSEASONED: { name: 'Position too new', todo: 'Wait a moment without adding size.' },
  RESCUE_LIMIT: { name: 'Rescues used', todo: 'Add margin or reduce the position yourself.' },
  FUTILE: { name: 'Too large for the pool', todo: 'Add margin or reduce the position yourself.' },
  SELF_INFLICTED: { name: 'Withdrawal offset', todo: 'Put the collateral back, or reduce the position.' },
  SUSPENDED: { name: 'Suspended', todo: 'Wait for the suspension to end. The Rescue page shows how long is left.' },
  TOO_SMALL: { name: 'Too small', todo: 'Nothing. The amount is below the smallest payment.' },
  NO_BUDGET: { name: 'Budget used', todo: 'Wait for the budget window to roll over.' },
  POOL_EMPTY: { name: 'Pool empty', todo: 'Manage the position yourself until fees refill the pool.' },
  DAILY_CAP: { name: 'Daily limit reached', todo: 'Manage the position yourself. The limit frees up within a day.' },
  ALREADY_TOPPED_UP: {
    name: 'Already topped up',
    todo: 'Nothing. The top-ups the wallet received came to at least the loss.',
  },
  STALE_DATA: { name: 'Waiting for data', todo: 'Usually clears in seconds.' },
  PAUSED: { name: 'Payouts paused', todo: 'Manage the position yourself until payouts resume.' },
};

const STATUS_CODES = Object.keys(STATUS) as ReasonCode[];

export function Statuses() {
  return (
    <DocSection
      id="statuses"
      title="Status messages"
      lead={
        <>
          The{' '}
          <Link href="/rescue" className={docLinkClass}>
            Rescue page
          </Link>{' '}
          says where a wallet stands and why. These are all the answers the keeper can give.
        </>
      }
    >
      <Tile as="ul" pad="none" className="divide-y divide-paper-700/60 px-1.5">
        {STATUS_CODES.map((code) => (
          <li key={code} className="grid gap-x-5 gap-y-2 px-3.5 py-4 md:grid-cols-[12rem_1fr]">
            <div className="flex flex-wrap items-center gap-2 md:block">
              <div className="text-[14.5px] font-medium text-ink-100">{STATUS[code].name}</div>
              <code className="mono inline-block rounded-[6px] bg-paper-750 px-1.5 py-0.5 text-[11px] text-ink-400 md:mt-1.5">
                {code}
              </code>
            </div>
            <div>
              <p className="text-[14px] leading-relaxed text-ink-300">{REASON_TEXT[code]}</p>
              <p className="mt-1.5 text-[13px] leading-relaxed text-ink-400">
                <span className="font-medium text-ink-200">What to do:</span> {STATUS[code].todo}
              </p>
            </div>
          </li>
        ))}
      </Tile>
      <Small>
        The code beside each name is what the <Jump to="api">public API</Jump> returns in a wallet’s{' '}
        <InlineCode>reason</InlineCode> field.
      </Small>
    </DocSection>
  );
}
