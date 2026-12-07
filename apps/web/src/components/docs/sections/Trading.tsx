'use client';

import Link from 'next/link';
import { BRAND } from '@app/shared';
import { IS_TESTNET, ORDERLY_URL } from '@/lib/env';
import { usePublicMarkets } from '@/lib/venue/public';
import { fracPct, useDocMarket } from '../market';
import { B, Bullets, Callout, DocSection, DocTable, Ext, H3, Jump, N, P, Small, Steps, docLinkClass } from '../parts';
import { pct, plural, type Rules } from '../rules';

/**
 * Figures that are Orderly’s or the plan’s, not the pool’s, so the rule set
 * does not carry them. Each is quoted as measured or as planned, never as a rule.
 */
/** Orderly’s base taker fee, in percent. */
const ORDERLY_TAKER_PCT = 0.03;
/** What this front end plans to add for takers, in percent. */
const PLANNED_ADDED_PCT = 0.02;
/** Orderly’s fee on a withdrawal, in USDC, as measured. The terminal shows the live figure. */
const WITHDRAWAL_FEE_USDC = 1;
/** The cross-chain fee on a deposit, in SOL, as measured on mainnet. */
const DEPOSIT_FEE_SOL = '0.017 to 0.019';

/* -------------------------------- the terminal ------------------------------ */

export function Terminal({ r }: { r: Rules }) {
  const m = useDocMarket(r);
  const { markets } = usePublicMarkets();
  // The markets `ratesFor` names, and the top leverage of every other market the terminal lists, read from Orderly.
  const named = m.ratesFor === m.coin ? [m.coin] : m.coins;
  const others = (markets ?? [])
    .filter((x) => x.maxLeverage > 0 && !named.includes(x.coin))
    .map((x) => x.maxLeverage);
  const lo = Math.min(...others);
  const hi = Math.max(...others);
  // The top leverage most of them share, if more than half do.
  const counts = new Map<number, number>();
  for (const x of others) counts.set(x, (counts.get(x) ?? 0) + 1);
  const common = [...counts].sort((a, b) => b[1] - a[1])[0];
  const mostly = common && common[1] > others.length / 2 ? `, most of them at ${common[0]}×` : '';
  const top = `${m.ratesFor} ${m.ratesFor.includes(' and ') ? 'go' : 'goes'} up to ${m.maxLeverage}×`;
  const rest =
    others.length === 0
      ? ''
      : lo === hi
        ? ` The others stop at ${lo}×.`
        : ` The others stop between ${lo}× and ${hi}×${mostly}.`;

  return (
    <DocSection
      id="terminal"
      kicker="Trading"
      title="The terminal"
      lead="The terminal is a front end to Orderly, an order book shared by many front ends. An order placed here is an ordinary Orderly order, matched against orders from all of them. Collateral is USDC and stays in your own Orderly account."
    >
      <DocTable
        caption="What the terminal does"
        minWidth="30rem"
        head={['Part', 'What it does']}
        rows={[
          [
            'Markets',
            `The USDC perpetuals Orderly opens to every front end, each with a live chart, order book and recent trades. Markets that belong to a single front end are not listed. ${top}.${rest}`,
          ],
          ['Order types', 'Market and limit, each with an optional reduce-only switch.'],
          [
            'Order size',
            'In the coin or in USDC, with 25%, 50%, 75% and Max shortcuts. Clicking a price in the order book sets up a limit order at that price.',
          ],
          [
            'Before you send',
            'The order’s value, the margin it needs, an estimated liquidation price, the fee with the rate that applies to you, and for a market order the estimated slippage. Under those, one line says what the pool would do for the position.',
          ],
          [
            'Leverage and margin',
            <>
              Set per market: from 1× to the market’s maximum, on cross or isolated margin. A bar in the dialog shows
              where rescues stop: see <Jump to="leverage">Leverage and cover</Jump>.
            </>,
          ],
          [
            'Your balance',
            'Account value, what is free to trade or withdraw, and unrealised profit or loss, with the Deposit and Withdraw buttons.',
          ],
          [
            'Your cover',
            `A health meter that marks the ${BRAND.name} line, the room before liquidation, what a rescue could restore, and the rescues the position has left.`,
          ],
          [
            'Positions',
            `Size, value, entry, mark, liquidation price, the ${BRAND.name} line and profit or loss. Close asks for a second click, then closes the whole position at market.`,
          ],
          [
            'Orders and history',
            'Open orders can be cancelled. History lists filled orders with the fee and the realised profit or loss.',
          ],
          [
            'Chart',
            `Candles from one minute to one day, with lines for your entry and your liquidation price. On a cross position that a rescue can reach, a dashed line marks the ${BRAND.name} line.`,
          ],
        ]}
      />

      <H3>Not in the terminal</H3>
      <P>
        Take-profit and stop-loss orders, and any other order that waits for a trigger. To leave a position you close
        it by hand or rest a reduce-only limit order.
      </P>

      <H3>Everything for this account happens here</H3>
      <P>
        An account opened on {BRAND.name} belongs to {BRAND.name}. Another front end on{' '}
        <Ext href={ORDERLY_URL}>Orderly</Ext> shows the same wallet a different account, so deposits, withdrawals and
        trading for this one all go through this terminal. More in <Jump to="account">Your trading account</Jump> and{' '}
        <Jump to="funds">Deposits and withdrawals</Jump>.
      </P>

      <H3>Positions are public</H3>
      <P>
        Orderly publishes every open position. The{' '}
        <Link href="/radar" className={docLinkClass}>
          Radar page
        </Link>{' '}
        lists the ones on {BRAND.name} by how close each is to liquidation, holders and everyone else alike. The{' '}
        <Link href="/rescue" className={docLinkClass}>
          Rescue page
        </Link>{' '}
        shows the cover of any wallet you connect or paste.
      </P>
    </DocSection>
  );
}

