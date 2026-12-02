// MD5 (RFC 1321) for esptool-js's calculateMD5Hash, which checks each part after writing it.
import { beforeAll, describe, expect, it } from 'vitest';
import { md5Hex } from './md5';

// The reference is Node's own MD5. The app's tsconfig has no Node types (the app runs in the
// browser), so node:crypto is loaded untyped and given the one signature used here.
type NodeMd5 = (alg: 'md5') => { update(d: Uint8Array): { digest(enc: 'hex'): string } };
let createHash: NodeMd5;
beforeAll(async () => {
  const specifier = 'node:crypto';
  ({ createHash } = (await import(/* @vite-ignore */ specifier)) as { createHash: NodeMd5 });
});

const bytes = (s: string) => new TextEncoder().encode(s);

describe('md5Hex', () => {
  it.each([
    ['', 'd41d8cd98f00b204e9800998ecf8427e'],
    ['a', '0cc175b9c0f1b6a831c399e269772661'],
    ['abc', '900150983cd24fb0d6963f7d28e17f72'],
    ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'],
    ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 'd174ab98d277d9f5a5611c2c9f419d9f'],
    ['1234567890'.repeat(8), '57edf4a22be3c955ac49da2e2107b67a'],
  ])('RFC 1321 suite: %j', (input, expected) => {
    expect(md5Hex(bytes(input))).toBe(expected);
  });

  it.each([55, 56, 63, 64, 65, 119, 120, 128])('matches node:crypto at the padding edge, %i bytes', (n) => {
    const data = Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff);
    expect(md5Hex(data)).toBe(createHash('md5').update(data).digest('hex'));
  });

  it('matches node:crypto on 1 MiB of pseudo-random data', () => {
    const data = new Uint8Array(1 << 20);
    let x = 0x12345678;
    for (let i = 0; i < data.length; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      data[i] = x & 0xff;
    }
    expect(md5Hex(data)).toBe(createHash('md5').update(data).digest('hex'));
  });
});
