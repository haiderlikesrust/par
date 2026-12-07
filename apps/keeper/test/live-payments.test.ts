import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { AddressLookupTableAccount, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type TransactionInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../src/adapters/fake/clock';
import { PaymentBuilder, budgetInstructions, transferInstructions } from '../src/adapters/live/payments';
import { LiveSigner } from '../src/adapters/live/signer';
import { SOLANA, makeConnection, type SolanaNetwork } from '../src/adapters/live/solana';
import { brokerHash, decodeVaultDeposited, depositInstruction, parseSendConfig, readLzRoute, vaultAddresses, type LzRoute } from '../src/adapters/live/vault';
import { loadConfig } from '../src/config';
import { orderlyAccountId } from '../src/core/accountid';
import { silentLogger } from '../src/log';
import { Refused, type Payment } from '../src/ports';
import { addr } from './helpers';
import { fixture, recordingLogger, replay, type Asked, type Recorded, type ReplayOptions } from './helpers-live';

/**
 * The transaction builder against what a mainnet node really answered while
 * it built and simulated a refund and a rescue (signature checks off, a public
 * wallet as the payer: nothing was signed or sent), and against deposits and a
 * transfer that other people really made. No key exists anywhere in this file.
 */

interface BuildSet {
  payment: Payment;
  calls: Recorded[];
}
interface BuildFixture {
  payer: string;
  holder: string;
  broker: string;
  transfer: BuildSet;
  transferOpening: BuildSet;
  deposit: BuildSet;
}
/** A transaction as `getTransaction` gives it with `jsonParsed`. */
interface ParsedTx {
  transaction: { message: { accountKeys: { pubkey: string; signer: boolean; writable: boolean }[]; instructions: { programId: string; accounts?: string[]; data?: string }[] } };
}
/** What a node says about a simulated transaction. */
interface SimValue {
  err: unknown;
  logs: string[];
  unitsConsumed: number;
  preBalances?: number[];
  postBalances?: number[];
  preTokenBalances?: SimToken[];
  postTokenBalances?: SimToken[];
  accounts: ({ lamports: number; owner: string; data: [string, string] } | null)[];
  returnData: { programId: string; data: [string, string] } | null;
}
interface SimToken {
  accountIndex: number;
  mint: string;
  owner: string;
  uiTokenAmount: { amount: string; [k: string]: unknown };
  [k: string]: unknown;
}
interface AccountValue {
  lamports: number;
  owner: string;
  data: [string, string];
}

const B = fixture<BuildFixture>('solana-build-mainnet.json');
const ROUTE_DEV = fixture<{ calls: Recorded[] }>('solana-route-devnet.json');
const SETTLE_MAIN = fixture<{ calls: Recorded[] }>('solana-settlement-mainnet.json');
const SETTLE_DEV = fixture<{ calls: Recorded[] }>('solana-settlement-devnet.json');
const THEIR_TRANSFER = fixture<{ message: { accountKeys: string[]; header: { numRequiredSignatures: number; numReadonlySignedAccounts: number; numReadonlyUnsignedAccounts: number }; instructions: { accounts: number[]; data: string; programIdIndex: number }[] } }>(
  'solana-transfer-mainnet.json',
);

const RPC = 'https://rpc.invalid';
const PAYER = new PublicKey(B.payer);
const HOLDER = B.holder;
const USDC = new PublicKey(SOLANA.mainnet.usdcMint);
const RESERVE = 100_000_000n;
/** In place of a signature: sixty-four bytes of 0x11. No key made them. */
const DUMMY_SIGNATURE = new Uint8Array(64).fill(0x11);
const stamp = (tx: VersionedTransaction): void => {
  tx.signatures[0] = DUMMY_SIGNATURE;
};

interface BuilderOpts extends ReplayOptions {
  sign?: ((tx: VersionedTransaction) => void) | null;
  reserve?: bigint;
  cap?: number;
  clock?: FakeClock;
  log?: typeof silentLogger;
  broker?: string;
}

function builder(calls: readonly Recorded[], opts: BuilderOpts = {}) {
  const net = replay(calls, opts);
  const clock = opts.clock ?? new FakeClock();
  const b = new PaymentBuilder({
    network: 'mainnet',
    brokerId: opts.broker ?? B.broker,
    conn: makeConnection(RPC, { timeoutMs: 5_000, fetch: net.fetch }),
    payer: PAYER,
    sign: opts.sign ?? null,
    feeReserveLamports: opts.reserve ?? RESERVE,
    priorityFeeCap: opts.cap ?? 1_000_000,
    clock,
    log: opts.log ?? silentLogger,
  });
  return { b, net, clock };
}

const refusal = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'NOT REFUSED',
    (e: unknown) => (e instanceof Refused ? e.message : `NOT A REFUSAL: ${String(e)}`),
  );

/** The transaction a builder asked the node to simulate, and how it asked. */
function simulated(asked: Asked[], nth = -1): { tx: VersionedTransaction; config: Record<string, unknown> } {
  const sims = asked.filter((a) => a.method === 'simulateTransaction');
  const sim = sims.at(nth);
  if (!sim) throw new Error('nothing was simulated');
  return { tx: VersionedTransaction.deserialize(Buffer.from(String(sim.params[0]), 'base64')), config: sim.params[1] as Record<string, unknown> };
}

const shape = (ix: TransactionInstruction): { program: string; accounts: string[]; data: string } => ({
  program: ix.programId.toBase58(),
  accounts: ix.keys.map((k) => k.pubkey.toBase58()),
  data: Buffer.from(ix.data).toString('hex'),
});

/** Changes what the node says about the n-th simulation of a build. */
const editSim = (change: (v: SimValue, n: number) => void): NonNullable<ReplayOptions['edit']> => {
  let n = 0;
  return (c) => {
    if (c.method === 'simulateTransaction') change((c.result as { value: SimValue }).value, n++);
    return c;
  };
};
/** Changes the payout wallet as it is read just before the build: [the wallet, its USDC account, the destination]. */
const editWallet = (change: (v: (AccountValue | null)[]) => void): NonNullable<ReplayOptions['edit']> => (c) => {
  if (c.method === 'getMultipleAccounts' && (c.params as [string[]])[0][0] === B.payer) change((c.result as { value: (AccountValue | null)[] }).value);
  return c;
};
const both =
  (...edits: NonNullable<ReplayOptions['edit']>[]): NonNullable<ReplayOptions['edit']> =>
  (c, asked) => {
    for (const e of edits) c = e(c, asked) ?? c;
    return c;
  };

const lookupTable = (calls: readonly Recorded[]): AddressLookupTableAccount => {
  const call = calls.find((c) => c.method === 'getAccountInfo' && (c.params as [string])[0] === SOLANA.mainnet.lookupTable);
  const value = (call?.result as { value: AccountValue }).value;
  return new AddressLookupTableAccount({ key: new PublicKey(SOLANA.mainnet.lookupTable), state: AddressLookupTableAccount.deserialize(Buffer.from(value.data[0], 'base64')) });
};
const routeFrom = async (calls: readonly Recorded[], network: SolanaNetwork, opts: ReplayOptions = {}): Promise<LzRoute> =>
  readLzRoute(makeConnection(RPC, { timeoutMs: 5_000, fetch: replay(calls, opts).fetch }), network);

/* -------------------------------------------------------------------------- */

