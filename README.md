# Parry

**Get hit. Don't get wiped.** Perps on Hyperliquid, with a fee-funded pool that protects holders of `$PARRY` from liquidation.

- Holders trade on Parry's terminal **or directly on Hyperliquid**. Either way the keeper watches their account, because Hyperliquid positions are public.
- When a holder's cross-margin position is about to be liquidated, the pool sends USDC to their account to restore a buffer (a **rescue**).
- If they are liquidated anyway, the loss joins a first-in-first-out **refund queue** that is paid as fees arrive.
- The pool is funded by the creator share of `$PARRY`'s 3% trading fee on Montra (Elysium).

> Rescues are best-effort and refunds depend on fee inflow. Nothing here is a guarantee, and the site says so everywhere.

## Quick start

```bash
pnpm install
pnpm dev
```

- Web app: <http://localhost:3000>
- Keeper API: <http://localhost:8787/v1/health>

With no configuration the keeper runs in **demo** mode: seeded sample holders, rescues and a refund queue, clearly labelled "Demo data" in the UI. The trading terminal is always live against Hyperliquid's public market data.

To look at any real account without a wallet, open the terminal in watch mode:
`http://localhost:3000/trade/BTC?address=0x…`

## What is in the repo

```
apps/web         Next.js site: landing, trading terminal, Shield, refund queue, docs
apps/keeper      Node service: indexes holders, watches accounts, sends rescues and refunds, serves a read API
packages/shared  The rules and the maths (tiers, risk, top-up sizing, FIFO queue, order rounding) with tests
```

| Command | What it does |
| --- | --- |
| `pnpm dev` | Web app and keeper together |
| `pnpm dev:web` / `pnpm dev:keeper` | One at a time |
| `pnpm test` | All unit tests |
| `pnpm typecheck` | TypeScript across the workspace |
| `pnpm lint` | ESLint for the web app |
| `pnpm build` | Production build of the web app |

## How protection works

All numbers live in one place, [`packages/shared/src/config.ts`](packages/shared/src/config.ts), and can be overridden with a JSON file (`PARRY_CONFIG`).

| Rule | Default |
| --- | --- |
| Tiers | Bronze ≥ 0.1% of supply · Silver ≥ 1% · Gold ≥ 2% |
| Rescues per position | Bronze 2 · Silver 5 · Gold unlimited. A position that has used its rescues is left to the refund queue. Closing a position and opening a new one starts a new count |
| Dollar limit per wallet | None, weekly or monthly. The pool is the only budget. (`weeklyCapUsd` per tier and `bagValueCapPct` can add one) |
| Cover starts | Immediately, as soon as a wallet holds a tier. (`minHoldHours` and `rampDays` can add a waiting period and a ramp) |
| Rescue fires | Price buffer ≤ 0.6% of notional, or maintenance margin ÷ account value ≥ 0.90 |
| Rescue size | Generous: restores a 3% buffer and a ratio ≤ 0.60, up to the most an account can hold without the top-up becoming withdrawable (initial margin at maximum leverage). On 20×–40× markets that ceiling is what gets sent |
| Pacing | One rescue takes at most 5% of the protection pool. There is no daily limit: refunds are paid as fees arrive and nothing is held back for a later day. (`dailyPoolSpendCapPct` below 100 adds one) |
| Never too little | A rescue that a limit trims to less than half of the full top-up is not sent, and neither is one that would leave the account still at the trigger. So a position that needs more than 10% of the pool is not rescued until the pool grows; it goes to the refund queue (`minRescueSharePct`, 0 switches it off) |
| Covered | Cross-margin positions in major markets, on standard and unified accounts |
| Not covered | Isolated positions (Hyperliquid lets no third party add margin), portfolio-margin accounts, HIP-3 markets, sub-accounts |
| Self-inflicted risk | Collateral withdrawn in the last 24h is subtracted from a top-up. Withdrawing within 72h after a rescue suspends cover for 30 days |
| Refund owed | The liquidation loss at mark price, less any top-ups the pool sent that wallet in the 7 days before (each top-up is taken off once, and only off a loss on cross margin) |
| Fee split | 70% protection pool, 30% refund pool |
| Safety stops | The keeper pauses on stale data or an accounting mismatch |

The tier numbers are placeholders. Set them once the token's supply, price and volume are known. The keeper refuses to start if a bigger tier is rescued fewer times than a smaller one.

### What you should know before running it with money

