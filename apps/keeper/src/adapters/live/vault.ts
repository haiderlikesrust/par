import { createHash } from 'node:crypto';
import { keccak_256 } from '@noble/hashes/sha3';
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta, type Connection } from '@solana/web3.js';
import { SOLANA, ataOf, programDataOf, type SolanaNetwork } from './solana';

/**
 * Orderly's vault program on Solana, as much of it as the keeper touches:
 * the `deposit` instruction a rescue is made of, the fee quote before it, the
 * events the program writes, and the LayerZero accounts a deposit has to
 * name. The layouts come from the program's public source
 * (github.com/OrderlyNetwork/solana-vault) and LayerZero's
 * (github.com/LayerZero-Labs/LayerZero-v2, `packages/layerzero-v2/solana`),
 * and each was checked against real transactions. docs/INTEGRATION.md has the
 * record.
 */

/** LayerZero's programs on Solana. The same addresses on mainnet and devnet. */
export const LZ_ENDPOINT = new PublicKey('76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6');
/** The send library (ULN302). */
export const LZ_ULN = new PublicKey('7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH');

const seed = (s: string): Buffer => Buffer.from(s, 'utf8');
const pda = (seeds: (Buffer | Uint8Array)[], program: PublicKey): PublicKey => PublicKey.findProgramAddressSync(seeds, program)[0];
const keccak = (bytes: Uint8Array): Buffer => Buffer.from(keccak_256(bytes));
const sha8 = (text: string): Buffer => createHash('sha256').update(text).digest().subarray(0, 8);
/** Anchor names an instruction by the first 8 bytes of sha256("global:<name>"), an event by sha256("event:<Name>"). */
const ixDisc = (name: string): Buffer => sha8(`global:${name}`);
const eventDisc = (name: string): Buffer => sha8(`event:${name}`);

const u64le = (v: bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const ro = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const rw = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });

export const hex32 = (hex: string): Buffer => {
  const b = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  if (b.length !== 32) throw new Error('not 32 bytes of hex');
  return b;
};

/** One LayerZero worker (the executor, or a verifier) as a deposit names it: four accounts. */
export interface LzWorker {
  /** The program that owns the worker's config account. */
  program: PublicKey;
  config: PublicKey;
  /** The program that owns the worker's price feed. */
  feedProgram: PublicKey;
  feed: PublicKey;
}

/** The workers a message from the vault to Orderly's chain must pay, in the order the send library asks for them. */
export interface LzRoute {
  executor: LzWorker;
  /** Required verifiers first, then optional ones. */
  dvns: LzWorker[];
}

export interface VaultAddresses {
  program: PublicKey;
  usdcMint: PublicKey;
  authority: PublicKey;
  vaultUsdc: PublicKey;
  oapp: PublicKey;
  peer: PublicKey;
  options: PublicKey;
  token: PublicKey;
  sendLibConfig: PublicKey;
  defaultSendLibConfig: PublicKey;
  sendLibInfo: PublicKey;
  endpointSettings: PublicKey;
  nonce: PublicKey;
  endpointEvents: PublicKey;
  uln: PublicKey;
  sendConfig: PublicKey;
  defaultSendConfig: PublicKey;
  ulnEvents: PublicKey;
}

