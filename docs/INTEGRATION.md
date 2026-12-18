# Integration facts: Orderly, Solana, Meteora, Jupiter

What the code relies on, where each fact comes from, and how sure we are.
Checked 2026-12-06; what the keeper's live adapters rely on was added 2026-12-07. Marks: **[live]** measured or called by us, **[docs]** read in official docs or source, **[open]** not proven yet.

## Orderly

**Endpoints**

| | Mainnet | Testnet |
| --- | --- | --- |
| REST | `https://api.orderly.org` | `https://testnet-api.orderly.org` |
| Public stream | `wss://ws-evm.orderly.org/ws/stream/{account_id}` [docs] | `wss://testnet-ws-evm.orderly.org/ws/stream/{account_id}` |
| Private stream | `wss://ws-private-evm.orderly.org/v2/ws/private/stream/{account_id}` [docs] | `wss://testnet-ws-private-evm.orderly.org/v2/ws/private/stream/{account_id}` |
| Solana chain id | `900900900` | `901901901` |
| Builder console | `https://dex.orderly.network` | `https://testnet-dex.orderly.network` |

- The public stream wants an account id Orderly knows: with a made-up one, or one worked out for a wallet that never registered, the socket is closed at once (code 1000). Orderly's SDK uses one shared id for public topics, `OqdphuyCtYWxwzhxyLLjOWNdFP7sQt8RPWzmb5xY`, and it works on both networks; the keeper uses it too (`PUBLIC_STREAM_ID` in `adapters/live/orderly.ts`), because the payout wallet has no Orderly account. Subscribe with `{ id, event: "subscribe", topic: "markprices" }`; messages are `{ topic, ts, data: [{ symbol, price }] }`. [live]
- Is a broker id real: `GET /v1/public/broker/name?broker_id=X` answers 200 with a row when it is, and HTTP 500 with code `-1101` when it is not. [live]

**Accounts**
- A Solana wallet registers with `POST /v1/register_account` and `POST /v1/orderly_key`, `chainType: "SOL"`; the wallet signs a text message (ed25519), not EIP-712. [docs]
- What the wallet signs, for registration, a new key, a withdrawal and a PnL settlement alike: the 64 ASCII characters of a keccak256 digest written as hex with no `0x`. The signature goes up as `0x` hex. So a wallet shows the user 64 letters and digits, not a readable sentence. [live, testnet]
- `account_id = keccak256(32-byte public key ‖ keccak256(utf8 broker_id))`, written as 0x hex. Recomputed for three live accounts. [live]
- An account belongs to one broker id. The same wallet on another front-end is a different account.
- The "Orderly key" is an ed25519 key made in the browser and bound by a wallet-signed message; scopes `read` and `trading`; at most 365 days. Withdrawals also need a wallet signature, so the key alone cannot withdraw. [docs]

**Reading, with no login** — `POST /v1/public/query` with a `type`:

| type | weight | what it gives |
| --- | --- | --- |
| `platformPositions` | 20 | Every open position; filters `broker_id`, `symbol`, `min_notional`; up to 5000 rows a page. Fields: `address`, `account_id`, `broker_id`, `symbol`, `side`, `position_qty`, `notional`, `average_open_price`, `mark_price`, `est_liq_price` (can be null), `unrealized_pnl`, `unsettled_pnl`, `leverage`, `margin_mode`, `opened_at` [live] |
| `accountState` | 5 | One account (by `address`, optional `broker_id` / `account_id`): collateral and positions |
| `positionContext` | 2 | One account's positions with context |
| `liquidations` | 2 | By symbol: `address`, `account_id`, `broker_id`, `side`, `position_qty`, `notional`, `mark_price`, `timestamp`. No loss figure |
| `rateLimitStatus` | 0 | What is left of the budget |

- Budget: 1200 weight a minute per IP; a 429 carries `Retry-After`; answers are cached about 5 seconds. Solana addresses are accepted and returned (base58). [live]
- Paging is by cursor: send `limit`, read `next_cursor` from the answer, send it back as `cursor`. There is no page number. Numbers come as decimal strings. `est_liq_price` of `"0"` means none. An unknown broker gives an empty list and `success: true`, not an error. [live]
- `ts` in an answer is the moment Orderly sent it, not the age of the figures in it. Nothing says how old the figures are, so the keeper stamps an account with its own clock, taken just before the request left. Orderly's clock read about 2 s behind this machine's on 2026-12-07. [live]
- `accountState` for a wallet with no account under the broker: HTTP 404, code `ADDRESS_NOT_FOUND`. **The address lookup ignores letter case**: a lower-cased base58 address finds the same account, and base58 is case-sensitive, so two different wallets could be confused. The keeper checks the `account_id` in every answer against the one it worked out itself and treats a mismatch as "no account". [live]
- `liquidations` has no row id, and ignores a time filter and a broker filter; `limit` up to 500, newest first. **One liquidation is several rows**: the account that lost the position; then, 27 ms to 2 s later, whoever took it (a liquidator, the insurance fund under broker `root`, or ordinary traders it was pushed onto) with the opposite `side` and the same quantity; then a zero-quantity insurance row. **`side` is the direction that row traded, not the side of the position lost: a liquidated long shows as `SHORT`.** The docs say the reverse. Checked against the fills of 14 accounts (one: net fills of −3.25307 BTC, shown as 8 rows marked `LONG` adding up to 3.25307). The keeper pairs each taker row with the earlier row of the same market and quantity, opposite side and another account, at most 30 s before it, and drops the taker and the zero rows; that rule explained all 4,000 rows read. The 30 s is a judgement (the longest gap seen was 1.95 s). [live, mainnet]
- The test network also lists liquidation rows with every figure null (`side`, `position_qty`, `notional`, `mark_price`): 70 of the 200 newest SOL rows on 2026-12-07, all four days old, all of one EVM account under broker `orderly`. None seen on mainnet. The keeper leaves such a row out, and warns once if it falls inside the time it was asked about. [live, testnet]
- Do not size anything from `accountState.free_collateral` or `maintenance_margin_ratio`: both are approximations. Compute margins from positions. [docs]
- Market rules: `GET /v1/public/info/{symbol}` gives `base_imr`, `base_mmr`, `imr_factor`; `GET /v1/public/futures` gives `24h_amount`, `open_interest`, `mark_price`. [live]
- Mark prices: public stream topic `markprices`, once a second. Other users' positions cannot be streamed without their key, except through the Broker Data Stream, which Orderly must switch on for a broker. [docs]

**Margin rules** [docs; liquidation price formula reproduced on a live account]
```
IMR_i = max(1 / leverage setting, base IMR_i, IMR factor_i × |notional_i|^0.8)
MMR_i = max(base MMR_i, (base MMR_i / base IMR_i) × IMR factor_i × |notional_i|^0.8)
account margin ratio = total collateral value / Σ|notional_i|      (collateral = balance + unrealised PnL)
liquidated when the ratio is below the notional-weighted MMR, at mark price
est. liquidation price = max(mark + (collateral − Σ|notional| × MMR) / (|Q_i| × MMR_i − Q_i), 0)
```
- BTC, ETH, SOL: base IMR 1% (100×), base MMR 0.6%. IMR factors: BTC 9.10e-8, ETH 1.724e-7, SOL 1.0667e-6. [live]
- Liquidation is partial: enough is handed to liquidators to restore the IMR. Fee 0.6% of the liquidated notional on BTC/ETH/SOL (1.2% or 1.5% on most others: see "Markets on mainnet"). [docs, live]
- Withdrawable = balance − total initial margin (open orders included) − positive unrealised PnL. The docs disagree with themselves when PnL is negative. [open]
- Leverage is set per symbol and margin mode (`POST /v1/client/leverages`), up to `1 / base IMR`. Raising it lowers the initial margin and so frees collateral.
- Isolated margin exists. Money added to the account reaches cross positions only.