describe('vault: addresses and the deposit instruction', () => {
  it('derives every fixed address from its seeds: the ones written down in docs/INTEGRATION.md', () => {
    const main = vaultAddresses('mainnet');
    expect(main.authority.toBase58()).toBe('2AoLiH5kVBG2ot1qKoh4ro8F95KQb7HEBbJmkxrwYBec');
    expect(main.oapp.toBase58()).toBe('4ffJMy1qwt9bD9r9Ty1VsdYECaDR88sP6JD1EFM7T1Np');
    expect(main.vaultUsdc.toBase58()).toBe('77puyQ4K4ov82qzBuda4q9iMh2Ux49YnnBNWqxQkcrXE');
    const dev = vaultAddresses('testnet');
    expect(dev.authority.toBase58()).toBe('CT9AgCVpWQCuPyVMriYKxTdrkH5DFmn2oiYhGKcNwPCm');
    expect(dev.oapp.toBase58()).toBe('5YsvfmqrMY9KWskY1e1uU2haJJZZHK7UAw8V6qpDsYm5');
    expect(dev.vaultUsdc.toBase58()).toBe('HL4NkDbY9FgQySWJwpK92W8iXq1b5wovLvL7K3roedCj');
    // And the constants the rest of the keeper reads are those same addresses.
    for (const network of ['mainnet', 'testnet'] as const) {
      const a = vaultAddresses(network);
      expect(a.authority.toBase58()).toBe(SOLANA[network].vaultAuthority);
      expect(a.vaultUsdc.toBase58()).toBe(SOLANA[network].vaultUsdc);
      expect(a.program.toBase58()).toBe(SOLANA[network].vaultProgram);
    }
  });

  /** Somebody else's deposit, as the chain recorded it: the vault instruction's accounts and bytes. */
  function theirDeposit(calls: readonly Recorded[], sig: string, network: SolanaNetwork) {
    const call = calls.find((c) => c.method === 'getTransaction' && (c.params as [string])[0] === sig);
    const tx = call?.result as ParsedTx;
    const ix = tx.transaction.message.instructions.find((i) => i.programId === SOLANA[network].vaultProgram);
    if (!ix?.accounts || !ix.data) throw new Error('no vault instruction in the recorded transaction');
    const data = Buffer.from(bs58.decode(ix.data));
    return {
      accounts: ix.accounts,
      data,
      keys: tx.transaction.message.accountKeys,
      // The instruction's own fields, read back out of its bytes.
      accountId: `0x${data.subarray(8, 40).toString('hex')}`,
      brokerHash: data.subarray(40, 72).toString('hex'),
      user: new PublicKey(data.subarray(104, 136)),
      amount: data.readBigUInt64LE(136),
      nativeFee: data.readBigUInt64LE(144),
    };
  }

  /** Ours, built for the same payer and the same figures, must be theirs: every account in its place, every byte. */
  function expectSame(ours: TransactionInstruction, theirs: ReturnType<typeof theirDeposit>): void {
    expect(ours.keys.map((k) => k.pubkey.toBase58())).toEqual(theirs.accounts);
    expect(Buffer.from(ours.data).toString('hex')).toBe(theirs.data.toString('hex'));
    // Who signs and what may be written: the same as the transaction that went through.
    const flags = new Map<string, { signer: boolean; writable: boolean }>();
    for (const k of ours.keys) {
      const f = flags.get(k.pubkey.toBase58()) ?? { signer: false, writable: false };
      flags.set(k.pubkey.toBase58(), { signer: f.signer || k.isSigner, writable: f.writable || k.isWritable });
    }
    for (const [pubkey, f] of flags) {
      const recorded = theirs.keys.find((k) => k.pubkey === pubkey);
      expect({ pubkey, signer: recorded?.signer, writable: recorded?.writable }).toEqual({ pubkey, ...f });
    }
  }

  it("builds the test network's deposit exactly as Orderly's own faucet does", async () => {
    // Recorded on devnet: the faucet pays 100 test USDC into another wallet's account under "demo".
    const theirs = theirDeposit(SETTLE_DEV.calls, '4XEL8puQRVE9Y5DjVUmb7GzYdydc6yjpa9vHxApNQ2oEeeKBrQBzGB3oGEwm7NcftxubqteyKGSSh8jRtWmGKzJo', 'testnet');
    const faucet = new PublicKey(theirs.accounts[0]!);
    expect(faucet.toBase58()).toBe('4VDbQGnvBWWbfBmnMRKBBPBjaWhx4zVCk5KhZmCmJf9a');
    // The payer is not the wallet that is credited: exactly what a rescue does.
    expect(theirs.user.equals(faucet)).toBe(false);
    expect(theirs.amount).toBe(100_000_000n);
    expect(theirs.brokerHash).toBe(brokerHash('demo').toString('hex'));
    expect(theirs.accountId).toBe(orderlyAccountId(theirs.user.toBase58(), 'demo'));
    const route = await routeFrom(ROUTE_DEV.calls, 'testnet');
    // One verifier on devnet: 31 fixed accounts, 4 for the executor, 4 for the verifier.
    expect(route.dvns).toHaveLength(1);
    expect(theirs.accounts).toHaveLength(39);
    const ours = depositInstruction('testnet', faucet, { accountId: theirs.accountId, brokerId: 'demo', user: theirs.user, amountMicro: theirs.amount }, theirs.nativeFee, route);
    expectSame(ours, theirs);
  });

  it('builds the mainnet deposit exactly as a real one, with the three verifiers mainnet asks for', async () => {
    // Recorded on mainnet: a wallet pays 29.27 USDC into its own account through a front end (broker "raydium").
    const theirs = theirDeposit(SETTLE_MAIN.calls, '5UvgDoTL3VzbqJifD2DQiGJvuuFGPmhCu5CnZi6gHAydERFdANCnZSRf6CjGE1KGmYWKshEdQJUS4rGau2AhLdai', 'mainnet');
    expect(theirs.amount).toBe(29_270_000n);
    expect(theirs.nativeFee).toBe(16_838_570n);
    expect(theirs.brokerHash).toBe(brokerHash('raydium').toString('hex'));
    // The route is read from LayerZero's own accounts, as the builder read them when its answers were recorded.
    const route = await routeFrom(B.deposit.calls, 'mainnet');
    expect(route.dvns).toHaveLength(3);
    expect(theirs.accounts).toHaveLength(31 + 4 + 3 * 4);
    const payer = new PublicKey(theirs.accounts[0]!);
    const ours = depositInstruction('mainnet', payer, { accountId: theirs.accountId, brokerId: 'raydium', user: theirs.user, amountMicro: theirs.amount }, theirs.nativeFee, route);
    expectSame(ours, theirs);
  });

  it('reads which workers a deposit must name from the send configuration, by rule', async () => {
    const main = await routeFrom(B.deposit.calls, 'mainnet');
    const text = (r: LzRoute) => ({ executor: r.executor.config.toBase58(), dvns: r.dvns.map((d) => d.config.toBase58()) });
    expect(text(main)).toEqual({
      executor: 'AwrbHeCyniXaQhiJZkLhgWdUCteeWSGaSN1sTfLiY7xK',
      dvns: ['4VDjp6XQaxoZf5RGwiPU9NR1EXSZn2TP4ATMmiSzLfhb', '7jMeX5mzXnSSKYd8DxBDP4xMnkNFZZZm5W28FWUTbwU3', 'GPjyWr8vCotGuFubDpTxDxy9Vj1ZeEN4F2dwRmFiaGab'],
    });
    // Each worker is four accounts: the program that owns its config, the config, the program that owns its feed, the feed.
    expect(main.executor.program.toBase58()).toBe('6doghB248px58JSSwG4qejQ46kFMW4AMj7vzJnWZHNZn');
    expect(main.executor.feedProgram.toBase58()).toBe('8ahPGPjEbpgGaZx2NV1iG5Shj7TDwvsjkEDcGWjt94TP');
    expect(main.executor.feed.toBase58()).toBe('CSFsUupvJEQQd1F4SsXGACJaxQX4eropQMkGV2696eeQ');
    expect(new Set(main.dvns.map((d) => d.program.toBase58())).size).toBe(3);

    // The vault's own configuration names three verifiers; LayerZero's default for the route names four.
    const configs = B.deposit.calls.find((c) => c.method === 'getMultipleAccounts' && (c.params as [string[]])[0].length === 2)?.result as { value: AccountValue[] };
    const [own, def] = configs.value.map((v) => parseSendConfig(Buffer.from(v.data[0], 'base64')));
    expect([own?.requiredCount, own?.required.length, def?.requiredCount, def?.required.length]).toEqual([3, 3, 4, 4]);

    // Only what the route is read from: the wallet's own accounts are another question.
    const routeCalls = B.deposit.calls.filter((c) => c.method === 'getMultipleAccounts' && (c.params as [string[]])[0][0] !== B.payer);
    expect(routeCalls).toHaveLength(3);
    const withOwn = (change: (own: Buffer) => Buffer | null) =>
      routeFrom(routeCalls, 'mainnet', {
        // Answered in the order asked: the two configurations, the workers, the price feed.
        loose: ['getMultipleAccounts'],
        edit: (c, asked) => {
          const value = (c.result as { value: (AccountValue | null)[] }).value;
          if ((asked.params[0] as string[])[0] === vaultAddresses('mainnet').sendConfig.toBase58()) {
            const next = change(Buffer.from(value[0]!.data[0], 'base64'));
            if (next) value[0]!.data[0] = next.toString('base64');
            else value[0] = null;
          } else if ((asked.params[0] as string[]).length > value.length) {
            // The default's fourth verifier was not recorded: a copy of the third stands in for its account.
            value.push(value[value.length - 1]!);
          }
          return c;
        },
      });
    // A count of 255 in the vault's own configuration: no verifier of that kind at all.
    expect(text(await withOwn((b) => (b.writeUInt8(255, 17), b))).dvns).toEqual([]);
    // A count of 0, or no configuration of its own: LayerZero's default list, all four.
    const fromDefault = [...text(main).dvns, 'HR9NQKK1ynW9NzgdM37dU5CBtqRHTukmbMKS7qkwSkHX'];
    expect(text(await withOwn((b) => (b.writeUInt8(0, 17), b))).dvns).toEqual(fromDefault);
    expect(text(await withOwn(() => null)).dvns).toEqual(fromDefault);
    // An all-zero executor in its own configuration: the default's executor.
    const zeroExecutor = (b: Buffer): Buffer => (b.fill(0, 20 + 4 + 3 * 32 + 4 + 4, 20 + 4 + 3 * 32 + 4 + 4 + 32), b);
    expect(text(await withOwn(zeroExecutor)).executor).toBe('AwrbHeCyniXaQhiJZkLhgWdUCteeWSGaSN1sTfLiY7xK');
    // Bytes that are not a send configuration, or one cut short, are an error: nothing is half read.
    await expect(withOwn((b) => (b.fill(0, 0, 8), b))).rejects.toThrow(/not a LayerZero send configuration/);
    await expect(withOwn((b) => b.subarray(0, 60))).rejects.toThrow(/shorter than its layout/);
    // Without LayerZero's default for the route there is no route.
    await expect(
      routeFrom(B.deposit.calls, 'mainnet', {
        edit: (c) => {
          const value = (c.result as { value: unknown[] }).value;
          if (value.length === 2) value[1] = null;
          return c;
        },
      }),
    ).rejects.toThrow(/default send configuration for Orderly's chain was not found/);
  });
});

describe('refund: the transfer', () => {
  it("is, instruction for instruction, the transfer other wallets send: checked against one from the chain", () => {
    // Recorded on mainnet: a stranger sends 0.001 USDC and opens the receiver's USDC account if it is missing.
    const m = THEIR_TRANSFER.message;
    const key = (i: number): string => m.accountKeys[i]!;
    const theirs = m.instructions.map((ix) => ({ program: key(ix.programIdIndex), accounts: ix.accounts.map(key), data: Buffer.from(bs58.decode(ix.data)).toString('hex') }));
    const sender = new PublicKey(key(0));
    const receiver = new PublicKey('GAs2oD1J94ipTfCXEmCMqJHMFLceUfUhTYmoVPVcAnaK');
    expect(theirs.map((t) => t.program)).toEqual(['ComputeBudget111111111111111111111111111111', 'ComputeBudget111111111111111111111111111111', ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), TOKEN_PROGRAM_ID.toBase58()]);

    // The compute budget: the same two instructions, in their order, for the figures they chose.
    const limit = Buffer.from(theirs[0]!.data, 'hex');
    const price = Buffer.from(theirs[1]!.data, 'hex');
    expect([limit[0], price[0]]).toEqual([2, 3]);
    const budget = budgetInstructions(limit.readUInt32LE(1), Number(price.readBigUInt64LE(1)));
    expect(limit.readUInt32LE(1)).toBe(1_000_000);
    expect(shape(budget[1]!)).toEqual(theirs[1]);
    // The limit is a 32-bit number: five bytes with its tag. Their wallet pads it to nine, which the program lets
    // pass; ours is the five the program defines, and the same five theirs begins with.
    expect(shape(budget[0]!)).toEqual({ ...theirs[0], data: '0240420f00' });
    expect(theirs[0]!.data).toBe('0240420f0000000000');

    const [open, transfer] = transferInstructions(sender, receiver, USDC, 1_000n, true);
    // TransferChecked: source, mint, destination, authority; the amount, and the mint's six decimals.
    expect(shape(transfer!)).toEqual(theirs[3]);
    expect(transfer!.keys.map((k) => [k.isSigner, k.isWritable])).toEqual([
      [false, true],
      [false, false],
      [false, true],
      [true, false],
    ]);
    // Opening the account: the same instruction (create only if missing), the same accounts in the same places.
    // Theirs still passes the rent sysvar at the end, which the program has not read for years; ours leaves it out.
    expect(theirs[2]!.data).toBe('01');
    expect(theirs[2]!.accounts[6]).toBe('SysvarRent111111111111111111111111111111111');
    expect(shape(open!)).toEqual({ ...theirs[2], accounts: theirs[2]!.accounts.slice(0, 6) });
    // Without the account to open there is the transfer alone.
    expect(transferInstructions(sender, receiver, USDC, 1_000n, false).map(shape)).toEqual([theirs[3]]);
    // The accounts are each wallet's associated USDC account and nothing else.
    expect(theirs[3]!.accounts[2]).toBe('EohWxPsrxN65u5BrTSdpdigfiATYQuftH9tta2wSA2Y1');
  });

  it('builds, simulates and proves a refund against the node, byte for byte as recorded', async () => {
    // The replay answers only requests identical to the recorded ones, so this passes only if the transaction
    // handed to the node is the recorded one to the byte.
    const { b, net } = builder(B.transfer.calls);
    expect(B.transfer.payment).toEqual({ kind: 'transfer', owner: HOLDER, amountMicro: 1_000_000 });
    const report = await b.rehearse(B.transfer.payment);
    expect(report).toEqual({
      kind: 'transfer',
      unitsUsed: 405,
      unitLimit: 20_000,
      priorityFee: 10_000,
      // 5,000 for the signature, 200 for 20,000 units at 10,000 micro-lamports each.
      feeCeilingLamports: 5_200n,
      usdcOutMicro: 1_000_000n,
      solOutLamports: 5_200n,
      quotedFeeLamports: null,
      opensAccount: false,
      accounts: 6,
      bytes: 333,
      slot: 478444574,
    });
    expect(net.asked.map((a) => a.method).sort()).toEqual(['getLatestBlockhash', 'getMinimumBalanceForRentExemption', 'getMultipleAccounts', 'getRecentPrioritizationFees', 'simulateTransaction']);
    expect(net.asked.find((a) => a.method === 'getLatestBlockhash')?.params).toEqual([{ commitment: 'finalized' }]);

    const { tx, config } = simulated(net.asked);
    expect(tx.version).toBe(0);
    expect(tx.message.header.numRequiredSignatures).toBe(1);
    expect(tx.message.recentBlockhash).toBe('HvkgjiHwX9WSp7pFZfZ6wsJUuFe3o5cCTWeYWdYKzoxk');
    const instructions = TransactionMessage.decompile(tx.message).instructions;
    expect(instructions.map(shape)).toEqual([...budgetInstructions(20_000, 10_000), ...transferInstructions(PAYER, new PublicKey(HOLDER), USDC, 1_000_000n, false)].map(shape));
    // Simulated on the state the wallet was just read at or a later one, with every writable account asked back.
    expect(config).toEqual({
      encoding: 'base64',
      commitment: 'confirmed',
      sigVerify: false,
      replaceRecentBlockhash: false,
      minContextSlot: 478444563,
      accounts: { encoding: 'base64', addresses: [B.payer, '7dQmths1cyCQ4xaC5KcVfXz4BvVWtnHc3hcgnfnE1PBx', 'Ca3tfkfMZHP8r8Mt2seZwHkwHo2Yr5SUchykksDvzfaN'] },
    });
  });

  it("opens the holder's USDC account when there is none, and allows for its rent", async () => {
    const { b, net } = builder(B.transferOpening.calls);
    const to = B.transferOpening.payment.owner;
    const report = await b.rehearse(B.transferOpening.payment);
    expect(report).toMatchObject({
      opensAccount: true,
      unitsUsed: 13_923,
      unitLimit: 80_000,
      // 5,000 + 800 of priority fee + 1,488,440 of rent for the new account.
      feeCeilingLamports: 1_494_240n,
      solOutLamports: 1_494_240n,
      usdcOutMicro: 2_500_000n,
      accounts: 9,
      bytes: 439,
    });
    const instructions = TransactionMessage.decompile(simulated(net.asked).tx.message).instructions;
    expect(instructions.map(shape)).toEqual([...budgetInstructions(80_000, 10_000), ...transferInstructions(PAYER, new PublicKey(to), USDC, 2_500_000n, true)].map(shape));
    expect(instructions[2]?.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true);
  });

  it('opens it too when somebody has only sent SOL to its address: a wallet cannot be made impossible to pay', async () => {
    // The same recorded build, with the holder's USDC address read as a plain account holding a little SOL.
    // The replay answers only identical requests, so this passes only if the very same transaction is built.
    const squatted = editWallet((w) => (w[2] = { ...w[0]!, lamports: 1_000_000, owner: SystemProgram.programId.toBase58(), data: ['', 'base64'] }));
    const { b, net } = builder(B.transferOpening.calls, { edit: squatted });
    const to = B.transferOpening.payment.owner;
    expect(await b.rehearse(B.transferOpening.payment)).toMatchObject({ opensAccount: true, unitLimit: 80_000, usdcOutMicro: 2_500_000n });
    const instructions = TransactionMessage.decompile(simulated(net.asked).tx.message).instructions;
    expect(instructions.map(shape)).toEqual([...budgetInstructions(80_000, 10_000), ...transferInstructions(PAYER, new PublicKey(to), USDC, 2_500_000n, true)].map(shape));
  });

  it('with a key it hands back the signed bytes, their signature and the height they are good until', async () => {
    const { b, net } = builder(B.transfer.calls, { sign: stamp, loose: ['simulateTransaction'] });
    const signed = await b.build(B.transfer.payment);
    expect(signed.sig).toBe(bs58.encode(DUMMY_SIGNATURE));
    expect(signed.lastValidHeight).toBe(456453724);
    const { tx, config } = simulated(net.asked);
    // What is handed back is what was simulated: the same bytes, signature included, checked by the node this time.
    expect(signed.raw).toBe(Buffer.from(tx.serialize()).toString('base64'));
    expect(config).toMatchObject({ sigVerify: true, replaceRecentBlockhash: false, commitment: 'confirmed' });
    // And the message under the signature is the recorded one.
    const recorded = VersionedTransaction.deserialize(Buffer.from(String((B.transfer.calls.find((c) => c.method === 'simulateTransaction')?.params as unknown[])[0]), 'base64'));
    expect(Buffer.from(tx.message.serialize()).equals(Buffer.from(recorded.message.serialize()))).toBe(true);
    // A builder with a key does not rehearse, and one without cannot build.
    await expect(b.rehearse(B.transfer.payment)).rejects.toThrow(/rehearse is for a builder without a key/);
    expect(await refusal(builder(B.transfer.calls).b.build(B.transfer.payment))).toBe('this builder has no key: it can only rehearse');
    // A signer that leaves the signature empty has not signed.
    const unsigned = builder(B.transfer.calls, { sign: () => undefined, loose: ['simulateTransaction'] });
    expect(await refusal(unsigned.b.build(B.transfer.payment))).toBe('the transaction was not signed');
  });

  it('proves it the older way too, when a node does not report balances before and after', async () => {
    const old = editSim((v) => {
      delete v.preBalances;
      delete v.postBalances;
      delete v.preTokenBalances;
      delete v.postTokenBalances;
    });
    const plain = await builder(B.transfer.calls, { edit: old }).b.rehearse(B.transfer.payment);
    expect(plain).toMatchObject({ usdcOutMicro: 1_000_000n, solOutLamports: 5_200n, opensAccount: false });
    const opening = await builder(B.transferOpening.calls, { edit: old }).b.rehearse(B.transferOpening.payment);
    expect(opening).toMatchObject({ usdcOutMicro: 2_500_000n, solOutLamports: 1_494_240n, opensAccount: true });
    // Without the accounts either, nothing shows what the transaction did.
    const blind = builder(B.transfer.calls, { edit: both(old, editSim((v) => (v.accounts = []))) });
    expect(await refusal(blind.b.rehearse(B.transfer.payment))).toBe('the simulation did not show the payout wallet afterwards');
  });
});