/** Every fixed address of a deposit, from the seeds. Pure: no network. */
export function vaultAddresses(network: SolanaNetwork): VaultAddresses {
  const net = SOLANA[network];
  const program = new PublicKey(net.vaultProgram);
  const usdcMint = new PublicKey(net.usdcMint);
  const eid = Buffer.alloc(4);
  eid.writeUInt32BE(net.orderlyEid);
  // The peer is an EVM address, left-padded to 32 bytes.
  const peer32 = Buffer.concat([Buffer.alloc(12), Buffer.from(net.peer.slice(2), 'hex')]);
  const oapp = pda([seed('OApp')], program);
  const authority = pda([seed('VaultAuthority')], program);
  const uln = pda([seed('MessageLib')], LZ_ULN);
  return {
    program,
    usdcMint,
    authority,
    vaultUsdc: ataOf(authority, usdcMint),
    oapp,
    peer: pda([seed('Peer'), oapp.toBuffer(), eid], program),
    options: pda([seed('EnforcedOptions'), oapp.toBuffer(), eid], program),
    token: pda([seed('Token'), keccak(seed('USDC'))], program),
    sendLibConfig: pda([seed('SendLibraryConfig'), oapp.toBuffer(), eid], LZ_ENDPOINT),
    defaultSendLibConfig: pda([seed('SendLibraryConfig'), eid], LZ_ENDPOINT),
    sendLibInfo: pda([seed('MessageLib'), uln.toBuffer()], LZ_ENDPOINT),
    endpointSettings: pda([seed('Endpoint')], LZ_ENDPOINT),
    nonce: pda([seed('Nonce'), oapp.toBuffer(), eid, peer32], LZ_ENDPOINT),
    endpointEvents: pda([seed('__event_authority')], LZ_ENDPOINT),
    uln,
    sendConfig: pda([seed('SendConfig'), eid, oapp.toBuffer()], LZ_ULN),
    defaultSendConfig: pda([seed('SendConfig'), eid], LZ_ULN),
    ulnEvents: pda([seed('__event_authority')], LZ_ULN),
  };
}

export const brokerHash = (brokerId: string): Buffer => keccak(seed(brokerId));
export const USDC_TOKEN_HASH = keccak(seed('USDC'));

export interface DepositParams {
  /** The account at the venue that is credited, 0x hex. */
  accountId: string;
  brokerId: string;
  /** The wallet that account belongs to. */
  user: PublicKey;
  amountMicro: bigint;
}

/** `DepositParams` as the program reads it: account_id, broker_hash, token_hash, user_address (32 bytes each), then the amount as u64 LE. */
function encodeParams(p: DepositParams): Buffer {
  return Buffer.concat([hex32(p.accountId), brokerHash(p.brokerId), USDC_TOKEN_HASH, p.user.toBuffer(), u64le(p.amountMicro)]);
}

const workerAccounts = (w: LzWorker, writable: boolean): AccountMeta[] => [ro(w.program), writable ? rw(w.config) : ro(w.config), ro(w.feedProgram), ro(w.feed)];

/**
 * `vault.deposit`: USDC from the payer's own account into the vault, credited
 * at the venue to `accountId`. The payer and the credited wallet need not be
 * the same: that is what makes a rescue possible.
 *
 * `nativeFee` is the most LayerZero may take for carrying the message, in
 * lamports; only the fee it quotes at that moment is charged.
 */
export function depositInstruction(network: SolanaNetwork, payer: PublicKey, p: DepositParams, nativeFee: bigint, route: LzRoute): TransactionInstruction {
  const a = vaultAddresses(network);
  const keys: AccountMeta[] = [
    { pubkey: payer, isSigner: true, isWritable: true },
    rw(ataOf(payer, a.usdcMint)),
    rw(a.authority),
    rw(a.vaultUsdc),
    ro(a.usdcMint),
    ro(a.peer),
    ro(a.options),
    ro(a.oapp),
    ro(pda([seed('Broker'), brokerHash(p.brokerId)], a.program)),
    ro(a.token),
    ro(TOKEN_PROGRAM_ID),
    ro(ASSOCIATED_TOKEN_PROGRAM_ID),
    ro(SystemProgram.programId),
    // From here on: what the vault passes through to LayerZero's endpoint, then to its send library.
    ro(LZ_ENDPOINT),
    ro(a.oapp),
    ro(LZ_ULN),
    ro(a.sendLibConfig),
    ro(a.defaultSendLibConfig),
    ro(a.sendLibInfo),
    ro(a.endpointSettings),
    rw(a.nonce),
    ro(a.endpointEvents),
    ro(LZ_ENDPOINT),
    ro(a.uln),
    ro(a.sendConfig),
    ro(a.defaultSendConfig),
    // The payer again, as the one who pays LayerZero's fee.
    { pubkey: payer, isSigner: true, isWritable: false },
    // Where a treasury account would go. There is none; the library's own id stands in.
    ro(LZ_ULN),
    ro(SystemProgram.programId),
    ro(a.ulnEvents),
    ro(LZ_ULN),
    // The workers that are paid: the executor, then every verifier the send configuration names.
    ...workerAccounts(route.executor, true),
    ...route.dvns.flatMap((w) => workerAccounts(w, true)),
  ];
  return new TransactionInstruction({ programId: a.program, keys, data: Buffer.concat([ixDisc('deposit'), encodeParams(p), u64le(nativeFee), u64le(0n)]) });
}