/* ---------------------------- your trading account -------------------------- */

export function Account() {
  return (
    <DocSection
      id="account"
      kicker="Trading"
      title="Your trading account"
      lead="Trading needs an account on Orderly and a trading key. Your Solana wallet creates both with two signatures, and it stays the only thing that can withdraw."
    >
      <H3>Enable trading</H3>
      <Steps
        items={[
          {
            title: 'Connect a Solana wallet',
            body: 'The terminal lists the Solana wallets it finds in your browser, and links to Phantom, Solflare and Backpack if it finds none. On a phone, open this site inside the wallet app.',
          },
          {
            title: 'Press Enable trading',
            body: `Your wallet asks for two signatures. The first opens your Orderly account under ${BRAND.name}. The second registers a trading key made in this browser. Neither is a transaction and neither costs a fee.`,
          },
          {
            title: 'Expect a line of letters and digits',
            body: 'What the wallet shows you to sign is 64 letters and digits, not a readable sentence. That is the form in which Orderly asks a Solana wallet to sign. The same goes for a withdrawal.',
          },
        ]}
      />

      <H3>The trading key</H3>
      <Bullets
        items={[
          'It is made in your browser and kept in this browser’s storage.',
          <>
            It can place and cancel orders and set leverage. <B>It cannot withdraw.</B> A withdrawal needs your
            wallet’s own signature as well, and Orderly enforces that.
          </>,
          'It lasts up to a year. Then a new one is needed.',
          'A new browser, a new device or cleared site data means pressing Enable trading again. The account already exists, so that takes one signature and makes a fresh key.',
        ]}
      />

      <H3>What your wallet is asked for</H3>
      <DocTable
        caption="What each action asks of your wallet"
        minWidth="26rem"
        head={['Action', 'Your wallet']}
        rows={[
          ['Enable trading, first time', 'Two signatures'],
          ['Enable trading in another browser', 'One signature'],
          ['Deposit', 'One Solana transaction, which moves the USDC and pays the fee in SOL'],
          ['Withdraw', 'One signature'],
          ['Settle profit or loss', 'One signature'],
          ['Orders, cancels and leverage', 'Nothing: the trading key signs them'],
          ['Coming back in the same browser', 'Nothing'],
        ]}
      />

      <Callout title="One front end, one account">
        An Orderly account belongs to one front end: its id is made from your wallet address and the front end’s id.
        The account you open here is not the account the same wallet may have on another Orderly front end. Money and
        positions there do not show here, and <Jump to="coverage">cover</Jump> applies only to this one.
      </Callout>
      <Callout title="Treat the browser like a logged-in session">
        Anyone who can use this browser profile can trade with the key while it is stored there. They cannot
        withdraw, but they can open and close positions. On a shared computer, clear this site’s data when you are
        done.
      </Callout>
      <P>
        The pool does not use this key and has no access to your account. It reads public data, and it sends USDC.
        Details in <Jump to="rescues">How a rescue works</Jump>.
      </P>
    </DocSection>
  );
}

/* -------------------------- deposits and withdrawals ------------------------ */

