'use client';

import Link from 'next/link';
import { BRAND } from '@app/shared';
import { Pill } from '@/components/ui/primitives';
import { noDailyCap } from '@/lib/cover';
import { METEORA_URL, explorerAddress } from '@/lib/env';
import { fmtUsd } from '@/lib/format';
import { RulesCard } from '../RulesCard';
import { fracPct, useDocMarket } from '../market';
import {
  B,
  Bullets,
  Callout,
  CopyButton,
  DocSection,
  DocTable,
  Ext,
  Formula,
  H3,
  InlineCode,
  Jump,
  N,
  P,
  Steps,
  docLinkClass,
} from '../parts';
import { noDollarCap, pct, plural, share, trim, type Rules } from '../rules';

/** Meteora’s own share of the pool fee. The rest goes to whoever provides the pool’s liquidity. */
const METEORA_SHARE = 0.2;

/** Round figures for the worked refund, so the sum can be followed by eye. */
const REFUND_EXAMPLE = { sizeUsd: 50_000, movePct: 4, topUpsUsd: 500 };

/* ------------------------------- refund queue ------------------------------ */

export function Queue({ r }: { r: Rules }) {
  const { cfg } = r;
  const m = useDocMarket(r);
  const lowest = r.tiers[0]?.name ?? 'the lowest tier';
  const refundShare = share(1 - cfg.protectionShare);
  const uncapped = noDollarCap(r);

  const priceLoss = (REFUND_EXAMPLE.sizeUsd * REFUND_EXAMPLE.movePct) / 100;
  const valueAtLiquidation = REFUND_EXAMPLE.sizeUsd - priceLoss;
  const fee = valueAtLiquidation * m.liquidationFee;
  const owed = priceLoss + fee - REFUND_EXAMPLE.topUpsUsd;
  // Whole dollars where the figure is one, cents where it is not.
  const usd = (n: number): string => fmtUsd(n, { decimals: Math.round(n * 100) % 100 === 0 ? 0 : 2 });

  return (
    <DocSection
      id="queue"
      kicker="Refunds"
      title="The refund queue"
      lead="When a rescue does not come in time, or was never possible, the loss is not written off. It joins a line that is paid from the refund pool, oldest first, as fees arrive."
    >
      <H3>Who joins</H3>
      <P>A liquidation is queued when, at the moment it happened:</P>
      <Bullets
        mark="yes"
        items={[
          cfg.minHoldHours > 0
            ? `the wallet held at least ${lowest} and its cover had started`
            : `the wallet held at least ${lowest}`,
          `it happened in the trading account the wallet opened on ${BRAND.name}`,
          'cover was not suspended',
          ...(m.everyMarket ? [] : ['the position was in a covered market']),
          'the keeper had seen the position open',
        ]}
      />
      <P>
        {cfg.refundIsolated
          ? 'Cross and isolated liquidations both qualify. An isolated position cannot be rescued, but it can be refunded.'
          : 'Only cross-margin liquidations qualify.'}{' '}
        {m.hasRefundOnly ? `So does a position at a leverage setting above ${m.rescueCap}×, where no rescue is sent. ` : ''}
        Nothing has to be claimed: Orderly publishes every liquidation, and the keeper matches them to holders.
      </P>

      <H3>What is owed</H3>
      <Formula
        rows={[
          { name: 'owed', equals: 'price loss + liquidation fee − recent top-ups' },
          { name: 'price loss', equals: 'liquidated size × the move from average entry to the price at liquidation' },
          { name: 'fee', equals: `Orderly’s liquidation fee: ${fracPct(m.liquidationFee)} of the liquidated size on ${m.ratesFor}` },
          { name: 'top-ups', equals: `what the pool sent the wallet in the ${plural(cfg.budgetWindowDays, 'day')} before` },
        ]}
      />
      <P>
        Say a long is liquidated. The size taken was worth <N>{usd(REFUND_EXAMPLE.sizeUsd)}</N> at your entry price,
        and the price had fallen <N>{pct(REFUND_EXAMPLE.movePct)}</N> by the liquidation. The price loss is{' '}
        <N>{usd(priceLoss)}</N>. The fee is {fracPct(m.liquidationFee)} of the <N>{usd(valueAtLiquidation)}</N> that
        size was worth by then, <N>{usd(fee)}</N>. If the pool had sent <N>{usd(REFUND_EXAMPLE.topUpsUsd)}</N> in
        top-ups, <N>{usd(owed)}</N> joins the queue
        {uncapped ? '' : ', up to what is left of the wallet’s dollar limit'}.
      </P>
      <Bullets
        items={[
          <>
            <B>Top-ups come off</B> because they were the pool’s money, and the loss already includes them. Each
            top-up is taken off once, and only from a loss on cross margin: a top-up never reaches isolated margin.
          </>,
          'A liquidation can be partial: Orderly takes only as much of a position as it needs to. Each one is counted on its own, on the size that was taken.',
          'Orderly’s list gives the size and the price at liquidation, not the loss. The keeper works the loss out from the average entry price in its own last reading of the position, and counts no more size than it saw. It reads every open position every few seconds. A position opened and liquidated between two readings, or while the keeper was not running, cannot be priced and is not queued.',
        ]}
      />

      <H3>How it is paid</H3>
      <Bullets
        items={[
          <>
            <B>First in, first out.</B> The oldest entry is paid before any later one receives anything.
          </>,
          'Part-payments are normal. The front of the line takes whatever the refund pool has, and stays at the front until it is paid in full.',
          noDailyCap(cfg.dailyPoolSpendCapPct) ? (
            <>
              The refund pool receives <N>{refundShare}</N> of every arrival in the payout wallet and pays it
              straight out to the front of the line. Nothing is kept back for a later day.
            </>
          ) : (
            <>
              The refund pool receives <N>{refundShare}</N> of every arrival in the payout wallet, and pays out at
              most <N>{pct(cfg.dailyPoolSpendCapPct)}</N> of itself per day.
            </>
          ),
          <>
            Payments under <N>{fmtUsd(cfg.minRefundPaymentUsd, { decimals: 0 })}</N> wait until there is more, unless
            that amount finishes the entry.
          </>,
          'A refund is USDC sent on Solana straight to the wallet that was liquidated. It does not go into the trading account.',
          <>
            Every payment also has to fit the payout wallet’s own caps: see <Jump to="limits">Pool limits</Jump>. A
            wallet at its cap is paid the rest when the cap reopens. Its money is kept aside, and the wallets behind
            it are still paid.
          </>,
        ]}
      />
      <Callout tone="warn" title="One large loss can hold the line">
        Entries are paid in full and in order, so a big liquidation at the front is settled completely before anyone
        behind it is paid anything. The{' '}
        <Link href="/queue" className={docLinkClass}>
          Queue page
        </Link>{' '}
        shows the order, what is still owed and how fast fees have reached the refund pool over the last week. That
        pace can change either way. Refunds are paid as fees arrive. There is no promised amount and no promised date.
      </Callout>

      <H3>Keeping your place</H3>
      <P>
        You have to keep holding at least {lowest} while you wait. If the wallet drops below it, the entry is marked{' '}
        <B>Skipped</B>: it keeps its turn, is stepped over while the wallet is below, and is back in line once the
        wallet holds a tier again. An entry that stays skipped for {plural(cfg.pausedExpiryDays, 'day')} expires.
      </P>
      <DocTable
        caption="Queue entry statuses"
        minWidth="26rem"
        head={['Status', 'Meaning']}
        rows={[
          [<Pill key="s">Waiting</Pill>, 'In line, with a number. Number 1 is the entry the next payment goes to.'],
          [
            <Pill key="s" tone="warn">
              Skipped
            </Pill>,
            `The wallet is below ${lowest}. The entry keeps its turn but has no number while it is being passed over.`,
          ],
          [
            <Pill key="s" tone="ok">
              Paid
            </Pill>,
            'Settled in full.',
          ],
          [
            <Pill key="s" tone="down">
              Expired
            </Pill>,
            `Skipped for ${plural(cfg.pausedExpiryDays, 'day')} without the wallet holding a tier again.`,
          ],
        ]}
      />
    </DocSection>
  );
}

