import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PublicKey, type Connection, type ConfirmedSignatureInfo, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { orderlyAccountId } from '../../core/accountid';
import type { Logger } from '../../log';
import type { Settlement, SignedTx, TxOutcome, UsdcMove } from '../../ports';
import { errMsg, mapLimit } from '../../util';
import { MAX_TX_VERSION, SOLANA, ataOf, makeConnection, microOf, parseTokenAccount, type RpcFetch, type SolanaNetwork } from './solana';
import { vaultEvents } from './vault';

/** The most signatures an RPC lists per request. */
const SIG_PAGE = 1000;
/** Transactions read at once. Low enough for a shared RPC, high enough that a long history is not read one by one. */
const TX_PARALLEL = 6;
/**
 * How far back through a holder's USDC account the search for withdrawals
 * goes: this many signatures. A wallet busier than that inside the look-back
 * cannot be judged, and the question fails instead of being answered in part.
 */
const WITHDRAWAL_MAX_SIGNATURES = 3 * SIG_PAGE;

export interface SettlementOptions {
  network: SolanaNetwork;
  /** Our id at Orderly: a withdrawal counts only when it came out of the account the wallet has under it. */
  brokerId: string;
  /** The RPC everything is read from and sent through. */
  rpcUrl: string;
  /** A second, independent RPC. It is only ever asked whether a transaction is dead. */
  secondRpcUrl: string;
  log: Logger;
  /** The transport. Tests pass one that answers from recorded replies. */
  fetch?: RpcFetch;
  /** Ready-made connections, in place of the two URLs. For tests. */
  connections?: { primary: Connection; second: Connection };
}

/** What one provider knows about a signature, each question asked at `finalized`. */
interface Sighting {
  /** The newest finalized block height, read BEFORE the status. */
  height: number;
  known: boolean;
  finalized: boolean;
  ok: boolean;
  slot: number;
}

/**
 * Solana as the keeper's settlement layer: sending signed transactions,
 * saying what became of them, and reading the USDC and SOL of wallets.
 *
 * Everything that feeds money decisions is read at `finalized`: a figure that
 * could still be rolled back is not a figure. "A wallet's USDC" is its
 * associated token account for the USDC mint and nothing else (see `ataOf`).
 */
export class SolanaSettlement implements Settlement {
  private readonly opts: SettlementOptions;
  private readonly primary: Connection;
  private readonly second: Connection;
  private readonly usdcMint: PublicKey;
  private readonly vaultUsdc: string;
  private readonly vaultProgram: string;

  constructor(opts: SettlementOptions) {
    this.opts = opts;
    const fetchOpt = opts.fetch ? { fetch: opts.fetch } : {};
    this.primary = opts.connections?.primary ?? makeConnection(opts.rpcUrl, { timeoutMs: 15_000, ...fetchOpt });
    // Short: the second opinion is only an opinion, and a slow one counts as none.
    this.second = opts.connections?.second ?? makeConnection(opts.secondRpcUrl, { timeoutMs: 6_000, ...fetchOpt });
    const net = SOLANA[opts.network];
    this.usdcMint = new PublicKey(net.usdcMint);
    this.vaultUsdc = net.vaultUsdc;
    this.vaultProgram = net.vaultProgram;
  }

  /** The connection the rest of the keeper's Solana code shares (the payment builder, the smoke check). */
  connection(): Connection {
    return this.primary;
  }

  usdcAccountOf(owner: string): PublicKey {
    return ataOf(new PublicKey(owner), this.usdcMint);
  }

  /** Slot and block height, at `finalized`, from each provider. For the first read at start and the smoke check. */
  async heads(): Promise<{ primary: { slot: number; height: number }; second: { slot: number; height: number } | null }> {
    const ask = async (c: Connection): Promise<{ slot: number; height: number }> => {
      const [slot, height] = await Promise.all([c.getSlot('finalized'), c.getBlockHeight('finalized')]);
      return { slot, height };
    };
    const [primary, second] = await Promise.all([ask(this.primary), ask(this.second).catch(() => null)]);
    return { primary, second };
  }

