# Mayday launch checklist

What to do, in order, to take Mayday from the demo to real money. Every step that touches a key or moves money is yours to do. Setting names are the ones in [`.env.example`](../.env.example); in Dokploy they go in the apps named in [`DOKPLOY.md`](DOKPLOY.md).

> Nothing in Mayday has yet been signed or sent with a real key on mainnet. The first run of each money path is the test. The last section lists exactly what is still unproven.

## 1. Accounts and services

- [ ] **Domain.** `mayday.fast`: A records for `mayday.fast`, `www.mayday.fast` and `api.mayday.fast` pointing at the server. After the records exist, reload each app in Dokploy once so its certificate is issued.
- [ ] **Orderly builder profile** on Orderly One (one-time $10). It gives you the **broker id**. Set the trading fee you add on top of Orderly's (the plan is 2 bps).
- [ ] **Ask Orderly three things** (draft below).
- [ ] **A paid Solana RPC.** The public one is too limited for the holder list. Keep the key out of the browser: the web app's `NEXT_PUBLIC_SOLANA_RPC` is public, so use a key locked to your domain there, or leave it empty.
- [ ] **A Jupiter API key** (optional, free). It only raises the rate limit.

### Message to Orderly

> Hi, we are launching a front-end on Orderly with broker id `<BROKER_ID>`, for users with Solana wallets. Three questions:
>
> 1. Is this broker id enabled for USDC deposits from Solana, including a deposit that one wallet pays for into another user's account (same broker)? We top up users' margin from our own wallet.
> 2. Can our wallet `<PAYOUT_ADDRESS>` be whitelisted for internal transfers between accounts, so a top-up arrives at once and not after the ~26 seconds a Solana deposit takes?
> 3. Is there a per-broker data stream (all positions and liquidations of our broker's accounts) we can subscribe to, beside the public REST list we poll now?

## 2. Wallets

Create three, and write down which is which.

| Wallet | What it does | Where its key lives |
| --- | --- | --- |
| **Treasury** (hardware wallet or multisig) | Creates the token and the pool, owns the liquidity position | Never on a server |
| **Payout** (hot) | Holds the two pools' USDC. Sends rescues and refunds | `PAYOUT_PRIVATE_KEY`, in the `keeper` app only |
| **Collector** (hot) | Claims the pool's SOL fees and swaps them. Holds almost nothing | `COLLECTOR_PRIVATE_KEY`, in the `keeper` app only |

- [ ] Send the **payout wallet** about 1 SOL for fees (a rescue costs about 0.02 SOL) and **any small amount of USDC**. The USDC matters: the collector pays into the payout wallet's USDC account and will not open one for it.
- [ ] Send the **collector wallet** about 0.3 SOL. It must stay above `FEE_RESERVE_SOL` (0.1). Do not keep wrapped SOL in it: a claim or a swap unwraps all of it.
- [ ] The payout and collector wallets must be different addresses. The keeper refuses to start otherwise.

## 3. The token and its pool

- [ ] **Create `$MAYDAY`** as a plain SPL token (not Token-2022 with extensions), from the treasury.
- [ ] **Create the pool on Meteora, DAMM v2**, with exactly these settings. The keeper checks them and will not collect from a pool that differs:

  | Setting | Value |
  | --- | --- |
  | First token (A) | `$MAYDAY` |
  | Second token (B) | SOL (wrapped SOL) |
  | Base fee | 3% flat (300 bps), no schedule |
  | Fee collected in | **SOL only** (collect fee mode "only B") |
  | Dynamic fee | Off |

  We keep 2.4% of volume (Meteora keeps a fifth of the 3%) for as long as we own essentially all the liquidity. The fee exists only in this pool.
- [ ] **Let the collector wallet claim.** Either the collector wallet holds the position, or, better, the treasury keeps the position and gives the collector wallet the **`ClaimPositionFee`** permission (not `ClaimPositionFeeToOwner`, which the keeper refuses). A delegate can claim fees; it cannot move the position or the liquidity.
- [ ] **Write down:** the token mint, the pool address, the position address.
- [ ] Open the default buy link once with the real mint and check it shows the right swap: `https://jup.ag/swap?sell=So11111111111111111111111111111111111111112&buy=<mint>`. If it does not, set `BUY_URL`.

## 4. Settings

In Dokploy, `keeper` and `api` (same values in both where both have the name):

- [ ] `BROKER_ID`, `TOKEN_ADDRESS`, `PAYOUT_ADDRESS`, and your own non-covered wallets (treasury, team) in `EXCLUDE_ADDRESSES`.
- [ ] `keeper` only: `SOLANA_RPC_URL` (and a different `SOLANA_RPC_URL_2` if you have one), `POOL_ADDRESS`, `POSITION_ADDRESS`, `COLLECTOR_ADDRESS`, `JUPITER_API_KEY`.
- [ ] `web` build arguments: `NEXT_PUBLIC_BROKER_ID` (same id), then redeploy `web`. Until it is set the site shows markets and says trading has not opened.
- [ ] Set the tiers in a `RULES_CONFIG` file now that supply and price are known.

## 5. Dry run (no keys, nothing sent)

- [ ] Set `KEEPER_MODE=dry-run` in `keeper` **and** `api`, and `COLLECTOR=on` in `keeper`. Leave both private keys empty. Redeploy both.
- [ ] Run it for 24 to 48 hours and read the keeper log:
  - which accounts it would have rescued, and how early it saw real liquidations coming;
  - `collector rehearsal` lines: the fees waiting, that the claim `simulates clean`, what the swap would deliver, and `blockedBy: nothing`;
  - no `429` warnings from the RPC (if there are, the RPC plan is too small);
  - a restart loses nothing.
- [ ] Decide the rescue trigger (`triggerBufferPct`, 1.2 by default) from what the log shows about the time between trigger and liquidation.

## 6. Go live, small first

- [ ] Fund the payout wallet with a few days of budget in USDC. That float is the most that can be lost if its key leaks.
- [ ] Paste `PAYOUT_PRIVATE_KEY` and `COLLECTOR_PRIVATE_KEY` into the `keeper` app only. Never into `api` or `web`, never as a build argument.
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
| Claim from our own position | Simulated on other people's 3% SOL pools on mainnet, as holder and as delegate | Our own pool; pool creation with these exact settings has only passed the SDK's check, not the program |
| Swap through Jupiter | Over thirty real orders simulated and held to every check | A real swap; reading a landed swap back is proven on a USDC transfer only |
| Wallet deposit from the site | Account, orders, withdraw and settle work on the test network | A deposit from a browser wallet (it needs devnet SOL) |

Known limits that stay:

- Whether Orderly's margin figure counts isolated positions the way we assume is not confirmed; isolated positions are refund only either way.
- A withdrawal from Orderly to a different wallet, or in another token, has not been seen and would not be noticed by the withdrawal check.
- The withdrawal check reads at most 3,000 of the vault's transactions per look; beyond that it stops with an error rather than guess.
- Jupiter's program runs inside one instruction the keeper cannot read beforehand. The swap is simulated and capped at `COLLECT_MAX_ORDER_USD`; a simulation is not the real run.
- The promo film in `promo/` is still Parry's.