/** `vault.oapp_quote`: asks, without changing anything, what LayerZero would charge for that deposit. Simulated, never sent. */
export function quoteInstruction(network: SolanaNetwork, p: DepositParams, route: LzRoute): TransactionInstruction {
  const a = vaultAddresses(network);
  const keys: AccountMeta[] = [
    ro(a.oapp),
    ro(a.peer),
    ro(a.options),
    ro(a.authority),
    ro(LZ_ENDPOINT),
    ro(LZ_ULN),
    ro(a.sendLibConfig),
    ro(a.defaultSendLibConfig),
    ro(a.sendLibInfo),
    ro(a.endpointSettings),
    ro(a.nonce),
    ro(a.uln),
    ro(a.sendConfig),
    ro(a.defaultSendConfig),
    ...workerAccounts(route.executor, false),
    ...route.dvns.flatMap((w) => workerAccounts(w, false)),
  ];
  return new TransactionInstruction({ programId: a.program, keys, data: Buffer.concat([ixDisc('oapp_quote'), encodeParams(p)]) });
}

/* --------------------------------- events --------------------------------- */

const DEPOSITED = eventDisc('VaultDeposited');
const WITHDRAWN = eventDisc('VaultWithdrawn');

export interface VaultDeposited {
  accountId: string;
  brokerHash: string;
  user: string;
  amountMicro: bigint;
  /** The nonce the vault gave this deposit. Orderly's chain repeats it as `srcChainDepositNonce` when it credits the money. */
  nonce: bigint;
}

/**
 * `VaultDeposited`, 168 bytes:
 *   0 discriminator[8] (3b3e2bc8dc686443)   8 account_id[32]   40 broker_hash[32]   72 user_address[32]
 *   104 token_hash[32]   136 src_chain_id u128 LE   152 token_amount u64 LE   160 src_chain_deposit_nonce u64 LE
 */
export function decodeVaultDeposited(b: Buffer): VaultDeposited | null {
  if (b.length !== 168 || !b.subarray(0, 8).equals(DEPOSITED)) return null;
  return {
    accountId: `0x${b.subarray(8, 40).toString('hex')}`,
    brokerHash: b.subarray(40, 72).toString('hex'),
    user: new PublicKey(b.subarray(72, 104)).toBase58(),
    amountMicro: b.readBigUInt64LE(152),
    nonce: b.readBigUInt64LE(160),
  };
}

export interface VaultWithdrawn {
  accountId: string;
  receiver: string;
  brokerHash: string;
  tokenHash: string;
  /** What was asked for; `amount - fee` is what arrives. */
  amount: bigint;
  fee: bigint;
}

/**
 * `VaultWithdrawn`, 217 bytes:
 *   0 discriminator[8] (ee09dbacbc4d4868)   8 account_id[32]   40 sender_chain_type u8   41 sender[32]   73 receiver[32]
 *   105 broker_hash[32]   137 token_hash[32]   169 token_amount u64 LE   177 fee u128 LE   193 chain_id u128 LE
 *   209 withdraw_nonce u64 LE
 */
export function decodeVaultWithdrawn(b: Buffer): VaultWithdrawn | null {
  if (b.length !== 217 || !b.subarray(0, 8).equals(WITHDRAWN)) return null;
  return {
    accountId: `0x${b.subarray(8, 40).toString('hex')}`,
    receiver: new PublicKey(b.subarray(73, 105)).toBase58(),
    brokerHash: b.subarray(105, 137).toString('hex'),
    tokenHash: b.subarray(137, 169).toString('hex'),
    amount: b.readBigUInt64LE(169),
    // u128; the high half is zero for any real fee.
    fee: b.readBigUInt64LE(177) + (b.readBigUInt64LE(185) << 64n),
  };
}

