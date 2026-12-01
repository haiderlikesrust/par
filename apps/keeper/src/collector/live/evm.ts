import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  toEventSelector,
  type Address,
  type LocalAccount,
  type PublicClient,
} from 'viem';
import { MONTRA_REGISTRY } from '../../adapters/live/elysium';
import { HOUR, errMsg, norm } from '../../util';
import { WouldRevert, type EvmWallet, type FeeSource, type Hex, type PreparedTx, type TxReceipt, type TxRequest } from '../types';

export const ELYSIUM_ID = 99901;

const HOOK_ABI = parseAbi([
  'function claim(bytes32 poolId, address to) returns (uint256 amount)',
  'event CreatorFeesClaimed(bytes32 indexed poolId, address indexed to, uint256 amount)',
]);
const REGISTRY_ABI = parseAbi(['function hooks() view returns (address[])']);

const CLAIMED_TOPIC = toEventSelector('CreatorFeesClaimed(bytes32,address,uint256)');

export function publicClient(rpcUrl: string): PublicClient {
  return createPublicClient({
    chain: defineChain({
      id: ELYSIUM_ID,
      name: 'Elysium',
      nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    }),
    transport: http(rpcUrl, { timeout: 20_000, retryCount: 1 }),
  });
}

/**
 * The dev wallet on Elysium. Without an account it can read but not sign,
 * which is what a rehearsal runs on.
 */
export class ViemWallet implements EvmWallet {
  private readonly client: PublicClient;
  private readonly address: Address;
  private readonly account: LocalAccount | null;

  constructor(opts: { client: PublicClient; address: string; account: LocalAccount | null }) {
    if (opts.account && norm(opts.account.address) !== norm(opts.address)) throw new Error('the key does not belong to the dev wallet');
    this.client = opts.client;
    this.address = opts.address as Address;
    this.account = opts.account;
  }

  balanceWei(): Promise<bigint> {
    return this.client.getBalance({ address: this.address });
  }

  nextNonce(): Promise<number> {
    return this.client.getTransactionCount({ address: this.address, blockTag: 'latest' });
  }

  /**
   * A cap of twice the base fee leaves room for the base fee to move while
   * the transaction waits; only the base fee is actually charged. Elysium
   * takes no tip.
   */
  async maxFeePerGasWei(): Promise<bigint> {
    const block = await this.client.getBlock({ blockTag: 'latest' });
    return (block.baseFeePerGas ?? 0n) * 2n;
  }

  /** Estimating runs the call, so a transaction that would revert throws here and is never signed. */
  private async gas(req: TxRequest): Promise<bigint> {
    try {
      const estimate = await this.client.estimateGas({ account: this.address, to: req.to as Address, data: req.data, value: req.valueWei });
      return (estimate * 13n) / 10n + 5_000n;
    } catch (e) {
      const msg = errMsg(e);
      // The node ran it and it failed, as opposed to the node not answering.
      if (/execution reverted|reverted with|revert/i.test(msg)) throw new WouldRevert((msg.split('\n')[0] ?? msg).slice(0, 200));
      throw e;
    }
  }

  async prepare(req: TxRequest): Promise<PreparedTx> {
    if (!this.account) throw new Error('this is a rehearsal: there is no key to sign with');
    const [gas, maxFeePerGas, nonce] = await Promise.all([this.gas(req), this.maxFeePerGasWei(), this.nextNonce()]);
    const raw = await this.account.signTransaction({
      chainId: ELYSIUM_ID,
      type: 'eip1559',
      to: req.to as Address,
      data: req.data,
      value: req.valueWei,
      nonce,
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas: 0n,
    });
    return { raw, hash: keccak256(raw), nonce };
  }

  async broadcast(raw: Hex): Promise<void> {
    await this.client.sendRawTransaction({ serializedTransaction: raw });
  }

  async receipt(hash: Hex): Promise<TxReceipt | null> {
    try {
      const r = await this.client.getTransactionReceipt({ hash });
      return {
        ok: r.status === 'success',
        gasCostWei: r.gasUsed * (r.effectiveGasPrice ?? 0n),
        logs: r.logs.map((l) => ({ address: norm(l.address), topics: [...l.topics] as Hex[], data: l.data })),
      };
    } catch (e) {
      // "Not found" is the ordinary answer for a transaction that is not in a block yet.
      if (/not be found|not found/i.test(errMsg(e))) return null;
      throw e;
    }
  }
}

