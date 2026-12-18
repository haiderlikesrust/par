# Liftd

Perps with a safety net: a perpetuals terminal on Orderly, with a fee-funded pool that steps in when a holder of `$LIFTD` is about to be liquidated.

- Holders trade on the Liftd terminal from a Solana wallet. The keeper watches every account opened through it.
- When a holder's cross-margin position gets close to liquidation, the pool adds USDC margin to their account (a **rescue**).
- If they are liquidated anyway, the loss joins a first-in-first-out **refund queue** that is paid as fees arrive.
- The pool is funded by pump.fun's creator fee on every buy and sell of `$LIFTD` (0.3% on the bonding curve, taken in SOL), and by the terminal's trading fee. The coin launches on pump.fun and moves to its own PumpSwap pool when the curve is bought out.
- Everything is on Solana: the token, the pools' USDC, the refunds.

> Rescues are best-effort. Refunds are paid as fees arrive. Nothing here is a guarantee, and the site says so everywhere.

Parry, the earlier version on Hyperliquid, lives on the `main` branch and is a separate deployment. Liftd (first built as Mayday) is the `mayday` branch.

## Quick start

```bash
pnpm install
pnpm dev
```

- Web app: <http://localhost:3000>
- Keeper API: <http://localhost:8787/v1/health>

With no configuration the keeper runs in **demo** mode: seeded sample holders, rescues and a refund queue, clearly labelled as sample data in the UI. The terminal talks to Orderly's **test network** unless `NEXT_PUBLIC_VENUE_NETWORK=mainnet` is set. The test network's order book updates slowly (a couple of times in ten seconds); mainnet's updates about five times a second.

## What is in the repo

```
apps/web         Next.js site: landing, terminal, Radar, Rescue, refund queue, docs
apps/keeper      Node service: lists holders, watches accounts, sends rescues and refunds, collects fees, serves a read API
packages/shared  The rules and the maths (tiers, margin, top-up sizing, FIFO queue) with tests
docs             INTEGRATION.md (every fact about Orderly, Solana, pump.fun, Jupiter and how it was checked),
                 DOKPLOY.md (deploying), LAUNCH.md (the launch checklist)
promo            The old Parry promo film (Remotion). Not rebranded
```

| Command | What it does |
| --- | --- |
| `pnpm dev` | Web app and keeper together |
| `pnpm dev:web` / `pnpm dev:keeper` | One at a time |
| `pnpm test` | All unit tests |
| `pnpm typecheck` | TypeScript across the workspace |
| `pnpm lint` | ESLint for the web app |
| `pnpm build` | Production build of the web app |
| `pnpm --filter @app/keeper smoke` | A read-only check of every outside service the keeper uses. Holds no key, signs nothing |

## How protection works

All numbers live in one place, [`packages/shared/src/config.ts`](packages/shared/src/config.ts), and can be overridden with a JSON file (`RULES_CONFIG`).

| Rule | Default |
| --- | --- |
| Tiers | Bronze ≥ 0.1% of supply · Silver ≥ 1% · Gold ≥ 2% |
| Rescues per position | Bronze 2 · Silver 5 · Gold unlimited. A position that has used its rescues is left to the refund queue |
| Dollar limit per wallet | None. The pool is the only budget (`weeklyCapUsd` per tier and `bagValueCapPct` can add one) |
| Who is covered | The wallet that holds `$LIFTD`, on its account opened through the Liftd terminal, cross margin, in every market the terminal lists |
| Rescue fires | When the account is about 1.2% from liquidation. Earlier than you might expect, because a top-up takes about half a minute to land. At a very high leverage setting, where a top-up could restore less than 2.4%, it fires when half of that room is left: 0.2% from liquidation at 100× on BTC, ETH and SOL |
| Rescue size | Restores up to 3% of room, never more than the trader's own required margin, so it cannot be withdrawn at that moment |
| Leverage | A rescue is sent at every leverage setting, 100× included. The higher the setting, the less it can restore: 0.4% of room at 100× on BTC, ETH and SOL, so a fast move often gets there first and the loss goes to the refund queue. (`minRestoredBufferPct` can bring back a cut-off: at 2.4 no rescue is sent above 33× there) |
| Pacing | One rescue takes at most 25% of the protection pool. No daily limit |
| After a rescue | Raising leverage or withdrawing within 72 hours suspends cover for 30 days |
| Isolated positions | Not rescued; refunded |
| Refund owed | The loss on the liquidated size from average entry to the price at liquidation, plus the liquidation fee, less recent top-ups |
| Refund paid | USDC straight to the holder's Solana wallet, first in, first out |
| Fee split | 70% protection pool, 30% refund pool |
| Safety stops | The keeper pauses on stale data, an accounting mismatch, or too little SOL for fees |

