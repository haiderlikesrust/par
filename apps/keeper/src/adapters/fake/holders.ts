import type { Clock, HolderScan, HolderSource } from '../../ports';

type Method = 'scan' | 'supply' | 'balanceOf';

/**
 * An in-memory token: who holds how much, which holders are programs (pools,
 * vaults) and not people, and the supply. A scan is a snapshot of all of it
 * at one slot, the way the real source reads every token account at once.
 */
export class FakeHolders implements HolderSource {
  readonly decimals: number;
  /** The slot the next scan is read at. Moves on by itself with every change and every scan. */
  slot = 100_000;
  /** How many scans were asked for. */
  scans = 0;
  /** Added to what `supply()` answers, to stand in for a scan that missed or doubled something. */
  supplyDrift = 0n;

  private readonly clock: Clock;
  private readonly balances = new Map<string, bigint>();
  private readonly programs = new Set<string>();
  private failures: { method: Method; error: Error }[] = [];

  constructor(clock: Clock, decimals = 6) {
    this.clock = clock;
    this.decimals = decimals;
  }

  /* ------------------------------ test controls ----------------------------- */

  /** Sets an owner's balance outright. */
  set(owner: string, balance: bigint, opts: { programOwned?: boolean } = {}): void {
    if (balance < 0n) throw new Error('a balance cannot be negative');
    this.slot++;
    if (balance === 0n) this.balances.delete(owner);
    else this.balances.set(owner, balance);
    if (opts.programOwned !== undefined) {
      if (opts.programOwned) this.programs.add(owner);
      else this.programs.delete(owner);
    }
  }

  mint(to: string, value: bigint): void {
    this.set(to, this.get(to) + value);
  }

  burn(from: string, value: bigint): void {
    if (this.get(from) < value) throw new Error('insufficient balance');
    this.set(from, this.get(from) - value);
  }

  transfer(from: string, to: string, value: bigint): void {
    if (this.get(from) < value) throw new Error('insufficient balance');
    this.set(from, this.get(from) - value);
    this.set(to, this.get(to) + value);
  }

  /** Marks an owner as a program's account (a pool, a vault) or as a person's again. */
  setProgramOwned(owner: string, on = true): void {
    if (on) this.programs.add(owner);
    else this.programs.delete(owner);
  }

  get(owner: string): bigint {
    return this.balances.get(owner) ?? 0n;
  }

  /** Makes the next call of a method fail once. */
  failNext(method: Method, error: Error = new Error('rpc unavailable')): void {
    this.failures.push({ method, error });
  }

  /* ---------------------------------- port ---------------------------------- */

  async scan(): Promise<HolderScan> {
    this.maybeFail('scan');
    this.scans++;
    const rows = [...this.balances].map(([owner, balance]) => ({ owner, balance, programOwned: this.programs.has(owner) }));
    return { slot: ++this.slot, time: this.clock.now(), rows };
  }

  async supply(): Promise<bigint> {
    this.maybeFail('supply');
    let sum = 0n;
    for (const b of this.balances.values()) sum += b;
    return sum + this.supplyDrift;
  }

  async balanceOf(owner: string): Promise<bigint> {
    this.maybeFail('balanceOf');
    return this.get(owner);
  }

  private maybeFail(method: Method): void {
    const i = this.failures.findIndex((f) => f.method === method);
    if (i < 0) return;
    const [hit] = this.failures.splice(i, 1);
    if (hit) throw hit.error;
  }
}
