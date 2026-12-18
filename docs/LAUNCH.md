# Liftd launch checklist

What to do, in order, to take Liftd from the demo to real money. Every step that touches a key or moves money is yours to do. Setting names are the ones in [`.env.example`](../.env.example); in Dokploy they go in the apps named in [`DOKPLOY.md`](DOKPLOY.md).

> Nothing in Liftd has yet been signed or sent with a real key on mainnet. The first run of each money path is the test. The last section lists exactly what is still unproven.

## 1. Accounts and services

- [ ] **Domain.** `liftd.trade`: A records for `liftd.trade`, `www.liftd.trade` and `api.liftd.trade` pointing at the server. After the records exist, reload each app in Dokploy once so its certificate is issued.
- [ ] **Orderly builder profile** on Orderly One (one-time $10). It gives you the **broker id**. Set the trading fee you add on top of Orderly's (the plan is 2 bps).
- [ ] **Ask Orderly three things** (draft below).
- [ ] **A paid Solana RPC.** The public one is too limited for the holder list. Keep the key out of the browser: the web app's `NEXT_PUBLIC_SOLANA_RPC` is public, so use a key locked to your domain there.
- [ ] **A Jupiter API key** (optional, free). It only raises the rate limit.

### Message to Orderly

> Hi, we are launching a front-end on Orderly with broker id `<BROKER_ID>`, for users with Solana wallets. Three questions:
>
> 1. Is this broker id enabled for USDC deposits from Solana, including a deposit that one wallet pays for into another user's account (same broker)? We top up users' margin from our own wallet.
> 2. Can our wallet `<PAYOUT_ADDRESS>` be whitelisted for internal transfers between accounts, so a top-up arrives at once and not after the ~26 seconds a Solana deposit takes?
> 3. Is there a per-broker data stream (all positions and liquidations of our broker's accounts) we can subscribe to, beside the public REST list we poll now?

## 2. Wallets

Two wallets. The decision taken for launch: **the dev wallet is the collector**.

| Wallet | What it does | Where its key lives |
| --- | --- | --- |
| **Dev / collector** (hot) | Launches the coin on pump.fun, so pump.fun pays it the coin's creator fees. The keeper claims those fees with it and swaps them to USDC | In your browser wallet for the launch, and as `COLLECTOR_PRIVATE_KEY` in the `keeper` app only |
| **Payout** (hot) | Holds the two pools' USDC. Sends rescues and refunds | `PAYOUT_PRIVATE_KEY`, in the `keeper` app only |

- [ ] **Make a fresh dev wallet** and use it for nothing else, ever. pump.fun keeps one fee vault per creator wallet, not per coin: a claim takes what every coin of that wallet earned, and the keeper would swap all of it into the pools.
- [ ] Send the **payout wallet** about 1 SOL for fees (a rescue costs about 0.02 SOL) and **any small amount of USDC**. The USDC matters: the collector pays into the payout wallet's USDC account and will not open one for it.
- [ ] Keep at least 0.3 SOL in the **dev wallet**, plus whatever you want to spend on the first buy. It must stay above `FEE_RESERVE_SOL` (0.1): a claim pays a network fee. Do not keep wrapped SOL in it: a claim or a swap unwraps all of it.
- [ ] The payout and dev wallets must be different addresses. The keeper refuses to start otherwise.
- [ ] **Keep as little as possible in the dev wallet.** Its key is on the server, and whoever gets that key can claim every future fee. Move the tokens from your first buy, and any team or treasury tokens, to a wallet whose key is not on a server (and list that wallet in `EXCLUDE_ADDRESSES`).
- pump.fun pays the creator fees to the wallet the coin is created from. That cannot be changed by us afterwards, so choose the dev wallet before step 3 and do not lose its key.

## 3. Launch the coin on pump.fun

`$LIFTD` launches on **pump.fun**, paired with SOL. It trades on pump.fun's bonding curve first, and moves to its own PumpSwap pool when the curve is bought out ("graduation"). pump.fun does the graduation by itself.

What pump.fun sets:

| | |
| --- | --- |
| Supply | 1,000,000,000, 6 decimals, a Token-2022 mint. No more can ever be made |
| Paired with | SOL |
| Creator fee | 0.3% of every buy and sell on the curve, in SOL, paid to the dev wallet. pump.fun takes its own fee on top, separately |
| After graduation | A PumpSwap pool. The creator fee keeps going to the dev wallet; pump.fun sets its rate by the coin's market value (0.3% to 0.9% in the coins we read on mainnet). The site shows the rate the keeper reads from the chain |

Before the launch:

- [ ] `keeper` and `api` are out of the demo (`KEEPER_MODE=dry-run` or `live`) and running, with `TOKEN_ADDRESS` still empty. The site says the token is not out yet.
- [ ] You have the coin's picture, the description, and the website (`https://liftd.trade`) and X links ready. pump.fun keeps the name, ticker, picture and description, and they cannot be changed later.

The launch:

- [ ] Open pump.fun in a browser and connect the **dev wallet**.
- [ ] Create the coin: name **Liftd**, ticker **LIFTD**, the picture, the description and the links.
- [ ] **Leave off holder rewards, cashback and fee sharing** if pump.fun offers them. With any of them the creator fees do not go to the dev wallet, and there is nothing for the keeper to claim. The keeper says so in its log if it finds one of them on.
- [ ] Choose your first buy (zero is allowed) and approve in the wallet. pump.fun does the create and your buy in one go, so nobody buys before you.
- [ ] Copy the coin's address (its "CA") from the coin's page on pump.fun.

Right after the launch:

- [ ] In Dokploy, put the coin's address in `TOKEN_ADDRESS` in **both** `keeper` and `api`, and redeploy both. That is the only setting that changes on launch day.
- [ ] Check that the site's "not launched yet" banner is gone and that "Buy" opens the coin on pump.fun (`https://pump.fun/coin/<address>`). If you want buyers sent somewhere else, set `BUY_URL`.
- [ ] Check the keeper log for `the collector wallet may claim: it is the coin's creator on pump.fun`. If it says the dev wallet is not the creator, the coin was created from another wallet: the address in the log is the one pump.fun pays.

Graduation needs nothing from you. When the curve is bought out, pump.fun moves the coin to its PumpSwap pool. The keeper sees it by itself and claims from both the curve and the pool from then on; no setting changes.

## 4. Settings

In Dokploy, `keeper` and `api` (same values in both where both have the name):

- [ ] `BROKER_ID`, `PAYOUT_ADDRESS`, `TOKEN_ADDRESS` (after the launch), and your own non-covered wallets (treasury, team) in `EXCLUDE_ADDRESSES`.
- [ ] `keeper` only: `SOLANA_RPC_URL` (and a different `SOLANA_RPC_URL_2` if you have one) and `JUPITER_API_KEY`. For the dry run, also `COLLECTOR_ADDRESS`: the dev wallet's public address (a dry run holds no key). In live mode it can stay empty: the keeper reads the address from `COLLECTOR_PRIVATE_KEY`.
- [ ] `web` build argument `NEXT_PUBLIC_BROKER_ID` (same id), then redeploy `web`. Until the broker id is set the site shows markets and says trading has not opened.
- [ ] Set the tiers in a `RULES_CONFIG` file now that supply and price are known.

## 5. Dry run (no keys, nothing sent)

- [ ] Set `KEEPER_MODE=dry-run` in `keeper` **and** `api`, and `COLLECTOR=on` and `COLLECTOR_ADDRESS` in `keeper`. Leave both private keys empty. Redeploy both.
- [ ] Optionally run `pnpm --filter @app/keeper smoke` with the same public settings: it reads the coin and the fees waiting, and builds and simulates a claim for the dev wallet without signing or sending anything.
- [ ] Run it for 24 to 48 hours and read the keeper log:
  - which accounts it would have rescued, and how early it saw real liquidations coming;
  - `collector rehearsal` lines: the fees waiting, that the claim `simulates clean`, what the swap would deliver, and `blockedBy: nothing`;
  - no `429` warnings from the RPC (if there are, the RPC plan is too small);
  - a restart loses nothing.
- [ ] Decide the rescue trigger (`triggerBufferPct`, 1.2 by default) from what the log shows about the time between trigger and liquidation.

## 6. Go live, small first

- [ ] Fund the payout wallet with a few days of budget in USDC. That float is the most that can be lost if its key leaks.
- [ ] Paste `PAYOUT_PRIVATE_KEY` and `COLLECTOR_PRIVATE_KEY` (the dev wallet's key) into the `keeper` app only. Never into `api` or `web`, never as a build argument. You may now empty `COLLECTOR_ADDRESS`, or leave it: then it must be the key's wallet.
- [ ] Set `KEEPER_MODE=live` in `keeper` and `api`. Redeploy `keeper`, then `api`.
- [ ] **First fee collection.** Do it while only a little is waiting: set `COLLECT_MIN_SOL` just under what is claimable (0.01 is the least). Follow one batch in the log: `collection started` → `fees claimed` → `swap signed` → `USDC arrived in the payout wallet` → `collection complete`. Check the deposit on the Rescue page. Then raise `COLLECT_MIN_SOL` back to 0.25.
- [ ] **First payments.** Keep `MAX_SEND_USD` low (say 50) until one refund and one rescue have each landed and shown up on the site, then raise it.
- [ ] To stop everything at once: create the `KILL` file next to the keeper (see `KILL_FILE`).

## What is not proven yet

Each of these has been built, tested against recordings of real traffic, and simulated on mainnet. None has been signed and sent by us with real money.

| Path | What has been shown | What is still owed |
| --- | --- | --- |
| Rescue (a deposit our wallet pays into a holder's Orderly account) | Our instruction matches Orderly's own faucet byte for byte and simulates clean on mainnet | Our own live deposit, and Orderly confirming it for our broker id |
| Refund (USDC to a holder's wallet) | Built and simulated on mainnet | A first real one |
| Claim of the creator fees on the curve | The keeper's own claim simulated clean on mainnet on other people's pump.fun coins, as each coin's real creator: the sweep of the curve's fees and the claim, with the wallet's gain checked | Our own coin; a claim signed and sent |
| Claim after graduation | Simulated clean on mainnet on two graduated coins: the pool's sweep, both vaults, and the wrapped SOL unwrapped into the wallet | Our own graduation and pool |
| Refusing coins it cannot claim | Read correctly on real mainnet coins with holder rewards and with fee sharing | — |
| The holder list of a Token-2022 coin | Tested on recorded answers laid out as pump.fun's coins are, including the check that the list adds up to the supply | A full scan of our own coin through our RPC |
| Swap through Jupiter | Over thirty real orders simulated and held to every check | A real swap; reading a landed swap back is proven on a USDC transfer only |
| Wallet deposit from the site | Account, orders, withdraw and settle work on the test network | A deposit from a browser wallet (it needs devnet SOL) |

Known limits that stay:

- pump.fun's fee vault belongs to the creator wallet, not the coin: a claim also takes what that wallet's other coins earned. Use the dev wallet for this coin only.
- If pump.fun ever hands the coin's creator rights to another wallet (a community takeover, or fee sharing set up later), the fees go there. The keeper then says the dev wallet is no longer the creator, and claims nothing.
- Whether Orderly's margin figure counts isolated positions the way we assume is not confirmed; isolated positions are refund only either way.
- A withdrawal from Orderly to a different wallet, or in another token, has not been seen and would not be noticed by the withdrawal check.
- The withdrawal check reads at most 3,000 of the vault's transactions per look; beyond that it stops with an error rather than guess.
- Jupiter's program runs inside one instruction the keeper cannot read beforehand. The swap is simulated and capped at `COLLECT_MAX_ORDER_USD`; a simulation is not the real run.