- **Nothing limits what one holder can take except the pool's pacing.** With no dollar limit per wallet and no daily limit on the pools, the brakes are the 5%-per-rescue cap and the signer limits in `.env`. A busy day can use most of the protection pool. Someone can hold the Bronze minimum, take a position in one wallet and the opposite in another, and collect rescues or a refund as profit; a Gold wallet can do it without a count limit. Watch the logs after launch. The switches that close this are `weeklyCapUsd` per tier, `bagValueCapPct` (budget as a share of the bag's value), `minHoldHours` and `rampDays`.
- **Closing and reopening resets the rescue count.** The count is per position. A waiting period (`minHoldHours`) does not affect it; a dollar cap does.
- **One large refund can hold up the queue.** Refunds are first in, first out and owed in full, so a single big liquidation at the front is paid completely before anyone behind it.
- **The signer limits are real limits.** `MAX_SEND_USD` (the most in one transfer, default $1,000) and `MAX_DEST_DAILY_USD` (the most one wallet can be sent in any 24 hours, default $3,000) cap what the hot wallet will send whatever the rules say. There is no overall daily limit by default; `MAX_GLOBAL_DAILY_USD` adds one, and without it the size of the float is what bounds a day's spending. A refund larger than `MAX_DEST_DAILY_USD` takes more than a day to pay, and holds the line while it does, so raise that limit if nothing should wait for a later day. They count as a limit for the half-the-job rule too: with `MAX_SEND_USD` at $1,000, a position that needs more than $2,000 is not rescued, however full the pool is. Raise them as the float grows.
- **Very large positions are not rescued until the pool grows.** That is the half-the-job rule doing its work: it stops one oversized position drawing rescue after rescue that each buy it seconds. The docs calculator shows the largest position the pool can handle on each market.
- **A rescue becomes the holder's money** the moment it lands.
- **Rescues can lose the race.** On a 40× market, 0.6% can go in a second.
- **Capacity.** One keeper on one IP can watch roughly 300–400 active holders at full quality, and 1,000–1,500 with triage in a crash (Hyperliquid allows 1,200 request-weight per minute). Beyond that, raise the Bronze threshold, add a second IP, or run a Hyperliquid node.
- **Legal.** Whether a token-funded refund scheme needs sign-off where you operate is yours to check.

## Keeper modes

Set `KEEPER_MODE` in `.env` (copy [`.env.example`](.env.example)).

| Mode | What it does | Needs |
| --- | --- | --- |
| `demo` (default) | Sample data, no network, no keys | Nothing |
| `dry-run` | Watches real accounts and records what it *would* send. Sends nothing | `TOKEN_ADDRESS`, or a `WATCHLIST` of addresses to practise on |
| `live` | Sends real USDC | `PAYOUT_ADDRESS`, `PAYOUT_PRIVATE_KEY`, and `TOKEN_ADDRESS` once the token exists |

**Before the token launches.** Leave `TOKEN_ADDRESS` empty in `dry-run` or `live` and the keeper and the API still run. There are no holders, so nothing is watched and nothing is sent. The site shows no sample data: every figure is real (and zero until money reaches the payout wallet), and a banner on every page says `$PARRY` has not launched yet. The rest of the settings are still checked at start, including both keys and the fee collector's, so launch day is one change: set `TOKEN_ADDRESS` in the keeper and the API and restart both.

In `live`, run the two processes separately so the signing key never shares a process with the public API:

```bash
pnpm --filter @parry/keeper keeper   # holds the key, no open port
pnpm --filter @parry/keeper api      # read-only API, no key
```

**Stopping it.** Create the kill file (`KILL` by default, next to where the keeper runs) and every transfer stops at once. Delete it to resume. The signer also enforces `MAX_SEND_USD` and `MAX_DEST_DAILY_USD` (and `MAX_GLOBAL_DAILY_USD`, if you set one) regardless of the rules.

**When it pauses itself.** The keeper stops sending, and says why on the Shield page and in its log, when:

| Cause | How it clears |
| --- | --- |
| Indexed balances do not add up to the token's supply | By itself, once they do |
| A transfer has had no definite outcome for 10 minutes | By itself once the transfer shows up in the payout wallet's ledger. If it never does, check Hyperliquid and start once with `KEEPER_RESOLVE_SEND=<id>:confirmed` or `<id>:rejected` |
| The two pools do not equal the payout wallet's balance | Only by you: find out why (someone moved funds by hand?), then start once with `KEEPER_RESUME=1` |

Only one keeper can run against a database at a time; a second one refuses to start.