**Markets on mainnet** [live, 2026-12-06] — `GET /v1/public/info`, one row a market
- 144 perpetual markets. By top leverage (`1 / base_imr`): 100× on 4 (BTC, ETH, SOL, and one that belongs to a single broker), 50× on 3, 20× on 27, 10× on 106, 5× on 4. "Up to 100×" is true of three markets we can list; most of the list tops out at 10×.
- Only 67 of the 144 are open to every front end (`broker_id: null`). The other 77 each belong to one broker (74 of them to the same one) and other front ends cannot trade them. The site lists a market only when `broker_id` is null or ours (`lib/venue/public.ts`, `lib/venue/markets.ts`).
- The liquidation fee is set per market, in `std_liquidation_fee`: 0.6% on BTC, ETH and SOL, 0.7% on one market, 1.2% on 64, 1.5% on 76. `liquidator_fee` is half of it (the liquidator's share; the rest goes to the insurance fund). A refund's fee part is read from the market's own row, never assumed to be 0.6% (`MarketSpec.liquidationFee`, used in `jobs/liquidations.ts` and on the site in `lib/venue/shape.ts`).

**Adding margin to someone else's account**
- Solana vault program `ErBmAD61mGFKvrFNaTJuxoPwqrS8GgtwtqJTJVjFWx9Q` (devnet `9shwxWDUNhtwkHocsUAmrNAQfBH2DHh4njdAEdHZZkF2`), instruction `deposit` with `DepositParams { account_id[32], broker_hash[32], token_hash[32], user_address[32], token_amount u64 }` and `OAppSendParams { native_fee, lz_token_fee }`. One signer pays the USDC from its own token account plus the cross-chain fee. The program checks that the three ids agree with each other, not that the signer is the user. [docs, by reading the source]
- **Is such a deposit credited to the other account? Yes, on the evidence; our own run is still owed.** Orderly's own test faucet works exactly this way: its wallet `4VDbQGnvBWWbfBmnMRKBBPBjaWhx4zVCk5KhZmCmJf9a` signs the vault `deposit` and names the claimant in `user_address`, and the claimant's account is credited. The instruction we build by hand matches the faucet's byte for byte, and our A-pays-for-B transaction simulates clean (`err: null`). The live A→B send waits for devnet SOL (see "Proofs"). [live for the faucet, simulated for ours]
- What marks the credit: the event `AccountDepositSol(accountId, depositNonce, eventId, pubkey, tokenHash, tokenAmount, srcChainId, srcChainDepositNonce, brokerHash)` on Orderly's own chain, from the Ledger contract, with `accountId` as the first topic. After it, `GET /v1/client/holding` and the public `accountState` show the balance. `srcChainDepositNonce` equals the `VaultDeposited` nonce in the Solana transaction's logs, so one deposit can be followed end to end. [live, testnet]
- Reading that event with `eth_getLogs` and no library: four topics, of which topic 0 is `0x5616dca7…c594` (written out in `adapters/live/orderly.ts`) and topic 1 the account id; the deposit nonce and the event id are the other two. The data is six words, from 0: wallet public key, token hash, amount, source chain id (`900900900` / `901901901`), source chain deposit nonce, broker hash. The keeper checks the contract, topics 0 and 1, the chain id (word 3) and the nonce (word 4), and skips a log marked `removed`. Orderly's chain makes a block every 2 s on both networks and answered a 5,000,000-block range in 0.7 s with no range limit met; the keeper looks back 14 days in pieces of 200,000 blocks, newest first, and cuts a piece into quarters if a node refuses the range. On mainnet, deposit `5UvgDoTL…` (nonce 78233) was credited 21 s after it landed. [live, both networks]
- `VaultDeposited`, as the vault program writes it into the transaction's logs (`Program data:`, base64), 168 bytes: discriminator[8] `3b3e2bc8dc686443`, `account_id`[32], `broker_hash`[32], `user_address`[32], `token_hash`[32], `src_chain_id` u128 LE, `token_amount` u64 LE, `src_chain_deposit_nonce` u64 LE at byte 160. Only a line the vault program itself wrote counts. [docs for the layout, live for the bytes: devnet nonce 6406, mainnet nonce 78233]
- Time, testnet: Solana transaction to the Ledger event 15 to 23 s when the line is clear. **One deposit took 78 min 53 s**: delivery is in order, so one stuck message holds back every deposit behind it, ours included. A rescue must be treated as "sent, not yet landed" for as long as that takes, and never be sent twice. [live]
- Time, mainnet: 861 real deposits from Solana, 2026-11-22 to 2026-12-06: fastest 19 s, 10% under 23 s, median 26 s, 90% under 32 s, 99% under 51 s, slowest 136 s (Solana transaction to arrival on Orderly's chain). [live] Source: `https://scan.layerzero-api.com/v1/messages/oapp/30213/0xCecAe061aa078e13b5e70D5F9eCee90a3F2B6AeA` (Solana is endpoint 30168, Orderly 30213).
- Cost: mainnet about 0.017 to 0.019 SOL of LayerZero fee per deposit, plus the transaction fee. Devnet quotes 207,593 lamports (212,593 all in). Orderly's own deposit fee is 0. The `native_fee` passed in is a ceiling: only the quoted fee is charged, so pass the quote plus a margin.
- Errors met in simulation: 6004 `InvalidAccountId` (the account id does not match the wallet and broker named), 3012 `AccountNotInitialized` on `allowed_broker` (that broker id is not switched on in the vault), 6007 for an amount of 0.
- The EVM routes (a per-account receiver address, `depositTo`) do not work for accounts opened with a Solana wallet. [docs]

*The deposit, piece by piece* (devnet values; the same seeds on mainnet with the mainnet ids):
```
transaction: version 0, with the lookup table; two instructions:
  ComputeBudget.setComputeUnitLimit(400_000)
  vault.deposit

data  = sha256("global:deposit")[0..8]   (f223c68952e1f2b6)
      ‖ account_id[32] ‖ keccak256(broker_id) ‖ keccak256("USDC") ‖ credited wallet's public key[32]
      ‖ amount u64 LE ‖ native_fee u64 LE ‖ lz_token_fee u64 LE (0)

fee quote: simulate vault.oapp_quote (same params, no fee fields); the first u64 of its return data is native_fee

programs: endpoint 76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6, send library (ULN302) 7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH,
          executor 6doghB248px58JSSwG4qejQ46kFMW4AMj7vzJnWZHNZn, price feed 8ahPGPjEbpgGaZx2NV1iG5Shj7TDwvsjkEDcGWjt94TP,
          DVN HtEYV4xB4wvsj5fgTkcfuChYpvGYzgzwvNhgDZQNh7wW
eid  = Orderly's LayerZero endpoint id as 4 bytes, big-endian (testnet 40200, mainnet 30213)
peer = Orderly's SolConnector address left-padded to 32 bytes (testnet 0x5Bf771A65d057e778C5f0Ed52A0003316f94322D)

seeds, vault program:   oapp ["OApp"] · authority ["VaultAuthority"] · peer ["Peer", oapp, eid] · options ["EnforcedOptions", oapp, eid]
                        broker ["Broker", keccak256(broker_id)] · token ["Token", keccak256("USDC")]
seeds, endpoint:        sendLibConfig ["SendLibraryConfig", oapp, eid] · defaultSendLibConfig ["SendLibraryConfig", eid]
                        sendLibInfo ["MessageLib", uln] · settings ["Endpoint"] · nonce ["Nonce", oapp, eid, peer] · events ["__event_authority"]
seeds, send library:    uln ["MessageLib"] · sendConfig ["SendConfig", eid, oapp] · defaultSendConfig ["SendConfig", eid] · events ["__event_authority"]
seeds, workers:         executor ["ExecutorConfig"] · price feed ["PriceFeed"] · DVN ["DvnConfig"]

accounts, in order (s = signs, w = writable):
   0 payer (s, w)                 1 payer's USDC account (w)      2 authority (w)              3 authority's USDC account (w)
   4 USDC mint                    5 peer                          6 options                    7 oapp
   8 broker                       9 token                        10 token program             11 associated token program
  12 system program
  then, passed through to LayerZero:
  13 endpoint program            14 oapp                         15 send library program      16 sendLibConfig
  17 defaultSendLibConfig        18 sendLibInfo                  19 settings                  20 nonce (w)
  21 endpoint events             22 endpoint program             23 uln                       24 sendConfig
  25 defaultSendConfig           26 payer again (s)              27 send library program      28 system program
  29 send library events         30 send library program         31 executor program          32 executor (w)
  33 price feed program          34 price feed                   35 DVN program               36 DVN (w)
  37 price feed program          38 price feed
```
Devnet has one verifier (DVN); mainnet has three, so a mainnet deposit has 47 accounts where devnet has 39. The first 31 (0 to 30 above) follow the seeds on both (mainnet peer `0xCecAe061aa078e13b5e70D5F9eCee90a3F2B6AeA`, eid 30213). **The tail is read from the chain, not written down** (`readRoute` in `adapters/live/vault.ts`), by LayerZero's own rule:
- Read the send library's `SendConfig` for this app (`["SendConfig", eid, oapp]`) and the default one (`["SendConfig", eid]`). A verifier count of 0 in the app's own config means "use the default list", 255 means "none"; an executor of all zeros means "use the default executor".
- The tail is the executor, then the required verifiers, then the optional ones. Each is four accounts: the program that owns its config account, the config account (writable), the program that owns its price feed, the price feed.
- Mainnet today: the app's own config names three verifiers, `4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb`, `7jMeX5mzXnSSKYd8DxBDP4xMnkNFZZZm5W28FWUTbwU3`, `GPjyWr8vCotGuFubDpTxDxy9Vj1ZeEN4F2dwRmFiaGab`; the default list has four. The rule rebuilds a real mainnet deposit (`5UvgDoTL…`, broker `raydium`, 47 accounts) and Orderly's devnet faucet deposit (`4XEL8puQ…`, 39 accounts) byte for byte: `test/live-payments.test.ts`. [live]
- Compute units: 346,303 used by a real mainnet deposit, 225,576 by the devnet faucet's. The keeper allows 500,000 and 400,000. Wallets put the compute-budget instruction after the vault instruction and allow 800,000; the order does not matter. [live]
- A simulated 1 USDC deposit from a funded mainnet wallet to another wallet's account, built by the keeper: no error, 346,345 units, 902 bytes, LayerZero fee 0.016839 SOL, 0.016849 SOL out in all. Not signed, not sent. [simulated, mainnet]

**Moving money inside Orderly (instant)**
- `POST /v2/internal_transfer` moves USDC from one Orderly account to another with no chain in between. On the test network, from an account opened with an EVM wallet to an account opened with a Solana wallet: accepted in 443 and 477 ms, and listed as `COMPLETED` about half a second after it was made. Brokers `woofi_pro` and `demo`, nobody asked to whitelist anything. [live, testnet]
- The sender's wallet signs each transfer (EVM: EIP-712 `InternalTransfer { receiver bytes32, token string, amount uint256, transferNonce uint64 }` on the domain `{ name "Orderly", version "1", chainId, verifyingContract: the Ledger }`), with the nonce from `GET /v1/transfer_nonce`; the request itself is signed with the Orderly key. History: `GET /v1/internal_transfer_history?side=OUT`.
- Not tried: a sender that is a Solana wallet, and mainnet. The docs say a transfer between two accounts of one broker needs that broker to be "whitelisted" and do not say who grants it. **This is the question for Orderly that matters most: half a second instead of half a minute decides whether rescues work at high leverage.** [open]

**Taking money out**
- A withdrawal needs the wallet's signature as well as the Orderly key. Fee 1 USDC, taken from the amount: 5 asked for, 4 arrive. [live, testnet]
- It lands on Solana as one transaction of the vault program (instruction `LzReceive`), signed and paid for by Orderly's relayer, in which the vault's USDC account goes down and the holder's USDC account goes up by the same amount. **Orderly creates the holder's USDC account if there is none**: both test wallets held no SOL and no USDC account. Request to arrival: 26 to 31 s in the runs we timed. [live, devnet: `4HWreS8G8KBGUesKrAwzudxLBR15fabbVtgBKq1NomM3AGvofFV18eGzJQqdkobbmigJbqZuF6MEPe8ZmWb6Hzy1`, `2Ga3kQiDiyPi6dKhnXkyCzcnPWPF2MfrEowyRHxTRt8jmsWwPTXTL8xiqhAvMocWuafjDoLH2CKuKnfNv3p72DLZ`]
- So the keeper sees a holder's withdrawal exactly, on chain: a transaction on the holder's USDC account in which the vault's USDC account falls by the amount. Money moved inside Orderly (the instant transfer above) is not visible this way.
- The same on mainnet: `zE1vCvnR…` paid 836 USDC for a withdrawal of 837 (fee 1). **Mainnet withdrawals are version 1 transactions**: `getTransaction` must be asked with `maxSupportedTransactionVersion: 1`, or it refuses them. web3.js 1.99 reads them. [live]
- Which account the money left is in the vault's event `VaultWithdrawn`, 217 bytes: discriminator[8] `ee09dbacbc4d4868`, `account_id`[32], `sender_chain_type` u8, `sender`[32], `receiver`[32], `broker_hash`[32], `token_hash`[32], `token_amount` u64 LE, `fee` u128 LE, `chain_id` u128 LE, `withdraw_nonce` u64 LE. `token_amount − fee` arrives. One wallet can have an account under several brokers, and all of them pay into the same USDC account, so the keeper counts a payout only when the event's `account_id` is the wallet's account under our broker. A vault payout whose event cannot be read is counted, with a warning: counting too much makes a refund smaller, counting too little would overpay. [docs for the layout, live for the bytes]
- Not seen by the keeper: a withdrawal sent to another wallet, and a withdrawal in a token other than USDC. [open]
- Our own refunds are plain USDC transfers and get no such help: the keeper must create the holder's USDC account itself when it is missing, and pay the rent for it.

**Solana addresses (mainnet / devnet)**

| | Mainnet | Devnet |
| --- | --- | --- |
| USDC mint | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |
| Vault program | `ErBmAD61mGFKvrFNaTJuxoPwqrS8GgtwtqJTJVjFWx9Q` | `9shwxWDUNhtwkHocsUAmrNAQfBH2DHh4njdAEdHZZkF2` |
| Vault authority | `2AoLiH5kVBG2ot1qKoh4ro8F95KQb7HEBbJmkxrwYBec` | `CT9AgCVpWQCuPyVMriYKxTdrkH5DFmn2oiYhGKcNwPCm` |
| OApp config | `4ffJMy1qwt9bD9r9Ty1VsdYECaDR88sP6JD1EFM7T1Np` | `5YsvfmqrMY9KWskY1e1uU2haJJZZHK7UAw8V6qpDsYm5` |
| Vault USDC account | `77puyQ4K4ov82qzBuda4q9iMh2Ux49YnnBNWqxQkcrXE` | `HL4NkDbY9FgQySWJwpK92W8iXq1b5wovLvL7K3roedCj` |
| Lookup table | `8iq7xCQt3bLdRRn4A46d5GuaXYinBoiAhbe2sUmZVzwg` | `BbGKfxuPwDmu58BjPpd7PMG69TqnZjSpKaLDMgf9E9Dr` |

Orderly's own chain: id 291, `https://rpc.orderly.network`, Ledger `0x6F7a338F2aA472838dEFD3283eB360d4Dff5D203`. Contract ABIs: `github.com/OrderlyNetwork/contract-evm-abi`. Solana vault source: `github.com/OrderlyNetwork/solana-vault`.

**Builders**
- A broker id costs a one-time $10 through Orderly One; no staking. A custom front-end with the SDK is allowed at every tier. [docs]
- Base taker fee 3 bps (Public tier). The builder sets its own rate at or above the base (`POST /v1/broker/fee_rate/default`, 0.1 bps steps) and keeps the difference, settled daily to the builder's admin account.
- Whether a new broker id is switched on for the Solana vault automatically: [open].
- SDK, all 3.4.2 on 2026-11-24: `@orderly.network/hooks`, `types`, `core`, `net`, `utils`, `default-solana-adapter`; `@orderly.network/perp` 5.4.2 (pure formulas). The hooks have no UI dependency.
- On the `demo` broker the taker and maker fee both read 10 bps. `useAccountInfo()` gives fee rates in bps.

**Test network**
- Brokers `demo` and `woofi_pro`. Solana devnet is chain `901901901`; Orderly's test chain is id 4460, `https://testnet-rpc.orderly.org`, Ledger `0x1826B75e2ef249173FC735149AE4B8e9ea10abff`; LayerZero's test explorer is `https://scan-testnet.layerzero-api.com/v1`.
- Test USDC for a Solana wallet: `POST https://testnet-operator-sol.orderly.org/v1/faucet/usdc` with `{ user_address, broker_id }`. It was empty on 2026-12-06 (`… failed with err: Some(InstructionError(0, Custom(1)))`), and it answers HTTP 200 with `success: false`.
- The way round: an EVM wallet on Arbitrum Sepolia (`chain_id "421614"`) registers, claims from `POST https://testnet-operator-evm.orderly.org/v1/faucet/usdc` with `{ chain_id, user_address, broker_id }` (1,000 test USDC, credited 35 s later), and passes it to the Solana wallet's account with an internal transfer. [live]
- Devnet SOL is the missing piece for anything that sends a Solana transaction (a deposit, a pool): the RPC faucet is closed (HTTP 410) and the web faucet needs a login.

**Size:** about $23M traded in 24 hours on 2026-12-06 (BTC $8M, SOL $1M). [live]

## The site and Orderly's SDK

Proven on the test network through our own screens with a Solana wallet: connect, enable trading, set leverage, market and limit orders, cancel, close, withdraw, settle PnL. [live]

- **What the wallet is asked for.** Enabling trading: two signatures (the account, then the trading key). A withdrawal: one. Settling PnL: one. Leverage, orders and cancels: none, the trading key in the browser signs them. A return visit reconnects and asks for nothing.
- **The trading key** has scope `read,trading`, lasts 365 days and lives in the browser's local storage (`orderly_<network>_<address>`). It cannot withdraw.
- **Where the SDK loads.** `OrderlyConfigProvider` renders nothing until it has run in a browser, so nothing inside it can be server-rendered. It wraps the trading screen only (`components/venue/OrderlyProviders.tsx`); the wallet layer that every page needs is separate and light (`components/venue/WalletProviders.tsx`). In the production build the SDK is one chunk of about 2 MB before compression, loaded by `/trade/[coin]` and by no other page. Any page that imports from `@orderly.network/hooks` pulls that chunk in: public figures elsewhere (the landing page's prices) come from Orderly's REST with plain `fetch`.
- **A new account's first money does not show.** The SDK merges a balance update only into tokens the account already lists, so an account that has never held anything stays at $0.00 until `/v1/client/holding` is fetched again. `lib/venue/balance.ts` refetches it on every balance or wallet message, every 45 s while the tab is in view, and every 5 s for a few minutes after a deposit, withdrawal or settlement.
- **A hidden tab does no sums.** The SDK does its account maths in `requestIdleCallback` and skips price-driven sums while `document.visibilityState` is not `visible`. In a background tab the balance and positions stand still until the tab is shown. Harmless for a user; it matters for automated checks in a browser that is not on screen. For those: before the trading screen first loads, set `window.requestIdleCallback = undefined`, then move to it without a reload, so the SDK takes its timer fallback.
- **Chart data.** REST `GET /v1/tv/history` with resolutions `1, 5, 15, 30, 60, 4h, 12h, 1D, 1W, 1M`; live candles on the public stream, topic `{symbol}@kline_{1m|5m|15m|30m|1h|4h|12h|1d|1w|1M}`.
- **Small things.** `useDeposit` needs `dstToken: 'USDC'`. The SDK's usage reporting is switched off in our setup. A close is sent as `{ symbol, order_type: "MARKET", side, order_quantity, reduce_only: true, margin_mode }` to `POST /v1/order`. Coin logos: `https://oss.orderly.network/static/symbol_logo/{COIN}.png`.
- **Our figures against Orderly's.** On an open test position the liquidation price Orderly printed (58.143) equalled ours for zero room, and "room before liquidation" is (account value − maintenance margin) / notional. [live]

Next.js 16 habits that bit us:
- A page left by a link stays in the document, hidden (`display: none`), so the old page's buttons and forms are still there. Anything that searches the page for an element must skip the hidden ones.
- `next dev` writes to `.next/dev`, so a production build can run beside it. `next typegen` rebuilds the route types without a build; `pnpm typecheck` runs it first.
- `next/font` warns on every build for a face it has no size figures for, unless a `fallback` is named. Outfit, the headline face, has them and needs none.
- `next dev` sometimes keeps serving the style sheet from before the last save of `globals.css` (seen several times, with one save and with two close together). If a change does not show, save the file once more with a real difference in it; saving the same text again does nothing.
- A number worked out with `Math.log` (and its relatives) can differ in its last digit between the server and the browser, which is enough to fail hydration when it is printed into an SVG attribute. Round such numbers before they are drawn (`round` in `components/radar/scope.tsx`).
- The share picture (`/opengraph-image`, `/twitter-image`), the token's logo (`/token-logo.png`) and the home-screen icon are drawn in code from the brand file (`lib/social-image.tsx`) and written once, at build time. The renderer is not a browser: no stylesheet, no CSS variables, flexbox only, and fonts from files (`@fontsource/*`, `.woff`). In `next dev` an edited drawing can keep being served from the old code until the server restarts; the build is always right.

## Meteora (the token's curve)

The token launches on a bonding curve and graduates to a DAMM v2 pool. The model is the one in the `rec` launchpad repo; the numbers are Mayday's.

- Product: Dynamic Bonding Curve, program `dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN`. SDK `@meteora-ag/dynamic-bonding-curve-sdk` 2.0.1: `new DynamicBondingCurveClient(conn, 'confirmed')` with `.partner`, `.creator`, `.migration`, `.state`.
- A launch is two accounts. The **settings** (`poolConfig`, made once with `partner.createConfig2`) hold the curve's shape, the fee and the fee wallet (`feeClaimer`), and never change. The **curve** (`virtualPool`, made with `creator.createPoolWithFirstBuy`) is one token on those settings; the program creates the mint and its metadata itself. The curve's address is `deriveDbcPoolAddress(quoteMint, baseMint, config)`.
- Mayday's settings, built by `buildCurveWithMarketCap` (`apps/web/src/lib/launch/curve.ts`): supply 1,000,000,000 at 6 decimals, plain SPL, token authority `Immutable`; quote wrapped SOL; start cap $1,890 and graduation cap $23,000 (they were $2,500 and $25,000 until 2026-12-18, and the graduation cap $28,000 until 2026-12-07; lowered at the owner's request), turned into SOL at the price of the moment; fee a flat 300 bps from the first second (`FeeSchedulerLinear` with start and end equal, zero periods, zero duration: the SDK refuses anything else for a constant fee); `collectFeeMode` 0 (`QuoteToken`: SOL only); creator share 0; `enableFirstSwapWithMinFee` off; no pool creation fee; no vesting; migration to DAMM v2 with `MigrationFeeOption.Customizable` (6): pool fee 300 bps, collect mode `QuoteToken`, dynamic fee off, 100% of the liquidity permanently locked to the partner (the fee wallet), 0 to the creator.
- At SOL $150 the curve is one segment and graduates after 34.161724532 SOL of buys net of fees (about $5,124, or about $5,283 with the 3% fee); about 78% of the supply is sold on the curve. In dollars the amount of buys is the same at any SOL price. [tested]
- Market cap in SOL of a Q64 square-root price: `(sqrt / 2^64)^2 × supplyRaw / 1e9`. What a first buy gets: `net = in × 9700 / 10000; next = sqrtStart + (net << 128) / L; out = L × (next − sqrtStart) / (sqrtStart × next)`. A mainnet simulation of a first buy matched this to the fee. [live, mainnet, simulated]
- The settings transaction, simulated on mainnet with a stand-in wallet: 600 bytes before the compute-budget instruction the page adds, 2 signatures (the wallet and the new settings account), 30,160 units, 0.00597408 SOL of rent. Run again on 2026-12-18 for the $1,890 and $23,000 caps, with the dev wallet named as the payer and SOL at $56.233: no error, 30,163 units, and read back from the simulated settings account: fee claimer the dev wallet, `cliffFeeNumerator` 30,000,000 (fees are parts of a billion), collect mode 0, migration option 1, threshold 91,125,472,230 lamports (the figure the toolkit works out, $5,124.26), start cap $1,890.00, graduation cap $23,000.00. The three scheduler factors were read as zero in the first run, at $28,000. [live, mainnet, simulated only]
- An earlier version started the fee at 9,900 bps and let it fall to 300 over six seconds, against bots. It was removed on 2026-12-07 at the owner's request; the page now refuses settings whose curve fee is not a flat 300 bps.
- The launch with a first buy, simulated on mainnet on somebody else's live SOL settings: 936 bytes, 2 signatures (the wallet and the new mint), 156,408 units, 7 instructions; the curve appeared at the derived address with the wallet as creator. [live, mainnet, simulated only]
- After graduation the pool is at `deriveDammV2PoolAddress(DAMM_V2_MIGRATION_FEE_ADDRESS[migrationFeeOption], mint, wrappedSol)` (for option 6: `A8gMrEPJkacWkcb3DGwtJwTe16HktSEfvwtuDh2MCtck`), token A = the token, token B = SOL. Checked against a real graduated coin. The partner's locked liquidity is a position whose NFT the fee wallet holds; `CpAmm.getUserPositionByPool(pool, feeWallet)` finds it. [live, mainnet]
- A curve can still hold partner fees after it has graduated, and they can still be claimed: `claimPartnerTradingFee` simulated clean on a graduated curve holding 0.495 SOL. [live, mainnet, simulated only]
- The claim as the keeper builds it (`collector/live/curve.ts`): `partner.claimPartnerTradingFee({ feeClaimer, payer, receiver, pool, maxBaseAmount: 0, maxQuoteAmount: <what was read> })`. The SDK opens a temporary wrapped-SOL account at an address made from the wallet and a seed, the program pays the fee into it, and it is closed into the wallet in the same transaction. In the program's `claim_trading_fee` instruction: settings at 1, curve at 2 (w), the claimer's token account at 3 (w), the wrapped-SOL account at 4 (w), token vault at 5 (w), SOL vault at 6 (w), the signer at 9. 810 bytes, 6 accounts written, 16,901 units, on a live curve (0.096 SOL waiting) and on a graduated one alike; the wallet's token account is not opened when nothing is asked of the token side. The keeper allows 60,000 units. [live, mainnet, simulated only]
- The keeper holds that claim to the pool claim's standard: exactly one instruction to the curve program naming the accounts it read, no write outside the six accounts, no program outside Compute Budget, System, Associated Token, Token and the curve program, one signer, a simulation that pays the wallet what was waiting, the temporary account gone, nothing else of the wallet reduced, the SOL reserve kept.
- `LaunchedFees` picks where to claim: the curve until it graduates; after that the pool, except that what the curve still holds is taken first when it is at least `COLLECT_MIN_SOL`. On two real coins that graduated from a curve it found the pool and the position, and the existing pool claim built and simulated clean (721 bytes). [live, mainnet, simulated only]
- web3.js `getTransaction` with `maxSupportedTransactionVersion: 0` throws on the newer version-1 transactions; a raw `getTransaction` call with `maxSupportedTransactionVersion: 1` reads them.
- Not handled [open]: a surplus left on the curve when the completing buy overshoots (`partner_withdraw_surplus`); the migration transaction (`migration.migrateToDammV2`) has not been simulated.

## Handing the launch to the keeper

After a launch the keeper has to learn two public addresses, the token and its curve. The launch page hands them over, so nothing is pasted into Dokploy.

- The page asks the wallet to sign a text (`signMessage`, ed25519, no transaction): `launchMessage(network, token, curve)` in `packages/shared/src/launch.ts`, which reads `Mayday: use this launch.` / `Network: mainnet` / `Token: <mint>` / `Curve: <curve>` on four lines. The network is in the text so a test-network signature is worth nothing on mainnet.
- `POST /v1/launch` with `{ token, curve, signature }` (signature in base64). The API has no chain access and decides nothing: it leaves a note in `meta_kv` under `launchtry:<curve>` and answers 202 `{ status: "checking" }`. It refuses in demo mode (409 `demo_mode`), when a token is already set (409 `already_set`, or 200 `saved` when it is the same token), when the keeper is not listening (409 `not_listening`, with the keeper's own sentence), past 6 requests a minute from one address (429) and past 20 waiting notes (429 `busy`).
- `GET /v1/launch` tells the page where things stand: the token and curve in use, whether they came from `settings` or were `saved`, whether the keeper is listening and why not, and the last refusal with its reason.
- The keeper listens only while it has no token, is not the demo, has `COLLECTOR_ADDRESS`, and has a database file. Every 5 seconds it reads up to 5 notes and takes one only when **both** hold: the signature is the collector wallet's over exactly that text, and the chain, read at `finalized`, shows a curve of the bonding-curve program for that token, paired with SOL, plain SPL, fee in SOL, with the collector wallet as fee wallet. A curve that is not on the chain yet is tried again for up to two minutes.
- Why both. Anybody can create settings that name our wallet as fee wallet and launch a token on them, so the chain alone proves nothing about which token is ours. And the signature alone would let the wallet's owner hand over a curve whose fees go elsewhere by mistake. The curve's `creator` field is not used: the creator signs the launch, but the SDK also has an instruction that moves the creator, and its signer rules were not checked.
- A launch that is taken is written to `launch-<network>.json` beside the database (written to a temporary file, then renamed). The keeper then stops and starts again inside the same process with the token; it holds its keys in memory only for as long as it is waiting for a launch. The API reads the same file (at most every 2 seconds) and lays it over its settings on every request, so the site shows the token without a redeploy.
- Settings win: with `TOKEN_ADDRESS` set, the file is not read. A file naming the payout or the collector wallet as the token is ignored. Deleting the file forgets the launch.
- `meta_kv` keys: `launchtry:<curve>` (a waiting note), `launch_listening` (`yes`, or the sentence saying why not), `launch_refused` (the last refusal: curve, reason, time).
- Shown so far [tested; test network]: 20 tests with real ed25519 keys and a made-up chain, and one rehearsal against devnet with a throwaway wallet, in which the keeper checked the signature, read the chain and refused a curve whose fee wallet was another wallet. A launch accepted on a real chain has not been seen [open].

## The coin's description and links

The token carries one link for good, `https://mayday.fast/token.json`. What the link answers is typed on the launch page and can be changed later.

- `token.json` (`apps/web/src/app/token.json/route.ts`) is answered at request time. It asks the keeper's API for `GET /v1/coin` (2.5 s at most) and serves what the keeper kept; with nothing kept it serves the built-in description. If the API does not answer it serves what the API said last, so a short outage changes nothing; a site restarted while the API is down serves the built-in description until the API is back.
- The answer, built by `coinJson` in `packages/shared/src/coin.ts`: `name`, `symbol`, `description`, `image`, `external_url`, and the links three ways because readers differ: `website` / `twitter` / `telegram` at the top (the launchpad habit), and the same under `extensions`. A link that is not set is left out.
- Saving. The page tidies what was typed (`tidyCoin`: one paragraph, whole https links, `@name` becomes the X link), the wallet signs `coinMessage(network, details, at)`, seven lines naming the network, the time and every field, and the page sends `POST /v1/coin` with `{ details, at, signature }`. The API checks the form only and leaves a note under `cointry:<start of the signature>`; it refuses the demo (409), a keeper that is not listening (409), a time more than 10 minutes from its clock (400), 6 tries a minute from one address and 20 waiting notes (429).
- The keeper (`apps/keeper/src/coin.ts`) reads the notes every 2 seconds, before the launch and after it, and keeps one only when the collector wallet signed exactly that message, the time is within 10 minutes of its clock, and the time is later than that of what it already keeps. So an old signature sent again cannot bring an old description back. No field can contain a line break, so the signed text cannot be read two ways.
- `meta_kv` keys: `cointry:<id>` (a waiting save), `coin_details` (`{ details, at }`), `coin_listening` (`yes`, or the sentence saying why not), `coin_refused` (the last refusal).
- The launch page reads the link itself, the way a wallet would, and holds the launch until the link shows what is typed. [tested; run end to end locally with a throwaway wallet]
- Not checked [open]: which of the link fields each wallet and explorer shows, and how long each keeps an old answer.

## Meteora (the token's pool)

This is the pool the curve graduates to. A token can also be put straight into such a pool with no curve (`POOL_ADDRESS` and `POSITION_ADDRESS`); Mayday does not launch that way.


- Product: DAMM v2 (cp-amm), program `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`, a *customizable* pool (no config key).
- Settings: token A = the token (plain SPL mint), token B = wrapped SOL `So11111111111111111111111111111111111111112`, base fee 300 bps flat, collect fee mode 1 (`OnlyB`: the fee is taken in SOL on buys and on sells), dynamic fee off. [docs]
- Meteora keeps 20% of the fee. The liquidity provider gets 80%, so 2.4% of volume while we hold essentially all the liquidity. Permanently locked liquidity still earns and can claim.
- SDK `@meteora-ag/cp-amm-sdk` 1.5.1, class `CpAmm`: `getUserPositionByPool(pool, user)`, `fetchPoolState`, `fetchPositionState`, `getUnClaimLpFee(poolState, positionState)` → `{ feeTokenA, feeTokenB }` (SOL is `feeTokenB`), `claimPositionFee` / `claimPositionFee2`. The position NFT's holder signs, or a Token-2022 delegate with the `ClaimPositionFee` or `ClaimPositionFeeToOwner` permission. [docs] The keeper reads the pool, the position and the NFT's token account itself, in one `getMultipleAccounts`, and decodes the first two with the SDK's own layout: `cpAmm._program.coder.accounts.decode('pool' | 'position', data)` (anchor's `encode` cannot write a pool back: its buffer is 1,000 bytes and a pool is 1,112). [live]
- The fee exists only in this pool. Anyone can open another pool for the token: devnet lists 672 public configs, among them `OnlyB` at 25 to 600 bps, and a config pool is addressed per (config, pair). [live, read-only]
- Fee maths, from the program source: `OnlyB` takes the fee on the SOL going in on a buy and on the SOL coming out on a sell; the protocol's share is `floor(fee × 20 / 100)`. So the position gets 2.4% of SOL in on a buy and 2.4% of gross SOL out on a sell. [docs]
- Creating such a pool directly, in a form that passes the SDK's validator (not used by the launch any more, and never run against the program):
  ```js
  const baseFee = getBaseFeeParams({
    baseFeeMode: BaseFeeMode.FeeTimeSchedulerLinear, // 0
    // start and end equal means flat; the SDK then insists on zero periods and zero duration
    feeTimeSchedulerParam: { startingFeeBps: 300, endingFeeBps: 300, numberOfPeriod: 0, totalDuration: 0 },
  });
  const { initSqrtPrice, liquidityDelta } = cpAmm.preparePoolCreationParams({
    tokenAAmount, tokenBAmount, minSqrtPrice: MIN_SQRT_PRICE, maxSqrtPrice: MAX_SQRT_PRICE, collectFeeMode: 1 });
  cpAmm.createCustomPool({ payer, creator, positionNft /* new keypair, co-signs */,
    tokenAMint, tokenBMint: NATIVE_MINT, tokenAAmount, tokenBAmount,
    sqrtMinPrice: MIN_SQRT_PRICE, sqrtMaxPrice: MAX_SQRT_PRICE, initSqrtPrice, liquidityDelta,
    poolFees: { baseFee, compoundingFeeBps: 0, padding: 0, dynamicFee: null },
    hasAlphaVault: false, collectFeeMode: 1, activationPoint: null, activationType: 1,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID });
  ```
- Letting a second key claim: `cpAmm.updateDelegatePermission({ owner, position, positionNftAccount, delegate, permission })`, signed by the owner. `ClaimPositionFee` (bit 8) lets the delegate send the fees anywhere, itself included. `ClaimPositionFeeToOwner` (bit 16) forces them into the NFT owner's own token accounts, as wrapped SOL only the owner can unwrap. The delegate then calls `claimPositionFee` with itself as `owner`. It cannot move the NFT or the liquidity. The instruction exists in the deployed devnet program. [live, simulated only]
- The same on mainnet, simulated in one transaction with the grant, on a real position: with `ClaimPositionFee` the delegate's claim succeeds (43,038 units); with only `ClaimPositionFeeToOwner` a claim into the delegate's own accounts fails with 6060 `IncorrectATA`; with neither it fails with 6053 `InvalidAuthority`. The keeper therefore accepts exactly two ways to be allowed: the collector wallet owns the NFT's token account (holder), or that account names it as delegate **and** the position's `delegatePermission` (a u32 at byte 392) has bit 8. Bit 16 alone is refused with a sentence that says which permission to give. [live, mainnet, simulated only]
- A claim (`claimPositionFee2({ owner, receiver, feePayer, … })`) pays into the two associated token accounts of `owner`, the wallet that signs, opening them if they are not there, and then closes that wallet's **whole** wrapped-SOL account into `receiver`: that is how the fee becomes SOL. Any wrapped SOL the wallet already held is unwrapped with it. Holder or delegate, the keeper passes the collector wallet as `owner`, `receiver` and `feePayer`, so the wallet that signs is the wallet that is paid. (An earlier note here said `receiver` alone redirects the fee; it only says where the closed account's SOL goes.) [live, mainnet, simulated]
- The claim as the keeper builds it: Compute Budget ×2, Associated Token `CreateIdempotent` ×2 (the token, wrapped SOL), cp-amm `claimPositionFee` (discriminator `b4269a118521a2d3`), Token `CloseAccount`. The cp-amm instruction's 15 accounts, in order: pool authority `HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC`, pool, position (w), claimer's token account (w), claimer's wrapped-SOL account (w), token vault (w), SOL vault (w), token mint, wrapped-SOL mint, the NFT's token account, signer, token program ×2, event authority `3rmHSu74h1ZcmAisVcWerTCiRDQbUrBKmcwptYGjHfet`, the program. 17 accounts in all, 6 writable: the wallet, its two token accounts, the position and the two vaults. The pool and the NFT's account are only read. A delegate's claim has the same accounts; only who signs and whose token accounts are paid differ. [live, mainnet]
- Figures from simulated claims on mainnet (signature checks off, strangers' public addresses, nothing signed): 3.4457 SOL waiting → the wallet up by exactly that less the 6,500-lamport fee ceiling, 37,905 units of a 150,000 limit, 721 bytes; another position, 0.1631 SOL, 39,575 units with one token account still to open. A real earlier claim of the first position (`4Y599bwu…`) read back from its finalized record as 4.267961362 SOL paid and 7,033 lamports of fee. [live, mainnet]
- What the keeper refuses before it would sign a claim: any account written to outside those six plus the pool and the NFT's account, any other program, any second signature, a failed simulation, a node that gives no before-and-after balances, the wallet's SOL up by less than what was waiting (less the fee and one token account's rent), any other token account of the wallet changed, opened, re-owned, or given a delegate or a close authority, and a wallet left under its reserve.
- To record at launch: token mint, pool, position, position NFT mint and its token account, the two vaults, the claim signer.
- Pool data with no key: `https://damm-v2.datapi.meteora.ag`, 10 requests a second. `GET /pools/{address}` gives `token_x` and `token_y` (each with `address`, `name`, `symbol`, `price` in USD, `market_cap`, `holders`), `tvl`, `volume["24h"]` and `pool_config.base_fee_pct` (3 for our fee). `GET /pools/{address}/ohlcv?timeframe=1h&start_time=&end_time=` (Unix seconds) gives `data[]` candles whose `close` is in **SOL per token**, not dollars: multiply by `token_y.price`. A pool it does not know is a 404. Also `/pools?page=&page_size=` and `/volume/history`. [live]
- The keeper's 24-hour average price (the liquidation and coverage figure) is the mean of the last day's hourly closes times the SOL price from the pool read. The site's token figures come from Jupiter first and this API second, each filling what the other lacks; the pool fee shown is the pool's own `base_fee_pct`.

## Jupiter

- Two ways to get a swap. `GET https://api.jup.ag/swap/v2/order` (`inputMint`, `outputMint`, `amount`, `taker`, `slippageBps`) returns a finished unsigned transaction and a `requestId`, to be landed with `POST /swap/v2/execute` (`{ signedTransaction, requestId }` → `status`, `signature`, `code`, `outputAmountResult`). `GET https://api.jup.ag/swap/v2/build` returns the swap as separate instructions, for a transaction we put together and send ourselves. [docs]
- **The keeper uses `/build` and never `/execute`.** A plain `/order` for SOL to USDC came back from Jupiter's RFQ router (`jupiterz`): the market maker is the fee payer, the transaction needs two signatures, and it can only land through `/execute`. With `receiver=<wallet>&excludeRouters=jupiterz,dflow,okx` it is a one-signature Metis route, but still Jupiter's transaction with Jupiter's 2 bps fee. `/build` is Metis only, takes no Jupiter fee, gives no `requestId`, and its transaction has one signer, so it goes out through the keeper's own RPCs and is followed by its signature like every other. [live, mainnet, read-only]
- `/build` parameters used: `inputMint` (wrapped SOL), `outputMint` (USDC), `amount` (lamports), `taker` (the collector wallet), `slippageBps`, `destinationTokenAccount` (the **payout wallet's** USDC account: the USDC never rests in the collector wallet) and `maxAccounts=30`. Answer: `inAmount`, `outAmount`, `otherAmountThreshold` (the least the order may deliver), `swapMode`, `routePlan`, `computeBudgetInstructions`, `setupInstructions`, `swapInstruction`, `cleanupInstruction`, `otherInstructions`, `tipInstruction`, `addressesByLookupTableAddress`, `blockhashWithMetadata`. The keeper uses the setup, swap and cleanup instructions only: its own blockhash, its own compute limit and priority fee, nobody tipped, and the lookup tables read from the chain by address, never from Jupiter's list of what they hold. There is no direct-routes switch on `/build` (only `dexes`, `excludeDexes`, `mode`, `maxAccounts`). [docs, live]
- What a real order looks like, top level, on every one of over thirty asked for: Compute Budget ×2 (ours), Associated Token `CreateIdempotent` (the taker's wrapped-SOL account), System transfer of exactly the lamports swapped into it, Token `SyncNative`, Associated Token `CreateIdempotent` (the taker's **own** USDC account, although the USDC goes elsewhere: a one-time rent the first time), one instruction of `JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4` (discriminator `bb64facc31c4af14`), Token `CloseAccount` of the wrapped-SOL account into the taker. That close unwraps **all** wrapped SOL the wallet holds, not just this swap's. [live, mainnet]
- Why `maxAccounts=30`: without it, 3 of 11 orders routed through a third token and opened an account for it in the taker's wallet, which the keeper refuses. With it, 19 of 20 orders from 0.05 to 32 SOL passed every check (the other failed in simulation inside a pool, error 6020), delivering between 5.0 bps under and 11.0 bps over Orderly's SOL mark in simulation, using 61,617 to 155,583 compute units, 616 to 825 bytes, 1 or 2 lookup tables, with a fee ceiling of 5,971 to 7,119 lamports. One recorded order: 1 SOL at a mark of 61.294 → expected 61.303878 USDC, Jupiter's own minimum 60.997359, our floor 60.681060, simulated 61.308054. [live, mainnet, simulated only]
- The keeper's checks on an order, all of which must pass before it is signed. On its bytes: (1) the collector wallet pays the fee and is the only signer; (2) every top-level instruction is Compute Budget, System, Token, Associated Token or Jupiter's program, the last exactly once; (3) the System, Token and Associated Token instructions may only open the wallet's wrapped-SOL and USDC accounts, move exactly the swapped lamports into the first, sync it and close it back into the wallet (so no `Approve`, `SetAuthority`, `Assign`, stray transfer or close elsewhere). On the simulation: (4) it succeeds, takes no more SOL than the swap plus fees, pays at least the floor into the payout wallet's USDC account, and leaves every other token account of the wallet untouched, un-delegated and its own. Before asking: (5) no price from Orderly, no swap; the floor is the mark less `COLLECT_MAX_SLIPPAGE_PCT` (1%), rounded up, and Jupiter is told half of that as `slippageBps`; (6) no swap over `COLLECT_MAX_ORDER_USD`. What Jupiter's program does **inside** its one instruction cannot be read from the bytes; only the simulation speaks for it, and a simulation is not the real run. [live]
- Limits: no key 0.5 requests a second, a free key (`x-api-key`) 1 a second, counted over a 60-second sliding window shared by swap and token requests. A 429 carries `x-ratelimit-reset`: the Unix second at which one slot frees. The keeper sends every Jupiter request through one gate (one at a time, 2.1 s apart without a key, 1.1 s with), and after a 429 asks nothing until that second, or for 5 s doubling to 5 minutes when there is no usable hint. [docs, live]
- Token figures for the site: `GET https://api.jup.ag/tokens/v2/search?query=<mint>` returns a list; the row whose `id` is exactly the mint has `name`, `symbol`, `usdPrice`, `mcap`, `fdv`, `liquidity`, `holderCount`, `totalSupply` and `stats24h` (`priceChange`, `buyVolume`, `sellVolume`). [live]
- The site's default buy link is `https://jup.ag/swap?sell=So11111111111111111111111111111111111111112&buy=<mint>`. Jupiter does not document that form; open it once with the real mint before launch. [open]
- A landed swap is read back the way a payment is: the finalized transaction's own record of the payout wallet's USDC account before and after. That reading is proven on a real USDC transfer, not yet on a real swap of ours. [open]

## Solana

- Holders of a mint: `getProgramAccounts` on the token program with `dataSize 165` and a `memcmp` on the mint at offset 0; or a provider's paged variant (Helius `getProgramAccountsV2` with `changedSinceSlot`, DAS `getTokenAccounts`). Sum per owner. Supply from `getTokenSupply`.
- The public RPC allows about 100 requests per 10 seconds per IP and 40 per method, and is not meant for this. A paid RPC is needed for the holder list.
- Measured on the public RPC, 2026-12-07: `getTransaction` about one a second before a 429; `getTokenAccountsByOwner` and `getProgramAccounts` are limited harder still ("Too many requests for a specific RPC call"). A wallet's seven days of USDC history can take dozens of transaction reads, so a keeper on the public RPC falls behind. The smoke command runs on it only because it paces itself. [live]
- A transaction can land only until its `lastValidBlockHeight`. Past that height, and absent from history, it never will.
- How the keeper decides (`outcome` in `adapters/live/settlement.ts`): at each of two RPC providers it reads the block height first and the signature's status second, both at `finalized`, with history searched. Landed: only when the first provider shows it finalized. Expired: only when both providers are past the height and neither knows the signature. Anything else is "still pending"; a provider that cannot be read is an error, never a guess.
- `simulateTransaction` gives balances before and after (`preBalances`, `postBalances`, `preTokenBalances`, `postTokenBalances`) on current nodes, so a payment can be checked to the last unit before it is signed. It charges the priority fee on the unit **limit**, not on the units used: 5,200 lamports for a transfer with a 20,000 limit at 10,000 micro-lamports. [live, mainnet]
- Rent for a token account is 1,488,440 lamports now (it was 2,039,280). Read it from the RPC, never write it down. [live, mainnet]
- Mainnet has version 1 transactions. Anything that reads history asks with `maxSupportedTransactionVersion: 1`. [live]
- `simulateTransaction` with `accounts: { addresses: [...] }` also returns those accounts as the transaction left them (owner, lamports, data). The collector names every writable account, and reads from the bytes what the balances cannot show: a token account's owner, its delegate and its close authority. [live, mainnet]
- Closing a wrapped-SOL account pays out everything in it. Both the claim and the swap close the collector wallet's associated wrapped-SOL account, so that wallet should not be used to hold wrapped SOL. [live, mainnet, simulated]
- Addresses are base58 and case-sensitive.

## Proofs

| | What | State |
| --- | --- | --- |
| a | A deposit signed by wallet A is credited to wallet B's Orderly account (devnet + Orderly testnet) | shown by Orderly's own faucet, which does exactly this; our instruction matches it byte for byte and simulates clean. The keeper's own builder (`adapters/live/payments.ts`) rebuilds that faucet deposit and a real mainnet deposit byte for byte, and its mainnet A-pays-for-B deposit simulates clean. Our own live send is still owed: nothing has been signed or sent |
| b | The Orderly SDK builds in this app; a Solana wallet opens a test account and trades | done on the test network, desktop and phone width: account, leverage, market and limit orders, cancel, close, withdraw, settle. A deposit from the wallet waits for devnet SOL |
| c | A 3% `OnlyB` pool pays SOL on buys and sells; a limited key can claim (devnet) | our own pool on devnet still waits for devnet SOL (the RPC faucet is closed, HTTP 410, and the web faucet needs a login). Shown meanwhile on mainnet, read-only, on other people's 3% `OnlyB` SOL pools: SOL waits for the position (3.44 SOL on one), the holder's claim built by the keeper simulates clean and pays exactly that, and a delegate with `ClaimPositionFee` can claim into its own accounts (simulated in one transaction with the grant). Nothing has been signed or sent |
| d | Our margin formulas reproduce Orderly's liquidation prices | done: five live accounts, within 0.01%, in `packages/shared/test/venue.test.ts`. Account value for margin is Orderly's margin ratio × total notional (its balance figure ignores the discount on collateral that is not USDC) |
| e | A holder's withdrawal from Orderly shows in their wallet | done on devnet, two withdrawals: one vault transaction each, the vault's USDC account down and the holder's up by the same amount. Read on mainnet too (`zE1vCvnR…`, 836 USDC), with the account it left named in the `VaultWithdrawn` event |
| f | Money can be moved from one Orderly account to another at once | done on the test network (about half a second), from an EVM wallet's account. From a Solana wallet, and on mainnet, not yet |
| g | Claimed SOL becomes USDC in the payout wallet without resting anywhere else | simulated on mainnet on over thirty real Jupiter orders for strangers' wallets, 0.05 to 32 SOL, paid straight into another wallet's USDC account. The keeper's dry run does the same on its own: it asks for the first swap and simulates it, and builds and simulates the claim when the collector wallet may claim. Our own live claim and swap are still owed: nothing has been signed or sent |
