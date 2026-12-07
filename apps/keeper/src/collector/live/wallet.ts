import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PublicKey, type Connection, type VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { ataOf, microOf, parseTokenAccount } from '../../adapters/live/solana';
import type { SignedTx } from '../../ports';
import type { CollectorWallet, UnsignedTx } from '../types';

export interface SolanaCollectorWalletOptions {
  conn: Connection;
  /** The collector wallet, base58. */
  address: string;
  usdcMint: string;
  /**
   * Signs with the collector wallet's key. Null in a rehearsal: there is no
   * key, and `sign` throws.
   */
  sign: ((tx: VersionedTransaction) => void) | null;
}

/**
 * The collector wallet on Solana. It reads its own SOL and USDC and signs
 * what the engine hands it. It never builds a transaction and never sends
 * one: what it signs has been built and proven by the fee source or the
 * swapper, and goes out through the settlement layer after it is on file.
 */
export class SolanaCollectorWallet implements CollectorWallet {
  readonly address: string;
  private readonly o: SolanaCollectorWalletOptions;
  private readonly key: PublicKey;
  private readonly usdc: PublicKey;

  constructor(opts: SolanaCollectorWalletOptions) {
    this.o = opts;
    this.address = opts.address;
    this.key = new PublicKey(opts.address);
    this.usdc = ataOf(this.key, new PublicKey(opts.usdcMint));
  }

  async solLamports(): Promise<bigint> {
    return BigInt(await this.o.conn.getBalance(this.key, 'finalized'));
  }

  async usdcMicro(): Promise<number> {
    const info = await this.o.conn.getAccountInfo(this.usdc, 'finalized');
    if (!info) return 0;
    const t = info.owner.equals(TOKEN_PROGRAM_ID) ? parseTokenAccount(info.data) : null;
    if (!t || t.mint !== this.o.usdcMint || t.owner !== this.address) throw new Error("the collector wallet's USDC account is not a USDC token account of its own");
    return microOf(t.amount);
  }

  async sign(unsigned: UnsignedTx): Promise<SignedTx> {
    if (!this.o.sign) throw new Error('this is a rehearsal: there is no key to sign with');
    const { tx, lastValidHeight } = unsigned;
    // One signature, the fee payer's, and the fee payer is this wallet: anything else is not ours to sign.
    const payer = tx.message.staticAccountKeys[0];
    if (tx.message.header.numRequiredSignatures !== 1 || !payer || !payer.equals(this.key)) throw new Error('the transaction is not one the collector wallet alone pays for and signs');
    this.o.sign(tx);
    const first = tx.signatures[0];
    if (!first || first.every((b) => b === 0)) throw new Error('the transaction was not signed');
    return { sig: bs58.encode(first), raw: Buffer.from(tx.serialize()).toString('base64'), lastValidHeight };
  }
}