/* ---------------------------------- the pool -------------------------------- */

export function Pool({ r }: { r: Rules }) {
  const { cfg } = r;
  const reachesPool = r.feePct * (1 - METEORA_SHARE);

  return (
    <DocSection
      id="pool"
      kicker="The pool"
      title="Where the money comes from"
      lead={`Every dollar the pool spends was first paid as a fee: on a trade of ${BRAND.cashtag}, or on a trade made on this terminal. Nothing is minted and nothing is borrowed.`}
    >
      <H3>The token’s pool</H3>
      <Steps
        items={[
          {
            title: `${BRAND.cashtag} trades on Meteora`,
            body: `The token launches on a Meteora bonding curve against SOL. Once the curve is bought through it moves to its own Meteora pool, and that pool’s liquidity is locked for good. Both charge ${pct(r.feePct)} on every buy and every sell, taken in SOL. It is a trading fee, not a tax in the token. For the first six seconds after launch the fee starts at 99% and falls to ${pct(r.feePct)}, to keep bots out.`,
          },
          {
            title: 'Meteora keeps a fifth',
            body: `The rest is ${BRAND.name}’s to claim: all of it on the curve, and in the pool for as long as the locked position holds essentially all of the liquidity. That is about ${pct(reachesPool)} of traded volume.`,
          },
          {
            title: 'The SOL becomes USDC',
            body: `The keeper claims the SOL, swaps it to USDC through Jupiter and sends the USDC to the pool’s payout wallet. All of it happens on Solana. Fees wait on Meteora until they are claimed, so the ${BRAND.name} pool grows in steps, a little behind trading.`,
          },
          {
            title: 'Every arrival is split',
            body: (
              <>
                The keeper books each USDC arrival in the payout wallet and splits it:{' '}
                <N>{share(cfg.protectionShare)}</N> to the protection pool for rescues,{' '}
                <N>{share(1 - cfg.protectionShare)}</N> to the refund pool for the queue.
              </>
            ),
          },
        ]}
      />

      <H3>The terminal’s fee</H3>
      <P>
        The second source is trading here. {BRAND.name} adds its own fee on top of Orderly’s (see{' '}
        <Jump to="fees">Fees</Jump>), and Orderly pays that share out once a day. For now the team moves it into the
        payout wallet by hand. Once there it is split like any other arrival.
      </P>

      <H3>What does not pay the pool</H3>
      <P>
        The {pct(r.feePct)} exists only on that curve and in that one pool. Anyone can open another pool for the token, and
        trades of {BRAND.cashtag} anywhere else pay the {BRAND.name} pool nothing.
      </P>
      <P>
        The{' '}
        <Link href="/rescue" className={docLinkClass}>
          Rescue page
        </Link>{' '}
        shows both balances, what was sent in rescues today and 30 days of income and payments. Fees not yet claimed
        on Meteora are listed separately, so nobody mistakes them for money already in the pool.
      </P>
      <Callout title="Two pools, one wallet">
        The protection pool and the refund pool are two figures in the keeper’s books, held as USDC in one Solana
        wallet. The keeper keeps checking that the two add up to the wallet’s USDC exactly, and it stops paying if
        they do not.
      </Callout>
    </DocSection>
  );
}

