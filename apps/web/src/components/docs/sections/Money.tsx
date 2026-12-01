'use client';

import Link from 'next/link';
import { Pill } from '@/components/ui/primitives';
import { HL_APP_URL, MONTRA_URL } from '@/lib/env';
import { fmtUsd } from '@/lib/format';
import { noDailyCap } from '@/lib/shield';
import { RulesCard } from '../RulesCard';
import {
  B,
  Bullets,
  Callout,
  CopyButton,
  DocSection,
  DocTable,
  Ext,
  H3,
  InlineCode,
  Jump,
  N,
  P,
  Steps,
  docLinkClass,
} from '../parts';
import { accountTypes, coversEveryMarket, noDollarCap, pct, plural, share, type Rules } from '../rules';

/* ------------------------------- refund queue ------------------------------ */

export function Queue({ r }: { r: Rules }) {
  const { cfg } = r;
  const lowest = r.tiers[0]?.name ?? 'the lowest tier';
  const refundShare = share(1 - cfg.protectionShare);
  const uncapped = noDollarCap(r);

  return (
    <DocSection
      id="queue"
      kicker="Refunds"
      title="The refund queue"
      lead="When a rescue does not come in time, or was never possible, the loss is not written off. It joins a line that is paid from the refund pool, oldest first."
    >
      <H3>Who joins</H3>
      <P>A liquidation is queued when, at the moment it happened:</P>
      <Bullets
        mark="yes"
        items={[
          `the wallet held at least ${lowest}`,
          `the account was in ${accountTypes(r)} mode`,
          'cover was not suspended',
          coversEveryMarket(r) ? 'there was a realised loss' : 'at least part of the loss was in a covered market',
        ]}
      />
      <P>
        {cfg.refundIsolated
          ? 'Cross and isolated liquidations both qualify. An isolated position cannot be rescued, but it can be refunded.'
          : 'Only cross-margin liquidations qualify.'}{' '}
        Nothing has to be claimed: the keeper finds liquidations by reading each holder’s Hyperliquid ledger, usually
        within a few minutes, and a slower sweep catches anything it missed. Each liquidation becomes one entry.
      </P>

      <H3>What is owed</H3>
      <P>
        The realised loss on the liquidated positions{coversEveryMarket(r) ? '' : ' in covered markets'},{' '}
        <B>less any top-ups the pool sent you</B> in the {plural(r.cfg.budgetWindowDays, 'day')} before
        {uncapped ? '' : <>, and up to what is left of the wallet’s dollar limit</>}.
      </P>
      <P>
        The top-ups come off because they were the pool’s money, and the loss already includes them. Lose{' '}
        <N>$300</N> after the pool added <N>$65</N>, and <N>$235</N> of it was yours: that is what joins the queue.
        The entry on the Queue page shows both figures, the loss and what is owed. Each top-up is only ever taken
        off once, and only off a loss on cross margin: a top-up cannot reach an isolated position, so it is never
        taken off one.
      </P>
      <P>
        One more adjustment applies. When Hyperliquid closes a position by selling it into the order book, the loss is
        counted at no worse than the mark price at that moment. Slippage beyond the mark is not refunded, because
        someone could deliberately be on the other side of it.
      </P>

      <H3>How it is paid</H3>
      <Bullets
        items={[
          <>
            <B>First in, first out.</B> The oldest entry is paid before any later one receives anything.
          </>,
          'Part-payments are normal. The front of the line takes whatever the refund pool has, and stays at the front until it is paid in full.',
          noDailyCap(cfg.dailyPoolSpendCapPct) ? (
            <>
              The refund pool receives <N>{refundShare}</N> of every deposit and pays it straight out to the front of
              the line as it arrives. Nothing is held back for a later day.
            </>
          ) : (
            <>
              The refund pool receives <N>{refundShare}</N> of every deposit, and pays out at most{' '}
              <N>{pct(cfg.dailyPoolSpendCapPct)}</N> of itself per day.
            </>
          ),,
          <>
            Payments under <N>{fmtUsd(cfg.minRefundPaymentUsd, { decimals: 0 })}</N> wait until there is more, unless
            that amount finishes the entry.
          </>,
          'A refund arrives as USDC in your Hyperliquid account, the same way a rescue does.',
        ]}
      />
      <Callout tone="warn" title="One large loss can hold the line">
        Entries are paid in full and in order, so a big liquidation at the front is settled completely before anyone
        behind it sees a cent. The{' '}
        <Link href="/queue" className={docLinkClass}>
          Queue page
        </Link>{' '}
        shows the order, what is owed ahead of you and the refund pool’s income over the last week, so you can judge
        the pace. There is no promised date.
      </Callout>

      <H3>Keeping your place</H3>
      <P>
        You have to hold at least {lowest} when your turn comes. If you do not, the entry is marked{' '}
        <B>Skipped</B>: it keeps its turn, is stepped over, and is paid as soon as you hold a tier again. An entry
        that stays skipped for {plural(cfg.pausedExpiryDays, 'day')} expires.
      </P>
      <DocTable
        caption="Queue entry statuses"
        minWidth="26rem"
        head={['Status', 'Meaning']}
        rows={[
          [<Pill key="s">Open</Pill>, 'Waiting in line, with a number. Number 1 is the entry the next payment goes to.'],
          [
            <Pill key="s" tone="warn">
              Skipped
            </Pill>,
            `The wallet is below ${lowest}. The entry keeps its turn but has no number while it is being passed over.`,
          ],
          [
            <Pill key="s" tone="lime">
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
  return (
    <DocSection
      id="pool"
      kicker="The pool"
      title="Where the money comes from"
      lead="Every dollar the pool spends was first paid as a trading fee on $PARRY. Nothing is minted and nothing is borrowed."
    >
      <Steps
        items={[
          {
            title: '$PARRY is traded on Montra',
            body: `The token’s own Uniswap v4 pool charges a ${pct(r.feePct)} fee on every buy and sell, paid in HYPE. The token contract itself has no tax.`,
          },
          {
            title: 'The creator share builds up',
            body: (
              <>
                Montra keeps 0.4%. The creator share, up to 2.6% of traded volume, is Parry’s income. It accrues on
                Elysium until it is claimed. The exact schedule is in{' '}
                <Ext href={`${MONTRA_URL}/docs`}>Montra’s docs</Ext>.
              </>
            ),
          },
          {
            title: 'Fees are moved to Hyperliquid',
            body: 'The HYPE is claimed and handed to Relay, a bridge, which delivers it as USDC to the pool’s payout wallet on Hyperliquid, usually within a couple of minutes. The team’s keeper does this on a schedule, or the team does it by hand. Either way the pool grows in steps, a little behind trading, not continuously.',
          },
          {
            title: 'The deposit is split',
            body: (
              <>
                The keeper sees the deposit arrive and splits it: <N>{share(cfg.protectionShare)}</N> to the protection
                pool for rescues, <N>{share(1 - cfg.protectionShare)}</N> to the refund pool for the queue.
              </>
            ),
          },
        ]}
      />
      <P>
        The{' '}
        <Link href="/shield" className={docLinkClass}>
          Shield page
        </Link>{' '}
        shows both balances, what was spent today and 30 days of income and spending. Fees still unclaimed on
        Elysium are listed separately, so nobody mistakes them for money already in the pool.
      </P>
      <Callout title="Two pools, one wallet">
        The protection pool and the refund pool are two ledgers inside one Hyperliquid wallet. On every loop the
        keeper checks that the two add up to the wallet’s real balance, and it stops sending if they do not.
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
      lead="You do not have to take the Shield page’s word for any of this."
    >
      <Bullets
        mark="yes"
        items={[
          <>
            <B>The payout wallet is public.</B> Its balance and every transfer out of it can be read on
            Hyperliquid’s explorer.{' '}
            {r.payoutAddress ? (
              <Ext href={`${HL_APP_URL}/explorer/address/${r.payoutAddress}`}>Open the wallet</Ext>
            ) : (
              'Its address is published here when the keeper goes live.'
            )}
          </>,
          <>
            <B>Every payment leaves a record.</B> Each rescue is stored with its Hyperliquid transaction hash, and
            every transfer out of the payout wallet, refunds included, is in that wallet’s public ledger.
          </>,
          <>
            <B>The rules are served, not just described.</B> The numbers on this page are read from{' '}
            <InlineCode>/v1/config</InlineCode> in the <Jump to="api">public API</Jump> when the page loads.
          </>,
          <>
            <B>Your own numbers come from Hyperliquid.</B> Account value, margin and liquidation price in the
            terminal are read from Hyperliquid directly and can be compared with its own app.
          </>,
        ]}
      />

      {/* On wide screens this card sits in the right-hand rail instead. */}
      <RulesCard r={r} className="max-w-md xl:hidden" />

      <Callout title="What is not on-chain">
        The rules are enforced by the keeper, a service the Parry team runs, not by a smart contract. The team can
        tune the numbers and can pause the Shield. What you can check independently is the money: what came in,
        what went out, and to whom.
      </Callout>
    </DocSection>
  );
}

/* ---------------------------------- the token ------------------------------- */

export function Token({ r }: { r: Rules }) {
  return (
    <DocSection
      id="token"
      kicker="$PARRY"
      title="The token"
      lead="Holding $PARRY is the whole membership. The balance in your wallet decides your tier."
    >
      <DocTable
        caption="$PARRY details"
        minWidth="24rem"
        head={['Property', 'Value']}
        rows={[
          ['Network', <span key="v">Elysium, chain ID <N>99901</N></span>],
          ['RPC', <InlineCode key="v">https://rpc.montramarkets.xyz</InlineCode>],
          ['Launched on', <Ext key="v" href={MONTRA_URL}>Montra</Ext>],
          ['Paired with', 'HYPE'],
          ['Pool fee', <span key="v"><N>{pct(r.feePct)}</N> on every buy and sell</span>],
          [
            'Contract',
            r.tokenAddress ? (
              <span key="v" className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <a
                  href={`${MONTRA_URL}/token/${r.tokenAddress}`}
                  target="_blank"
                  rel="noreferrer"
                  className="num text-[13px] break-all text-fog-100 hover:text-lime"
                >
                  {r.tokenAddress}
                </a>
                <CopyButton text={r.tokenAddress} />
              </span>
            ) : (
              <span key="v" className="text-fog-500">Published here at launch</span>
            ),
          ],
        ]}
      />
      <Bullets
        mark="yes"
        items={[
          'A plain ERC-20: no owner, no mint, no transfer tax, no blacklist.',
          'The whole supply is seeded as liquidity on Montra and locked.',
          'No staking and no lock-up. Tokens stay in your wallet and can be sold at any time.',
          'Tiers are a share of supply, so your tier does not move with the price.',
        ]}
      />
      {r.buyUrl && (
        <P>
          <Ext href={r.buyUrl}>Buy $PARRY on Montra</Ext>
        </P>
      )}
      <Callout tone="warn" title="The price risk is yours">
        $PARRY’s price is set by trading alone and can fall to almost nothing. The bag you hold to stay covered can
        lose more value than the cover is ever worth to you. Only the contract address shown on this page, once
        launched, is the real $PARRY.
      </Callout>
    </DocSection>
  );
}
