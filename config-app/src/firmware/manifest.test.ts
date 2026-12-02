// Every rule of contracts/release-manifest.md, checked before any part is downloaded.
import { describe, expect, it } from 'vitest';
import { isManifestError, validateManifest, type Manifest } from './manifest';

const sha = (c: string) => c.repeat(64);

function valid(): Record<string, unknown> {
  return {
    schema: 1,
    name: 'gaiaball-firmware',
    version: '1.0.3',
    tag: 'firmware-v1.0.3',
    commit: '70f94bd0c2' + 'a'.repeat(30),
    publishedAt: '2026-12-05T14:02:11Z',
    chip: 'ESP32',
    flash: { mode: 'keep', freq: 'keep', size: 'keep' },
    config: { schemaVersion: 8, sameSchemaSince: '1.0.0' },
    parts: [
      { name: 'bootloader', file: 'bootloader.bin', offset: 4096, size: 17536, sha256: sha('a') },
      { name: 'partitions', file: 'partitions.bin', offset: 32768, size: 3072, sha256: sha('b') },
      { name: 'boot_app0', file: 'boot_app0.bin', offset: 57344, size: 8192, sha256: sha('c') },
      { name: 'app', file: 'firmware.bin', offset: 65536, size: 837104, sha256: sha('d') },
    ],
  };
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function withChange(change: (m: Json) => void): unknown {
  const m = structuredClone(valid()) as Json;
  change(m);
  return m;
}

const isError = isManifestError;

describe('validateManifest', () => {
  it('accepts the contract example', () => {
    const r = validateManifest(valid());
    expect(isError(r)).toBe(false);
    const m = r as Manifest;
    expect(m.version).toBe('1.0.3');
    expect(m.parts.map((p) => p.offset)).toEqual([0x1000, 0x8000, 0xe000, 0x10000]);
    expect(m.config).toEqual({ schemaVersion: 8, sameSchemaSince: '1.0.0' });
  });

  it('returns the parts in flash order whatever the JSON order', () => {
    const r = validateManifest(withChange((m) => m.parts.reverse())) as Manifest;
    expect(r.parts.map((p) => p.name)).toEqual(['bootloader', 'partitions', 'boot_app0', 'app']);
  });

  it('rule 1: schema must be 1, with its own reason', () => {
    expect(validateManifest(withChange((m) => (m.schema = 2)))).toMatchObject({ error: 'schema' });
    expect(validateManifest(withChange((m) => delete m.schema))).toMatchObject({ error: 'schema' });
  });

  it.each([
    ['not an object', () => 'x'],
    ['null', () => null],
    ['name', () => withChange((m) => (m.name = 'other'))],
    ['chip', () => withChange((m) => (m.chip = 'ESP32-S3'))],
    ['version not semver', () => withChange((m) => (m.version = '1.0'))],
    ['version pre-release', () => withChange((m) => Object.assign(m, { version: '1.0.3-dev', tag: 'firmware-v1.0.3-dev' }))],
    ['tag', () => withChange((m) => (m.tag = 'firmware-v1.0.4'))],
    ['missing part', () => withChange((m) => m.parts.pop())],
    ['duplicate part', () => withChange((m) => (m.parts[3] = { ...m.parts[0] }))],
    ['unknown part name', () => withChange((m) => (m.parts[2].name = 'otadata'))],
    ['offset', () => withChange((m) => (m.parts[1].offset = 0x9000))],
    ['sha256 uppercase', () => withChange((m) => (m.parts[0].sha256 = sha('A')))],
    ['sha256 short', () => withChange((m) => (m.parts[0].sha256 = 'abc'))],
    ['size not an integer', () => withChange((m) => (m.parts[0].size = 1.5))],
    ['size zero', () => withChange((m) => (m.parts[0].size = 0))],
    ['NVS overlap', () => withChange((m) => (m.parts[1].size = 0x1001))],
    ['app too large', () => withChange((m) => (m.parts[3].size = 0x140001))],
    ['parts overlap each other', () => withChange((m) => (m.parts[0].size = 0x7001))],
    ['file with a path', () => withChange((m) => (m.parts[0].file = '../x.bin'))],
    ['file not .bin', () => withChange((m) => (m.parts[0].file = 'bootloader.exe'))],
    ['file uppercase', () => withChange((m) => (m.parts[0].file = 'Boot.bin'))],
    ['config missing', () => withChange((m) => delete m.config)],
    ['schemaVersion 0', () => withChange((m) => (m.config.schemaVersion = 0))],
    ['schemaVersion 256', () => withChange((m) => (m.config.schemaVersion = 256))],
    ['schemaVersion not an integer', () => withChange((m) => (m.config.schemaVersion = '8'))],
    ['sameSchemaSince pre-release', () => withChange((m) => (m.config.sameSchemaSince = '1.0.0-dev'))],
    ['sameSchemaSince after version', () => withChange((m) => (m.config.sameSchemaSince = '1.0.4'))],
  ])('rejects %s', (_why, make) => {
    const r = validateManifest(make());
    expect(r).toMatchObject({ error: 'invalid' });
    expect((r as { detail: string }).detail.length).toBeGreaterThan(0);
  });

  it('accepts sameSchemaSince equal to version and the app at its size limit', () => {
    const r = validateManifest(
      withChange((m) => {
        m.config.sameSchemaSince = '1.0.3';
        m.parts[3].size = 0x140000;
      }),
    );
    expect(isError(r)).toBe(false);
  });

  it('ignores unknown extra fields', () => {
    const r = validateManifest(
      withChange((m) => {
        m.extra = { anything: true };
        m.parts[0].note = 'x';
        m.config.future = 1;
      }),
    );
    expect(isError(r)).toBe(false);
  });
});