/* ------------------------------ check it yourself --------------------------- */

export function Verify({ r }: { r: Rules }) {
  return (
    <DocSection
      id="verify"
      kicker="The pool"
      title="Check it yourself"
      lead="You do not have to take this site’s word for the money."
    >
      <Bullets
        mark="yes"
        items={[
          <>
            <B>The payout wallet is public.</B> Its USDC balance and every payment out of it can be read on any
            Solana explorer.{' '}
            {r.payoutAddress ? (
              <Ext href={explorerAddress(r.payoutAddress)}>Open the wallet</Ext>
            ) : (
              'Its address is published here once the keeper is set up with it.'
            )}
          </>,
          <>
            <B>Every payment is a Solana transaction.</B> A rescue is a deposit into Orderly’s vault that names the
            account it is for. The Rescue page links each one and shows how long it took to count. A refund is a USDC
            transfer from the payout wallet to the holder’s wallet.
          </>,
          <>
            <B>The rules are served, not just described.</B> The rules on this page are read from{' '}
            <InlineCode>/v1/config</InlineCode> in the <Jump to="api">public API</Jump> when the page loads.
          </>,
          <>
            <B>Positions are public.</B> Orderly publishes every open position and every liquidation. The{' '}
            <Link href="/radar" className={docLinkClass}>
              Radar page
            </Link>{' '}
            lists the open positions on {BRAND.name} and how far each is from liquidation.
          </>,
        ]}
      />

      {/* On wide screens this card sits in the right-hand rail instead. */}
      <RulesCard r={r} className="max-w-md xl:hidden" />

      <Callout title="What is not on chain">
        The rules are enforced by the keeper, a server the team runs, not by a program on Solana. It pays from a hot
        wallet whose key is on that server, and nothing on chain locks the money in that wallet. The team can tune the
        numbers and can pause payouts. What you can check on your own is the money: what came in, what went out, and
        to whom.
      </Callout>
    </DocSection>
  );
}

