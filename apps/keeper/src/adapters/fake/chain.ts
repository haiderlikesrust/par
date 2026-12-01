import { LogRangeError, type Chain, type Clock, type TransferLog } from '../../ports';
import { ZERO_ADDRESS, norm } from '../../util';

/**
 * In-memory ERC-20 on a fake chain. Tests script transfers block by block;
 * the demo only uses balances and the unclaimed-fee figure.
 */
export class FakeChain implements Chain {
  readonly logs: TransferLog[] = [];
  readonly balances = new Map<string, bigint>();
  readonly blockTimes = new Map<number, number>();
  head = 0;
  supply = 0n;
  /** Pretend the token reports a different supply, to trip the self-check. */
  supplyOverride: bigint | null = null;
  claimable: bigint | null = null;
  /** Largest block span one log query may cover. */
  maxRange = 100_000;
  /** Whether a refusal says what the limit is, as Elysium's node does. */
  reportMaxRange = false;
  /** Largest number of logs in one answer. */
  maxLogs = 10_000;
  /** Ranges asked of `transferLogs`, for asserting how the indexer walks. */
  readonly rangeQueries: [number, number][] = [];
  blockTimeMs = 1_000;
  /** Include the block time in each log, as Elysium's node does. */
  logTimestamps = false;
  /** Blocks whose time was asked for one by one. */
  readonly timestampReads: number[] = [];
  private logIndex = 0;
  private txCounter = 0;
  private readonly genesisTs: number;

  constructor(clock: Clock, genesisTs?: number) {
    this.genesisTs = genesisTs ?? clock.now();
    this.blockTimes.set(0, this.genesisTs);
  }

  /** Mines `n` empty blocks, each `spacingMs` after the last. */
  mine(n = 1, spacingMs = this.blockTimeMs): number {
    for (let i = 0; i < n; i++) {
      const prev = this.blockTimes.get(this.head) ?? this.genesisTs;
      this.head++;
      this.blockTimes.set(this.head, prev + spacingMs);
      this.logIndex = 0;
    }
    return this.head;
  }

  /** Mines one block at an exact time. */
  mineAt(ts: number): number {
    this.head++;
    this.blockTimes.set(this.head, ts);
    this.logIndex = 0;
    return this.head;
  }

  /** Records a transfer in the current head block. */
  transfer(from: string, to: string, value: bigint): TransferLog {
    const f = norm(from);
    const t = norm(to);
    if (f !== ZERO_ADDRESS) {
      const bal = this.balances.get(f) ?? 0n;
      if (bal < value) throw new Error(`fake chain: ${f} has ${bal}, cannot send ${value}`);
      this.balances.set(f, bal - value);
    } else {
      this.supply += value;
    }
    if (t !== ZERO_ADDRESS) this.balances.set(t, (this.balances.get(t) ?? 0n) + value);
    else this.supply -= value;
    const log: TransferLog = {
      block: this.head,
      logIndex: this.logIndex++,
      txHash: `0x${(++this.txCounter).toString(16).padStart(64, '0')}`,
      from: f,
      to: t,
      value,
    };
    this.logs.push(log);
    return log;
  }

  mint(to: string, value: bigint): TransferLog {
    return this.transfer(ZERO_ADDRESS, to, value);
  }

  burn(from: string, value: bigint): TransferLog {
    return this.transfer(from, ZERO_ADDRESS, value);
  }

  /** Sets a balance directly, with no log (demo world). */
  setBalance(address: string, value: bigint): void {
    this.balances.set(norm(address), value);
  }

  async blockNumber(): Promise<number> {
    return this.head;
  }

  async transferLogs(fromBlock: number, toBlock: number): Promise<TransferLog[]> {
    this.rangeQueries.push([fromBlock, toBlock]);
    if (toBlock - fromBlock + 1 > this.maxRange) {
      throw new LogRangeError(`query exceeds max block range ${this.maxRange}`, this.reportMaxRange ? this.maxRange : null);
    }
    const out = this.logs.filter((l) => l.block >= fromBlock && l.block <= toBlock);
    if (out.length > this.maxLogs) throw new LogRangeError('too many logs');
    return out.map((l) => (this.logTimestamps ? { ...l, timestamp: this.blockTimes.get(l.block) } : { ...l }));
  }

  async blockTimestamp(block: number): Promise<number> {
    this.timestampReads.push(block);
    const ts = this.blockTimes.get(block);
    if (ts === undefined) throw new Error(`fake chain: no block ${block}`);
    return ts;
  }

  async totalSupply(): Promise<bigint> {
    return this.supplyOverride ?? this.supply;
  }

  async balanceOf(address: string): Promise<bigint> {
    return this.balances.get(norm(address)) ?? 0n;
  }

  async creatorClaimable(): Promise<bigint | null> {
    return this.claimable;
  }
}
