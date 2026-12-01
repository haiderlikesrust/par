import {
  createPublicClient,
  decodeEventLog,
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
import type { Logger } from '../../log';
import { HOUR, MINUTE, errMsg, norm, sleep } from '../../util';
import type { Bridge, EvmChain, EvmWallet, FeeSource, Hex, PreparedTx, TxReceipt, TxRequest, Withdrawal } from '../types';

export const ELYSIUM_ID = 99901;
export const HYPEREVM_ID = 999;

/** Arbitrum's system contracts, at the same addresses on every Nitro chain. */
export const ARBSYS: Address = '0x0000000000000000000000000000000000000064';
export const NODE_INTERFACE: Address = '0x00000000000000000000000000000000000000C8';
/** Elysium's inbox on HyperEVM, from Montra's docs. The outbox is read from it, never typed in. */
export const ELYSIUM_INBOX: Address = '0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff';
/** Hyperliquid's system address: HYPE sent here from HyperEVM is credited to the sender on HyperCore. */
export const HYPE_TO_CORE: Address = '0x2222222222222222222222222222222222222222';

const HOOK_ABI = parseAbi([
  'function claim(bytes32 poolId, address to) returns (uint256 amount)',
  'event CreatorFeesClaimed(bytes32 indexed poolId, address indexed to, uint256 amount)',
]);
const ARBSYS_ABI = parseAbi([
  'function withdrawEth(address destination) payable returns (uint256)',
  'event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)',
]);
const OUTBOX_ABI = parseAbi([
  'function isSpent(uint256 index) view returns (bool)',
  'function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)',
  'event SendRootUpdated(bytes32 indexed outputRoot, bytes32 indexed l2BlockHash)',
]);
const NODE_INTERFACE_ABI = parseAbi([
  'function constructOutboxProof(uint64 size, uint64 leaf) view returns (bytes32 send, bytes32 root, bytes32[] proof)',
]);
const REGISTRY_ABI = parseAbi(['function hooks() view returns (address[])']);
const WIRING_ABI = parseAbi([
  'function bridge() view returns (address)',
  'function rollup() view returns (address)',
  'function outbox() view returns (address)',
  'function chainId() view returns (uint256)',
]);

const CLAIMED_TOPIC = toEventSelector('CreatorFeesClaimed(bytes32,address,uint256)');
const L2_TO_L1_TOPIC = toEventSelector('L2ToL1Tx(address,address,uint256,uint256,uint256,uint256,uint256,uint256,bytes)');

export function publicClient(chain: EvmChain, rpcUrl: string): PublicClient {
  return createPublicClient({
    chain: defineChain({
      id: chain === 'elysium' ? ELYSIUM_ID : HYPEREVM_ID,
      name: chain === 'elysium' ? 'Elysium' : 'HyperEVM',
      nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    }),
    transport: http(rpcUrl, { timeout: 20_000, retryCount: 1 }),
  });
}

/**
 * The dev wallet on one chain. Without an account it can read but not sign,
 * which is what a rehearsal runs on.
 */
export class ViemWallet implements EvmWallet {
  private readonly chain: EvmChain;
  private readonly client: PublicClient;
  private readonly address: Address;
  private readonly account: LocalAccount | null;

  constructor(opts: { chain: EvmChain; client: PublicClient; address: string; account: LocalAccount | null }) {
    if (opts.account && norm(opts.account.address) !== norm(opts.address)) throw new Error('the key does not belong to the dev wallet');
    this.chain = opts.chain;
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
   * takes no tip. HyperEVM is asked what tip it expects.
   */
  private async fees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const block = await this.client.getBlock({ blockTag: 'latest' });
    const base = block.baseFeePerGas ?? 0n;
    let tip = 0n;
    if (this.chain === 'hyperevm') {
      try {
        tip = await this.client.estimateMaxPriorityFeePerGas();
      } catch {
        tip = 0n;
      }
    }
    return { maxFeePerGas: base * 2n + tip, maxPriorityFeePerGas: tip };
  }

  /** Estimating runs the call, so a transaction that would revert throws here and is never signed. */
  private async gas(req: TxRequest): Promise<bigint> {
    const estimate = await this.client.estimateGas({ account: this.address, to: req.to as Address, data: req.data, value: req.valueWei });
    return (estimate * 13n) / 10n + 5_000n;
  }

  async maxCostWei(req: TxRequest): Promise<bigint> {
    const [gas, fees] = await Promise.all([this.gas(req), this.fees()]);
    return gas * fees.maxFeePerGas;
  }

  async prepare(req: TxRequest): Promise<PreparedTx> {
    if (!this.account) throw new Error('this is a rehearsal: there is no key to sign with');
    const [gas, fees, nonce] = await Promise.all([this.gas(req), this.fees(), this.nextNonce()]);
    const raw = await this.account.signTransaction({
      chainId: this.chain === 'elysium' ? ELYSIUM_ID : HYPEREVM_ID,
      type: 'eip1559',
      to: req.to as Address,
      data: req.data,
      value: req.valueWei,
      nonce,
      gas,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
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

const topicAddress = (topic: Hex | undefined): string => (topic ? norm(`0x${topic.slice(26)}`) : '');

/** The pool's creator fees, claimed to and withdrawn to the dev wallet and nowhere else. */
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

  withdrawRequest(valueWei: bigint): TxRequest {
    return { to: ARBSYS, data: encodeFunctionData({ abi: ARBSYS_ABI, functionName: 'withdrawEth', args: [this.dev] }), valueWei };
  }

  withdrawalIn(receipt: TxReceipt): Withdrawal | null {
    for (const log of receipt.logs) {
      if (log.address !== norm(ARBSYS) || log.topics[0] !== L2_TO_L1_TOPIC) continue;
      const { args } = decodeEventLog({ abi: ARBSYS_ABI, eventName: 'L2ToL1Tx', topics: log.topics as [Hex, ...Hex[]], data: log.data });
      return {
        position: args.position.toString(),
        caller: norm(args.caller),
        destination: norm(args.destination),
        l2Block: args.arbBlockNum.toString(),
        l1Block: args.ethBlockNum.toString(),
        timestamp: args.timestamp.toString(),
        valueWei: args.callvalue.toString(),
        data: args.data,
      };
    }
    return null;
  }
}

/** How far back the outbox is searched for the last confirmed checkpoint. One is made about every hour. */
const CONFIRM_SCAN_WINDOWS = 8;
const CONFIRM_SCAN_BLOCKS = 1000n;
/** The public HyperEVM node allows few log queries: they are spaced out, and retried when turned away. */
const SCAN_PAUSE_MS = 6_000;
const SCAN_ATTEMPTS = 3;
const CONFIRMED_CACHE_MS = 20 * MINUTE;

/**
 * Elysium's bridge on HyperEVM. Its addresses are read from the inbox the
 * docs name and checked to belong to chain 99901 before anything is built.
 */
export class ElysiumBridge implements Bridge {
  private readonly elysium: PublicClient;
  private readonly hyperevm: PublicClient;
  private readonly dev: string;
  private readonly log: Logger;
  private readonly pauseMs: number;
  private outbox: Address | null = null;
  private confirmed: { at: number; sendCount: bigint; root: Hex } | null = null;

  constructor(opts: { elysium: PublicClient; hyperevm: PublicClient; devAddress: string; log: Logger; scanPauseMs?: number }) {
    this.elysium = opts.elysium;
    this.hyperevm = opts.hyperevm;
    this.dev = norm(opts.devAddress);
    this.log = opts.log;
    this.pauseMs = opts.scanPauseMs ?? SCAN_PAUSE_MS;
  }

  /** Inbox -> bridge -> rollup -> outbox, with the rollup checked to be Elysium's. */
  async outboxAddress(): Promise<Address> {
    if (this.outbox) return this.outbox;
    const bridge = await this.hyperevm.readContract({ address: ELYSIUM_INBOX, abi: WIRING_ABI, functionName: 'bridge' });
    const rollup = await this.hyperevm.readContract({ address: bridge, abi: WIRING_ABI, functionName: 'rollup' });
    const chainId = await this.hyperevm.readContract({ address: rollup, abi: WIRING_ABI, functionName: 'chainId' });
    if (chainId !== BigInt(ELYSIUM_ID)) throw new Error(`the bridge leads to chain ${chainId}, not Elysium`);
    const outbox = await this.hyperevm.readContract({ address: rollup, abi: WIRING_ABI, functionName: 'outbox' });
    const back = await this.hyperevm.readContract({ address: outbox, abi: WIRING_ABI, functionName: 'bridge' });
    if (norm(back) !== norm(bridge)) throw new Error('the outbox does not belong to the bridge');
    this.outbox = outbox;
    return outbox;
  }

  async isSpent(position: string): Promise<boolean> {
    return this.hyperevm.readContract({ address: await this.outboxAddress(), abi: OUTBOX_ABI, functionName: 'isSpent', args: [BigInt(position)] });
  }

  private scanWindow(outbox: Address, fromBlock: bigint, toBlock: bigint) {
    return this.hyperevm.getContractEvents({ address: outbox, abi: OUTBOX_ABI, eventName: 'SendRootUpdated', fromBlock, toBlock });
  }

  /**
   * The newest checkpoint the rollup has confirmed: how many withdrawals it
   * covers, and its root. Found from the outbox's own event, then the Elysium
   * block that event names.
   */
  private async lastConfirmed(): Promise<{ sendCount: bigint; root: Hex } | null> {
    const now = Date.now();
    if (this.confirmed && now - this.confirmed.at < CONFIRMED_CACHE_MS) return this.confirmed;
    const outbox = await this.outboxAddress();
    const head = await this.hyperevm.getBlockNumber();
    for (let i = 0; i < CONFIRM_SCAN_WINDOWS; i++) {
      const to = head - BigInt(i) * CONFIRM_SCAN_BLOCKS;
      const from = to - CONFIRM_SCAN_BLOCKS + 1n;
      // The public node allows only a few requests in a row, so each window waits its turn,
      // and one that is turned away is asked again after a longer wait before the look is given up.
      await sleep(this.pauseMs);
      let logs: Awaited<ReturnType<typeof this.scanWindow>> | null = null;
      for (let attempt = 0; attempt < SCAN_ATTEMPTS && logs === null; attempt++) {
        try {
          logs = await this.scanWindow(outbox, from, to);
        } catch (e) {
          this.log.debug('outbox scan turned away', { window: i, attempt, error: (errMsg(e).split('\n')[0] ?? '').slice(0, 160) });
          await sleep(this.pauseMs * 4);
        }
      }
      if (logs === null) return null;
      const newest = logs.at(-1);
      if (!newest) continue;
      const { outputRoot, l2BlockHash } = newest.args;
      if (!outputRoot || !l2BlockHash) continue;
      // Elysium's blocks carry the withdrawal count and root as extra fields.
      const block = (await this.elysium.request({ method: 'eth_getBlockByHash', params: [l2BlockHash, false] })) as unknown as {
        sendCount?: string;
        sendRoot?: string;
      } | null;
      if (!block?.sendCount || (block.sendRoot ?? '').toLowerCase() !== outputRoot.toLowerCase()) {
        throw new Error('the confirmed checkpoint does not match its Elysium block');
      }
      this.confirmed = { at: now, sendCount: BigInt(block.sendCount), root: outputRoot };
      return this.confirmed;
    }
    return null;
  }

  async releaseRequest(w: Withdrawal): Promise<TxRequest | null> {
    // Only ever a plain withdrawal of HYPE from the dev wallet to itself.
    if (norm(w.destination) !== this.dev || norm(w.caller) !== this.dev || w.data !== '0x') {
      throw new Error('refusing to claim a withdrawal that is not the dev wallet paying itself');
    }
    const confirmed = await this.lastConfirmed();
    const position = BigInt(w.position);
    if (!confirmed || confirmed.sendCount <= position) return null;
    const [, root, proof] = await this.elysium.readContract({
      address: NODE_INTERFACE,
      abi: NODE_INTERFACE_ABI,
      functionName: 'constructOutboxProof',
      args: [confirmed.sendCount, position],
    });
    if (root.toLowerCase() !== confirmed.root.toLowerCase()) throw new Error('the proof is not for the confirmed checkpoint');
    return {
      to: await this.outboxAddress(),
      data: encodeFunctionData({
        abi: OUTBOX_ABI,
        functionName: 'executeTransaction',
        args: [proof, position, w.caller as Address, w.destination as Address, BigInt(w.l2Block), BigInt(w.l1Block), BigInt(w.timestamp), BigInt(w.valueWei), w.data],
      }),
      valueWei: 0n,
    };
  }

  toCoreRequest(valueWei: bigint): TxRequest {
    return { to: HYPE_TO_CORE, data: '0x', valueWei };
  }
}
