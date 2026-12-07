import { PublicKey } from '@solana/web3.js';
import { SolanaHolders } from './adapters/live/holders';
import { JupiterApi } from './adapters/live/jupiter-api';
import { OrderlyVenue } from './adapters/live/orderly';
import { PaymentBuilder, type BuildReport } from './adapters/live/payments';
import { SolanaSettlement } from './adapters/live/settlement';
import { MAX_TX_VERSION, SOLANA, type RpcFetch } from './adapters/live/solana';
import { LiveTokenFeed } from './adapters/live/tokenfeed';
import { vaultEvents } from './adapters/live/vault';
import { exchangeSlippageBps, lamportsOf, usdToLamports } from './collector/amounts';
import { MIN_SWAP_USD } from './collector/collector';
import { JupiterSwapper } from './collector/live/jupiter';
import { CurveFees, LaunchedFees } from './collector/live/curve';
import { MeteoraFees } from './collector/live/meteora';
import type { FeeSource } from './collector/types';
import { SolanaCollectorWallet } from './collector/live/wallet';
import { ConfigError, loadConfig } from './config';
import { createLogger } from './log';
import { systemClock, type Payment, type VenuePosition } from './ports';
import { takeSecrets } from './secrets';
import { DAY, HOUR, errMsg, isAddress, sleep } from './util';

/**
 * A read-only check of every road the keeper takes to the outside world:
 * Orderly's REST API and stream, Orderly's own chain, Solana through both
 * RPCs, the token's pool on Meteora and Jupiter. One line per check. It needs
 * public settings only (NETWORK, BROKER_ID, the RPC URLs, and if you like
 * TOKEN_ADDRESS and PAYOUT_ADDRESS), holds no key, signs nothing and sends
 * nothing. Everything it builds is simulated with signature checks off and
 * thrown away.
 *
 * With CURVE_ADDRESS (or POOL_ADDRESS and POSITION_ADDRESS) and COLLECTOR_ADDRESS (an address,
 * never a key) it also says what the fee collector would find: whether that
 * wallet may claim the position's fees, the fees waiting, the claim as it
 * simulates, and one order from Jupiter held to every check the collector
 * makes before it signs.
 *
 *   SMOKE_BENCH=20        also times twenty of each read a rescue waits for
 *   SMOKE_DEST=...        the wallet the rehearsed payments are made out to
 *   SMOKE_DEPOSIT_SIG=... a landed vault deposit to follow to its credit, when the vault's newest transactions hold none
 *
 * Exit code 1 when a check failed.
 */

const stats = (ms: number[]): string => {
  const s = [...ms].sort((a, b) => a - b);
  const median = s.length % 2 ? s[(s.length - 1) / 2] : ((s[s.length / 2 - 1] ?? 0) + (s[s.length / 2] ?? 0)) / 2;
  return `n ${s.length}, median ${Math.round(median ?? 0)} ms, worst ${Math.round(s[s.length - 1] ?? 0)} ms, best ${Math.round(s[0] ?? 0)} ms`;
};

/**
 * Solana's public RPC nodes allow about one transaction read a second and answer 429 past
 * that. Against them the smoke check sends its requests one after another with
 * a gap, and keeps count of the time it spent waiting so the timings can leave
 * it out. An RPC of your own is not slowed down.
 */
const PUBLIC_RPC = /^api.(mainnet-beta|devnet|testnet).solana.com$/;
const PUBLIC_RPC_GAP_MS = 1_000;
function pacedFetch(): { fetch: RpcFetch; requests: () => number } {
  let next = 0;
  let requests = 0;
  const paced: RpcFetch = async (input, init) => {
    requests++;
    const host = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).host;
    if (PUBLIC_RPC.test(host)) {
      const now = Date.now();
      const at = Math.max(now, next);
      next = at + PUBLIC_RPC_GAP_MS;
      if (at > now) await sleep(at - now);
    }
    return fetch(input, init);
  };
  return { fetch: paced, requests: () => requests };
}

const sol = (lamports: bigint): string => (Number(lamports) / 1e9).toFixed(6);
const usd = (micro: number | bigint): string => (Number(micro) / 1e6).toFixed(2);

