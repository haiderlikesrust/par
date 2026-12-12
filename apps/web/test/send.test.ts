import type { Connection } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { cannotLandAnyMore, look, simulationProblem } from '../src/lib/launch/send';

describe('a failed simulation, in words', () => {
  it('says the wallet has no SOL instead of the chain’s own name for it', () => {
    const said = simulationProblem('AccountNotFound', null);
    expect(said).toMatch(/your wallet has no SOL/);
    expect(said).not.toMatch(/AccountNotFound/);
  });

  it('says when the wallet holds too little', () => {
    expect(simulationProblem('InsufficientFundsForFee', [])).toMatch(/not hold enough SOL to pay the network fee/);
    expect(simulationProblem({ InsufficientFundsForRent: { account_index: 0 } }, [])).toMatch(/not hold enough SOL/);
    // The system program's own refusal arrives as a numbered error; the log says what it was.
    expect(simulationProblem({ InstructionError: [2, { Custom: 1 }] }, ['Transfer: insufficient lamports 6124290, need 20000000'])).toMatch(/not hold enough SOL/);
  });

  it('says so when the RPC is behind', () => {
    expect(simulationProblem('BlockhashNotFound', null)).toMatch(/Try again in a moment/);
  });

  it('shows anything else as it came, with the lines of the log that say why', () => {
    const said = simulationProblem({ InstructionError: [3, { Custom: 6004 }] }, ['Program log: AnchorError occurred. Error Code: PoolIsCompleted.']);
    expect(said).toMatch(/^The simulation failed, so nothing was sent/);
    expect(said).toMatch(/6004/);
    expect(said).toMatch(/PoolIsCompleted/);
  });

  it('always says that nothing was sent', () => {
    for (const err of ['AccountNotFound', 'InsufficientFundsForFee', 'BlockhashNotFound', { Anything: 1 }]) expect(simulationProblem(err, null)).toMatch(/nothing was sent/i);
  });
});

describe('one look at a sent transaction', () => {
  type Status = { err: unknown; confirmationStatus?: 'processed' | 'confirmed' | 'finalized' } | null;
  const chain = (status: Status, height: number): Connection =>
    ({
      getSignatureStatuses: () => Promise.resolve({ value: [status] }),
      getBlockHeight: () => Promise.resolve(height),
    }) as unknown as Connection;

  it('tells landed from failed', async () => {
    expect(await look(chain({ err: null, confirmationStatus: 'confirmed' }, 100), 'sig', 200)).toBe('landed');
    expect(await look(chain({ err: null, confirmationStatus: 'finalized' }, 500), 'sig', 200)).toBe('landed');
    expect(await look(chain({ err: { InstructionError: [0, 'Custom'] }, confirmationStatus: 'confirmed' }, 100), 'sig', 200)).toBe('failed');
  });

  it('keeps waiting while it can still land, and a little past that', async () => {
    expect(await look(chain(null, 100), 'sig', 200)).toBe('waiting');
    expect(await look(chain({ err: null, confirmationStatus: 'processed' }, 100), 'sig', 200)).toBe('waiting');
    // Its very last block is not called dead early.
    expect(await look(chain(null, 220), 'sig', 200)).toBe('waiting');
    expect(await look(chain(null, 221), 'sig', 200)).toBe('expired');
  });

  it('never calls one the chain has seen expired, however late', async () => {
    expect(await look(chain({ err: null, confirmationStatus: 'processed' }, 900), 'sig', 200)).toBe('waiting');
  });

  it('knows when a transaction that was never seen can no longer land', async () => {
    expect(await cannotLandAnyMore(chain(null, 220), 200)).toBe(false);
    expect(await cannotLandAnyMore(chain(null, 221), 200)).toBe(true);
  });
});
