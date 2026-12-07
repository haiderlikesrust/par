import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PublicKey, SystemProgram, type Connection } from '@solana/web3.js';
import type { Logger } from '../../log';
import type { Clock, HolderScan, HolderSource } from '../../ports';
import { HOUR, errMsg, mapLimit } from '../../util';
import { TOKEN_ACCOUNT_BYTES, makeConnection, parseMint, type RpcFetch } from './solana';
import { deadline } from './transport';

/** `getMultipleAccounts` takes at most this many addresses. */
const OWNER_BATCH = 100;
/** An address rarely changes the program that owns it; each is looked at again this often. */
const OWNER_RECHECK_MS = 6 * HOUR;
/**
 * The sender asks for one holder's balance right before every payment, inside
 * a rescue's two seconds. An answer slower than this is no answer.
 */
const BALANCE_TIMEOUT_MS = 800;
/** A scan reads every token account of the mint in one request. Past this it is given up, not waited for. */
const SCAN_TIMEOUT_MS = 90_000;

export interface HoldersOptions {
  /** The token's mint, base58. */
  mint: string;
  rpcUrl: string;
  clock: Clock;
  log: Logger;
  /** The transport. Tests pass one that answers from recorded replies. */
  fetch?: RpcFetch;
}

/**
 * Who holds the token, read straight from the chain: every token account of
 * the mint in one request at one slot, added up per owner.
 *
 * The mint must be a plain SPL token (owned by the Token program). A
 * Token-2022 mint keeps its accounts under another program and in another
 * layout, and is refused: `ready()` throws, and the keeper asks it at start.
 */
export class SolanaHolders implements HolderSource {
  private mintDecimals: number | null = null;
  private opening: Promise<void> | null = null;
  private readonly opts: HoldersOptions;
  private readonly mint: PublicKey;
  private readonly conn: Connection;
  private readonly scanConn: Connection;
  /** Whether an owner's address belongs to a program, and when that was last looked at. */
  private readonly ownerKind = new Map<string, { programOwned: boolean; at: number }>();
  private lastScan: { slot: number; supplyBefore: bigint } | null = null;

  constructor(opts: HoldersOptions) {
    this.opts = opts;
    this.mint = new PublicKey(opts.mint);
    const fetchOpt = opts.fetch ? { fetch: opts.fetch } : {};
    this.conn = makeConnection(opts.rpcUrl, { timeoutMs: 15_000, ...fetchOpt });
    this.scanConn = makeConnection(opts.rpcUrl, { timeoutMs: SCAN_TIMEOUT_MS, ...fetchOpt });
  }

  /** The mint's decimals. Known once `ready()` has succeeded, which the keeper waits for at start and every scan repeats. */
  get decimals(): number {
    if (this.mintDecimals === null) throw new Error('the token mint has not been read yet');
    return this.mintDecimals;
  }