The tier numbers are placeholders. Set them once the token's supply, price and volume are known.

### What you should know before running it with money

- **At 100× the pool refunds; it rarely rescues.** A rescue needs room and about half a minute. Both exist at roughly 30× and below.
- **No per-wallet limit means refunds can be farmed** with a long in one wallet and a short in another. The switches that close this are `weeklyCapUsd` per tier, `bagValueCapPct`, `minHoldHours` and `rampDays`.
- **A rescue can be taken out** by raising leverage afterwards. That costs the wallet 30 days of cover; it is not prevented.
- **A rescue that lands after the liquidation is a gift.** The money takes 26 to 60 seconds and cannot be recalled.
- **The payment limits are real limits.** `MAX_SEND_USD` (the most in one payment, default $1,000) and `MAX_DEST_DAILY_USD` (the most one wallet can be sent in any 24 hours, default $3,000) cap what the payout wallet will send whatever the rules say. `MAX_GLOBAL_DAILY_USD` adds an overall daily limit; the default is none. Raise them as the float grows.
- **Orderly is small.** Large orders move the price, and everything depends on Orderly and its cross-chain messaging working.
- **The fee exists only on the coin's pump.fun curve and its PumpSwap pool.** Trades of `$LIFTD` in a pool somebody else opens pay nothing.
- **Legal.** Whether a token-funded refund scheme needs sign-off where you operate is yours to check.

## Keeper modes

Set `KEEPER_MODE` in `.env` (copy [`.env.example`](.env.example)).

| Mode | What it does | Needs |
| --- | --- | --- |
| `demo` (default) | Sample data, no network, no keys | Nothing |
| `dry-run` | Watches real accounts and records what it *would* send. Sends nothing | `BROKER_ID` on mainnet; `TOKEN_ADDRESS`, or a `WATCHLIST` of wallets to practise on |
| `live` | Sends real USDC | `BROKER_ID`, `SOLANA_RPC_URL`, `PAYOUT_ADDRESS`, `PAYOUT_PRIVATE_KEY`, and `TOKEN_ADDRESS` once the token exists |

**Before the token launches.** Leave `TOKEN_ADDRESS` empty in `dry-run` or `live` and the keeper and the API still run. There are no holders, so nothing is watched and nothing is sent, and a banner on every page says `$LIFTD` has not launched yet. On launch day you create the coin on pump.fun from the dev wallet, then put its address in `TOKEN_ADDRESS` (in `keeper` and `api`) and the dev wallet's key in `COLLECTOR_PRIVATE_KEY` (in `keeper` only, live mode), and restart. That is all: the keeper reads the dev wallet's address from its key and starts claiming.

In `live`, run the two processes separately so a signing key never shares a process with the public API:

```bash
pnpm --filter @app/keeper keeper   # holds the keys, no open port
pnpm --filter @app/keeper api      # read-only API, no key
```

**Stopping it.** Create the kill file (`KILL` by default, next to where the keeper runs) and every payment and every fee collection stops at once. Delete it to resume.

**When it pauses itself**, it says why on the Rescue page and in its log. A payment with no definite outcome clears by itself once the chain settles it; if it never does, check a Solana explorer and start once with `KEEPER_RESOLVE_SEND=<id>:confirmed` or `<id>:rejected`. Pools that do not equal the payout wallet's balance clear only by you: find out why, then start once with `KEEPER_RESUME=1`.

**How it works inside, briefly.** Every payment is built, simulated and checked to the unit, then written to the database with its signature and expiry *before* it is sent. Landed means paid. Only a payment that two separate RPC providers agree can never land may be made again. Nothing is paid twice. A database from the Parry keeper is refused: Liftd starts from a fresh one.

