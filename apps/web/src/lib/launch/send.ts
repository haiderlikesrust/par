import {
  ComputeBudgetProgram,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type PublicKey,
  type TransactionInstruction,
} from '@solana/web3.js';

/*
 * How the launch page turns a list of instructions into one transaction it is
 * willing to hand to the wallet: put together, simulated, and only returned
 * when the simulation succeeded. Nothing here signs or sends.
 */

/** The most compute units a transaction can ask for. The first simulation runs with this to learn what is needed. */
const MAX_UNITS = 1_400_000;
/** A modest bid for priority, in micro-lamports per unit: at most a few ten-thousandths of a SOL. */
const UNIT_PRICE = 100_000;
/** A transaction larger than this cannot be sent. */
const MAX_BYTES = 1232;

export interface Prepared {
  tx: VersionedTransaction;
  blockhash: string;
  lastValidBlockHeight: number;
  unitsUsed: number;
  /** What the simulation took from the payer, in lamports: rent, fees and whatever the instructions move. */
  costLamports: bigint;
}

/** The lines of a failed simulation's log that say why, shortened. */
function hint(logs: readonly string[] | null | undefined): string {
  const lines = (logs ?? []).filter((l) => /AnchorError|Error Code|Error Message|failed|insufficient|exceeded|already in use/i.test(l)).slice(-2);
  return lines.length > 0 ? ` (${lines.join(' | ').slice(0, 300)})` : '';
}

/**
 * Why a simulation failed, in words. The usual reason is the wallet's SOL, and
 * the chain's own name for that ("AccountNotFound") tells the owner nothing.
 */
export function simulationProblem(err: unknown, logs: readonly string[] | null | undefined): string {
  const name = typeof err === 'string' ? err : err !== null && typeof err === 'object' ? (Object.keys(err)[0] ?? '') : '';
  if (name === 'AccountNotFound') return 'Nothing was sent: your wallet has no SOL on this network, so it cannot pay for the transaction. Send it some SOL first.';
  if (name === 'InsufficientFundsForFee') return 'Nothing was sent: your wallet does not hold enough SOL to pay the network fee.';
  if (name === 'InsufficientFundsForRent' || (logs ?? []).some((l) => /insufficient lamports/i.test(l))) {
    return 'Nothing was sent: your wallet does not hold enough SOL for this. Send it some more SOL first.';
  }
  if (name === 'BlockhashNotFound') return 'Nothing was sent: the Solana RPC is a little behind the chain. Try again in a moment.';
  return `The simulation failed, so nothing was sent: ${JSON.stringify(err)}${hint(logs)}`;
}

/**
 * Builds the transaction and proves it by simulation. Throws, in words, when
 * the simulation fails: such a transaction is never shown to the wallet.
 */
export async function prepare(conn: Connection, payer: PublicKey, instructions: TransactionInstruction[]): Promise<Prepared> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('finalized');
  const compile = (units: number): VersionedTransaction =>
    new VersionedTransaction(
      new TransactionMessage({
        payerKey: payer,
        recentBlockhash: blockhash,
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: UNIT_PRICE }),
          ...instructions,
        ],
      }).compileToV0Message([]),
    );
  const run = async (tx: VersionedTransaction) => {
    const res = await conn.simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: false,
      commitment: 'confirmed',
      accounts: { encoding: 'base64', addresses: [payer.toBase58()] },
    });
    if (res.value.err) throw new Error(simulationProblem(res.value.err, res.value.logs));
    return res.value;
  };

  const first = compile(MAX_UNITS);
  const before = BigInt(await conn.getBalance(payer, 'confirmed'));
  const measured = await run(first);
  const units = Math.min(MAX_UNITS, Math.ceil((measured.unitsConsumed ?? MAX_UNITS) * 1.3) + 20_000);
  const tx = compile(units);
  if (tx.serialize().length > MAX_BYTES) throw new Error('The transaction is too large to send.');
  const sim = await run(tx);
  const after = sim.accounts?.[0] ? BigInt(sim.accounts[0].lamports) : before;
  return { tx, blockhash, lastValidBlockHeight, unitsUsed: sim.unitsConsumed ?? 0, costLamports: before > after ? before - after : 0n };
}

export type Landing = 'landed' | 'failed' | 'expired';

/** A margin past the last valid height, so a transaction in its very last block is not called dead early. */
const PAST_LAST_VALID = 20;

/** True once a transaction built on a blockhash that was valid up to this height can no longer land. */
export async function cannotLandAnyMore(conn: Connection, lastValidBlockHeight: number): Promise<boolean> {
  return (await conn.getBlockHeight('confirmed')) > lastValidBlockHeight + PAST_LAST_VALID;
}

/** One look at a sent transaction: confirmed, failed, past the height it could land at, or still on its way. */
export async function look(conn: Connection, signature: string, lastValidBlockHeight: number): Promise<Landing | 'waiting'> {
  const [status, height] = await Promise.all([
    conn.getSignatureStatuses([signature], { searchTransactionHistory: true }),
    conn.getBlockHeight('confirmed'),
  ]);
  const s = status.value[0];
  if (s?.err) return 'failed';
  if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) return 'landed';
  if (!s && height > lastValidBlockHeight + PAST_LAST_VALID) return 'expired';
  return 'waiting';
}

/**
 * Follows a sent transaction by asking for its status, until it is confirmed,
 * has failed, or can no longer land (the chain is past its last valid height).
 */
export async function follow(conn: Connection, signature: string, lastValidBlockHeight: number, onTick?: () => void): Promise<Landing> {
  for (;;) {
    const out = await look(conn, signature, lastValidBlockHeight);
    if (out !== 'waiting') return out;
    onTick?.();
    await new Promise((r) => setTimeout(r, 2000));
  }
}
