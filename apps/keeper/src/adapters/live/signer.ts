import { existsSync } from 'node:fs';
import { microToAmount } from '@parry/shared';
import type { Hex, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { KeeperConfig, SignerLimits } from '../../config';
import type { Logger } from '../../log';
import type { SendOutcome, Signer, UsdSendRequest } from '../../ports';
import { DAY, errMsg, isAddress, norm } from '../../util';

/**
 * Hyperliquid `usdSend`, signed with viem so the keeper controls the nonce.
 *
 * `usdSend` is a user-signed action: an agent key cannot sign it, only the
 * payout wallet's own key. The definitions below were checked against
 * `@nktkas/hyperliquid` 0.33.3 (`api/exchange/_methods/usdSend.js` and
 * `signing/_userSigned.js`), and `test/signer.test.ts` asserts that this
 * module and the SDK hash to the same EIP-712 digest.
 */

export interface UsdSendAction {
  type: 'usdSend';
  signatureChainId: Hex;
  hyperliquidChain: 'Mainnet' | 'Testnet';
  destination: string;
  amount: string;
  time: number;
}

export const USD_SEND_TYPES = {
  'HyperliquidTransaction:UsdSend': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'time', type: 'uint64' },
  ],
} as const;

export const USD_SEND_PRIMARY_TYPE = 'HyperliquidTransaction:UsdSend' as const;

export function buildUsdSendAction(args: {
  network: 'mainnet' | 'testnet';
  signatureChainId: Hex;
  destination: string;
  amountMicro: number;
  nonce: number;
}): UsdSendAction {
  if (!isAddress(args.destination)) throw new Error(`bad destination: ${args.destination}`);
  if (!Number.isSafeInteger(args.nonce) || args.nonce <= 0) throw new Error(`bad nonce: ${args.nonce}`);
  return {
    type: 'usdSend',
    signatureChainId: args.signatureChainId,
    hyperliquidChain: args.network === 'testnet' ? 'Testnet' : 'Mainnet',
    destination: norm(args.destination),
    amount: microToAmount(args.amountMicro),
    time: args.nonce,
  };
}

/** The EIP-712 payload for a `usdSend` action. */
export function usdSendTypedData(action: UsdSendAction) {
  return {
    domain: {
      name: 'HyperliquidSignTransaction',
      version: '1',
      chainId: Number.parseInt(action.signatureChainId, 16),
      verifyingContract: '0x0000000000000000000000000000000000000000',
    },
    types: USD_SEND_TYPES,
    primaryType: USD_SEND_PRIMARY_TYPE,
    message: {
      hyperliquidChain: action.hyperliquidChain,
      destination: action.destination,
      amount: action.amount,
      time: BigInt(action.time),
    },
  } as const;
}

export function splitSignature(hex: Hex): { r: Hex; s: Hex; v: 27 | 28 } {
  if (hex.length !== 132) throw new Error(`expected a 65-byte signature, got ${hex.length} hex chars`);
  const r = `0x${hex.slice(2, 66)}` as Hex;
  const s = `0x${hex.slice(66, 130)}` as Hex;
  let v = Number.parseInt(hex.slice(130, 132), 16);
  if (v === 0 || v === 1) v += 27;
  if (v !== 27 && v !== 28) throw new Error(`bad signature recovery value: ${v}`);
  return { r, s, v };
}

const REQUEST_TIMEOUT_MS = 10_000;

export interface LiveSignerOptions {
  account: LocalAccount;
  network: 'mainnet' | 'testnet';
  apiUrl: string;
  signatureChainId: Hex;
  limits: SignerLimits;
  killFile: string;
  log: Logger;
  fetchImpl?: typeof fetch;
}

/**
 * The only object in the keeper that can move money. It is constructed in
 * live mode and nowhere else, and it carries its own last-line limits in
 * case everything above it is wrong.
 */
export class LiveSigner implements Signer {
  readonly address: string;
  readonly dryRun = false;
  private readonly opts: LiveSignerOptions;
  private readonly recent: { ts: number; amountMicro: number }[] = [];

  constructor(opts: LiveSignerOptions) {
    this.opts = opts;
    this.address = norm(opts.account.address);
  }