  /** Throws when the RPC is of another cluster than the network asks for: mainnet settings on devnet money, or the reverse. */
  async checkCluster(): Promise<void> {
    const want = SOLANA[this.opts.network].genesisHash;
    const got = await this.primary.getGenesisHash();
    if (got !== want) throw new WrongClusterError(this.opts.network, got);
  }

  /**
   * Sent without the node's own simulation (the signer simulated these exact
   * bytes) and without the node re-sending by itself (the sender re-sends on
   * its own clock, with the same bytes). To both providers: the second is a
   * second road to the leaders, nothing more.
   */
  async broadcast(raw: string): Promise<void> {
    const bytes = Buffer.from(raw, 'base64');
    const send = async (c: Connection): Promise<void> => {
      try {
        await c.sendRawTransaction(bytes, { skipPreflight: true, maxRetries: 0 });
      } catch (e) {
        // The network already has it: that is what was wanted.
        if (/already (been )?processed/i.test(errMsg(e))) return;
        throw e;
      }
    };
    const [a, b] = await Promise.allSettled([send(this.primary), send(this.second)]);
    if (a.status === 'rejected' && b.status === 'rejected') throw a.reason instanceof Error ? a.reason : new Error(String(a.reason));
    if (a.status === 'rejected') this.opts.log.warn('broadcast: the primary RPC refused, the second took it', { error: errMsg(a.reason) });
  }

  /**
   * The rule that keeps a payment from being made twice.
   *
   * `landed` only on the primary's word that the signature is FINALIZED. A
   * transaction that is merely confirmed can, rarely, still be dropped.
   *
   * `expired` only when BOTH providers say the same two things, each at
   * `finalized`: the chain is past the transaction's last valid block height,
   * and the signature is not in history. One provider alone can be behind, or
   * can have lost a piece of history, and a payment declared dead on such
   * word would be sent again while the first one lands. So if the second
   * provider cannot be reached, or the two differ in anything, the answer is
   * `pending` and the question is asked again later.
   *
   * The height is read BEFORE the status at each provider. Read the other way
   * round, a transaction could land in between and look both unknown and
   * out of time.
   */
  async outcome(tx: Pick<SignedTx, 'sig' | 'lastValidHeight'>): Promise<TxOutcome> {
    // Throws when the primary cannot be read: that is the port's contract.
    const mine = await this.sight(this.primary, tx.sig);
    if (mine.known) return mine.finalized ? { state: 'landed', ok: mine.ok, slot: mine.slot } : { state: 'pending' };
    // A transaction with no last valid height on record can never be called dead.
    if (!(tx.lastValidHeight > 0) || mine.height <= tx.lastValidHeight) return { state: 'pending' };
    let theirs: Sighting;
    try {
      theirs = await this.sight(this.second, tx.sig);
    } catch (e) {
      this.opts.log.debug('outcome: no second opinion, so not expired yet', { sig: tx.sig, error: errMsg(e) });
      return { state: 'pending' };
    }
    if (theirs.known || theirs.height <= tx.lastValidHeight) return { state: 'pending' };
    return { state: 'expired' };
  }

  private async sight(c: Connection, sig: string): Promise<Sighting> {
    const height = await c.getBlockHeight('finalized');
    const res = await c.getSignatureStatuses([sig], { searchTransactionHistory: true });
    const st = res.value[0] ?? null;
    if (!st) return { height, known: false, finalized: false, ok: false, slot: 0 };
    return { height, known: true, finalized: st.confirmationStatus === 'finalized', ok: st.err === null, slot: st.slot };
  }

  async usdcBalance(owner: string): Promise<{ micro: number; slot: number }> {
    const res = await this.primary.getAccountInfoAndContext(this.usdcAccountOf(owner), 'finalized');
    const slot = res.context.slot;
    if (!res.value) return { micro: 0, slot };
    const t = res.value.owner.equals(TOKEN_PROGRAM_ID) ? parseTokenAccount(res.value.data) : null;
    if (!t || t.mint !== this.usdcMint.toBase58()) throw new Error(`the USDC account of ${owner} is not a USDC token account`);
    return { micro: microOf(t.amount), slot };
  }