describe('rescue: the deposit', () => {
  const payment = B.deposit.payment as Payment & { kind: 'margin' };

  it('builds, quotes, simulates and proves a deposit into the holder\'s account, byte for byte as recorded', async () => {
    const { b, net } = builder(B.deposit.calls);
    expect(payment).toEqual({ kind: 'margin', owner: HOLDER, accountId: orderlyAccountId(HOLDER, 'woofi_pro'), amountMicro: 1_000_000 });
    const report = await b.rehearse(payment);
    expect(report).toEqual({
      kind: 'margin',
      unitsUsed: 346_345,
      unitLimit: 500_000,
      priorityFee: 10_000,
      // LayerZero quoted 0.01684 SOL; a fifth more is allowed for. Plus 5,000 and 5,000 of priority fee.
      feeCeilingLamports: 5_000n + 5_000n + (16_838_570n * 12n) / 10n,
      usdcOutMicro: 1_000_000n,
      // What it really took: the quote and the two fees, to the lamport.
      solOutLamports: 16_838_570n + 10_000n,
      quotedFeeLamports: 16_838_570n,
      opensAccount: false,
      accounts: 37,
      bytes: 902,
      slot: 478444636,
    });
    // The quote first (a simulation of the vault's own quote instruction), then the deposit itself.
    expect(net.count('simulateTransaction')).toBe(2);
    expect(simulated(net.asked, 0).config).toEqual({ encoding: 'base64', commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: true });

    const { tx } = simulated(net.asked);
    const table = lookupTable(B.deposit.calls);
    // One transaction of version 0, with Orderly's lookup table: without it the 47 accounts would not fit.
    expect(tx.version).toBe(0);
    expect(tx.message.addressTableLookups.map((l) => l.accountKey.toBase58())).toEqual([SOLANA.mainnet.lookupTable]);
    expect(tx.serialize().length).toBeLessThanOrEqual(1232);
    const instructions = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: [table] }).instructions;
    const route = await routeFrom(B.deposit.calls, 'mainnet');
    const deposit = depositInstruction('mainnet', PAYER, { accountId: payment.accountId, brokerId: 'woofi_pro', user: new PublicKey(HOLDER), amountMicro: 1_000_000n }, (16_838_570n * 12n) / 10n, route);
    expect(instructions.map(shape)).toEqual([...budgetInstructions(500_000, 10_000), deposit].map(shape));
    expect(deposit.keys).toHaveLength(47);
    // Only the payout wallet signs.
    expect(tx.message.header.numRequiredSignatures).toBe(1);
    expect(tx.message.staticAccountKeys[0]?.toBase58()).toBe(B.payer);
  });

  it("the vault's own event in the simulation names the holder's account, the holder and the amount", () => {
    const sim = (B.deposit.calls.filter((c) => c.method === 'simulateTransaction')[1]?.result as { value: SimValue }).value;
    const events = sim.logs.filter((l) => l.startsWith('Program data: ')).map((l) => decodeVaultDeposited(Buffer.from(l.slice(14), 'base64'))).filter((e) => e !== null);
    expect(events).toEqual([{ accountId: payment.accountId, brokerHash: brokerHash('woofi_pro').toString('hex'), user: HOLDER, amountMicro: 1_000_000n, nonce: 78_234n }]);
  });

  it('keeps the route and the quote for a moment, so a second rescue does not wait for them', async () => {
    const { b, net, clock } = builder(B.deposit.calls);
    await b.rehearse(payment);
    const first = net.asked.length;
    expect(net.count('getAccountInfo')).toBe(1);
    await b.rehearse(payment);
    // The second build: a blockhash, the wallet, and the simulation. No route, no quote, no fee question.
    expect(net.asked.slice(first).map((a) => a.method).sort()).toEqual(['getLatestBlockhash', 'getMultipleAccounts', 'simulateTransaction']);
    // Ten seconds on, the quote and the priority fee are asked again; the route still stands.
    clock.advance(10_000);
    const second = net.asked.length;
    await b.rehearse(payment);
    expect(net.asked.slice(second).map((a) => a.method).sort()).toEqual(['getLatestBlockhash', 'getMultipleAccounts', 'getRecentPrioritizationFees', 'simulateTransaction', 'simulateTransaction']);
    expect(net.count('getAccountInfo')).toBe(1);
    // Past half an hour the route is read again before anything is built.
    clock.advance(31 * 60_000);
    await b.rehearse(payment);
    expect(net.count('getAccountInfo')).toBe(2);
  });

  it('reads the route ahead of time when asked to', async () => {
    const { b, net } = builder(B.deposit.calls);
    await b.warm();
    expect(net.asked.map((a) => a.method).sort()).toEqual(['getAccountInfo', 'getMultipleAccounts', 'getMultipleAccounts', 'getMultipleAccounts']);
    await b.warm();
    expect(net.asked).toHaveLength(4);
  });

  it('a deposit whose simulation fails is refused, and the route is read afresh for the next', async () => {
    let fail = true;
    const { b, net } = builder(B.deposit.calls, {
      edit: editSim((v, n) => {
        if (fail && n === 1) {
          v.err = { InstructionError: [2, { Custom: 6004 }] };
          v.logs = [...v.logs.slice(0, 3), 'Program log: AnchorError occurred. Error Code: InvalidAccountId. Error Number: 6004. Error Message: InvalidAccountId.'];
        }
      }),
    });
    expect(await refusal(b.rehearse(payment))).toMatch(/^the simulation failed: \{"InstructionError":\[2,\{"Custom":6004\}\]\} \(.*InvalidAccountId/);
    fail = false;
    expect(net.count('getAccountInfo')).toBe(1);
    await b.rehearse(payment);
    expect(net.count('getAccountInfo')).toBe(2);
  });

  it('with a node that reports no balances, a wallet that moved meanwhile makes it refuse rather than guess', async () => {
    const old = editSim((v) => {
      delete v.preBalances;
      delete v.postBalances;
      delete v.preTokenBalances;
      delete v.postTokenBalances;
    });
    // In the recording the payer (a busy exchange wallet) paid 34,310 USDC to somebody else in the 31 slots between
    // the read and the simulation. Read-then-simulate sees 35,310 leave; the node's own before-and-after sees 1.
    expect(await refusal(builder(B.deposit.calls, { edit: old }).b.rehearse(payment))).toBe('the simulation moved 35310000 micro USDC out of the payout wallet, not the 1000000 asked for');
    // With the wallet read as the simulation found it, the older way proves the same deposit.
    const sim = (B.deposit.calls.filter((c) => c.method === 'simulateTransaction')[1]?.result as { value: SimValue }).value;
    const steady = both(
      old,
      editWallet((w) => {
        const data = Buffer.from(w[1]!.data[0], 'base64');
        data.writeBigUInt64LE(BigInt(sim.preTokenBalances![0]!.uiTokenAmount.amount), 64);
        w[1]!.data[0] = data.toString('base64');
        w[0]!.lamports = sim.preBalances![0]!;
      }),
    );
    expect(await builder(B.deposit.calls, { edit: steady }).b.rehearse(payment)).toMatchObject({ usdcOutMicro: 1_000_000n, solOutLamports: 16_848_570n });
  });
});

