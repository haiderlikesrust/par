/*
 * 64-bit integers for the browser's `Buffer`.
 *
 * Orderly's Solana adapter reads the deposit fee with
 * `Buffer.from(...).readBigUInt64LE(0)`, on the `Buffer` it finds as a global.
 * In a browser that global is the stand-in Next.js bundles, which is version 5
 * of the `buffer` package and has none of the 64-bit reads and writes (they
 * came in version 6). Without them every deposit from the site fails with
 * "readBigUInt64LE is not a function" before the wallet is asked anything.
 *
 * This adds the eight methods to that stand-in where they are missing, the
 * way Node defines them. It has to be imported before the adapter is used:
 * `OrderlyProviders` imports it first.
 */

type Buf = Uint8Array & Record<string, unknown>;

const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);

function check(b: Uint8Array, offset: number): number {
  const at = offset >>> 0;
  if (at + 8 > b.length) throw new RangeError('Attempt to access memory outside buffer bounds');
  return at;
}

const READS: Record<string, (b: Uint8Array, at: number) => bigint> = {
  readBigUInt64LE: (b, at) => view(b).getBigUint64(at, true),
  readBigUInt64BE: (b, at) => view(b).getBigUint64(at, false),
  readBigInt64LE: (b, at) => view(b).getBigInt64(at, true),
  readBigInt64BE: (b, at) => view(b).getBigInt64(at, false),
};

const WRITES: Record<string, (b: Uint8Array, value: bigint, at: number) => void> = {
  writeBigUInt64LE: (b, value, at) => view(b).setBigUint64(at, value, true),
  writeBigUInt64BE: (b, value, at) => view(b).setBigUint64(at, value, false),
  writeBigInt64LE: (b, value, at) => view(b).setBigInt64(at, value, true),
  writeBigInt64BE: (b, value, at) => view(b).setBigInt64(at, value, false),
};

/** Adds the 64-bit reads and writes to a `Buffer` class that lacks them. Returns the names it added. */
export function add64BitMethods(BufferClass: { prototype: object }): string[] {
  const proto = BufferClass.prototype as Buf;
  const added: string[] = [];
  const define = (name: string, fn: (...args: never[]) => unknown): void => {
    if (typeof proto[name] === 'function') return;
    Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true });
    added.push(name);
  };
  for (const [name, read] of Object.entries(READS)) {
    define(name, function (this: Uint8Array, offset = 0): bigint {
      return read(this, check(this, offset));
    } as (...args: never[]) => unknown);
  }
  for (const [name, write] of Object.entries(WRITES)) {
    define(name, function (this: Uint8Array, value: bigint, offset = 0): number {
      const at = check(this, offset);
      write(this, value, at);
      return at + 8;
    } as (...args: never[]) => unknown);
  }
  return added;
}

// The `Buffer` named here is the same stand-in every other module in the bundle gets for the global.
if (typeof Buffer !== 'undefined') add64BitMethods(Buffer);