/** The vault's events in a transaction's logs, taken only from lines the vault program itself wrote. */
export function vaultEvents(network: SolanaNetwork, logs: readonly string[]): { deposited: VaultDeposited[]; withdrawn: VaultWithdrawn[] } {
  const deposited: VaultDeposited[] = [];
  const withdrawn: VaultWithdrawn[] = [];
  for (const b of programDataOf(logs, SOLANA[network].vaultProgram)) {
    const d = decodeVaultDeposited(b);
    if (d) deposited.push(d);
    const w = decodeVaultWithdrawn(b);
    if (w) withdrawn.push(w);
  }
  return { deposited, withdrawn };
}

/* ------------------------- LayerZero's send configuration ------------------------- */

const SEND_CONFIG_DISC = Buffer.from('5bdd878983c7ae19', 'hex');
const EXECUTOR_CONFIG_DISC = Buffer.from('8611e2180aad9d4e', 'hex');
const DVN_CONFIG_DISC = Buffer.from('31512162eaa85d49', 'hex');
const ZERO_KEY = PublicKey.default;

/** A cursor over account bytes that throws past the end, so a layout that changed is noticed and never half read. */
class Reader {
  private o = 0;
  private readonly b: Buffer;
  constructor(b: Buffer) {
    this.b = b;
  }
  private need(n: number): void {
    if (this.o + n > this.b.length) throw new Error('account data is shorter than its layout');
  }
  skip(n: number): void {
    this.need(n);
    this.o += n;
  }
  u8(): number {
    this.need(1);
    return this.b.readUInt8(this.o++);
  }
  u32(): number {
    this.need(4);
    const v = this.b.readUInt32LE(this.o);
    this.o += 4;
    return v;
  }
  key(): PublicKey {
    this.need(32);
    const k = new PublicKey(this.b.subarray(this.o, this.o + 32));
    this.o += 32;
    return k;
  }
  /** A borsh Vec of fixed-size items: the count, then the items. */
  vec<T>(size: number, read: () => T): T[] {
    const n = this.u32();
    if (n > 256) throw new Error('a list in the account data is longer than any real one');
    this.need(n * size);
    return Array.from({ length: n }, read);
  }
  skipVec(size: number): void {
    const n = this.u32();
    if (n > 4096) throw new Error('a list in the account data is longer than any real one');
    this.skip(n * size);
  }
}

interface SendConfig {
  requiredCount: number;
  optionalCount: number;
  required: PublicKey[];
  optional: PublicKey[];
  executor: PublicKey;
}

/**
 * The send library's `SendConfig`:
 *   discriminator[8] · bump u8 · confirmations u64 · required_dvn_count u8 · optional_dvn_count u8 ·
 *   optional_dvn_threshold u8 · required_dvns Vec<Pubkey> · optional_dvns Vec<Pubkey> · max_message_size u32 · executor Pubkey
 */
export function parseSendConfig(data: Buffer): SendConfig {
  if (!data.subarray(0, 8).equals(SEND_CONFIG_DISC)) throw new Error('not a LayerZero send configuration');
  const r = new Reader(data);
  r.skip(8 + 1 + 8);
  const requiredCount = r.u8();
  const optionalCount = r.u8();
  r.skip(1);
  const required = r.vec(32, () => r.key());
  const optional = r.vec(32, () => r.key());
  r.skip(4);
  return { requiredCount, optionalCount, required, optional, executor: r.key() };
}

/**
 * The executor's config: discriminator[8] · bump u8 · owner Pubkey · acl { allow Vec<Pubkey>, deny Vec<Pubkey> } ·
 * admins Vec<Pubkey> · executors Vec<Pubkey> · msglibs Vec<Pubkey> · paused bool · default_multiplier_bps u16 · price_feed Pubkey
 */
export function executorPriceFeed(data: Buffer): PublicKey {
  if (!data.subarray(0, 8).equals(EXECUTOR_CONFIG_DISC)) throw new Error('not a LayerZero executor config');
  const r = new Reader(data);
  r.skip(8 + 1 + 32);
  for (let i = 0; i < 5; i++) r.skipVec(32);
  r.skip(1 + 2);
  return r.key();
}