**How it works inside, briefly.** Every transfer is written to the database with its nonce before it is signed, so after a crash the identical request is re-sent and cannot pay twice. Liquidations are found through each wallet's Hyperliquid ledger, then matched to their fills. A first start with many holders spends a few minutes discovering account types and logs "polling is behind" until it catches up; indexing a token's history runs at roughly 10,000 blocks every 6 seconds.

## Deploying

[`docs/DOKPLOY.md`](docs/DOKPLOY.md) sets the three processes up on Dokploy with zero-downtime updates: the new version starts and proves healthy before the old one stops, and a new keeper waits as a standby until the old one hands over the database. One [`Dockerfile`](Dockerfile) builds all three images.

## Launch checklist

1. **Create two wallets.**
   - A **cold treasury** (hardware wallet or multisig). This will be the fee recipient on Montra.
   - A **hot payout wallet** used only by the keeper. It must be a plain Hyperliquid account in standard mode with no positions.
2. **Launch `$PARRY` on Montra** paired with HYPE at the **3% tier**, with the creator share paid to the cold treasury ("Another address").
3. **Configure the keeper**: `TOKEN_ADDRESS` (the `0x…` in the token's Montra URL), `PAYOUT_ADDRESS`, and add the cold treasury and any team wallets to `EXCLUDE_ADDRESSES`. That is all the token needs: the site's "Buy" button goes to the token's Montra page, and the keeper looks up the pool id, the hook and the launch block on Montra from the token address, and leaves Montra's own contracts out of cover by itself. `POOL_ID`, `HOOK_ADDRESS` and `INDEX_FROM_BLOCK` exist only to override what Montra reports.
4. **Set the tiers** in a `PARRY_CONFIG` file now that supply and price are known.
5. **Run `dry-run` for 24–48 hours.** Check the logs: which accounts it would have rescued, how early it flagged real liquidations, that request weight stays in budget, and that a restart loses nothing.
6. **Do the testnet checks below.**
7. **Fund the payout wallet** with a few days of budget in USDC on Hyperliquid. That float is the most that can be lost if the key leaks.
8. **Switch to `live`**, keeper and API as separate processes.
9. **Point the site** at the keeper (`NEXT_PUBLIC_KEEPER_URL`) and set `CORS_ORIGINS` to the site's origin.

### Moving fees into the pool

Creator fees accrue in HYPE on Elysium. The pool is USDC on Hyperliquid. The keeper can move them itself, through [Relay](https://relay.link), in a couple of minutes, or you can move them by hand. Either way the keeper notices the deposit and splits it 70/30 between the two pools, and the Shield page shows fees still unclaimed on Elysium separately, so nobody mistakes them for money already in the pool.

#### Automatic: the fee collector (`COLLECTOR=on`)

The **dev wallet** (the wallet the pool pays on Montra) signs two kinds of transaction, both on Elysium:

1. **It claims** the creator fees. It looks every `COLLECT_EVERY_MINUTES` (5 by default) and claims once at least `COLLECT_MIN_HYPE` is waiting, so on a quiet day it claims rarely and on a busy one often.
2. **It hands the HYPE to Relay**, in transfers of at most `COLLECT_MAX_ORDER_USD`. Relay swaps it and delivers **USDC straight to `PAYOUT_ADDRESS`** on Hyperliquid, usually within seconds. Elysium's own bridge would take about a day; this is why the collector does not use it.

A transfer counts as done only when the payout wallet's own Hyperliquid ledger shows the USDC. Relay saying "delivered" is not enough.

**What is checked before anything is signed.** Relay is a third party: the collector asks its API for one transaction and signs it. Before signing, the answer must say all of this, or it is refused:

- one step, a transaction on Elysium, to **Relay's router** (an address fixed in the code, not taken from the answer), carrying exactly the HYPE asked for;
- delivery of USDC to the payout wallet on Hyperliquid, and nowhere else;
- an order that pays the payout wallet and nobody else, which the transaction names;
- an order that cannot deliver less than HYPE's price on Hyperliquid minus `COLLECT_MAX_SLIPPAGE_PCT` (2% by default).

The transaction's data is Relay's and is not decoded. It can only spend the HYPE the transaction carries (no token approval is ever given), which is what `COLLECT_MAX_ORDER_USD` caps: a wrong answer from Relay can cost one transfer at most.

What else it is built to guarantee:

- **It moves only what it claimed.** Each collection is a batch with exact amounts. Whatever else the dev wallet holds is left alone; gas comes out of the batch.
- **Nothing is repeated after a crash.** Every transaction is written to the database before it is sent, and each step first re-reads what really happened (a receipt, Relay's status, the payout ledger).
- **Nothing is claimed that cannot be moved.** Before each claim, Relay is asked for the same order the first transfer will need, and the answer is held to the same checks. While it will not give one (a wrong key, the route closed), offers too little for the HYPE, or HYPE's price on Hyperliquid is not known, no claim is made, so fees stay in the pool on Elysium and not in a hot wallet. The log says `fees are waiting and are being left in the pool` with the reason.
- **The `KILL` file stops it**, mid-trip included. In `dry-run` it is a rehearsal: it logs what it would claim, what Relay would pay for it and what would block it, and signs nothing.
- **A problem it cannot settle by itself sets the batch aside** and stops new ones until you have looked. The log says `collection set aside` with the batch number and the reason. There are two things you can then tell it, each applied once when the keeper starts; remove the setting again afterwards:
  - `COLLECTOR_RETRY=<batch id>` puts the batch back to work. A claim that reverted is made again, and a deposit to Relay that kept reverting gets three more tries. Use it when the cause has passed. If the same thing happens, the batch is set aside again.
  - `COLLECTOR_CLOSE=<batch id>` ends the batch as it is, so the next one can start. Use it when trying again cannot help, for example Relay failed a transfer and will not refund it by itself, or you moved the HYPE yourself. It moves nothing: whatever the batch had not finished stays where it is (HYPE in the dev wallet, or a deposit with Relay) and is yours to deal with. Later batches move only what they claim themselves.

What it needs:

- A pool paired with **native HYPE** that pays `DEV_ADDRESS` directly (not a split, not the holders).
- A **Relay API key** in `RELAY_API_KEY`. It is free: create an App at [dashboard.relay.link](https://dashboard.relay.link) and copy its key. The key cannot move money.
- About **0.1 HYPE** in the dev wallet on Elysium for gas to start with. After that, gas comes out of what is collected. The dev wallet needs nothing on HyperEVM or Hyperliquid.
- The **payout wallet already active on Hyperliquid** (it has received USDC before). Hyperliquid charges $1 the first time money reaches a new account, and that would come out of the first transfer.
- `NETWORK=mainnet`. Elysium has no test network.

What it costs: Relay's fee and its swap, about 0.4 to 0.7% of each transfer in practice plus a few cents, against only gas on the rollup's own bridge.

> **The risks, plainly.** `DEV_PRIVATE_KEY` is the key of the wallet that owns the fee stream. Montra lets that wallet hand the stream to another address in one transaction, with no confirmation step. Anyone who gets the key (a server break-in, a leaked `.env`, a backup) can take every future fee for good, not just what is in transit. And every transfer depends on Relay delivering: if it does not, Relay refunds the deposit to the dev wallet on Elysium, possibly as USDC and not HYPE, and the batch waits for you. If either is not acceptable, leave the collector off and move fees by hand.

**First run.** None of this has been run with a real key or real funds, and there is no test network to try it on, so the first run is the test:

1. Start the keeper with `COLLECTOR=on` before the token exists. The log says `Relay check passed` if the key works and Relay's order for 1 HYPE is one the collector would sign, or `Relay check FAILED` with the reason.
2. Go live while only a little is claimable, with `COLLECT_MIN_HYPE` set just under it (a few dollars' worth is enough, but more than $5).
3. Follow the batch in the log: `fees claimed` → `transfer through Relay quoted` → `HYPE handed to Relay` → `USDC arrived in the payout wallet` → `collection complete`. Then check the deposit on the Shield page.
4. Only after one batch has gone all the way through, raise `COLLECT_MIN_HYPE`.

What was checked without a key, against the live services: Relay's real orders for this route pass the collector's checks, and the same orders with the recipient changed are refused; every read. What could not be: Relay's key-only endpoint, any signed transaction, and a real delivery.

If the log says `collector is waiting: Relay offers too little for the HYPE`, the order could have delivered less than the limit allows. It keeps asking; raise `COLLECT_MAX_SLIPPAGE_PCT` if it never clears.

#### By hand

1. Claim the creator share on the token's Montra page.
2. Move the HYPE out of Elysium: with Relay's own app (minutes, for a fee), or with the rollup's bridge to HyperEVM (about a day, gas only) and then on to Hyperliquid, where you sell it for USDC.
3. Get the USDC into the payout wallet's perp balance on Hyperliquid.

## Testnet checklist (not verifiable without your wallet)

These rely on behaviour that could only be confirmed with real signatures. Run them on Hyperliquid testnet (`NETWORK=testnet`, `NEXT_PUBLIC_HL_NETWORK=testnet`) before mainnet.

- [ ] **Trading.** Connect, press *Enable trading* (one signature), place a market and a limit order, change leverage, cancel, close a position.
- [ ] **A rescue lands as margin.** Send USDC to a second account that has an open cross position (standard mode) and confirm its liquidation price moves.
- [ ] **Unified accounts.** Repeat with a unified account and confirm the USDC counts as collateral. If it does not, set `UNIFIED_ACCOUNTS=exclude`.
- [ ] **The transfer is accepted at all.** The keeper's `usdSend` request matches the SDK's byte for byte, but nothing has ever been signed with a real key. Send one small transfer on testnet first.
- [ ] **Retries are safe.** Confirm Hyperliquid rejects a second `usdSend` with an already-used nonce, and that the error mentions the nonce. The keeper relies on this to retry after a timeout without paying twice.
- [ ] **Our transfers show in the payout ledger.** After a transfer, check that it appears in the payout wallet's ledger within seconds and that the keeper marks it confirmed (this is the crash-recovery path).
- [ ] **Every liquidation leaves a ledger entry.** Get an account liquidated on testnet (cross and isolated, and a large one that liquidates in parts) and confirm each shows on the Queue page. Detection depends on it.
- [ ] **New accounts.** Check what a transfer to an address with no Hyperliquid account costs. The keeper only ever sends to accounts it has just read positions from.
- [ ] **Builder fee**, if you set one: the builder address needs 100 USDC in perps and standard mode before any order carrying it is accepted.

## Web app settings

In `apps/web/.env.local`:

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_HL_NETWORK` | `mainnet` (default) or `testnet` |
| `NEXT_PUBLIC_KEEPER_URL` | Where the keeper API is |
| `NEXT_PUBLIC_SITE_URL` | Public URL, for social cards |
| `NEXT_PUBLIC_BUILDER_ADDRESS`, `NEXT_PUBLIC_BUILDER_FEE_TENTHS_BPS` | Optional builder code. Off unless both are set |

Trading uses a Hyperliquid API wallet ("agent") generated in the user's browser and approved once by their wallet. It can place and cancel orders; it cannot withdraw. Parry never holds user funds.

## The docs page

`/docs` is the user-facing explanation of every rule: rescues, tiers, coverage, pacing, the refund queue, the pool, the token, the terminal, the public API, risks and an FAQ. It also has a rescue calculator that runs the same `sizeRescue` function as the keeper.

- **Numbers are live.** Every figure that comes from the protection rules is read from the keeper's `/v1/config`, so changing `PARRY_CONFIG` changes the page with no edit. If the keeper is unreachable the page falls back to the built-in defaults and says so.
- **Some prose is hand-written.** How often accounts are polled, the causes of a pause, the Montra fee shares and the terminal's feature list describe behaviour that is fixed in code. If you change that behaviour, update the text in `apps/web/src/components/docs/sections/`.
- **The payout wallet and token address** appear on the page by themselves once the keeper runs outside demo mode with `PAYOUT_ADDRESS` and `TOKEN_ADDRESS` set. Until the token has an address the page says it has not launched yet.

## Promo video

`promo/` is a standalone [Remotion](https://www.remotion.dev) project (its own `package.json`; install with `npm install` inside it, not pnpm). The rendered film is `promo/out/parry-promo.mp4`: 27.7 seconds, 1920×1080, 30 fps, silent.

```bash
cd promo
npm run studio    # preview and scrub
npm run render    # re-render the MP4, about a minute
```

Copy is in `promo/src/copy.ts`, colours and type in `promo/src/theme.ts`, and every beat's timing in `promo/src/timing.ts`. Remotion is free for individuals and small teams; larger companies need a licence from Remotion.

The same project draws the images for the X profile, from the real logo shape and fonts. `npm run social` writes them to `promo/out/social/`: the profile picture (800×800, lime and dark versions), the header (1500×500) and a preview of the two together. Their source is `promo/src/social/XAssets.tsx`.

## Brand

Name, logo and colours are in [`apps/web/src/components/brand/Logo.tsx`](apps/web/src/components/brand/Logo.tsx) and [`apps/web/src/app/globals.css`](apps/web/src/app/globals.css). The coin render and social card in `apps/web/public/brand/` were generated with Higgsfield from the logo.