export function Funds({ r }: { r: Rules }) {
  const { cfg } = r;
  return (
    <DocSection
      id="funds"
      kicker="Trading"
      title="Deposits and withdrawals"
      lead="Collateral is USDC. It moves between your Solana wallet and your trading account through the terminal, in both directions."
    >
      <H3>Deposit</H3>
      <P>
        Press Deposit, enter an amount and confirm the transaction in your wallet. The USDC goes into Orderly’s vault
        on Solana, and a cross-chain message tells Orderly to credit your trading account.
      </P>
      <DocTable
        caption="Deposits"
        minWidth="26rem"
        head={['', 'Deposit']}
        rows={[
          [
            'Cost',
            <>
              A network and cross-chain fee in SOL, shown before you confirm. On mainnet it measured about{' '}
              <N>{DEPOSIT_FEE_SOL} SOL</N>. Orderly charges nothing for a deposit, and neither does {BRAND.name}.
            </>,
          ],
          [
            'Time',
            'Usually under a minute. Measured deposits typically took about 26 seconds. It counts as margin once Orderly has credited it.',
          ],
          ['You need', 'USDC to deposit, and some SOL in the same wallet for the fee.'],
        ]}
      />

      <H3>Withdraw</H3>
      <P>
        Press Withdraw and enter an amount. Your wallet signs the request, because the trading key cannot. The USDC
        arrives in the same Solana wallet.
      </P>
      <DocTable
        caption="Withdrawals"
        minWidth="26rem"
        head={['', 'Withdrawal']}
        rows={[
          [
            'Cost',
            <>
              Orderly’s fee, <N>{WITHDRAWAL_FEE_USDC} USDC</N> when measured, taken from the amount: ask for 5 and 4
              arrive. The dialog shows the fee and what you will receive.
            </>,
          ],
          ['Time', 'Usually within a few minutes. In test runs it took about half a minute.'],
          [
            'How much',
            'The dialog shows what is free to withdraw. Margin behind open positions stays where it is.',
          ],
          [
            'Unsettled profit or loss',
            'Shown in the dialog with a Settle button when there is any. Settling takes one signature from your wallet.',
          ],
        ]}
      />
      <Callout tone="warn" title="A withdrawal can cost you your cover">
        Withdrawing within {plural(cfg.postRescueWatchHours, 'hour')} of a rescue suspends cover for{' '}
        {plural(cfg.suspensionDays, 'day')}, and collateral withdrawn in the {plural(cfg.outflowLookbackHours, 'hour')}{' '}
        before a rescue is taken off it. A rescue is margin for the position, not money to take out. See{' '}
        <Jump to="withdrawals">Withdrawals and leverage</Jump>.
      </Callout>
      {IS_TESTNET && (
        <Small>
          This site is running on Orderly’s test network, where nothing is real money. The deposit dialog has a link
          that asks Orderly for test USDC. That tap is often empty.
        </Small>
      )}
    </DocSection>
  );
}

/* ----------------------------------- fees ---------------------------------- */

export function Fees({ r }: { r: Rules }) {
  const m = useDocMarket(r);
  const fundingHours = m.rules?.fundingHours;

  return (
    <DocSection id="fees" kicker="Trading" title="Fees" lead="What you pay, and to whom.">
      <DocTable
        caption="Fees"
        minWidth="30rem"
        head={['For', 'Cost']}
        rows={[
          [
            'Trading',
            <>
              Orderly’s fee and {BRAND.name}’s fee on top, charged as one fee on each fill. Orderly’s base taker fee
              is <N>{pct(ORDERLY_TAKER_PCT)}</N>. {BRAND.name} plans to add <N>{pct(PLANNED_ADDED_PCT)}</N> for
              takers, and that figure can change. The order form shows the fee and your account’s rate before you
              send.
              {IS_TESTNET && ' On the test network the rates are Orderly’s test rates, not these.'}
            </>,
          ],
          [
            'Funding',
            `Paid between longs and shorts on Orderly${
              fundingHours ? `, every ${plural(fundingHours, 'hour')} on ${m.coin}` : ''
            }. None of it goes to ${BRAND.name}. The market bar shows the rate and the time to the next payment.`,
          ],
          [
            'Liquidation',
            `Orderly takes ${fracPct(m.liquidationFee)} of the liquidated size on ${m.ratesFor}. Other markets have their own rate. A refund counts this fee as part of the loss.`,
          ],
          [
            'Deposit',
            <>
              A network and cross-chain fee in SOL, about <N>{DEPOSIT_FEE_SOL} SOL</N> when measured.
            </>,
          ],
          [
            'Withdrawal',
            <>
              <N>{WITHDRAWAL_FEE_USDC} USDC</N> to Orderly, taken from the amount.
            </>,
          ],
          ['Orders', 'No network fee. Orders are signed by the trading key, not sent as transactions.'],
          ['Rescues and refunds', 'Nothing. No fee is taken and nothing is repaid.'],
          [
            `Buying or selling ${BRAND.cashtag}`,
            <>
              The <N>{pct(r.feePct)}</N> pool fee, taken in SOL, plus Solana’s network fee. This is what funds the
              pool.
            </>,
          ],
        ]}
      />
      <P>
        {BRAND.name}’s part of the trading fee goes to the pool: see{' '}
        <Jump to="pool">Where the money comes from</Jump>.
      </P>
    </DocSection>
  );
}
