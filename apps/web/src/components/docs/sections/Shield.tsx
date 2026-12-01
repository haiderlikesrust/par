'use client';

import Link from 'next/link';
import type { ReasonCode } from '@parry/shared';
import { TierPill } from '@/components/ui/primitives';
import { fmtCompact, fmtUsd, fmtUsdCompact } from '@/lib/format';
import { REASON_TEXT, noDailyCap } from '@/lib/shield';
import { RescueCalculator } from '../RescueCalculator';
import { B, Bullets, Callout, DocSection, DocTable, Formula, H3, Jump, N, P, Small, Terms, docLinkClass } from '../parts';
import { accountTypes, coversEveryMarket, noDollarCap, pct, plural, share, shareWords, trim, type Rules } from '../rules';

/* ---------------------------- how a rescue works --------------------------- */

export function Rescues({ r }: { r: Rules }) {
  const { cfg } = r;
  // How close to liquidation the ratio test alone would fire on a 40× market.
  const ratioOnlyAt40 = ((1 / cfg.triggerRatio - 1) / 80) * 100;
  // Above this maximum leverage, the buffer target would pass twice the maintenance margin.
  const ceilingFrom = Math.round(100 / (2 * cfg.targetBufferPct));

  return (
    <DocSection
      id="rescues"
      kicker="The Shield"
      title="How a rescue works"
      lead="A rescue is a plain USDC transfer on Hyperliquid, from the pool’s wallet to yours, sent just before your account would be liquidated."
    >
      <H3>What the keeper watches</H3>
      <P>
        The keeper is the service that runs the Shield. For every holder it reads three public numbers about their
        cross-margin account from Hyperliquid:
      </P>
      <Terms
        items={[
          { term: 'Account value', body: 'Your collateral plus unrealised profit and loss.' },
          {
            term: 'Maintenance margin',
            body: 'The least Hyperliquid requires you to keep for your open positions. Fall below it and you are liquidated.',
          },
          { term: 'Position size', body: 'The total dollar value of your open cross positions, also called notional.' },
        ]}
      />
      <P>From those it works out two measures of how close you are:</P>
      <Formula
        rows={[
          { name: 'price buffer', equals: '(account value − maintenance margin) ÷ position size' },
          { name: 'margin ratio', equals: 'maintenance margin ÷ account value' },
        ]}
      />
      <P>
        The price buffer is how far the market can still move against you before liquidation, as a percentage. The
        margin ratio climbs toward 1, and liquidation happens when it gets there.
      </P>

      <H3>When it fires</H3>
      <P>A rescue fires as soon as either of these is true:</P>
      <Bullets
        items={[
          <>
            the price buffer is <N>{pct(cfg.triggerBufferPct)}</N> or less
          </>,
          <>
            the margin ratio is <N>{trim(cfg.triggerRatio)}</N> or more
          </>,
        ]}
      />
      <P>
        That point is the <B>Parry line</B>, and the health meter in the terminal marks it. Two tests are needed
        because one alone is too late somewhere: on a 40× market a ratio of {trim(cfg.triggerRatio)} is only about{' '}
        {pct(ratioOnlyAt40)} from liquidation, so the buffer test fires first there, while on low-leverage markets
        the ratio test does.
      </P>

      <H3>How much is sent</H3>
      <P>Enough to restore real room. The top-up lifts the account to whichever of these is larger:</P>
      <Bullets
        items={[
          <>
            a price buffer of <N>{pct(cfg.targetBufferPct)}</N>
          </>,
          <>
            a margin ratio of <N>{trim(cfg.targetRatio)}</N>
          </>,
        ]}
      />
      <P>
        There is one ceiling: account value is never lifted past <B>twice the maintenance margin</B>. That is the
        initial margin at a market’s maximum leverage, and anything above it could be withdrawn or used to open more
        size. The pool pays for staying alive, not for new risk. On markets with a maximum leverage above about{' '}
        {ceilingFrom}×, the ceiling is the amount that gets sent.
      </P>
      <P>
        Top-ups below {fmtUsd(cfg.minTopUpUsd, { decimals: 0 })} are not sent. The{' '}
        <Jump to="calculator">calculator</Jump> below works a position through these rules.
      </P>

      <H3>Where it lands</H3>
      <P>
        The transfer arrives in your Hyperliquid account and raises its cross-margin value at once, which moves your
        liquidation price away. <B>It is not a loan.</B> Once it lands it is your money: nothing is owed back and
        nothing is deducted later.
        {r.unifiedAccounts === 'cover' &&
          ' On a unified account it arrives as USDC in your spot balance, which Hyperliquid counts as collateral for cross positions.'}
      </P>

      <H3>How fast</H3>
      <P>The closer an account is to the Parry line, the more often it is read:</P>
      <DocTable
        caption="How often the keeper reads an account"
        minWidth="24rem"
        head={['Account', 'Read from Hyperliquid']}
        rows={[
          ['No open cross positions', <N key="a">every 10 minutes</N>],
          ['Open positions, plenty of room', <N key="b">every 2 minutes</N>],
          ['Getting close', <N key="c">every 10 seconds</N>],
          ['At the edge', <N key="d">every 3 seconds</N>],
        ]}
      />
      <P>
        Between reads, every watched position is re-estimated once a second from live prices, and an account that
        drifts toward danger is moved up straight away. A transfer is only ever decided on a reading taken from
        Hyperliquid less than two seconds earlier, never on an estimate.
      </P>
      <Callout tone="warn" title="It can lose the race">
        On a 40× market, {pct(cfg.triggerBufferPct)} can disappear inside a single candle. If the liquidation engine
        gets there first, the position is gone and the loss goes to the <Jump to="queue">refund queue</Jump> instead.
      </Callout>
    </DocSection>
  );
}