## Moving fees into the pool

pump.fun pays the coin's creator fee, in SOL, to the wallet the coin was created from (the **dev wallet**). It waits in that wallet's creator vault on pump.fun until it is claimed: the bonding curve's vault, and after graduation also a vault on PumpSwap. Newer trades leave part of it on the curve or in the pool first, until a sweep moves it into the vault. The keeper needs only the coin's address (`TOKEN_ADDRESS`) and works out the curve, the pool and both vaults itself. With `COLLECTOR=on` it moves the fees by itself:

1. **It claims** the SOL once at least `COLLECT_MIN_SOL` is waiting (it looks every `COLLECT_EVERY_MINUTES`): one transaction sweeps what is waiting on the curve and in the pool, and empties both vaults into the dev wallet.
2. **It swaps** the SOL for USDC through Jupiter, in swaps of at most `COLLECT_MAX_ORDER_USD`. The USDC is paid **straight into the payout wallet**; it never rests in the collector wallet.
3. The keeper sees the USDC arrive and splits it 70/30 between the two pools.

This uses a second wallet, the **collector wallet**: the dev wallet the coin was launched from, which pump.fun pays as the coin's creator. It is the only key that ever signs a transaction somebody else (Jupiter) wrote most of, which is why it is never the payout wallet. Each claim is simulated first and is signed only if it writes to no account outside a fixed list, calls only pump.fun's, Solana's and the token programs, and leaves the wallet with more SOL and nothing less of anything else.

Launch the coin **without** pump.fun's holder rewards, cashback or fee sharing: with any of them the fees do not go to the dev wallet, and the keeper says so and claims nothing. Use the dev wallet for this coin only: pump.fun keeps one vault per creator, so a claim also takes what the wallet's other coins earned. Before a swap is signed it must pass every check in [`docs/INTEGRATION.md`](docs/INTEGRATION.md): only the expected programs, only the expected accounts, a simulation that pays at least SOL's price at Orderly less `COLLECT_MAX_SLIPPAGE_PCT` into the payout wallet, and nothing else of the wallet touched. What Jupiter's program does inside its own instruction cannot be read beforehand; one swap is capped at `COLLECT_MAX_ORDER_USD` for that reason.

A problem it cannot settle by itself sets the batch aside and stops new ones until you have looked (`collection set aside` in the log). `COLLECTOR_RETRY=<batch>` puts it back to work; `COLLECTOR_CLOSE=<batch>` ends it as it is. In `dry-run` the collector is a rehearsal: it reports what it would claim and what the swap would pay, and signs nothing.

With `COLLECTOR=off` you move fees by hand: claim them on pump.fun, swap to USDC, send the USDC to the payout wallet.

## Deploying and launching

- [`docs/DOKPLOY.md`](docs/DOKPLOY.md) sets the three processes up on Dokploy with zero-downtime updates. One [`Dockerfile`](Dockerfile) builds all three images.
- [`docs/LAUNCH.md`](docs/LAUNCH.md) is the launch checklist: what to create, in which order, and what has not been proven with real money yet. The coin itself is launched on pump.fun, from the dev wallet.

## Web app settings

In `apps/web/.env.local` (build arguments in Dokploy):

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_VENUE_NETWORK` | `testnet` (default) or `mainnet` |
| `NEXT_PUBLIC_BROKER_ID` | Our id at Orderly. Empty on mainnet: prices and markets show, and the site says trading has not opened yet |
| `NEXT_PUBLIC_SOLANA_RPC` | A Solana RPC the browser may use. Anything put here is public |
| `NEXT_PUBLIC_KEEPER_URL` | Where the keeper API is |
| `NEXT_PUBLIC_SITE_URL` | Public URL, for social cards and links |

Trading uses an Orderly trading key generated in the user's browser and approved once by their wallet. It can place and cancel orders; it cannot withdraw. Liftd never holds user funds.

## Brand

Name, ticker, domain and handles are in one file, [`packages/shared/src/brand.ts`](packages/shared/src/brand.ts). Colours and type are in [`apps/web/src/app/globals.css`](apps/web/src/app/globals.css).