describe('every refusal: nothing is handed back, so nothing can be sent', () => {
  const refund = B.transfer.payment;
  const rescue = B.deposit.payment as Payment & { kind: 'margin' };
  const refundWith = (edit: NonNullable<ReplayOptions['edit']>, opts: BuilderOpts = {}) => builder(B.transfer.calls, { ...opts, edit });
  const rescueWith = (edit: NonNullable<ReplayOptions['edit']>, opts: BuilderOpts = {}) => builder(B.deposit.calls, { ...opts, edit });
  const token = (v: SimValue, list: 'preTokenBalances' | 'postTokenBalances', owner: string): SimToken => v[list]!.find((t) => t.owner === owner)!;

  it('before anything is asked of the network: a bad amount, a bad destination', async () => {
    const { b, net } = builder([]);
    for (const amountMicro of [0, -1, 1.5, Number.NaN, 2 ** 60]) expect(await refusal(b.rehearse({ ...refund, amountMicro })), String(amountMicro)).toBe('bad amount');
    expect(await refusal(b.rehearse({ ...refund, owner: '0x000000000000000000000000000000000000dEaD' }))).toMatch(/^destination is not a Solana address/);
    expect(await refusal(b.rehearse({ ...refund, owner: B.payer }))).toBe('destination is the payout wallet');
    expect(await refusal(b.rehearse({ ...rescue, owner: B.payer, accountId: orderlyAccountId(B.payer, 'woofi_pro') }))).toBe('destination is the payout wallet');
    expect(net.asked).toEqual([]);
  });

  it('a refund to an address that only a program controls', async () => {
    // Orderly's vault authority: an address off the curve. No key signs for it; USDC sent there could be stuck for ever.
    const { b, net } = builder([]);
    expect(PublicKey.isOnCurve(new PublicKey(SOLANA.mainnet.vaultAuthority).toBytes())).toBe(false);
    expect(await refusal(b.rehearse({ kind: 'transfer', owner: SOLANA.mainnet.vaultAuthority, amountMicro: 1_000_000 }))).toBe(
      `${SOLANA.mainnet.vaultAuthority} is not an ordinary wallet (the address belongs to a program), so a refund cannot be sent to it: the holder must name a wallet`,
    );
    expect(net.asked).toEqual([]);
  });

  it("a rescue into an account that is not the destination's own under our broker", async () => {
    const { b, net } = builder([]);
    // The right wallet, its account under another broker.
    expect(await refusal(b.rehearse({ ...rescue, accountId: orderlyAccountId(HOLDER, 'raydium') }))).toBe("the venue account is not the destination's own");
    // The right account id, named for another wallet.
    expect(await refusal(b.rehearse({ ...rescue, owner: addr(7) }))).toBe("the venue account is not the destination's own");
    // The same payment through a builder with another broker id is refused just the same.
    expect(await refusal(builder([], { broker: 'raydium' }).b.rehearse(rescue))).toBe("the venue account is not the destination's own");
    expect(net.asked).toEqual([]);
  });

  it('a payout wallet that cannot pay: no SOL, no USDC account, too little USDC, too little SOL left over', async () => {
    const never = (name: string, b: ReturnType<typeof builder>): void => expect(b.net.count('simulateTransaction'), name).toBe(0);
    const noSol = refundWith(editWallet((w) => (w[0] = null)));
    expect(await refusal(noSol.b.rehearse(refund))).toBe('the payout wallet has no SOL');
    never('no SOL', noSol);
    const noUsdc = refundWith(editWallet((w) => (w[1] = null)));
    expect(await refusal(noUsdc.b.rehearse(refund))).toBe('the payout wallet has no USDC account');
    never('no USDC account', noUsdc);
    // An account at the right address that the Token program does not own is not a USDC account.
    expect(await refusal(refundWith(editWallet((w) => (w[1]!.owner = SystemProgram.programId.toBase58()))).b.rehearse(refund))).toBe('the payout wallet has no USDC account');
    const poor = refundWith(
      editWallet((w) => {
        const data = Buffer.from(w[1]!.data[0], 'base64');
        data.writeBigUInt64LE(999_999n, 64);
        w[1]!.data[0] = data.toString('base64');
      }),
    );
    expect(await refusal(poor.b.rehearse(refund))).toBe('the payout wallet holds less USDC than this payment');
    never('too little USDC', poor);

    // The wallet holds 30,432.42 SOL. A reserve one lamport above what the payment would leave is a refusal.
    const holds = 30_432_421_049_373n;
    const tight = builder(B.transfer.calls, { reserve: holds - 5_200n + 1n });
    expect(await refusal(tight.b.rehearse(refund))).toBe('the payout wallet would be left with less SOL than its reserve (it holds 30432.421049373 SOL; this payment may cost 0.0000052)');
    never('reserve', tight);
    // Exactly the reserve left over is allowed.
    await expect(builder(B.transfer.calls, { reserve: holds - 5_200n }).b.rehearse(refund)).resolves.toMatchObject({ solOutLamports: 5_200n });
    // A deposit counts LayerZero's fee towards what it may cost.
    const tightRescue = builder(B.deposit.calls, { reserve: holds - 20_216_284n + 1n });
    expect(await refusal(tightRescue.b.rehearse(rescue))).toMatch(/^the payout wallet would be left with less SOL than its reserve .*this payment may cost 0\.020216284\)$/);
    expect(tightRescue.net.count('simulateTransaction')).toBe(1);
  });

  it('a simulation that fails, or cannot be run', async () => {
    const failing = refundWith(
      editSim((v) => {
        v.err = { InstructionError: [2, { Custom: 1 }] };
        v.logs = ['Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [1]', 'Program log: Error: insufficient funds', 'Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1'];
      }),
    );
    expect(await refusal(failing.b.rehearse(refund))).toBe(
      'the simulation failed: {"InstructionError":[2,{"Custom":1}]} (Program log: Error: insufficient funds | Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1)',
    );
    const refusedByNode = builder(B.transfer.calls, { edit: (c) => (c.method === 'simulateTransaction' ? { ...c, result: undefined, error: { code: -32602, message: 'Transaction signature verification failure' } } : c) });
    expect(await refusal(refusedByNode.b.rehearse(refund))).toBe('the simulation could not be run: simulateTransaction: Transaction signature verification failure');
    const unreachable = builder(B.transfer.calls, {
      edit: (c) => {
        if (c.method === 'simulateTransaction') throw new Error('socket hang up');
        return c;
      },
    });
    expect(await refusal(unreachable.b.rehearse(refund))).toMatch(/^the simulation could not be run: /);
    const empty = builder(B.transfer.calls, { edit: (c) => (c.method === 'simulateTransaction' ? { ...c, result: { context: { slot: 1 } } } : c) });
    expect(await refusal(empty.b.rehearse(refund))).toBe('the simulation could not be run: simulateTransaction: no result');
  });

  it('a simulation that moves any other amount of USDC than the one asked for', async () => {
    const off = (by: bigint) =>
      refundWith(
        editSim((v) => {
          const mine = token(v, 'postTokenBalances', B.payer);
          mine.uiTokenAmount.amount = (BigInt(mine.uiTokenAmount.amount) + by).toString();
        }),
      ).b.rehearse(refund);
    expect(await refusal(off(-1n))).toBe('the simulation moved 1000001 micro USDC out of the payout wallet, not the 1000000 asked for');
    expect(await refusal(off(1n))).toBe('the simulation moved 999999 micro USDC out of the payout wallet, not the 1000000 asked for');
    expect(await refusal(off(1_000_000n))).toBe('the simulation moved 0 micro USDC out of the payout wallet, not the 1000000 asked for');
    // The same for a deposit.
    const rescueOff = rescueWith(
      editSim((v, n) => {
        if (n === 1) token(v, 'postTokenBalances', B.payer).uiTokenAmount.amount = '0';
      }),
    );
    expect(await refusal(rescueOff.b.rehearse(rescue))).toMatch(/^the simulation moved 770490475477 micro USDC out of the payout wallet, not the 1000000 asked for$/);
    // A USDC account that is no longer the payout wallet's afterwards.
    const stolen = refundWith(editSim((v) => (token(v, 'postTokenBalances', B.payer).owner = HOLDER)));
    expect(await refusal(stolen.b.rehearse(refund))).toBe("the simulation did not show the payout wallet's USDC account");
  });

  it('a simulation that takes more SOL than the fees worked out beforehand, or leaves less than the reserve', async () => {
    const lamport = refundWith(editSim((v) => (v.postBalances![0]! -= 1)));
    expect(await refusal(lamport.b.rehearse(refund))).toBe('the simulation took 5201 lamports from the payout wallet, more than the 5200 allowed for');
    // A deposit that charges more than the quote plus its margin: LayerZero's price jumped, or the transaction is not what it seems.
    const pricey = rescueWith(
      editSim((v, n) => {
        if (n === 1) v.postBalances![0] = v.preBalances![0]! - 20_216_285;
      }),
    );
    expect(await refusal(pricey.b.rehearse(rescue))).toBe('the simulation took 20216285 lamports from the payout wallet, more than the 20216284 allowed for');
    // Exactly the ceiling is still inside it.
    const atCeiling = rescueWith(
      editSim((v, n) => {
        if (n === 1) v.postBalances![0] = v.preBalances![0]! - 20_216_284;
      }),
    );
    await expect(atCeiling.b.rehearse(rescue)).resolves.toMatchObject({ solOutLamports: 20_216_284n });
    // SOL that goes UP is not what a payment does either.
    const gains = refundWith(editSim((v) => (v.postBalances![0] = v.preBalances![0]! + 1)));
    expect(await refusal(gains.b.rehearse(refund))).toMatch(/^the simulation took -1 lamports/);
    // The wallet was emptied between the read and the simulation: the fee is right, what is left is not enough.
    const drained = refundWith(
      editSim((v) => {
        v.preBalances![0] = 100_005_000;
        v.postBalances![0] = 99_999_800;
      }),
    );
    expect(await refusal(drained.b.rehearse(refund))).toBe('the payout wallet would be left with less SOL than its reserve');
  });

  it('a transaction that changes any other token account of the payout wallet', async () => {
    const other = (pre: string | null, post: string | null) =>
      refundWith(
        editSim((v) => {
          const row = (amount: string): SimToken => ({ accountIndex: 4, mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', owner: B.payer, uiTokenAmount: { amount } });
          if (pre !== null) v.preTokenBalances!.push(row(pre));
          if (post !== null) v.postTokenBalances!.push(row(post));
        }),
      ).b.rehearse(refund);
    const no = 'the transaction changes another token account of the payout wallet';
    expect(await refusal(other('500', '499'))).toBe(no);
    expect(await refusal(other('500', '501'))).toBe(no);
    // One that appears, and one that disappears.
    expect(await refusal(other(null, '1'))).toBe(no);
    expect(await refusal(other('500', null))).toBe(no);
    // Another account of the wallet that is only looked at stays as it was: that is no change.
    await expect(other('500', '500')).resolves.toMatchObject({ usdcOutMicro: 1_000_000n });
    // One that is handed to somebody else.
    const given = refundWith(
      editSim((v) => {
        v.preTokenBalances!.push({ accountIndex: 4, mint: SOLANA.mainnet.usdcMint, owner: B.payer, uiTokenAmount: { amount: '500' } });
        v.postTokenBalances!.push({ accountIndex: 4, mint: SOLANA.mainnet.usdcMint, owner: HOLDER, uiTokenAmount: { amount: '500' } });
      }),
    );
    expect(await refusal(given.b.rehearse(refund))).toBe(no);
  });

  it('money that does not arrive, whole, in the one account it was meant for', async () => {
    const short = refundWith(editSim((v) => (token(v, 'postTokenBalances', HOLDER).uiTokenAmount.amount = '999999')));
    expect(await refusal(short.b.rehearse(refund))).toBe("the simulation did not put the amount into the holder's own USDC account");
    const elsewhere = refundWith(editSim((v) => (token(v, 'postTokenBalances', HOLDER).owner = addr(9))));
    expect(await refusal(elsewhere.b.rehearse(refund))).toBe("the simulation did not put the amount into the holder's own USDC account");
    const notUsdc = refundWith(editSim((v) => (token(v, 'postTokenBalances', HOLDER).mint = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB')));
    expect(await refusal(notUsdc.b.rehearse(refund))).toBe("the simulation did not put the amount into the holder's own USDC account");
    // A deposit must land in the vault's own USDC account.
    const vault = SOLANA.mainnet.vaultAuthority;
    const notVault = rescueWith(
      editSim((v, n) => {
        if (n === 1) token(v, 'postTokenBalances', vault).owner = addr(9);
      }),
    );
    expect(await refusal(notVault.b.rehearse(rescue))).toBe("the simulation did not put the amount into the venue's vault");
    const vaultShort = rescueWith(
      editSim((v, n) => {
        if (n === 1) token(v, 'postTokenBalances', vault).uiTokenAmount.amount = token(v, 'preTokenBalances', vault).uiTokenAmount.amount;
      }),
    );
    expect(await refusal(vaultShort.b.rehearse(rescue))).toBe("the simulation did not put the amount into the venue's vault");
  });

  it("a deposit the vault does not say it credited to exactly this account, this wallet, this amount", async () => {
    const no = 'the simulated deposit did not credit exactly this account with exactly this amount';
    const isEvent = (l: string): boolean => l.startsWith('Program data: ') && Buffer.from(l.slice(14), 'base64').length === 168;
    const withEvent = (change: (event: Buffer) => Buffer | Buffer[]) =>
      rescueWith(
        editSim((v, n) => {
          if (n !== 1) return;
          v.logs = v.logs.flatMap((l) => (isEvent(l) ? [change(Buffer.from(l.slice(14), 'base64'))].flat().map((b) => `Program data: ${b.toString('base64')}`) : [l]));
        }),
      ).b.rehearse(rescue);
    // No event at all, and two of them.
    expect(await refusal(withEvent(() => []))).toBe(no);
    expect(await refusal(withEvent((e) => [e, e]))).toBe(no);
    // Another account, another wallet, another amount.
    expect(await refusal(withEvent((e) => (e.writeUInt8(e[8]! ^ 1, 8), e)))).toBe(no);
    expect(await refusal(withEvent((e) => (e.writeUInt8(e[72]! ^ 1, 72), e)))).toBe(no);
    expect(await refusal(withEvent((e) => (e.writeBigUInt64LE(999_999n, 152), e)))).toBe(no);
    // The same event written by another program in the same transaction does not count.
    const forged = rescueWith(
      editSim((v, n) => {
        if (n === 1) v.logs = v.logs.map((l) => l.split(SOLANA.mainnet.vaultProgram).join('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'));
      }),
    );
    expect(await refusal(forged.b.rehearse(rescue))).toBe(no);
    // Untouched it goes through: each case above was refused for its own reason.
    await expect(withEvent((e) => e)).resolves.toMatchObject({ kind: 'margin' });
  });

  it("a fee LayerZero will not quote, and accounts of LayerZero's that cannot be read", async () => {
    const quoteFails = rescueWith(
      editSim((v, n) => {
        if (n === 0) {
          v.err = { InstructionError: [1, { Custom: 6001 }] };
          v.returnData = null;
        }
      }),
    );
    expect(await refusal(quoteFails.b.rehearse(rescue))).toMatch(/^LayerZero's fee quote failed: \{"InstructionError":\[1,\{"Custom":6001\}\]\}/);
    expect(quoteFails.net.count('simulateTransaction')).toBe(1);
    const noFigure = rescueWith(
      editSim((v, n) => {
        if (n === 0) {
          v.returnData = null;
          v.logs = v.logs.filter((l) => !l.startsWith('Program return: '));
        }
      }),
    );
    expect(await refusal(noFigure.b.rehearse(rescue))).toBe("LayerZero's fee quote could not be read");
    const zero = rescueWith(
      editSim((v, n) => {
        if (n === 0) v.returnData = { programId: SOLANA.mainnet.vaultProgram, data: [Buffer.alloc(16).toString('base64'), 'base64'] };
      }),
    );
    expect(await refusal(zero.b.rehearse(rescue))).toBe("LayerZero's fee quote could not be read");
    // A figure returned by some other program is not the vault's quote.
    const forged = rescueWith(
      editSim((v, n) => {
        if (n === 0) {
          v.returnData = { programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', data: v.returnData!.data };
          v.logs = v.logs.filter((l) => !l.startsWith('Program return: '));
        }
      }),
    );
    expect(await refusal(forged.b.rehearse(rescue))).toBe("LayerZero's fee quote could not be read");
    const quoteDown = builder(B.deposit.calls, {
      edit: (c) => {
        if (c.method === 'simulateTransaction') throw new Error('socket hang up');
        return c;
      },
    });
    expect(await refusal(quoteDown.b.rehearse(rescue))).toMatch(/^LayerZero's fee could not be quoted: /);

    // The route itself: not a refusal of the builder's, but nothing is built either, and the signer turns it into one.
    const noRoute = builder(B.deposit.calls, {
      edit: (c) => {
        if (c.method === 'getAccountInfo') (c.result as { value: unknown }).value = null;
        return c;
      },
    });
    await expect(noRoute.b.rehearse(rescue)).rejects.toThrow(/Orderly's lookup table was not found/);
    expect(noRoute.net.count('simulateTransaction')).toBe(0);
  });
});

describe('the priority fee', () => {
  const fees = (values: number[] | 'down'): NonNullable<ReplayOptions['edit']> => (c) => {
    if (c.method !== 'getRecentPrioritizationFees') return c;
    if (values === 'down') throw new Error('socket hang up');
    return { ...c, result: values.map((prioritizationFee, i) => ({ slot: 478_444_000 + i, prioritizationFee })) };
  };
  /** The price per compute unit a transaction was built with, read out of its own bytes. */
  const priceIn = (asked: Asked[]): number => {
    const data = simulated(asked).tx.message.compiledInstructions.map((ix) => Buffer.from(ix.data)).find((d) => d[0] === 3);
    return Number(data?.readBigUInt64LE(1));
  };
  const refundFee = async (values: number[] | 'down', cap = 1_000_000): Promise<number> => {
    const { b, net } = builder(B.transfer.calls, { edit: fees(values), cap, loose: ['simulateTransaction'] });
    // The recorded simulation charged for 10,000 a unit, so a refund built at another price is refused by the
    // figures afterwards. What is looked at here is the price it was built with.
    await refusal(b.rehearse(B.transfer.payment));
    return priceIn(net.asked);
  };

  it('follows what others lately paid, between a floor and the cap from the settings', async () => {
    // Recorded: nobody paid anything in the last 150 slots, so the floor.
    expect(await refundFee(Array(150).fill(0) as number[])).toBe(10_000);
    // The upper quarter of what was paid.
    expect(await refundFee([1, 2, 3, 400_000, 500_000, 600_000, 700_000, 800_000])).toBe(700_000);
    // Never over the cap, however hot the market, and a cap under the floor is the cap.
    expect(await refundFee(Array(10).fill(50_000_000) as number[])).toBe(1_000_000);
    expect(await refundFee(Array(10).fill(50_000_000) as number[], 2_500)).toBe(2_500);
    expect(await refundFee([], 0)).toBe(0);
  });

  it('when the question cannot be answered a refund pays the floor and a rescue the cap', async () => {
    const { log, lines } = recordingLogger();
    expect(await refundFee('down')).toBe(10_000);
    const rescue = builder(B.deposit.calls, { edit: fees('down'), cap: 250_000, loose: ['simulateTransaction'], log });
    await refusal(rescue.b.rehearse(B.deposit.payment));
    expect(lines.filter((l) => l.level === 'warn')).toEqual([{ level: 'warn', msg: 'recent priority fees could not be read', data: { using: 250_000, error: expect.stringContaining('socket hang up') as unknown } }]);
    expect(priceIn(rescue.net.asked)).toBe(250_000);
  });
});

describe('the payout key', () => {
  const PAYOUT = addr(0xa11ce);
  const live = loadConfig({ KEEPER_MODE: 'live', BROKER_ID: 'woofi_pro', SOLANA_RPC_URL: 'https://rpc.invalid', SOLANA_RPC_URL_2: 'https://rpc2.invalid', TOKEN_ADDRESS: addr(1), PAYOUT_ADDRESS: PAYOUT, PAYOUT_PRIVATE_KEY: 'placeholder-not-a-key' });
  const wiring = {
    accountIdOf: (owner: string) => orderlyAccountId(owner, 'woofi_pro'),
    builder: () => {
      throw new Error('a builder must never be made for a key that was refused');
    },
  };
  const tryKey = (text: string): { error: string; left: string | undefined } => {
    const env: NodeJS.ProcessEnv = { PAYOUT_PRIVATE_KEY: text };
    let error = 'ACCEPTED';
    try {
      LiveSigner.fromEnv(live, silentLogger, env, wiring);
    } catch (e) {
      error = String(e);
    }
    return { error, left: env['PAYOUT_PRIVATE_KEY'] };
  };

  it('is read in either form wallets export, and refused in any other', () => {
    // Neither of the two stand-ins below is a key: sixty-four bytes of 7 are not a key pair, and no key was made
    // for this test. Each form is read as far as the check that it IS one, which tells the forms are understood.
    const bytes = new Uint8Array(64).fill(7);
    const asBase58 = bs58.encode(bytes);
    const asJson = JSON.stringify([...bytes]);
    expect(tryKey(asBase58).error).toBe('Error: PAYOUT_PRIVATE_KEY is not a valid Solana secret key');
    expect(tryKey(asJson).error).toBe('Error: PAYOUT_PRIVATE_KEY is not a valid Solana secret key');
    expect(tryKey(`  ${asJson}\n`).error).toBe('Error: PAYOUT_PRIVATE_KEY is not a valid Solana secret key');

    const wrongForm = 'Error: PAYOUT_PRIVATE_KEY must be a base58 Solana secret key (64 bytes), or the same key as a JSON array of 64 numbers';
    const others = ['', 'placeholder-not-a-key', bs58.encode(bytes.subarray(0, 32)), JSON.stringify([...bytes.subarray(0, 63)]), JSON.stringify([...bytes, 7]), JSON.stringify([...bytes.subarray(0, 63), 256]), JSON.stringify([...bytes.subarray(0, 63), 1.5]), '[1,2,', '{"key":1}', `0x${'07'.repeat(64)}`];
    for (const text of others) expect(tryKey(text).error, text.slice(0, 20)).toBe(wrongForm);
  });

  it('is taken out of the environment whatever happens, and never repeated in an error', () => {
    const texts = [bs58.encode(new Uint8Array(64).fill(7)), JSON.stringify([...new Uint8Array(64).fill(7)]), 'placeholder-not-a-key'];
    for (const text of texts) {
      const { error, left } = tryKey(text);
      expect(left).toBeUndefined();
      expect(error).not.toContain(text);
      expect(error).not.toContain(text.slice(0, 12));
    }
  });
});