/**
 * A verifier's config: discriminator[8] · vid u32 · bump u8 · multisig { signers Vec<[u8; 64]>, quorum u8 } ·
 * acl { allow Vec<Pubkey>, deny Vec<Pubkey> } · paused bool · msglibs Vec<Pubkey> · admins Vec<Pubkey> · price_feed Pubkey
 */
export function dvnPriceFeed(data: Buffer): PublicKey {
  if (!data.subarray(0, 8).equals(DVN_CONFIG_DISC)) throw new Error('not a LayerZero verifier config');
  const r = new Reader(data);
  r.skip(8 + 4 + 1);
  r.skipVec(64);
  r.skip(1);
  r.skipVec(32);
  r.skipVec(32);
  r.skip(1);
  r.skipVec(32);
  r.skipVec(32);
  return r.key();
}

/**
 * Which workers a deposit must name: read from LayerZero's own accounts, never
 * assumed. The send library keeps a configuration for the vault's messages to
 * Orderly's chain and a default one; a count of 0 in the vault's own means
 * "use the default list", 255 means "none", and an all-zero executor means
 * "use the default executor". Each worker is then named by four accounts: the
 * program that owns its config, the config, the program that owns its price
 * feed, and the feed. Mainnet has three verifiers today and devnet one; this
 * finds both lists, and any change Orderly or LayerZero makes later.
 *
 * Three requests. The result changes about never: callers keep it for minutes.
 */
export async function readLzRoute(conn: Connection, network: SolanaNetwork): Promise<LzRoute> {
  const a = vaultAddresses(network);
  const commitment = 'finalized';
  const [own, def] = await conn.getMultipleAccountsInfo([a.sendConfig, a.defaultSendConfig], commitment);
  if (!def || !def.owner.equals(LZ_ULN)) throw new Error("LayerZero's default send configuration for Orderly's chain was not found");
  const d = parseSendConfig(def.data);
  const c = own && own.owner.equals(LZ_ULN) ? parseSendConfig(own.data) : null;
  const pick = (count: number | undefined, mine: PublicKey[] | undefined, fallback: PublicKey[]): PublicKey[] => (count === undefined || count === 0 ? fallback : count === 255 ? [] : (mine ?? []));
  const required = pick(c?.requiredCount, c?.required, d.required);
  const optional = pick(c?.optionalCount, c?.optional, d.optional);
  const executor = c && !c.executor.equals(ZERO_KEY) ? c.executor : d.executor;
  if (executor.equals(ZERO_KEY)) throw new Error('the send configuration names no executor');

  const configs = [executor, ...required, ...optional];
  const infos = await conn.getMultipleAccountsInfo(configs, commitment);
  const feeds = infos.map((info, i) => {
    if (!info) throw new Error(`LayerZero worker ${configs[i]?.toBase58()} has no account`);
    return i === 0 ? executorPriceFeed(info.data) : dvnPriceFeed(info.data);
  });
  const uniqueFeeds = [...new Map(feeds.map((f) => [f.toBase58(), f])).values()];
  const feedInfos = await conn.getMultipleAccountsInfo(uniqueFeeds, commitment);
  const feedOwner = new Map<string, PublicKey>();
  uniqueFeeds.forEach((f, i) => {
    const info = feedInfos[i];
    if (!info) throw new Error(`LayerZero price feed ${f.toBase58()} has no account`);
    feedOwner.set(f.toBase58(), info.owner);
  });
  const workers = configs.map((config, i): LzWorker => {
    const info = infos[i];
    const feed = feeds[i];
    const owner = feed ? feedOwner.get(feed.toBase58()) : undefined;
    if (!info || !feed || !owner) throw new Error('LayerZero worker accounts could not be read');
    return { program: info.owner, config, feedProgram: owner, feed };
  });
  const [first, ...dvns] = workers;
  if (!first) throw new Error('the send configuration names no executor');
  return { executor: first, dvns };
}