  /**
   * Reads the mint once: its decimals, and that it is a plain SPL mint. Throws
   * when the mint is not there, is a Token-2022 mint, or the RPC cannot be
   * read; a later call tries again.
   */
  ready(): Promise<void> {
    if (this.mintDecimals !== null) return Promise.resolve();
    if (this.opening) return this.opening;
    const address = this.opts.mint;
    this.opening = (async () => {
      const info = await this.conn.getAccountInfo(this.mint, 'finalized');
      if (!info) throw new Error(`TOKEN_ADDRESS ${address} is not an account on this network`);
      if (!info.owner.equals(TOKEN_PROGRAM_ID)) {
        throw new Error(`TOKEN_ADDRESS ${address} is not a plain SPL token mint (it belongs to ${info.owner.toBase58()}); Token-2022 mints are not supported`);
      }
      const mint = parseMint(info.data);
      if (!mint || info.data.length !== 82) throw new Error(`TOKEN_ADDRESS ${address} is not a token mint`);
      this.mintDecimals = mint.decimals;
    })().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  async scan(): Promise<HolderScan> {
    await this.ready();
    const supplyBefore = await this.readSupply(undefined).catch(() => null);
    let res;
    try {
      res = await this.scanConn.getProgramAccounts(TOKEN_PROGRAM_ID, {
        commitment: 'finalized',
        withContext: true,
        // Owner (32 bytes) and amount (8) of each account: all a holder list needs, and a fifth of the bytes.
        dataSlice: { offset: 32, length: 40 },
        filters: [{ dataSize: TOKEN_ACCOUNT_BYTES }, { memcmp: { offset: 0, bytes: this.mint.toBase58() } }],
      });
    } catch (e) {
      // Shared public RPCs refuse this request outright for any token of size.
      throw new Error(`the holder scan was refused or timed out (it needs an RPC that allows getProgramAccounts on the Token program; set SOLANA_RPC_URL to one of your own): ${errMsg(e)}`);
    }
    const slot = res.context.slot;
    const byOwner = new Map<string, bigint>();
    for (const { account } of res.value) {
      const data = account.data;
      if (data.length !== 40) throw new Error('the holder scan returned an account of the wrong size');
      const amount = data.readBigUInt64LE(32);
      if (amount === 0n) continue;
      const owner = new PublicKey(data.subarray(0, 32)).toBase58();
      byOwner.set(owner, (byOwner.get(owner) ?? 0n) + amount);
    }
    await this.learnOwners([...byOwner.keys()]);
    const seconds = await this.conn.getBlockTime(slot);
    if (seconds === null) throw new Error(`no block time for slot ${slot}`);
    if (supplyBefore !== null) this.lastScan = { slot, supplyBefore };
    else this.lastScan = null;
    const rows = [...byOwner].map(([owner, balance]) => ({ owner, balance, programOwned: this.ownerKind.get(owner)?.programOwned ?? false }));
    return { slot, time: seconds * 1000, rows };
  }

  /**
   * The supply, read at a slot no older than the last scan's, so the two can
   * be compared. They are still two reads: when tokens are burned or minted in
   * the slots between them the figures differ. That is said in the log here,
   * so a mismatch the indexer reports has its reason beside it.
   */
  async supply(): Promise<bigint> {
    const last = this.lastScan;
    const supply = await this.readSupply(last?.slot);
    if (last && supply !== last.supplyBefore) {
      this.opts.log.info('the token supply changed while the holders were being read (a burn or a mint)', {
        before: last.supplyBefore.toString(),
        after: supply.toString(),
        scanSlot: last.slot,
      });
    }
    return supply;
  }

  private async readSupply(minContextSlot: number | undefined): Promise<bigint> {
    const info = await this.conn.getAccountInfo(this.mint, { commitment: 'finalized', ...(minContextSlot !== undefined ? { minContextSlot } : {}) });
    const mint = info && info.owner.equals(TOKEN_PROGRAM_ID) ? parseMint(info.data) : null;
    if (!mint) throw new Error('the token mint could not be read');
    return mint.supply;
  }

  /**
   * One owner's tokens right now: every token account it has for the mint,
   * added up, in one request. Read at `confirmed`, a few seconds fresher than
   * `finalized`: the question is "has this holder sold?", and a sale should
   * be seen as soon as the network has agreed on it.
   */
  async balanceOf(owner: string): Promise<bigint> {
    const res = await deadline(
      this.conn.getTokenAccountsByOwner(new PublicKey(owner), { mint: this.mint }, { commitment: 'confirmed' }),
      BALANCE_TIMEOUT_MS,
      'balanceOf',
    );
    let sum = 0n;
    for (const { account } of res.value) {
      if (!account.owner.equals(TOKEN_PROGRAM_ID) || account.data.length < 72) continue;
      sum += account.data.readBigUInt64LE(64);
    }
    return sum;
  }

  /**
   * Works out, for owners not looked at lately, whether the address is a plain
   * wallet. An address is program-owned when its account belongs to a program
   * other than the System Program, or when it is not a point on the curve at
   * all (no key can sign for it, so only a program can move what it holds).
   * An address with no account yet is an ordinary wallet that holds no SOL.
   */
  private async learnOwners(owners: string[]): Promise<void> {
    const now = this.opts.clock.now();
    const due = owners.filter((o) => now - (this.ownerKind.get(o)?.at ?? Number.NEGATIVE_INFINITY) >= OWNER_RECHECK_MS);
    const batches: string[][] = [];
    for (let i = 0; i < due.length; i += OWNER_BATCH) batches.push(due.slice(i, i + OWNER_BATCH));
    await mapLimit(batches, 4, async (batch) => {
      const keys = batch.map((o) => new PublicKey(o));
      const infos = await this.conn.getMultipleAccountsInfo(keys, { commitment: 'finalized', dataSlice: { offset: 0, length: 0 } });
      batch.forEach((owner, i) => {
        const info = infos[i];
        const key = keys[i];
        const offCurve = key ? !PublicKey.isOnCurve(key.toBytes()) : false;
        const programOwned = offCurve || (info !== null && info !== undefined && !info.owner.equals(SystemProgram.programId));
        this.ownerKind.set(owner, { programOwned, at: now });
      });
    });
    // Owners that hold nothing any more are forgotten, so the list cannot grow for ever.
    if (this.ownerKind.size > owners.length * 2 + 1_000) {
      const keep = new Set(owners);
      for (const o of this.ownerKind.keys()) if (!keep.has(o)) this.ownerKind.delete(o);
    }
  }
}