/**
 * The same wallet with a second way out. Everything is read, and signed,
 * through `main`; only the sending goes through `sender`. The deposit to
 * Relay needs this: the RPC that carries Montra's own transactions refuses
 * anything else, so that one transaction leaves through a general RPC.
 */
export class SendVia implements EvmWallet {
  private readonly main: EvmWallet;
  private readonly sender: PublicClient;

  constructor(main: EvmWallet, sender: PublicClient) {
    this.main = main;
    this.sender = sender;
  }

  balanceWei(): Promise<bigint> {
    return this.main.balanceWei();
  }
  nextNonce(): Promise<number> {
    return this.main.nextNonce();
  }
  maxFeePerGasWei(): Promise<bigint> {
    return this.main.maxFeePerGasWei();
  }
  prepare(req: TxRequest): Promise<PreparedTx> {
    return this.main.prepare(req);
  }
  async broadcast(raw: Hex): Promise<void> {
    await this.sender.sendRawTransaction({ serializedTransaction: raw });
  }
  receipt(hash: Hex): Promise<TxReceipt | null> {
    return this.main.receipt(hash);
  }
}

const topicAddress = (topic: Hex | undefined): string => (topic ? norm(`0x${topic.slice(26)}`) : '');

/** The pool's creator fees, claimed to the dev wallet and nowhere else. */
export class MontraFees implements FeeSource {
  private readonly hook: () => { hook: string; poolId: string } | null;
  private readonly dev: Address;
  private readonly readClaimable: () => Promise<bigint | null>;
  private readonly elysium: PublicClient | null;
  private listed: { at: number; hooks: string[] } | null = null;

  constructor(opts: {
    pool: () => { hook: string; poolId: string } | null;
    devAddress: string;
    claimable: () => Promise<bigint | null>;
    /** Used to check the hook against Montra's registry. Without it that check is skipped. */
    elysium?: PublicClient;
  }) {
    this.hook = opts.pool;
    this.dev = opts.devAddress as Address;
    this.readClaimable = opts.claimable;
    this.elysium = opts.elysium ?? null;
  }

  /**
   * The hook's address reaches the keeper from Montra's API. Before the dev
   * wallet ever calls it, it is checked against the registry contract, whose
   * address is fixed in code: a wrong or planted address is never called, and
   * its events are never believed.
   */
  async problem(): Promise<string | null> {
    const p = this.hook();
    if (!p) return 'the pool is not known yet';
    if (!this.elysium) return null;
    const now = Date.now();
    if (!this.listed || now - this.listed.at > HOUR) {
      const hooks = await this.elysium.readContract({ address: MONTRA_REGISTRY, abi: REGISTRY_ABI, functionName: 'hooks' });
      this.listed = { at: now, hooks: hooks.map((h) => norm(h)) };
    }
    return this.listed.hooks.includes(norm(p.hook)) ? null : `the hook ${p.hook} is not one Montra's registry lists`;
  }

  private pool(): { hook: Address; poolId: Hex } {
    const p = this.hook();
    if (!p) throw new Error('the pool is not known yet');
    return { hook: p.hook as Address, poolId: p.poolId as Hex };
  }

  claimableWei(): Promise<bigint | null> {
    return this.readClaimable();
  }

  claimRequest(): TxRequest {
    const { hook, poolId } = this.pool();
    return { to: hook, data: encodeFunctionData({ abi: HOOK_ABI, functionName: 'claim', args: [poolId, this.dev] }), valueWei: 0n };
  }

  claimedWei(receipt: TxReceipt): bigint | null {
    const { hook, poolId } = this.pool();
    for (const log of receipt.logs) {
      if (log.address !== norm(hook) || log.topics[0] !== CLAIMED_TOPIC) continue;
      if ((log.topics[1] ?? '').toLowerCase() !== poolId.toLowerCase() || topicAddress(log.topics[2]) !== norm(this.dev)) continue;
      return BigInt(log.data);
    }
    return null;
  }
}