/* -------------------------------- calculator ------------------------------- */

export function CalculatorSection({ r }: { r: Rules }) {
  return (
    <DocSection
      id="calculator"
      kicker="The Shield"
      title="Rescue calculator"
      lead="Put in a position and see where the Parry line sits and what a rescue would send. It runs the same sizing code the keeper does."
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
      kicker="The Shield"
      title="Tiers"
      lead="Your tier is set by how much $PARRY you hold. It decides one thing: how many times a single position is rescued before it is left to the refund queue."
    >
      <DocTable
        caption="Tiers"
        head={['Tier', 'Hold at least', 'Rescues per position', 'Dollar limit']}
        rows={r.tiers.map((t) => [
          <TierPill key="t" tier={t.id} />,
          <span key="h">
            <N>{trim(t.minSupplyPct, 4)}%</N> of supply
            {t.minTokens != null && (
              <span className="block text-[13px] text-fog-500">
                {fmtCompact(t.minTokens)} PARRY{t.minUsd != null ? ` · ${fmtUsdCompact(t.minUsd)}` : ''}
              </span>
            )}
          </span>,
          t.rescuesPerPosition == null ? (
            <span key="r" className="font-medium text-lime">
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
        The team can tune these numbers; this table always shows the ones in force.
      </Small>

      <H3>What counts as one position</H3>
      <Bullets
        items={[
          'A position is one market in one wallet: your BTC position, your ETH position.',
          'The count starts when the position opens. Closing it, or flipping it from long to short, starts a new count.',
          'A rescue tops up the whole cross account, so with several positions open it is counted against the largest one.',
          <>
            When a position has used its rescues the keeper stops topping it up. If it is then liquidated, the loss
            joins the <Jump to="queue">refund queue</Jump>.
          </>,
          ...(anyUnlimited
            ? [
                <>
                  Unlimited means no count, not no limit: every rescue still has to fit the pool’s{' '}
                  <Jump to="pacing">pacing</Jump>.
                </>,
              ]
            : []),
        ]}
      />

      <H3>How your tier is read</H3>
      <P>
        Straight from the chain. The keeper follows every $PARRY transfer on Elysium, so it knows each wallet’s
        balance. There is nothing to stake, register or claim.
      </P>
      <Bullets
        items={[
          immediate ? (
            <>
              <B>Cover starts immediately.</B> As soon as the tokens are in your wallet you hold the tier, with no
              waiting period.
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
          `Selling or moving tokens changes your tier as soon as the transfer confirms. Drop below ${lowest} and cover stops.`,
          uncapped ? (
            <>
              <B>There is no weekly or monthly dollar limit.</B> What a wallet can receive is bounded only by its
              rescue count and the pool’s pacing.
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
  const everyMarket = coversEveryMarket(r);
  const types = accountTypes(r);

  return (
    <DocSection
      id="coverage"
      kicker="The Shield"
      title="What is covered"
      lead="A rescue needs three things to line up: the right kind of position, a market the pool covers, and an account type the keeper can read."
    >
      <div className="grid gap-4 md:grid-cols-2">
        <div className="rounded-lg border border-lime/25 bg-lime-900/30 p-5">
          <div className="eyebrow text-lime">Rescued</div>
          <div className="mt-4">
            <Bullets
              mark="yes"
              items={[
                'Cross-margin positions',
                everyMarket ? 'Every Hyperliquid perp market' : `Positions in the ${cfg.coveredCoins.length} covered markets below`,
                `Hyperliquid accounts in ${types} mode`,
                'Positions opened anywhere on Hyperliquid: this terminal, Hyperliquid’s app, the API',
              ]}
            />
          </div>
        </div>
        <div className="rounded-lg border border-ink-600 bg-ink-850 p-5">
          <div className="eyebrow">Not rescued</div>
          <div className="mt-4">
            <Bullets
              mark="no"
              items={[
                'Isolated positions',
                r.unifiedAccounts === 'cover' ? 'Portfolio-margin accounts' : 'Unified and portfolio-margin accounts',
                'Builder-deployed (HIP-3) markets, sub-accounts and vaults',
                ...(everyMarket
                  ? []
                  : [`Accounts with less than ${share(cfg.minCoveredNotionalShare)} of their cross exposure in covered markets`]),
                `Positions opened or added to in the last ${plural(cfg.seasoningMinutes, 'minute')}`,
              ]}
            />
          </div>
        </div>
      </div>

      {!everyMarket && (
        <>
          <H3>Covered markets</H3>
          <ul className="flex flex-wrap gap-2">
            {cfg.coveredCoins.map((c) => (
              <li key={c}>
                <Link
                  href={`/trade/${c}`}
                  className="num inline-flex h-8 items-center rounded-sm border border-ink-600 bg-ink-850 px-3 text-[13px] text-fog-100 transition-colors hover:border-lime/50 hover:text-lime"
                >
                  {c}
                </Link>
              </li>
            ))}
          </ul>
          <P>
            Only deep markets are covered. A thin order book can be pushed around, and if the pool covered every
            market someone could move a small one against their own position and collect. Positions in other
            markets are fine to hold, as long as at least {share(cfg.minCoveredNotionalShare)} of the account’s cross
            exposure is in covered ones.
          </P>
        </>
      )}

      <H3>Why isolated positions are left out</H3>
      <P>
        Hyperliquid lets only the owner add margin to an isolated position. A transfer from the pool lands in the
        cross account and cannot reach it, so there is nothing a rescue can do. The terminal labels isolated mode{' '}
        <B>Not shielded</B> for that reason.
        {cfg.refundIsolated
          ? ' An isolated position that is liquidated can still join the refund queue.'
          : ' Liquidated isolated positions are not refunded either.'}
      </P>

      <H3>The {trim(cfg.seasoningMinutes)}-minute rule</H3>
      <P>
        A position has to be seen by the keeper at least {plural(cfg.seasoningPolls, 'time')} and go{' '}
        {plural(cfg.seasoningMinutes, 'minute')} without growing before it can be rescued. Adding size restarts the
        clock. It stops a position being opened right at the edge of liquidation just to draw a top-up.
      </P>
    </DocSection>
  );
}

/* ----------------------------- pacing and limits --------------------------- */

export function Pacing({ r }: { r: Rules }) {
  const { cfg } = r;
  const uncapped = noDollarCap(r);
  const halfRule = cfg.minRescueSharePct > 0;
  // The most a position can need, as a share of the pool, and still be rescued.
  const largestNeedPct = halfRule ? (cfg.maxRescuePoolPct * 100) / cfg.minRescueSharePct : 0;
  const unpaced = noDailyCap(cfg.dailyPoolSpendCapPct);

  return (
    <DocSection
      id="pacing"
      kicker="The Shield"
      title="Pacing and limits"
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
            ? ['One day', 'No limit', 'Each pool can pay out all it holds. Refunds go out as fees come in; nothing is held back for a later day.']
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
                  'A rescue that a limit has cut down is only sent if it still does that much of the job.',
                ],
              ]
            : []),
          ['Smallest top-up', <N key="v">{fmtUsd(cfg.minTopUpUsd, { decimals: 0 })}</N>, 'Anything smaller is not worth a transfer.'],
          [
            'Per wallet',
            uncapped ? 'None' : 'Set per tier',
            uncapped ? 'No weekly or monthly dollar limit applies.' : <>See <Jump to="tiers">Tiers</Jump>.</>,
          ],
          [
            'Payout wallet',
            'Set by the team',
            'Hard caps on a single transfer and on what one wallet can be sent in a day, enforced by the signer whatever the rules say.',
          ],
        ]}
      />

      <H3>Generously or not at all</H3>
      <P>
        When a limit trims a rescue, the keeper checks whether what is left is still worth sending.{' '}
        <B>Nothing is sent</B> if it is{' '}
        {halfRule && <>less than {shareWords(cfg.minRescueSharePct)} of the full top-up, or if it is </>}so small that
        the account would still be sitting on the Parry line afterwards. That money would buy a few seconds and then
        be gone. The position is left to the refund queue, and the Shield page says so.
      </P>

      <H3>Very large positions wait for the pool</H3>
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
        The <Jump to="calculator">calculator</Jump> shows the largest position the pool can rescue on each market
        right now.
      </P>

      <H3>When the Shield pauses</H3>
      <P>The keeper stops sending, and says why on the Shield page, when:</P>
      <Bullets
        items={[
          'price or account data from Hyperliquid is stale',
          'its two pools do not add up to the payout wallet’s real balance',
          'a transfer has had no definite outcome for ten minutes',
          'the token balances it has indexed do not add up to the supply',
          'the team has switched transfers off',
        ]}
      />
      <P>Accounts are still watched during a pause. Only transfers stop.</P>
    </DocSection>
  );
}

/* -------------------------------- withdrawals ------------------------------ */

export function Withdrawals({ r }: { r: Rules }) {
  const { cfg } = r;
  return (
    <DocSection
      id="withdrawals"
      kicker="The Shield"
      title="Withdrawals"
      lead="The pool replaces margin the market took. It does not replace margin you took out yourself."
    >
      <DocTable
        caption="How withdrawals affect cover"
        head={['If you withdraw collateral', 'Then']}
        minWidth="28rem"
        rows={[
          [
            <span key="a" className="whitespace-normal">
              in the {plural(cfg.outflowLookbackHours, 'hour')} before a rescue
            </span>,
            'The amount is subtracted from the top-up. If you took out more than the rescue would send, nothing is sent.',
          ],
          [
            <span key="b" className="whitespace-normal">
              in the {plural(cfg.postRescueWatchHours, 'hour')} after a rescue
            </span>,
            <>
              Cover is <B>suspended for {plural(cfg.suspensionDays, 'day')}</B>. Liquidations during a suspension are
              not queued for refund.
            </>,
          ],
        ]}
      />
      <P>
        A withdrawal here means moving USDC out of your trading collateral yourself: off Hyperliquid, to another
        address, to a sub-account or vault, or from perps to spot on a standard account. Trading losses, fees and
        funding are not withdrawals, and neither is anything coming in.
      </P>
      <Callout title="If you need the money">
        Close or reduce the position first. An account with no position at risk is not being rescued, so there is
        nothing for a withdrawal to offset.
      </Callout>
    </DocSection>
  );
}

/* ------------------------------ status messages ---------------------------- */

const STATUS_ROWS: { code: ReasonCode; name: string; todo: string }[] = [
  { code: 'OK', name: 'Shielded', todo: 'Nothing. You are covered.' },
  { code: 'NOT_HOLDER', name: 'Not a holder', todo: 'Hold at least the lowest tier’s amount in the wallet you trade with.' },
  { code: 'HOLD_TOO_SHORT', name: 'Warming up', todo: 'Wait. The Shield page shows when cover starts.' },
  { code: 'UNSEASONED', name: 'Position too new', todo: 'Wait a few minutes without adding size.' },
  { code: 'ISOLATED_ONLY', name: 'Isolated only', todo: 'Switch the market to cross margin.' },
  { code: 'UNCOVERED_MARKETS', name: 'Uncovered markets', todo: 'Keep most of your cross exposure in covered markets.' },
  { code: 'UNSUPPORTED_ACCOUNT_MODE', name: 'Account type not covered', todo: 'Use a standard or unified account on Hyperliquid.' },
  { code: 'RESCUE_LIMIT', name: 'Rescues used', todo: 'Add margin or reduce the position yourself. A new position gets a new count.' },
  { code: 'FUTILE', name: 'Too large for the pool', todo: 'Add margin or reduce the position yourself.' },
  { code: 'SELF_INFLICTED', name: 'Withdrawal offset', todo: 'Put the collateral back, or reduce the position.' },
  { code: 'SUSPENDED', name: 'Suspended', todo: 'Wait for the suspension to end. The Shield page shows the date.' },
  { code: 'TOO_SMALL', name: 'Too small', todo: 'Nothing. The account needs less than the smallest transfer.' },
  { code: 'NO_BUDGET', name: 'Budget used', todo: 'Wait for the budget window to roll over.' },
  { code: 'POOL_EMPTY', name: 'Pool empty', todo: 'Manage the position yourself until fees refill the pool.' },
  { code: 'DAILY_CAP', name: 'Daily limit reached', todo: 'Manage the position yourself. The limit frees up within a day.' },
  { code: 'STALE_DATA', name: 'Waiting for data', todo: 'Usually clears in seconds.' },
  { code: 'NOT_LAUNCHED', name: 'Token not launched', todo: 'Nothing yet. Cover starts when $PARRY is live and you hold a tier.' },
  { code: 'PAUSED', name: 'Shield paused', todo: 'Manage the position yourself until transfers resume.' },
];

export function Statuses() {
  return (
    <DocSection
      id="statuses"
      kicker="The Shield"
      title="Status messages"
      lead={
        <>
          The{' '}
          <Link href="/shield" className={docLinkClass}>
            Shield page
          </Link>{' '}
          always says where a wallet stands and why. These are all the answers it can give.
        </>
      }
    >
      <ul className="divide-y divide-ink-700/70 border-y border-ink-700/70">
        {STATUS_ROWS.map((s) => (
          <li key={s.code} className="grid gap-x-6 gap-y-1.5 py-4 md:grid-cols-[13rem_1fr]">
            <div>
              <div className="text-[15px] font-medium text-fog-100">{s.name}</div>
              <code className="num text-[11px] tracking-wide text-fog-500">{s.code}</code>
            </div>
            <div>
              <p className="text-sm leading-relaxed text-fog-300">{REASON_TEXT[s.code]}</p>
              <p className="mt-1.5 text-[13px] leading-relaxed text-fog-500">
                <span className="text-fog-400">What to do:</span> {s.todo}
              </p>
            </div>
          </li>
        ))}
      </ul>
      <Small>
        The code under each name is what the <Jump to="api">public API</Jump> returns in a wallet’s{' '}
        <span className="num">reason</span> field.
      </Small>
    </DocSection>
  );
}