  /**
   * Every finalized transaction that changed the wallet's USDC account after
   * `afterSig`, oldest first. The change is the transaction's own record of
   * that one account before and after, so it is right whatever instructions
   * caused it.
   *
   * Nothing is ever left out quietly: a transaction that cannot be read, or a
   * history in which `afterSig` no longer appears, is an error. The pool's
   * books are summed from this list and compared with the balance.
   */
  async usdcMoves(owner: string, afterSig: string | null): Promise<UsdcMove[]> {
    const account = this.usdcAccountOf(owner);
    const infos: ConfirmedSignatureInfo[] = [];
    let before: string | undefined;
    let found = afterSig === null;
    // Newest first, a thousand at a time, back to `afterSig` or to the account's first transaction.
    paging: for (;;) {
      const page = await this.primary.getSignaturesForAddress(account, { limit: SIG_PAGE, ...(before ? { before } : {}) }, 'finalized');
      for (const info of page) {
        if (info.signature === afterSig) {
          found = true;
          break paging;
        }
        infos.push(info);
      }
      const last = page[page.length - 1];
      if (page.length < SIG_PAGE || !last) break;
      before = last.signature;
    }
    if (!found) throw new Error(`usdcMoves: the last transaction on record (${afterSig}) is not in the account's history`);

    // A failed transaction changes no token balance.
    const good = infos.filter((i) => i.err === null).reverse();
    const moves = await mapLimit(good, TX_PARALLEL, async (info): Promise<UsdcMove | null> => {
      const tx = await this.readTx(info.signature);
      if (!tx) throw new Error(`usdcMoves: transaction ${info.signature} could not be read`);
      if (tx.meta?.err) return null;
      const delta = tokenDelta(tx, account.toBase58(), this.usdcMint.toBase58());
      if (delta === 0n) return null;
      const seconds = tx.blockTime ?? info.blockTime;
      if (seconds === null || seconds === undefined) throw new Error(`usdcMoves: transaction ${info.signature} has no block time`);
      return { sig: info.signature, slot: tx.slot, time: seconds * 1000, deltaMicro: delta < 0n ? -microOf(-delta) : microOf(delta) };
    });
    return moves.filter((m): m is UsdcMove => m !== null);
  }

  async feeBalance(owner: string): Promise<bigint> {
    return BigInt(await this.primary.getBalance(new PublicKey(owner), 'finalized'));
  }