async function main(): Promise<number> {
  // Nothing here signs. A key that happens to be in the environment is taken out and dropped before anything else runs.
  // Jupiter's key is the one exception: it only raises a rate limit, and is handed to the one object that sends it.
  const jupiterKey = takeSecrets(process.env).JUPITER_API_KEY?.trim() || null;
  let cfg;
  try {
    cfg = loadConfig({ ...process.env, KEEPER_MODE: 'dry-run' }, { role: 'api' });
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : errMsg(e));
    return 1;
  }
  const log = createLogger('warn', 'smoke');
  const bench = Math.max(0, Math.floor(Number(process.env['SMOKE_BENCH'] ?? 0)) || 0);
  const net = SOLANA[cfg.network];
  let failed = 0;
  const say = (line: string): void => console.log(line);
  const check = async <T>(name: string, run: () => Promise<[string, T]>): Promise<T | null> => {
    const t0 = Date.now();
    try {
      const [line, value] = await run();
      say(`ok    ${name}: ${line} (${Date.now() - t0} ms)`);
      return value;
    } catch (e) {
      failed++;
      say(`FAIL  ${name}: ${errMsg(e)} (${Date.now() - t0} ms)`);
      return null;
    }
  };
  const skip = (name: string, why: string): void => say(`skip  ${name}: ${why}`);
  const pace = pacedFetch();
  const publicRpc = PUBLIC_RPC.test(new URL(cfg.solanaRpcUrl).host);
  const time = async (n: number, gapMs: number, run: () => Promise<unknown>): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      await run();
      out.push(performance.now() - t0);
      await sleep(gapMs);
    }
    return out;
  };

  say(`smoke: network ${cfg.network}, broker ${cfg.brokerId}, RPC ${new URL(cfg.solanaRpcUrl).host}, second RPC ${new URL(cfg.solanaRpcUrl2).host}`);
  const venue = new OrderlyVenue({ network: cfg.network, brokerId: cfg.brokerId, clock: systemClock, log, ...(cfg.orderlyChainRpc ? { chainRpcUrl: cfg.orderlyChainRpc } : {}) });
  const settlement = new SolanaSettlement({ network: cfg.network, brokerId: cfg.brokerId, rpcUrl: cfg.solanaRpcUrl, secondRpcUrl: cfg.solanaRpcUrl2, log, fetch: pace.fetch });
  const conn = settlement.connection();

  /* --------------------------------- Orderly --------------------------------- */

  await check('markets', async () => {
    const list = await venue.markets();
    const rule = (coin: string): string => {
      const m = list.find((x) => x.symbol === `PERP_${coin}_USDC`);
      return m ? `${coin} imr ${m.baseImr} mmr ${m.baseMmr} factor ${m.imrFactor} liq fee ${m.liquidationFee ?? 'none'}` : `${coin} MISSING`;
    };
    if (list.length === 0) throw new Error('no markets');
    return [`${list.length} markets; ${rule('BTC')}; ${rule('ETH')}; ${rule('SOL')}`, null];
  });

  const scan = await check('scan of positions', async () => {
    const list = await venue.positions({ lane: 'critical' });
    const wallets = new Set(list.map((p) => p.owner)).size;
    return [`${list.length} positions of ${wallets} Solana wallets under "${cfg.brokerId}"`, list];
  });

  let largest: VenuePosition | null = null;
  for (const p of scan ?? []) if (!largest || Math.abs(p.qty) * p.markPx > Math.abs(largest.qty) * largest.markPx) largest = p;
  if (largest) {
    const top = largest;
    await check('one account', async () => {
      const a = await venue.account(top.owner, { lane: 'critical' });
      const tookMs = Date.now() - a.time;
      if (!a.exists) throw new Error(`the venue has no account for ${top.owner}, which the scan lists`);
      const same = a.positions.find((p) => p.symbol === top.symbol);
      const agrees = same !== undefined && Math.sign(same.qty) === Math.sign(top.qty);
      if (!agrees) throw new Error(`the account shows no ${top.symbol} position on the side the scan gave`);
      return [
        `${top.owner} ${top.symbol} scan ${top.qty} / account ${same.qty}; ${a.positions.length} positions, margin value ${a.marginValue.toFixed(2)}, margin ratio ${a.marginRatio?.toFixed(4) ?? 'none'}, answered ${tookMs} ms after the time it is stamped with`,
        null,
      ];
    });
  } else skip('one account', 'the scan listed no position of a Solana wallet');

  await check('liquidations', async () => {
    const list = await venue.liquidations('PERP_BTC_USDC', Date.now() - 6 * HOUR);
    const last = list[list.length - 1];
    return [`${list.length} BTC liquidations of this broker's Solana wallets in 6 h${last ? `; last: a ${last.side} of ${last.qty} at ${last.markPx}` : ''}`, null];
  });

  await check('marks over REST', async () => {
    const m = await venue.marks();
    const n = Object.keys(m).length;
    if (n === 0 || !m['PERP_BTC_USDC']) throw new Error('no BTC mark');
    return [`${n} marks; BTC ${m['PERP_BTC_USDC']}`, null];
  });

  await check('marks stream, 5 s', async () => {
    let messages = 0;
    let symbols = 0;
    const off = venue.subscribeMarks((m) => {
      messages++;
      symbols = Math.max(symbols, Object.keys(m).length);
    });
    await sleep(5_000);
    off();
    if (messages === 0) throw new Error('no prices arrived');
    return [`${messages} messages, ${symbols} symbols`, null];
  });

  // Read now: by the end of a long run the minute these were spent in is over.
  const venueWeight = venue.weightPerMin();

  /* ---------------------------------- Solana ---------------------------------- */

  await check('chain', async () => {
    await settlement.checkCluster();
    const h = await settlement.heads();
    if (!h.second) throw new Error(`the second RPC did not answer (first: slot ${h.primary.slot}, height ${h.primary.height})`);
    return [`first RPC slot ${h.primary.slot} height ${h.primary.height}; second RPC slot ${h.second.slot} height ${h.second.height}`, null];
  });

  // A recent deposit and a recent withdrawal of anybody's, found on the vault's own USDC account.
  let sample: { deposit: { sig: string; accountId: string; ageS: number } | null; withdrawalTo: string | null } = { deposit: null, withdrawalTo: null };
  const found = await check('vault history', async () => {
    const sigs = (await conn.getSignaturesForAddress(new PublicKey(net.vaultUsdc), { limit: 40 }, 'finalized')).filter((s) => s.err === null);
    const out: typeof sample = { deposit: null, withdrawalTo: null };
    let read = 0;
    for (const s of sigs) {
      if (out.deposit && out.withdrawalTo) break;
      if (read >= 14) break;
      const ageS = Math.round(Date.now() / 1000 - (s.blockTime ?? 0));
      // Younger than this, the credit on Orderly's chain may not be there yet.
      if (ageS < 180) continue;
      const tx = await conn.getParsedTransaction(s.signature, { commitment: 'finalized', maxSupportedTransactionVersion: MAX_TX_VERSION });
      read++;
      const ev = vaultEvents(cfg.network, tx?.meta?.logMessages ?? []);
      if (!out.deposit && ev.deposited[0]) out.deposit = { sig: s.signature, accountId: ev.deposited[0].accountId, ageS };
      if (!out.withdrawalTo && ev.withdrawn[0]) out.withdrawalTo = ev.withdrawn[0].receiver;
    }
    return [`read ${read} transactions: ${out.deposit ? 'a deposit' : 'no deposit'}, ${out.withdrawalTo ? 'a withdrawal' : 'no withdrawal'}`, out];
  });
  if (found) sample = found;
  const namedDeposit = process.env['SMOKE_DEPOSIT_SIG']?.trim();
  if (!sample.deposit && namedDeposit) {
    const tx = await conn.getParsedTransaction(namedDeposit, { commitment: 'finalized', maxSupportedTransactionVersion: MAX_TX_VERSION }).catch(() => null);
    const ev = vaultEvents(cfg.network, tx?.meta?.logMessages ?? []).deposited[0];
    if (ev) sample.deposit = { sig: namedDeposit, accountId: ev.accountId, ageS: Math.round(Date.now() / 1000 - (tx?.blockTime ?? 0)) };
  }

  if (sample.deposit) {
    const d = sample.deposit;
    await check('deposit nonce and credit', async () => {
      const nonce = await settlement.depositNonce(d.sig);
      if (nonce === null) throw new Error(`no nonce in ${d.sig}`);
      const credited = await venue.depositCredited(d.accountId, nonce);
      if (!credited) throw new Error(`deposit ${d.sig} (nonce ${nonce}, ${d.ageS} s old) is not credited on Orderly's chain`);
      const other = await venue.depositCredited(d.accountId, String(BigInt(nonce) + 1_000_000_000n));
      if (other) throw new Error('a nonce that does not exist reads as credited');
      return [`deposit ${d.sig.slice(0, 12)}… nonce ${nonce}, ${d.ageS} s old: credited to ${d.accountId.slice(0, 12)}…; a made-up nonce: not credited`, null];
    });
  } else skip('deposit nonce and credit', 'no recent deposit found on the vault');

  const withdrawalTo = sample.withdrawalTo;
  if (withdrawalTo) {
    await check('venue withdrawals', async () => {
      const rows = await settlement.venueWithdrawals(withdrawalTo, Date.now() - 7 * DAY);
      return [`${withdrawalTo}: ${rows.length} withdrawals in 7 days from its account under "${cfg.brokerId}" (${usd(rows.reduce((s, r) => s + r.micro, 0))} USDC); its payouts from other brokers' accounts are left out`, null];
    });
  } else skip('venue withdrawals', 'no recent withdrawal found on the vault');

  const payout = cfg.payoutAddress;
  let funded = false;
  if (payout) {
    const state = await check('payout wallet', async () => {
      const [usdc, lamports] = await Promise.all([settlement.usdcBalance(payout), settlement.feeBalance(payout)]);
      return [`${payout}: ${usd(usdc.micro)} USDC at slot ${usdc.slot}, ${sol(lamports)} SOL`, { usdc: usdc.micro, lamports }];
    });
    funded = state !== null && state.usdc >= 1_000_000 && state.lamports > 0n;
    await check('payout wallet moves', async () => {
      // The whole history can be long; the smoke check reads what came after the twentieth newest transaction.
      const sigs = await conn.getSignaturesForAddress(settlement.usdcAccountOf(payout), { limit: 20 }, 'finalized');
      const after = sigs.length === 20 ? (sigs[19]?.signature ?? null) : null;
      const moves = await settlement.usdcMoves(payout, after);
      const last = moves[moves.length - 1];
      return [`${moves.length} moves among its last ${sigs.length} transactions${last ? `; newest ${last.deltaMicro > 0 ? '+' : ''}${usd(last.deltaMicro)} USDC at slot ${last.slot}` : ''}`, null];
    });
  } else skip('payout wallet', 'no PAYOUT_ADDRESS');

  let holders: SolanaHolders | null = null;
  let aHolder: string | null = null;
  if (cfg.tokenAddress) {
    const h = new SolanaHolders({ mint: cfg.tokenAddress, rpcUrl: cfg.solanaRpcUrl, clock: systemClock, log, fetch: pace.fetch });
    holders = h;
    aHolder = await check('holders', async () => {
      const s = await h.scan();
      const supply = await h.supply();
      const sum = s.rows.reduce((t, r) => t + r.balance, 0n);
      const top = [...s.rows].sort((a, b) => (a.balance < b.balance ? 1 : -1))[0];
      if (sum !== supply) throw new Error(`the scan adds up to ${sum}, the supply is ${supply}`);
      return [`${s.rows.length} holders at slot ${s.slot}, ${s.rows.filter((r) => r.programOwned).length} program-owned, ${h.decimals} decimals; sum equals supply ${supply}`, top?.owner ?? null];
    });
    if (aHolder) {
      const owner = aHolder;
      // Asked without the queue: this read gives up after 800 ms, and time spent waiting in line would count.
      const direct = new SolanaHolders({ mint: cfg.tokenAddress, rpcUrl: cfg.solanaRpcUrl, clock: systemClock, log });
      await sleep(publicRpc ? 2 * PUBLIC_RPC_GAP_MS : 0);
      await check('one holder', async () => [`${owner}: ${await direct.balanceOf(owner)}`, null]);
    }
  } else skip('holders', 'no TOKEN_ADDRESS');

  /* ---------------------- the token's market, its pool, the fee collector ---------------------- */

  const jupiter = new JupiterApi({ apiKey: jupiterKey, clock: systemClock, log });
  if (cfg.tokenAddress) {
    const feed = new LiveTokenFeed({ mint: cfg.tokenAddress, pool: cfg.poolAddress, jupiter, clock: systemClock, log });
    await check('token market', async () => {
      const f = await feed.facts();
      const avg = await feed.avgPrice24h().catch(() => null);
      const n = (v: number | null, digits = 2): string => (v === null ? '?' : v.toFixed(digits));
      return [
        `${f.symbol || '?'} (${f.name || '?'}): ${n(f.priceUsd, 6)} USD, 24 h average ${n(avg, 6)}, market value ${n(f.marketCapUsd, 0)}, in the pool ${n(f.liquidityUsd, 0)}, 24 h volume ${n(f.volume24hUsd, 0)}, 24 h change ${n(f.change24hPct)}%, ${f.holders ?? '?'} holders, pool fee ${f.feeBps === null ? '?' : `${f.feeBps / 100}%`}`,
        null,
      ];
    });
  } else skip('token market', 'no TOKEN_ADDRESS');

  const collectorAddress = cfg.collector.collectorAddress;
  if (cfg.network !== 'mainnet') skip('fee collector', 'the pool and Jupiter are on mainnet only');
  else if (!cfg.tokenAddress || (!cfg.curveAddress && (!cfg.poolAddress || !cfg.positionAddress))) skip('fee collector', 'needs TOKEN_ADDRESS and CURVE_ADDRESS (or POOL_ADDRESS and POSITION_ADDRESS)');
  else {
    const reserve = lamportsOf(cfg.feeReserveSol);
    const shared = { conn, mint: cfg.tokenAddress, collector: collectorAddress, priorityFeeCap: cfg.priorityFeeCap, reserveLamports: reserve, clock: systemClock, log };
    const poolFees = (pool: string, position: string): MeteoraFees => new MeteoraFees({ ...shared, pool, position });
    // A token put straight into a pool is read there; one launched on a curve is read wherever its fees are now.
    const direct = !cfg.curveAddress && cfg.poolAddress && cfg.positionAddress ? poolFees(cfg.poolAddress, cfg.positionAddress) : null;
    const fees: FeeSource =
      direct ??
      new LaunchedFees({
        conn,
        mint: cfg.tokenAddress,
        collector: collectorAddress,
        curve: new CurveFees({ ...shared, curve: cfg.curveAddress ?? '' }),
        poolFees,
        pool: cfg.poolAddress && cfg.positionAddress ? cfg.poolAddress : null,
        position: cfg.poolAddress && cfg.positionAddress ? cfg.positionAddress : null,
        minClaimLamports: lamportsOf(cfg.collector.minClaimSol),
        clock: systemClock,
        log,
      });
    const where = direct ? `position ${cfg.positionAddress}` : `curve ${cfg.curveAddress}, or its pool once graduated`;
    const waiting = await check('fees waiting', async () => {
      const lamports = await fees.claimableLamports();
      return [`${sol(lamports)} SOL (${where})`, lamports];
    });
    const mayClaim = await check('collector preflight, the fees', async () => {
      const why = await fees.problem();
      if (why) throw new Error(why);
      return [`${collectorAddress} may claim these fees`, true];
    });
    if (mayClaim && waiting !== null && waiting > 0n && !direct) {
      await check('claim, built and simulated (not signed, not sent)', async () => {
        const built = await fees.buildClaim();
        return [`${sol(waiting)} SOL waiting; the claim simulates clean, ${built.tx.serialize().length} bytes`, null];
      });
    } else if (mayClaim && waiting !== null && waiting > 0n && direct) {
      await check('claim, built and simulated (not signed, not sent)', async () => {
        const r = await direct.rehearse();
        return [
          `as the position's ${r.role}, at slot ${r.slot}: ${sol(r.claimableLamports)} SOL waiting, the simulation added ${sol(r.gainedLamports)} SOL to the collector wallet${r.rentLamports > 0n ? ` and paid ${sol(r.rentLamports)} rent for an account it opens` : ''} (fee ceiling ${sol(r.feeCeilingLamports)}), ${r.unitsUsed} of ${r.unitLimit} units, priority ${r.priorityFee} µlamports/unit, ${r.bytes} bytes, writes to ${r.writable.length} accounts`,
          null,
        ];
      });
    } else skip('claim', mayClaim ? 'no fees are waiting' : 'the collector wallet may not claim, or the pool could not be read');

    if (collectorAddress && payout) {
      const swapper = new JupiterSwapper({
        conn,
        api: jupiter,
        collector: collectorAddress,
        payout,
        usdcMint: net.usdcMint,
        maxSlippagePct: cfg.collector.maxSlippagePct,
        maxOrderUsd: cfg.collector.maxOrderUsd,
        priorityFeeCap: cfg.priorityFeeCap,
        reserveLamports: reserve,
        log,
      });
      const wallet = new SolanaCollectorWallet({ conn, address: collectorAddress, usdcMint: net.usdcMint, sign: null });
      let have: bigint | null = null;
      await check('collector wallet', async () => {
        const lamports = await wallet.solLamports();
        have = lamports;
        if (lamports < reserve) throw new Error(`${collectorAddress} holds ${sol(lamports)} SOL, less than the ${sol(reserve)} it keeps for fees`);
        return [`${collectorAddress}: ${sol(lamports)} SOL, of which it keeps ${sol(reserve)} for fees`, null];
      });
      await check('collector preflight, the payout wallet', async () => {
        const why = await swapper.problem();
        if (why) throw new Error(why);
        return [`its USDC account ${swapper.destinationAccount} is there, and is where every swap pays`, null];
      });
      const holds: bigint | null = have;
      await check('Jupiter order, checked and simulated (not signed, not sent)', async () => {
        const px = (await venue.marks())['PERP_SOL_USDC'];
        if (typeof px !== 'number' || !(px > 0)) throw new Error('the venue gave no SOL mark to hold the order against');
        if (holds === null) throw new Error("the collector wallet's SOL could not be read");
        const overhead = await swapper.overheadLamports();
        const cap = usdToLamports(cfg.collector.maxOrderUsd, px) ?? 0n;
        // The order the collector would try before a claim: the fees waiting, no more than one swap may be, and no more than the wallet holds today.
        let lamports = holds - overhead < cap ? holds - overhead : cap;
        if (waiting !== null && waiting > 0n && waiting - overhead < lamports) lamports = waiting - overhead;
        if (lamports < (usdToLamports(MIN_SWAP_USD, px) ?? 0n)) throw new Error(`the collector wallet holds too little SOL (${sol(holds)}) to try a swap with`);
        const q = await swapper.probe(lamports, { slippageBps: exchangeSlippageBps(cfg.collector.maxSlippagePct), solPrice: px });
        const r = swapper.lastReport;
        return [
          `${sol(lamports)} SOL at the venue's ${px}: Jupiter offers ${usd(q.expectedMicro)} USDC (at worst ${usd(q.minimumMicro)}), our floor is ${usd(q.floorMicro)}, the simulation paid ${usd(q.simulatedMicro)} into the payout wallet's USDC account; route ${q.route}; ${r?.unitsUsed ?? '?'} of ${r?.unitLimit ?? '?'} units, fee ceiling ${sol(q.feeCeilingLamports)} SOL, ${r?.bytes ?? '?'} bytes; every check passed`,
          null,
        ];
      });
    } else skip('Jupiter order', !collectorAddress ? 'no COLLECTOR_ADDRESS' : 'no PAYOUT_ADDRESS');
  }

  /* ------------------------- two payments, built and simulated ------------------------- */

  const destEnv = process.env['SMOKE_DEST']?.trim();
  const dest = destEnv && isAddress(destEnv) ? destEnv : (largest?.owner ?? null);
  let builder: PaymentBuilder | null = null;
  let deposit: Payment | null = null;
  if (payout && funded && dest && dest !== payout) {
    const b = new PaymentBuilder({
      network: cfg.network,
      brokerId: cfg.brokerId,
      conn,
      payer: new PublicKey(payout),
      sign: null,
      feeReserveLamports: 0n,
      priorityFeeCap: cfg.priorityFeeCap,
      clock: systemClock,
      log,
    });
    builder = b;
    const line = (r: BuildReport): string =>
      `simulated at slot ${r.slot}: USDC out ${usd(r.usdcOutMicro)}, SOL out ${sol(r.solOutLamports)} (ceiling ${sol(r.feeCeilingLamports)}), ${r.unitsUsed} of ${r.unitLimit} units, priority ${r.priorityFee} µlamports/unit, ${r.accounts} accounts, ${r.bytes} bytes` +
      (r.quotedFeeLamports !== null ? `, LayerZero quote ${sol(r.quotedFeeLamports)} SOL` : '') +
      (r.opensAccount ? ", opens the holder's USDC account" : '');
    await check('refund, built and simulated (not signed, not sent)', async () => [`1 USDC to ${dest}: ${line(await b.rehearse({ kind: 'transfer', owner: dest, amountMicro: 1_000_000 }))}`, null]);
    const d: Payment = { kind: 'margin', owner: dest, accountId: venue.accountId(dest), amountMicro: 1_000_000 };
    deposit = d;
    await check('rescue deposit, built and simulated (not signed, not sent)', async () => [`1 USDC to the account of ${dest}: ${line(await b.rehearse(d))}`, null]);
  } else skip('payments', !payout ? 'no PAYOUT_ADDRESS' : !funded ? 'the payout address holds no USDC or no SOL' : 'no wallet to make them out to');

  /* --------------------------------- timings --------------------------------- */

  if (bench > 0) {
    say(`timings (${bench} of each):`);
    if (largest) {
      const owner = largest.owner;
      await check('  account read', async () => [stats(await time(bench, 250, () => venue.account(owner, { lane: 'critical' }))), null]);
    }
    // Timed without the queue the checks above stand in for a public RPC: each run is a few requests, and the
    // gaps between runs keep them inside the public limits.
    const fast = new SolanaSettlement({ network: cfg.network, brokerId: cfg.brokerId, rpcUrl: cfg.solanaRpcUrl, secondRpcUrl: cfg.solanaRpcUrl2, log });
    if (cfg.tokenAddress && aHolder) {
      const h = new SolanaHolders({ mint: cfg.tokenAddress, rpcUrl: cfg.solanaRpcUrl, clock: systemClock, log });
      const owner = aHolder;
      // A public RPC allows this request only every few seconds.
      await check('  balanceOf', async () => [stats(await time(bench, publicRpc ? 3_000 : 400, () => h.balanceOf(owner))), null]);
    } else skip('  balanceOf', 'no TOKEN_ADDRESS');
    // One answer takes one request for the wallet's list and one for each of its transactions since. A public RPC
    // lets through about one transaction read a second, so there the timing is taken on a quiet wallet or not at all.
    let timed = false;
    for (const wOwner of [withdrawalTo, largest?.owner ?? null]) {
      if (!wOwner || timed) continue;
      const before = pace.requests();
      const readable = await settlement.venueWithdrawals(wOwner, Date.now() - 7 * DAY).then(
        () => true,
        () => false,
      );
      const requests = pace.requests() - before;
      if (!readable || (publicRpc && requests > 3)) continue;
      timed = true;
      await check('  venueWithdrawals (7 days)', async () => [`${wOwner}, ${requests} requests each: ${stats(await time(bench, publicRpc ? 2_500 : 500, () => fast.venueWithdrawals(wOwner, Date.now() - 7 * DAY)))}`, null]);
    }
    if (!timed) skip('  venueWithdrawals (7 days)', 'the wallets at hand are too busy to time through a public RPC: set SOLANA_RPC_URL to one of your own');
    if (payout && funded && deposit) {
      const b = new PaymentBuilder({ network: cfg.network, brokerId: cfg.brokerId, conn: fast.connection(), payer: new PublicKey(payout), sign: null, feeReserveLamports: 0n, priorityFeeCap: cfg.priorityFeeCap, clock: systemClock, log });
      const d = deposit;
      await b.warm();
      await check('  deposit, build and simulate (route known)', async () => [stats(await time(bench, 1_500, () => b.rehearse(d))), null]);
    } else skip('  deposit, build and simulate', 'no funded payout address');
  }

  const skew = venue.clockSkewMs();
  say(`info  Orderly's clock minus ours: ${skew ?? '?'} ms; REST weight the Orderly checks spent: ${venueWeight} of the 1200 a minute allowed`);
  venue.close();
  say(failed === 0 ? 'smoke: all checks passed' : `smoke: ${failed} check(s) FAILED`);
  return failed === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`smoke failed: ${errMsg(e)}`);
    process.exit(1);
  },
);
