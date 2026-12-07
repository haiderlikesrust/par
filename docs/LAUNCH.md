# Mayday launch checklist

What to do, in order, to take Mayday from the demo to real money. Every step that touches a key or moves money is yours to do. Setting names are the ones in [`.env.example`](../.env.example); in Dokploy they go in the apps named in [`DOKPLOY.md`](DOKPLOY.md).

> Nothing in Mayday has yet been signed or sent with a real key on mainnet. The first run of each money path is the test. The last section lists exactly what is still unproven.

## 1. Accounts and services

- [ ] **Domain.** `mayday.fast`: A records for `mayday.fast`, `www.mayday.fast` and `api.mayday.fast` pointing at the server. After the records exist, reload each app in Dokploy once so its certificate is issued.
- [ ] **Orderly builder profile** on Orderly One (one-time $10). It gives you the **broker id**. Set the trading fee you add on top of Orderly's (the plan is 2 bps).
- [ ] **Ask Orderly three things** (draft below).
- [ ] **A paid Solana RPC.** The public one is too limited for the holder list. Keep the key out of the browser: the web app's `NEXT_PUBLIC_SOLANA_RPC` is public, so use a key locked to your domain there. The launch page (step 3) needs one on mainnet.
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
| **Dev / collector** (hot) | Launches the token, is the wallet the curve pays its fees to, later holds the locked liquidity position, claims the SOL fees and swaps them | In your browser wallet for the launch, and as `COLLECTOR_PRIVATE_KEY` in the `keeper` app only. Its address is `COLLECTOR_ADDRESS` |
| **Payout** (hot) | Holds the two pools' USDC. Sends rescues and refunds | `PAYOUT_PRIVATE_KEY`, in the `keeper` app only |

- [ ] Send the **payout wallet** about 1 SOL for fees (a rescue costs about 0.02 SOL) and **any small amount of USDC**. The USDC matters: the collector pays into the payout wallet's USDC account and will not open one for it.
- [ ] Keep at least 0.3 SOL in the **dev wallet**, plus whatever you want to spend on the first buy. It must stay above `FEE_RESERVE_SOL` (0.1). Do not keep wrapped SOL in it: a claim or a swap unwraps all of it.
- [ ] The payout and dev wallets must be different addresses. The keeper refuses to start otherwise.
- [ ] **Keep as little as possible in the dev wallet.** Its key is on the server. The liquidity is locked for good at graduation and nobody can take it out, but whoever gets that key gets every future fee. Move the tokens from your first buy, and any team or treasury tokens, to a wallet whose key is not on a server (and list that wallet in `EXCLUDE_ADDRESSES`).
- The fee wallet is written into the curve when it is made and cannot be changed afterwards. Choose the dev wallet before step 3 and do not lose its key.

## 3. Launch the token

`$MAYDAY` launches on a **Meteora bonding curve**, paired with SOL, and moves to its own Meteora pool when the curve is bought out. You do the whole launch from the site, at **`/admin/launch`**. The page opens only for the dev wallet.

What the page sets, and what cannot be changed later:

| Setting | Value |
| --- | --- |
| Supply | 1,000,000,000, 6 decimals, no more can ever be made |
| Paired with | SOL |
| Market cap at the start | $2,500 |
| Market cap at graduation | $28,000 (about $6,400 of buys; about 77% of the supply is sold on the curve) |
| Fee | 3% on buys and sells, taken in SOL |
| At the start | The same 3% from the first second. There is no higher fee against bots; your own first buy is in the launch transaction itself, so it is ahead of everyone |
| Fees go to | The dev wallet (Meteora keeps a fifth) |
| After graduation | A Meteora DAMM v2 pool, 3% in SOL. All of the liquidity is locked for good in a position the dev wallet holds, and that position keeps earning the fee |

Before the launch:

- [ ] **DNS is live** and `https://mayday.fast/token.json` and `https://mayday.fast/token-logo.png` open in a browser. The token's name, symbol and that link are written once and can never be changed. Wallets read the logo, the description, the website and the X link through the link. What the link answers is typed on the launch page (step 2), not built into the site.
- [ ] `web` is built with `NEXT_PUBLIC_COLLECTOR_ADDRESS` (the dev wallet's public address), `NEXT_PUBLIC_VENUE_NETWORK=mainnet` and a `NEXT_PUBLIC_SOLANA_RPC` a browser can use. The public Solana RPC refuses browsers on mainnet, so the page cannot work without one.
- [ ] `keeper` and `api` are out of the demo (`KEEPER_MODE=dry-run` or `live`), `keeper` has `COLLECTOR_ADDRESS` set to the dev wallet's public address and a `SOLANA_RPC_URL`, and `TOKEN_ADDRESS` is empty in both. That is what lets the page hand the new token to the keeper in step 3. Check it before you launch: when something is missing, step 3 of the page says "The keeper will not take a launch yet" and why.

The launch:

- [ ] Open `https://mayday.fast/admin/launch` and connect the **dev wallet**.
- [ ] **Step 1, "Set the curve".** Check the SOL price shown (it is filled in from the live price) and approve. This writes the settings above to the chain and costs about 0.006 SOL. The two market caps are fixed in SOL at this moment: if SOL moves 10% before graduation, so do the dollar figures.
- [ ] **Step 2, the description.** Write the coin's description and fill in the website, the X link and, if you have one, the Telegram link. Press **Save description and links** and approve in the wallet: it is a message to sign, not a transaction. The keeper keeps it only with the dev wallet's signature, and `token.json` answers with it a few seconds later. The page says "The description link shows exactly this" when it does, and will not launch before that, because wallets and explorers read the link the moment the coin exists and some never read it again. For this the keeper and the API have to be running out of the demo, as for step 3. You can change the description and the links after the launch too, from the same page.
- [ ] **Step 2, "Launch the coin".** Type how much SOL your first buy is (zero is allowed), tick the box, approve. One transaction creates the token, opens the curve and makes your buy, so nobody can buy before you. The page shows about how many tokens the buy gets before you approve.
- [ ] **Step 3, "Save to the keeper".** Press it and approve in the wallet. This is a message to sign, not a transaction: it costs nothing and moves nothing. The keeper checks that the dev wallet signed it and that the chain agrees (the curve is this token's, pairs with SOL, and pays its fees to the dev wallet), saves the token and the curve, and starts using them by itself. No setting is pasted and nothing is redeployed. Right after a launch the check can take a minute, because the keeper waits until the chain has made the launch final. The page says "The keeper has the token" when it is done, and the "not launched yet" banner leaves the site.
- [ ] If the keeper does not take it, the page says why. You can always set the addresses by hand instead: open "Or set them by hand in Dokploy" on the page, paste the lines into `keeper` (and `TOKEN_ADDRESS` into `api`), and redeploy both.
- [ ] Open the default buy link once with the real mint and check it shows the right swap: `https://jup.ag/swap?sell=So11111111111111111111111111111111111111112&buy=<mint>`. If it does not, set `BUY_URL`.

Graduation needs nothing from you. When the curve is bought out, Meteora's own keepers normally move it to the pool shortly after. If that has not happened, the page shows a **"Graduate it now"** button that does the same thing. The Mayday keeper notices the move by itself and starts claiming from the pool; no setting changes.

Every transaction the page makes is simulated before your wallet is asked, and the page tells you if the simulation fails. Public addresses are remembered in your browser, so a reload in the middle loses nothing.

## 4. Settings

In Dokploy, `keeper` and `api` (same values in both where both have the name):

- [ ] `BROKER_ID`, `PAYOUT_ADDRESS`, and your own non-covered wallets (treasury, team) in `EXCLUDE_ADDRESSES`.
- [ ] `keeper` only: `SOLANA_RPC_URL` (and a different `SOLANA_RPC_URL_2` if you have one), `COLLECTOR_ADDRESS`, `JUPITER_API_KEY`. `POOL_ADDRESS` and `POSITION_ADDRESS` stay empty: after graduation the keeper finds the pool and the position by itself.
- [ ] `TOKEN_ADDRESS` and `CURVE_ADDRESS` stay empty: the "Save to the keeper" button on the launch page fills them in. The keeper keeps what it saved in a small file, `launch-mainnet.json`, next to its database on the `mayday-data` volume, so it survives restarts and redeploys. If you ever set `TOKEN_ADDRESS` yourself, your setting wins and the file is ignored. To make the keeper forget a saved launch, delete that file and restart `keeper`.
- [ ] `web` build arguments: `NEXT_PUBLIC_BROKER_ID` (same id) and `NEXT_PUBLIC_COLLECTOR_ADDRESS`, then redeploy `web`. Until the broker id is set the site shows markets and says trading has not opened.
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
| Launch from `/admin/launch` | Both transactions simulated clean on mainnet with a stand-in wallet: the curve settings with our exact numbers, and the launch with a first buy (on somebody else's live settings, since ours do not exist yet) | The real launch; the launch on our own settings; a launch signed by a real browser wallet |
| "Save to the keeper" | Tested with a made-up chain: the keeper takes a launch only when the dev wallet signed it and the chain agrees, saves it, and starts again with the token. Rehearsed once against the real test network with a throwaway wallet: the keeper checked the signature, read the chain, and correctly refused a curve that pays another wallet | A launch the keeper accepts on a real chain, and its restart there |
| The coin's description and links | Tested with real signatures: the keeper keeps a description only when the dev wallet signed it, never an older one sent again, and the API decides nothing. Run once on this computer end to end: typed on the page, signed by a throwaway wallet, kept by a local keeper, and served by `token.json` with the website and the X link | A save on the live site with the real dev wallet; how each wallet and explorer shows the links is theirs to decide and was not checked |
| Graduation | The pool's address is worked out the way a real graduated coin's pool was found | Our own graduation; the "Graduate it now" button has never been run or simulated (it needs a bought-out curve that nobody has moved yet) |
| Claim from the curve | The keeper's own claim simulated clean on mainnet on other people's coins, with their fee wallets named: a live curve, and a graduated curve that still held fees | Our own curve |
| Claim from the graduated pool | The keeper found the pool and the locked position of two coins that graduated from a curve, and its claim simulated clean on both. Those pools charge 2%, not 3% | Our own pool; a 3% pool that came from a curve has not been seen |
| Swap through Jupiter | Over thirty real orders simulated and held to every check | A real swap; reading a landed swap back is proven on a USDC transfer only |
| Wallet deposit from the site | Account, orders, withdraw and settle work on the test network | A deposit from a browser wallet (it needs devnet SOL) |

Known limits that stay:

- Whether Orderly's margin figure counts isolated positions the way we assume is not confirmed; isolated positions are refund only either way.
- A withdrawal from Orderly to a different wallet, or in another token, has not been seen and would not be noticed by the withdrawal check.
- The withdrawal check reads at most 3,000 of the vault's transactions per look; beyond that it stops with an error rather than guess.
- Jupiter's program runs inside one instruction the keeper cannot read beforehand. The swap is simulated and capped at `COLLECT_MAX_ORDER_USD`; a simulation is not the real run.
- If the buy that completes the curve brings more SOL than the curve needs, the extra waits on the curve as a surplus. The keeper does not claim it; it would have to be withdrawn by hand.
- The promo film in `promo/` is still Parry's.
