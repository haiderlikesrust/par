import {
  createPublicClient,
  defineChain,
  erc20Abi,
  http,
  numberToHex,
  parseAbi,
  stringToHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import type { Logger } from '../../log';
import { LogRangeError, type Chain, type TransferLog } from '../../ports';
import { HOUR, errMsg, norm } from '../../util';

export const ELYSIUM_CHAIN_ID = 99901;
/** Montra's contract registry on Elysium. `get("lens")` resolves the fee lens. */
export const MONTRA_REGISTRY: Address = '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7';

/** keccak256("Transfer(address,address,uint256)") */
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
/**
 * The registry is keyed by name as a right-padded bytes32. (The brief gave
 * `get(string)`; on chain that reverts and the bytes32 form answers. Both
 * are tried, bytes32 first.)
 */
const REGISTRY_BYTES32_ABI = parseAbi(['function get(bytes32 name) view returns (address)']);
const REGISTRY_STRING_ABI = parseAbi(['function get(string name) view returns (address)']);
const ZERO = '0x0000000000000000000000000000000000000000';
const LENS_ABI = parseAbi(['function creatorClaimable(address hook, bytes32 poolId) view returns (uint256)']);

/** Node answers that mean "ask for less", in the wording different clients use. */
const RANGE_ERROR = /max block range|block range|too many (logs|results)|query returned more than|response size|result set too large|logs? limit/i;
/** Being told to slow down is not being told to ask for less. */
const RATE_ERROR = /rate limit|too many requests|\b429\b/i;

export interface ElysiumOptions {
  rpcUrl: string;
  token: string;
  hook: string | null;
  poolId: string | null;
  log: Logger;
}

/**
 * Elysium through a viem public client. Read-only: logs, blocks and
 * `eth_call`. Calls are batched, at most 50 to a request.
 */
export class ElysiumChain implements Chain {
  private readonly client: PublicClient;
  private readonly token: Address;
  private hook: Address | null;
  private poolId: Hex | null;
  private lens: { address: Address; at: number } | null = null;
  private readonly log: Logger;

  constructor(opts: ElysiumOptions) {
    const chain = defineChain({
      id: ELYSIUM_CHAIN_ID,
      name: 'Elysium',
      nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
      rpcUrls: { default: { http: [opts.rpcUrl] } },
    });
    this.client = createPublicClient({
      chain,
      transport: http(opts.rpcUrl, { batch: { batchSize: 50, wait: 10 }, timeout: 20_000, retryCount: 2 }),
    });
    this.token = opts.token as Address;
    this.hook = (opts.hook as Address | null) ?? null;
    this.poolId = (opts.poolId as Hex | null) ?? null;
    this.log = opts.log;
  }

  /** The hook and pool id come from config or, failing that, from the token card. */
  setPool(hook: string | null, poolId: string | null): void {
    if (!this.hook && hook) this.hook = hook as Address;
    if (!this.poolId && poolId) this.poolId = poolId as Hex;
  }

  async blockNumber(): Promise<number> {
    return Number(await this.client.getBlockNumber({ cacheTime: 0 }));
  }

  /**
   * `Transfer` logs, read raw so the node's own `blockTimestamp` field is
   * kept: Elysium stamps every log with its block time, which spares one
   * block read per transfer during the first catch-up.
   */
  async transferLogs(fromBlock: number, toBlock: number): Promise<TransferLog[]> {
    let raw: unknown;
    try {
      raw = await this.client.request({
        method: 'eth_getLogs',
        params: [{ address: this.token, topics: [TRANSFER_TOPIC], fromBlock: numberToHex(fromBlock), toBlock: numberToHex(toBlock) }],
      });
    } catch (e) {
      // viem puts the node's own words in `details`; that is where the limit is spelled out.
      const msg = `${errMsg(e)} ${String((e as { details?: unknown }).details ?? '')}`;
      if (RANGE_ERROR.test(msg) && !RATE_ERROR.test(msg)) {
        const limit = /max block range (\d+)/i.exec(msg);
        throw new LogRangeError(msg.slice(0, 200), limit ? Number(limit[1]) : null);
      }
      throw e;
    }
    if (!Array.isArray(raw)) throw new Error('eth_getLogs: unexpected answer');
    const out: TransferLog[] = [];
    for (const item of raw as Record<string, unknown>[]) {
      const topics = item['topics'];
      // A standard ERC-20 Transfer has the event topic and two indexed addresses.
      if (!Array.isArray(topics) || topics.length !== 3 || topics[0] !== TRANSFER_TOPIC || item['removed'] === true) continue;
      const block = item['blockNumber'];
      const index = item['logIndex'];
      const data = item['data'];
      if (typeof block !== 'string' || typeof index !== 'string' || typeof data !== 'string') continue;
      const ts = item['blockTimestamp'];
      const seconds = typeof ts === 'string' ? Number(BigInt(ts)) : typeof ts === 'number' ? ts : 0;
      out.push({
        block: Number(BigInt(block)),
        logIndex: Number(BigInt(index)),
        txHash: typeof item['transactionHash'] === 'string' ? item['transactionHash'] : '0x',
        from: norm(`0x${String(topics[1]).slice(26)}`),
        to: norm(`0x${String(topics[2]).slice(26)}`),
        value: data === '0x' ? 0n : BigInt(data),
        ...(seconds > 0 ? { timestamp: seconds * 1000 } : {}),
      });
    }
    return out.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  }

  async blockTimestamp(block: number): Promise<number> {
    const b = await this.client.getBlock({ blockNumber: BigInt(block), includeTransactions: false });
    return Number(b.timestamp) * 1000;
  }

  async totalSupply(atBlock?: number): Promise<bigint> {
    return this.client.readContract({
      address: this.token,
      abi: erc20Abi,
      functionName: 'totalSupply',
      ...(atBlock !== undefined ? { blockNumber: BigInt(atBlock) } : {}),
    });
  }

  async balanceOf(address: string): Promise<bigint> {
    return this.client.readContract({
      address: this.token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [address as Address],
    });
  }

  private async lensAddress(): Promise<Address> {
    const now = Date.now();
    if (this.lens && now - this.lens.at < HOUR) return this.lens.address;
    let address: Address = ZERO;
    try {
      address = await this.client.readContract({
        address: MONTRA_REGISTRY,
        abi: REGISTRY_BYTES32_ABI,
        functionName: 'get',
        args: [stringToHex('lens', { size: 32 })],
      });
    } catch {
      address = ZERO;
    }
    if (address === ZERO) {
      address = await this.client.readContract({ address: MONTRA_REGISTRY, abi: REGISTRY_STRING_ABI, functionName: 'get', args: ['lens'] });
    }
    if (address === ZERO) throw new Error('the registry has no lens');
    this.lens = { address, at: now };
    return address;
  }

  async creatorClaimable(): Promise<bigint | null> {
    if (!this.hook || !this.poolId) return null;
    try {
      const lens = await this.lensAddress();
      return await this.client.readContract({
        address: lens,
        abi: LENS_ABI,
        functionName: 'creatorClaimable',
        args: [this.hook, this.poolId],
      });
    } catch (e) {
      // Display only: never let this surface as a failure.
      this.log.warn('creatorClaimable read failed', { error: (errMsg(e).split('\n')[0] ?? '').slice(0, 200) });
      return null;
    }
  }
}