  /**
   * Withdrawals from the wallet's account at the venue UNDER OUR BROKER that
   * arrived in the wallet's USDC account since `sinceMs`.
   *
   * A withdrawal is a transaction of the vault program in which the vault's
   * USDC account goes down and the wallet's goes up by the same amount. The
   * vault writes a `VaultWithdrawn` event into it that names the account the
   * money came out of; the row is kept only when that is the account this
   * wallet has under our broker. The same wallet can trade on another Orderly
   * front end, and what it takes out there is none of the pool's business.
   * Should the event ever be missing from such a transaction, the payout is
   * counted all the same (that errs on the pool's side) and a warning says so.
   *
   * Not seen from here: a withdrawal sent to another wallet, and one paid in a
   * token other than USDC.
   */
  async venueWithdrawals(owner: string, sinceMs: number): Promise<{ sig: string; time: number; micro: number }[]> {
    const account = this.usdcAccountOf(owner);
    const want = orderlyAccountId(owner, this.opts.brokerId);
    const recent: ConfirmedSignatureInfo[] = [];
    let before: string | undefined;
    paging: for (;;) {
      const page = await this.primary.getSignaturesForAddress(account, { limit: SIG_PAGE, ...(before ? { before } : {}) }, 'finalized');
      for (const info of page) {
        // A signature with no time on it is read rather than skipped.
        if (info.blockTime !== null && info.blockTime !== undefined && info.blockTime * 1000 < sinceMs) break paging;
        if (info.err === null) recent.push(info);
      }
      const last = page[page.length - 1];
      if (page.length < SIG_PAGE || !last) break;
      if (recent.length >= WITHDRAWAL_MAX_SIGNATURES) throw new Error(`venueWithdrawals: ${owner} has too many transactions since then to read`);
      before = last.signature;
    }
    const rows = await mapLimit(recent, TX_PARALLEL, async (info) => {
      const tx = await this.readTx(info.signature);
      if (!tx) throw new Error(`venueWithdrawals: transaction ${info.signature} could not be read`);
      if (tx.meta?.err) return null;
      const got = tokenDelta(tx, account.toBase58(), this.usdcMint.toBase58());
      if (got <= 0n) return null;
      if (tokenDelta(tx, this.vaultUsdc, this.usdcMint.toBase58()) !== -got) return null;
      if (!tx.transaction.message.instructions.some((ix) => ix.programId.toBase58() === this.vaultProgram)) return null;
      const seconds = tx.blockTime ?? info.blockTime;
      if (seconds === null || seconds === undefined) throw new Error(`venueWithdrawals: transaction ${info.signature} has no block time`);
      if (seconds * 1000 < sinceMs) return null;
      const events = vaultEvents(this.opts.network, tx.meta?.logMessages ?? []).withdrawn.filter((w) => w.receiver === owner);
      if (events.length === 0) {
        this.opts.log.warn('a vault payout carries no readable withdrawal event: counted as a withdrawal', { owner, sig: info.signature });
      } else if (!events.some((w) => w.accountId === want)) {
        // Out of an account the wallet has under another broker.
        return null;
      }
      return { sig: info.signature, time: seconds * 1000, micro: microOf(got) };
    });
    return rows.filter((r): r is { sig: string; time: number; micro: number } => r !== null).sort((a, b) => a.time - b.time);
  }

  /**
   * The nonce the vault gave one of our deposits, from the `VaultDeposited`
   * event in the transaction's logs (layout in `vault.ts`). Null while the
   * transaction is not finalized or cannot be read, and null, never a guess,
   * when the logs do not hold exactly one such event.
   */
  async depositNonce(sig: string): Promise<string | null> {
    let tx: ParsedTransactionWithMeta | null;
    try {
      tx = await this.readTx(sig);
    } catch (e) {
      this.opts.log.debug('depositNonce: could not read the transaction yet', { sig, error: errMsg(e) });
      return null;
    }
    if (!tx || tx.meta?.err || !tx.meta?.logMessages) return null;
    const events = vaultEvents(this.opts.network, tx.meta.logMessages).deposited;
    if (events.length !== 1 || !events[0]) return null;
    return events[0].nonce.toString();
  }

  private readTx(sig: string): Promise<ParsedTransactionWithMeta | null> {
    return this.primary.getParsedTransaction(sig, { commitment: 'finalized', maxSupportedTransactionVersion: MAX_TX_VERSION });
  }
}

/** The RPC answers for another cluster than the one the settings name. */
export class WrongClusterError extends Error {
  constructor(network: string, genesis: string) {
    super(`SOLANA_RPC_URL is not a ${network === 'mainnet' ? 'Solana mainnet' : 'Solana devnet'} RPC (its first block is ${genesis}): check SOLANA_RPC_URL and NETWORK`);
    this.name = 'WrongClusterError';
  }
}

/**
 * How much one token account changed in a transaction, from the transaction's
 * own before-and-after record. The account is found by its address, so
 * another account of the same owner in the same transaction is not counted.
 * An account that was opened or closed in the transaction has no "before" or
 * no "after": that side counts as zero.
 */
export function tokenDelta(tx: ParsedTransactionWithMeta, account: string, mint: string): bigint {
  const index = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey.toBase58() === account);
  if (index === -1 || !tx.meta) return 0n;
  const amountAt = (list: typeof tx.meta.preTokenBalances): bigint => {
    const row = (list ?? []).find((b) => b.accountIndex === index && b.mint === mint);
    return row ? BigInt(row.uiTokenAmount.amount) : 0n;
  };
  return amountAt(tx.meta.postTokenBalances) - amountAt(tx.meta.preTokenBalances);
}
