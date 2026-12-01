'use client';

import { AGENT_NAME, BUILDER, HL_APP_URL } from '@/lib/env';
import { B, Bullets, Callout, Code, DocSection, DocTable, Ext, H3, Jump, N, P } from '../parts';
import { pct, type Rules } from '../rules';

/** Market orders are sent with this much room; the terminal shows the same figure. */
const MARKET_SLIPPAGE_PCT = 2;

export function Terminal() {
  return (
    <DocSection
      id="terminal"
      kicker="Trading"
      title="The terminal"
      lead="The terminal is a front end to Hyperliquid’s order book. An order placed here is an ordinary Hyperliquid order, and it shows up in Hyperliquid’s own app like any other."
    >
      <DocTable
        caption="What the terminal does"
        minWidth="28rem"
        head={['Feature', 'How it works']}
        rows={[
          ['Markets', 'Hyperliquid’s perp markets, with a live chart, order book and trades.'],
          ['Order types', 'Market and limit, each with an optional reduce-only flag.'],
          [
            'Market orders',
            <>
              Sent as immediate-or-cancel with at most <N>{MARKET_SLIPPAGE_PCT}%</N> slippage from the best price. If
              the book cannot fill it inside that, the order is cancelled instead of filled badly.
            </>,
          ],
          ['Leverage', 'Set per market, up to that market’s maximum.'],
          [
            'Margin mode',
            <>
              Cross by default. Isolated is available and is labelled <B>Not shielded</B>.
            </>,
          ],
          ['Your account', 'Positions, open orders and fills, with a health meter that marks the Parry line.'],
          ['Smallest order', <>Hyperliquid’s minimum, <N>$10</N>.</>],
        ]}
      />

      <H3>Not in the terminal yet</H3>
      <P>
        Take-profit and stop-loss orders, TWAPs and other advanced order types, and deposits and withdrawals. Use{' '}
        <Ext href={HL_APP_URL}>Hyperliquid’s app</Ext> for those. Positions and orders made there are covered in
        exactly the same way.
      </P>

      <H3>Watch any account</H3>
      <P>
        Add an address to the terminal’s URL to see that account read-only: its positions, its health and where its
        Parry line sits. Nothing is needed from the owner, because Hyperliquid accounts are public.
      </P>
      <Code label="Watch mode">/trade/BTC?address=0x…</Code>
    </DocSection>
  );
}

export function Agent() {
  return (
    <DocSection
      id="agent"
      kicker="Trading"
      title="Enable trading"
      lead="Parry trades through a Hyperliquid API wallet: a key made in your browser that can place orders for your account and can do nothing else."
    >
      <Bullets
        items={[
          <>
            Pressing <B>Enable trading</B> asks your wallet for one signature. It registers a new key, named “
            {AGENT_NAME}”, on your Hyperliquid account.
          </>,
          <>
            The key can place and cancel orders and set leverage. <B>It cannot withdraw, transfer or move funds</B>{' '}
            in any way. That is a limit Hyperliquid enforces, not a promise from Parry.
          </>,
          'It is generated in your browser and kept in this browser’s storage. It is never sent to Parry’s servers.',
          'A new browser, a new device or cleared site data means pressing Enable trading again, which makes a fresh key.',
          <>
            To remove it, open Hyperliquid, go to More → API, and revoke the wallet named “{AGENT_NAME}”.
          </>,
        ]}
      />
      <Callout title="Treat the browser like a logged-in session">
        Anyone who can use this browser profile can trade with the key until you revoke it. They cannot withdraw,
        but they can open and close positions. On a shared computer, revoke the key when you are done.
      </Callout>
      <P>
        The Shield does not use this key and has no access to your account at all. It only reads public data and
        sends USDC to you. Details in <Jump to="rescues">How a rescue works</Jump>.
      </P>
    </DocSection>
  );
}

export function Fees({ r }: { r: Rules }) {
  // The builder fee is in tenths of a basis point: 10 is 0.01%.
  const builderPct = BUILDER ? BUILDER.fee / 1000 : 0;

  return (
    <DocSection
      id="fees"
      kicker="Trading"
      title="Fees"
      lead="What you pay, and to whom."
    >
      <DocTable
        caption="Fees"
        minWidth="28rem"
        head={['For', 'Cost']}
        rows={[
          ['Trading perps', 'Hyperliquid’s own maker and taker fees, paid to Hyperliquid.'],
          [
            'Using Parry',
            BUILDER ? (
              <>
                <N>{pct(builderPct, 3)}</N> of each order placed here, charged as a Hyperliquid builder fee that you
                approve once. Orders placed on Hyperliquid directly do not pay it.
              </>
            ) : (
              'Nothing. Parry adds no fee to your orders.'
            ),
          ],
          ['Rescues and refunds', 'Nothing. No fee is taken and nothing is repaid.'],
          [
            'Buying or selling $PARRY',
            <>
              The <N>{pct(r.feePct)}</N> pool fee on Montra. This is what funds the pool.
            </>,
          ],
          [
            'Network fees',
            <>
              None for trading: Hyperliquid orders are signed, not paid for. Buying $PARRY is an ordinary on-chain
              swap on Elysium, with that network’s own cost.
            </>,
          ],
        ]}
      />
      <P>
        Funding payments between longs and shorts are part of perps on Hyperliquid and are unrelated to Parry. The
        terminal’s market bar shows the current rate.
      </P>
    </DocSection>
  );
}
