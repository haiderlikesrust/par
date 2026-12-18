import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { add64BitMethods } from '../src/lib/venue/buffer-64';

const require = createRequire(import.meta.url);

/** The `Buffer` Next.js gives browser code: version 5 of the `buffer` package, loaded fresh so each test starts unpatched. */
function browserBuffer(): typeof Buffer {
  const path = require.resolve('next/dist/compiled/buffer');
  delete require.cache[path];
  return (require(path) as { Buffer: typeof Buffer }).Buffer;
}

describe('64-bit integers on the browser Buffer', () => {
  it('the stand-in Next.js ships has none of them, which is what broke deposits', () => {
    const B = browserBuffer();
    expect(typeof B.from([0]).readUInt32LE).toBe('function');
    expect((B.prototype as unknown as Record<string, unknown>).readBigUInt64LE).toBeUndefined();
    // Orderly's adapter does exactly this with the deposit fee a simulation returns.
    expect(() => B.from('QEIPAAAAAAA=', 'base64').readBigUInt64LE(0)).toThrow(/not a function/);
  });

  it('adds all eight, and reads the deposit fee the way the adapter asks for it', () => {
    const B = browserBuffer();
    expect(add64BitMethods(B).sort()).toEqual(
      ['readBigInt64BE', 'readBigInt64LE', 'readBigUInt64BE', 'readBigUInt64LE', 'writeBigInt64BE', 'writeBigInt64LE', 'writeBigUInt64BE', 'writeBigUInt64LE'].sort(),
    );
    // 1,000,000 as eight little-endian bytes, in base64.
    expect(B.from('QEIPAAAAAAA=', 'base64').readBigUInt64LE(0)).toBe(1_000_000n);
    // A second call adds nothing and replaces nothing.
    const first = B.prototype.readBigUInt64LE;
    expect(add64BitMethods(B)).toEqual([]);
    expect(B.prototype.readBigUInt64LE).toBe(first);
  });

  it('agrees with Node on every method, at an offset, and inside a slice of a larger buffer', () => {
    const B = browserBuffer();
    add64BitMethods(B);
    const bytes = [0xff, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10];
    const node = Buffer.from(bytes);
    const ours = B.from(bytes);
    for (const offset of [0, 1, 9]) {
      expect(ours.readBigUInt64LE(offset)).toBe(node.readBigUInt64LE(offset));
      expect(ours.readBigUInt64BE(offset)).toBe(node.readBigUInt64BE(offset));
      expect(ours.readBigInt64LE(offset)).toBe(node.readBigInt64LE(offset));
      expect(ours.readBigInt64BE(offset)).toBe(node.readBigInt64BE(offset));
    }
    // A view into the middle of other memory reads its own bytes, not the start of the memory behind it.
    expect(ours.subarray(9).readBigUInt64BE()).toBe(node.subarray(9).readBigUInt64BE());

    for (const [value, signed] of [[0n, false], [1_000_000n, false], [2n ** 64n - 1n, false], [-1n, true], [-(2n ** 63n), true]] as const) {
      const a = B.alloc(12);
      const b = Buffer.alloc(12);
      if (signed) {
        expect(a.writeBigInt64LE(value, 2)).toBe(b.writeBigInt64LE(value, 2));
        expect([...a]).toEqual([...b]);
        expect(a.writeBigInt64BE(value, 4)).toBe(b.writeBigInt64BE(value, 4));
      } else {
        expect(a.writeBigUInt64LE(value, 2)).toBe(b.writeBigUInt64LE(value, 2));
        expect([...a]).toEqual([...b]);
        expect(a.writeBigUInt64BE(value, 4)).toBe(b.writeBigUInt64BE(value, 4));
      }
      expect([...a]).toEqual([...b]);
    }
    // Past the end is an error, as in Node, never a silent zero.
    expect(() => ours.readBigUInt64LE(10)).toThrow(RangeError);
    expect(() => B.alloc(4).writeBigUInt64LE(1n)).toThrow(RangeError);
  });

  it('leaves a Buffer that already has them alone', () => {
    const before = Buffer.prototype.readBigUInt64LE;
    expect(add64BitMethods(Buffer)).toEqual([]);
    expect(Buffer.prototype.readBigUInt64LE).toBe(before);
  });
});