  /**
   * Builds the live signer from the environment. This is the one place the
   * private key is read. It is taken out of `process.env` straight away so
   * nothing started later can see it.
   */
  static fromEnv(cfg: KeeperConfig, log: Logger, env: NodeJS.ProcessEnv = process.env): LiveSigner {
    if (cfg.mode !== 'live') throw new Error('the live signer may only be built in live mode');
    if (!cfg.payoutAddress) throw new Error('PAYOUT_ADDRESS is required');
    const key = (env['PAYOUT_PRIVATE_KEY'] ?? '').trim();
    delete env['PAYOUT_PRIVATE_KEY'];
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('PAYOUT_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key');
    const account = privateKeyToAccount(key as Hex);
    if (norm(account.address) !== cfg.payoutAddress) {
      throw new Error('PAYOUT_PRIVATE_KEY does not belong to PAYOUT_ADDRESS');
    }
    return new LiveSigner({
      account,
      network: cfg.network,
      apiUrl: cfg.hlApiUrl,
      signatureChainId: cfg.signatureChainId,
      limits: cfg.limits,
      killFile: cfg.killFile,
      log,
    });
  }

  private spentLastDay(now: number): number {
    while (this.recent.length > 0 && (this.recent[0]?.ts ?? 0) < now - DAY) this.recent.shift();
    return this.recent.reduce((sum, r) => sum + r.amountMicro, 0);
  }

  async usdSend(req: UsdSendRequest): Promise<SendOutcome> {
    const { limits, killFile, log, account, network, signatureChainId, apiUrl } = this.opts;
    const now = Date.now();

    // Refusals here are definite: nothing was signed, nothing was sent.
    if (existsSync(killFile)) return { ok: false, error: 'kill file present', definite: true };
    if (!Number.isInteger(req.amountMicro) || req.amountMicro <= 0) return { ok: false, error: 'bad amount', definite: true };
    if (req.amountMicro > limits.maxSendMicro) return { ok: false, error: 'over the per-transfer limit', definite: true };
    if (norm(req.destination) === this.address) return { ok: false, error: 'destination is the payout wallet', definite: true };

    let body: string;
    try {
      const action = buildUsdSendAction({
        network,
        signatureChainId,
        destination: req.destination,
        amountMicro: req.amountMicro,
        nonce: req.nonce,
      });
      const signature = splitSignature(await account.signTypedData(usdSendTypedData(action)));
      body = JSON.stringify({ action, nonce: req.nonce, signature });
    } catch (e) {
      return { ok: false, error: `could not sign: ${errMsg(e)}`, definite: true };
    }

    // A re-submission of the same nonce is the same transfer, so it is counted once.
    const first = !this.recent.some((r) => r.ts === req.nonce);
    if (first) {
      if (this.spentLastDay(now) + req.amountMicro > limits.maxGlobalDailyMicro) {
        return { ok: false, error: 'over the daily limit', definite: true };
      }
      this.recent.push({ ts: req.nonce, amountMicro: req.amountMicro });
    }

    let res: Response;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(`${apiUrl}/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      // Timeout or dropped connection: the exchange may or may not have it.
      return { ok: false, error: errMsg(e), definite: false };
    }

    let text = '';
    try {
      text = await res.text();
    } catch (e) {
      return { ok: false, error: `no response body: ${errMsg(e)}`, definite: false };
    }
    if (res.status === 429 || res.status >= 500) return { ok: false, error: `HTTP ${res.status}`, definite: false };
    if (res.status >= 400) return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}`, definite: true };

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: 'unreadable response', definite: false };
    }
    const status = typeof parsed === 'object' && parsed !== null ? (parsed as { status?: unknown }).status : undefined;
    if (status === 'ok') {
      log.info('usdSend accepted', { destination: norm(req.destination), amount: microToAmount(req.amountMicro), nonce: req.nonce });
      return { ok: true };
    }
    if (status === 'err') {
      const response = (parsed as { response?: unknown }).response;
      return { ok: false, error: typeof response === 'string' ? response : JSON.stringify(response), definite: true };
    }
    return { ok: false, error: 'unrecognised response', definite: false };
  }
}