/* ---------------------------------- the token ------------------------------- */

export function Token({ r }: { r: Rules }) {
  return (
    <DocSection
      id="token"
      kicker={BRAND.cashtag}
      title="The token"
      lead={`Holding ${BRAND.cashtag} is the whole membership. The balance in your wallet decides your tier.`}
    >
      <DocTable
        caption={`${BRAND.cashtag} details`}
        minWidth="24rem"
        head={['Property', 'Value']}
        rows={[
          ['Network', 'Solana'],
          [
            'Trades in',
            <span key="v">
              <Ext href={METEORA_URL}>Meteora</Ext>, against SOL: a bonding curve first, then one pool
            </span>,
          ],
          [
            'Pool fee',
            <span key="v">
              <N>{pct(r.feePct)}</N> on every buy and sell, taken in SOL
            </span>,
          ],
          [
            'Token address',
            r.tokenAddress ? (
              <span key="v" className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <a
                  href={explorerAddress(r.tokenAddress)}
                  target="_blank"
                  rel="noreferrer"
                  className="num text-[13px] break-all text-chalk-100 hover:text-signal"
                >
                  {r.tokenAddress}
                </a>
                <CopyButton text={r.tokenAddress} />
              </span>
            ) : (
              <span key="v" className="text-chalk-500">
                Published here at launch
              </span>
            ),
          ],
          [
            'Where to buy',
            r.buyUrl ? (
              <Ext key="v" href={r.buyUrl}>
                Buy {BRAND.cashtag}
              </Ext>
            ) : (
              <span key="v" className="text-chalk-500">
                The link appears here at launch
              </span>
            ),
          ],
        ]}
      />
      <Bullets
        items={[
          `The ${trim(r.feePct)}% is charged by the pool on trades. Moving tokens from one wallet to another pays the pool nothing.`,
          'No staking and no lock-up. Tokens stay in your wallet and can be sold at any time.',
          'Tiers are a share of supply, so your tier does not move with the price.',
          'Holding the token is not a claim on the pool. The pool pays rescues and refunds under the rules on this page, and nothing else.',
        ]}
      />
      <Callout tone="warn" title="The price risk is yours">
        {BRAND.cashtag}’s price is set by trading alone and can fall to almost nothing. The bag you hold to stay
        covered can lose more value than the cover is ever worth to you. Only the token address shown on this page,
        once it is published, is the real {BRAND.cashtag}.
      </Callout>
    </DocSection>
  );
}
