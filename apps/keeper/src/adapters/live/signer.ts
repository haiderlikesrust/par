import { existsSync } from 'node:fs';
import { microToAmount } from '@app/shared';
import { Keypair, type PublicKey, type VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import type { KeeperConfig, SignerLimits } from '../../config';
import type { Logger } from '../../log';
import { Refused, type Payment, type SignedTx, type Signer } from '../../ports';
import { errMsg, isAddress } from '../../util';
import { PaymentGuard } from '../signer-guard';

/** Builds, simulates and signs the transaction for a payment that passed every check. It never sends. */
export type TxBuilder = (payment: Payment) => Promise<SignedTx>;

export interface LiveSignerOptions {
  /** The payout wallet, base58. */
  address: string;
  limits: SignerLimits;
  killFile: string;
  log: Logger;
  /** Derives the venue account a wallet's rescue must name. */
  accountIdOf?: (owner: string) => string;
  /** The transaction builder (`PaymentBuilder.build`). Without one every payment is refused. */
  build?: TxBuilder;
  now?: () => number;
}

/**
 * A signer that was given no builder keeps its limits and refuses to sign
 * anything, which is a definite "nothing moved" to the sender.
 */
const noBuilder: TxBuilder = async () => {
  throw new Refused('this signer has no transaction builder');
};

/**
 * What a transaction builder is handed in place of a key: the wallet's
 * address and a function that signs a transaction with its key. The key
 * itself stays inside that function and goes nowhere else.
 */
export interface PayoutKey {
  publicKey: PublicKey;
  sign(tx: VersionedTransaction): void;
}

/** How the live signer is joined to the rest of the keeper: the account a rescue must name, and the builder made around the key. */
export interface SignerWiring {
  accountIdOf: (owner: string) => string;
  builder: (key: PayoutKey) => TxBuilder;
}

/**
 * The 64 bytes of a Solana secret key, from either of the two forms wallets
 * export it in: base58 text, or a JSON array of 64 numbers. Null for anything
 * else. Nothing about the text given is ever repeated in an error.
 */
function secretBytes(text: string): Uint8Array | null {
  if (text.startsWith('[')) {
    try {
      const list: unknown = JSON.parse(text);
      if (!Array.isArray(list) || list.length !== 64 || !list.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return null;
      return Uint8Array.from(list as number[]);
    } catch {
      return null;
    }
  }
  try {
    const bytes = bs58.decode(text);
    return bytes.length === 64 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * The address a secret key belongs to, or null when the text is not a key.
 * Only the public half is kept; the bytes read are wiped before this returns.
 * It lets the settings name the collector wallet by its key alone.
 */
export function addressOfKey(text: string): string | null {
  const secret = secretBytes(text.trim());
  if (!secret) return null;
  try {
    return Keypair.fromSecretKey(Uint8Array.from(secret)).publicKey.toBase58();
  } catch {
    return null;
  } finally {
    secret.fill(0);
  }
}

/**
 * Reads a wallet's secret key from the environment and hands back the little
 * that may be done with it: the wallet's address, and a function that signs.
 *
 * The one way either of the keeper's two keys (the payout wallet's, the
 * collector wallet's) is ever read. The setting is taken out of `env` before
 * it is even looked at, so nothing started later can see it; the bytes read
 * are wiped as soon as the keypair has its own copy; the key must belong to
 * the address the settings name, or the keeper does not start; and nothing
 * about the text given is ever repeated in an error.
 */
export function walletKeyFromEnv(env: NodeJS.ProcessEnv, keyName: string, addressName: string, address: string): PayoutKey {
  const key = (env[keyName] ?? '').trim();
  delete env[keyName];
  const secret = secretBytes(key);
  if (!secret) throw new Error(`${keyName} must be a base58 Solana secret key (64 bytes), or the same key as a JSON array of 64 numbers`);
  let keypair: Keypair;
  try {
    // The keypair gets its own copy, so the bytes read from the environment can be wiped straight away.
    keypair = Keypair.fromSecretKey(Uint8Array.from(secret));
  } catch {
    throw new Error(`${keyName} is not a valid Solana secret key`);
  } finally {
    secret.fill(0);
  }
  if (keypair.publicKey.toBase58() !== address) throw new Error(`${keyName} does not belong to ${addressName}`);
  return { publicKey: keypair.publicKey, sign: (tx) => tx.sign([keypair]) };
}

/**
 * The only object in the keeper that can sign for the payout wallet. It is
 * constructed in live mode and nowhere else, and it carries its own
 * last-line limits in case everything above it is wrong.
 *
 * It signs and never sends: the sender stores the signed bytes first and
 * broadcasts them itself, so a crash can never leave a payment in flight
 * that the database does not know about.
 */
export class LiveSigner implements Signer {
  readonly address: string;
  readonly dryRun = false;
  private readonly log: Logger;
  private readonly guard: PaymentGuard;
  private readonly build: TxBuilder;

  constructor(opts: LiveSignerOptions) {
    if (!isAddress(opts.address)) throw new Error('the payout wallet must be a Solana address');
    this.address = opts.address;
    this.log = opts.log;
    this.build = opts.build ?? noBuilder;
    const killFile = opts.killFile;
    this.guard = new PaymentGuard({
      address: opts.address,
      limits: opts.limits,
      isKilled: () => existsSync(killFile),
      now: opts.now ?? (() => Date.now()),
      accountIdOf: opts.accountIdOf,
    });
  }

  /**
   * Builds the live signer from the environment. This is the one place the
   * private key is read. It is taken out of `process.env` straight away so
   * nothing started later can see it, and checked against the payout wallet.
   *
   * With `wiring` the key is handed to the transaction builder, wrapped in a
   * function that can only sign. Without it (tests of the checks alone) the
   * key is checked and dropped, and the signer refuses every payment.
   */
  static fromEnv(cfg: KeeperConfig, log: Logger, env: NodeJS.ProcessEnv = process.env, wiring?: SignerWiring): LiveSigner {
    if (cfg.mode !== 'live') throw new Error('the live signer may only be built in live mode');
    if (!cfg.payoutAddress) throw new Error('PAYOUT_ADDRESS is required');
    const key = walletKeyFromEnv(env, 'PAYOUT_PRIVATE_KEY', 'PAYOUT_ADDRESS', cfg.payoutAddress);
    const base = { address: cfg.payoutAddress, limits: cfg.limits, killFile: cfg.killFile, log };
    if (!wiring) return new LiveSigner(base);
    const build = wiring.builder(key);
    return new LiveSigner({ ...base, accountIdOf: wiring.accountIdOf, build });
  }

  async sign(payment: Payment): Promise<SignedTx> {
    // Everything thrown from here is a definite no: nothing is handed back, so nothing can be broadcast.
    this.guard.check(payment);
    let tx: SignedTx;
    try {
      tx = await this.build(payment);
    } catch (e) {
      if (e instanceof Refused) throw e;
      throw new Refused(`could not build the transaction: ${errMsg(e)}`);
    }
    // Counted once it is signed, whether or not it ever lands.
    this.guard.record(payment);
    this.log.info('payment signed', { kind: payment.kind, destination: payment.owner, amount: microToAmount(payment.amountMicro), sig: tx.sig });
    return tx;
  }
}
