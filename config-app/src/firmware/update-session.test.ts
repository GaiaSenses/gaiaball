// The update state machine (data-model §6), driven by a fake flasher and a fake part source:
// the session itself never touches fetch, esptool-js or a real port.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Manifest } from './manifest';
import { markOpened, type HostPlatform } from './serial-access';
import {
  PortLostError,
  PortOpenError,
  SyncError,
  UpdateSession,
  VerifyError,
  isFirmwareUpdateActive,
  type Flasher,
  type PartSource,
  type SessionState,
  type WriteRequest,
} from './update-session';

const PARTS = [
  { name: 'bootloader', file: 'bootloader.bin', offset: 0x1000, data: [1, 2, 3, 4] },
  { name: 'partitions', file: 'partitions.bin', offset: 0x8000, data: [5, 6] },
  { name: 'boot_app0', file: 'boot_app0.bin', offset: 0xe000, data: [7, 8, 9] },
  { name: 'app', file: 'firmware.bin', offset: 0x10000, data: [10, 11, 12, 13, 14, 15] },
] as const;

/** Fake hash: deterministic, cheap, distinct per content. */
const fakeSha = async (d: Uint8Array): Promise<string> => Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('').padEnd(64, '0');

async function manifest(version = '1.0.3'): Promise<Manifest> {
  return {
    schema: 1,
    name: 'gaiaball-firmware',
    version,
    tag: `firmware-v${version}`,
    commit: 'a'.repeat(40),
    publishedAt: '2026-12-05T14:02:11Z',
    chip: 'ESP32',
    flash: { mode: 'keep', freq: 'keep', size: 'keep' },
    config: { schemaVersion: 8, sameSchemaSince: '1.0.0' },
    parts: await Promise.all(
      PARTS.map(async (p) => ({
        name: p.name,
        file: p.file,
        offset: p.offset,
        size: p.data.length,
        sha256: await fakeSha(Uint8Array.from(p.data)),
      })),
    ),
  };
}

function partSource(over: Partial<PartSource> = {}): PartSource & { calls: number } {
  const src = {
    calls: 0,
    async downloadParts(_m: Manifest, opts: { onProgress?: (r: number, t: number) => void }) {
      src.calls++;
      opts.onProgress?.(5, 15);
      opts.onProgress?.(15, 15);
      return PARTS.map((p) => Uint8Array.from(p.data));
    },
    ...over,
  };
  return src;
}

class FakeFlasher implements Flasher {
  connects = 0;
  releases = 0;
  resets = 0;
  writes: WriteRequest[] = [];
  connectError: unknown = null;
  writeError: unknown = null;
  progress: [number, number, number][] = [
    [0, 4, 4],
    [1, 1, 2],
    [1, 2, 2],
    [2, 3, 3],
    [3, 3, 6],
    [3, 6, 6],
  ];
  async connect(): Promise<void> {
    this.connects++;
    if (this.connectError) throw this.connectError;
  }
  async write(req: WriteRequest, onProgress: (i: number, w: number, t: number) => void): Promise<void> {
    this.writes.push(req);
    for (const [i, w, t] of this.progress) onProgress(i, w, t);
    if (this.writeError) throw this.writeError;
  }
  async hardReset(): Promise<void> {
    this.resets++;
  }
  async release(): Promise<void> {
    this.releases++;
  }
}

const WINDOWS: HostPlatform = { os: 'windows', chromiumBrandOnly: false };
const LINUX: HostPlatform = { os: 'linux', chromiumBrandOnly: false };

async function session(opts: { flasher?: FakeFlasher; parts?: PartSource; platform?: HostPlatform; kind?: 'update' | 'reinstall'; port?: SerialPort; sha256?: (d: Uint8Array) => Promise<string> } = {}) {
  const flasher = opts.flasher ?? new FakeFlasher();
  const s = new UpdateSession({
    manifest: await manifest(),
    kind: opts.kind ?? 'update',
    port: opts.port ?? ({} as SerialPort),
    flasher,
    partSource: opts.parts ?? partSource(),
    sha256: opts.sha256 ?? fakeSha,
    platform: opts.platform ?? WINDOWS,
  });
  const states: SessionState[] = [];
  s.subscribe((st) => states.push({ ...st }));
  return { s, flasher, states, stages: () => states.map((x) => x.stage).filter((v, i, a) => i === 0 || a[i - 1] !== v) };
}

afterEach(() => vi.restoreAllMocks());

describe('happy path', () => {
  it('walks every stage up to awaiting-reconnect', async () => {
    const { s, stages, flasher } = await session();
    await s.start();
    expect(stages()).toEqual([
      'downloading',
      'verifying-download',
      'entering-bootloader',
      'writing',
      'verifying-flash',
      'rebooting',
      'awaiting-reconnect',
    ]);
    expect(flasher.resets).toBe(1);
    expect(flasher.releases).toBe(1);
    expect(s.state.error).toBeNull();
  });

  it('writes the 4 parts at their offsets, with no erase and the flash settings kept', async () => {
    const { s, flasher } = await session();
    await s.start();
    expect(flasher.writes).toHaveLength(1);
    const req = flasher.writes[0];
    expect(req.fileArray.map((f) => f.address)).toEqual([0x1000, 0x8000, 0xe000, 0x10000]);
    expect(req.fileArray.map((f) => Array.from(f.data))).toEqual(PARTS.map((p) => [...p.data]));
    expect(req).toMatchObject({ eraseAll: false, compress: true, flashMode: 'keep', flashFreq: 'keep', flashSize: 'keep' });
  });

  it('weights the writing progress by part size, monotonic within 0-100', async () => {
    const { s, states } = await session();
    await s.start();
    const writing = states.filter((x) => x.stage === 'writing').map((x) => x.progress);
    // sizes 4, 2, 3, 6 (total 15): 4/15, 5/15, 6/15, 9/15, 12/15, 15/15
    expect(writing).toEqual([0, 27, 33, 40, 60, 80, 100]);
    for (let i = 1; i < writing.length; i++) expect(writing[i]).toBeGreaterThanOrEqual(writing[i - 1]);
  });

  it('downloading progress follows the part source', async () => {
    const { s, states } = await session();
    await s.start();
    expect(states.filter((x) => x.stage === 'downloading').map((x) => x.progress)).toEqual([0, 33, 100]);
  });

  it('reinstall follows the same path', async () => {
    const { s, stages } = await session({ kind: 'reinstall' });
    await s.start();
    expect(s.state.kind).toBe('reinstall');
    expect(stages().at(-1)).toBe('awaiting-reconnect');
  });

  it('checks the parts with the real SHA-256 by default', async () => {
    const real = async (d: Uint8Array) =>
      Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', d as BufferSource)), (b) => b.toString(16).padStart(2, '0')).join('');
    const m = await manifest();
    for (let i = 0; i < m.parts.length; i++) m.parts[i].sha256 = await real(Uint8Array.from(PARTS[i].data));
    const flasher = new FakeFlasher();
    const s = new UpdateSession({ manifest: m, kind: 'update', port: {} as SerialPort, flasher, partSource: partSource(), platform: WINDOWS });
    await s.start();
    expect(s.state.stage).toBe('awaiting-reconnect');
  });
});

describe('integrity (before touching the port)', () => {
  it('a part with the wrong size fails as integrity, and the flasher is never connected', async () => {
    const parts = partSource({ downloadParts: async () => PARTS.map((p, i) => Uint8Array.from(i === 3 ? [...p.data, 0] : p.data)) });
    const { s, flasher } = await session({ parts });
    await s.start();
    expect(s.state).toMatchObject({ stage: 'failed', error: { stage: 'verifying-download', reason: 'integrity' } });
    expect(flasher.connects).toBe(0);
  });

  it('a part with the wrong SHA-256 fails as integrity, and the flasher is never connected', async () => {
    const parts = partSource({ downloadParts: async () => PARTS.map((p, i) => Uint8Array.from(i === 0 ? [9, 9, 9, 9] : p.data)) });
    const { s, flasher } = await session({ parts });
    await s.start();
    expect(s.state.error?.reason).toBe('integrity');
    expect(flasher.connects).toBe(0);
  });
});

describe('error mapping', () => {
  it('a part source rejection is download', async () => {
    const parts = partSource({ downloadParts: async () => Promise.reject(Object.assign(new Error('x'), { reason: 'download' })) });
    const { s, flasher } = await session({ parts });
    await s.start();
    expect(s.state).toMatchObject({ stage: 'failed', error: { stage: 'downloading', reason: 'download' } });
    expect(flasher.connects).toBe(0);
  });

  const netErr = () => new DOMException('Failed to open serial port.', 'NetworkError');

  it('open() NetworkError on Linux for a never-opened port is port-denied', async () => {
    const flasher = new FakeFlasher();
    flasher.connectError = new PortOpenError(netErr());
    const { s } = await session({ flasher, platform: LINUX });
    await s.start();
    expect(s.state.error).toEqual({ stage: 'entering-bootloader', reason: 'port-denied' });
  });

  it('open() NetworkError on Linux after an earlier successful open is port-busy', async () => {
    const port = {} as SerialPort;
    markOpened(port);
    const flasher = new FakeFlasher();
    flasher.connectError = new PortOpenError(netErr());
    const { s } = await session({ flasher, platform: LINUX, port });
    await s.start();
    expect(s.state.error?.reason).toBe('port-busy');
  });

  it.each([
    ['windows', 'port-busy'],
    ['macos', 'port-busy'],
  ] as const)('open() NetworkError on %s is %s', async (os, reason) => {
    const flasher = new FakeFlasher();
    flasher.connectError = new PortOpenError(netErr());
    const { s } = await session({ flasher, platform: { os, chromiumBrandOnly: false } });
    await s.start();
    expect(s.state.error?.reason).toBe(reason);
  });

  it.each([
    ['a sync failure', 'connect', new SyncError('Failed to connect with the device'), 'entering-bootloader', 'no-sync'],
    ['a write exception', 'write', new Error('write failed'), 'writing', 'write'],
    ['an MD5 mismatch', 'write', new VerifyError('MD5 of file does not match data in flash!'), 'writing', 'verify'],
    ['the port lost mid-write', 'write', new PortLostError('device lost'), 'writing', 'disconnected'],
  ] as const)('%s is %s', async (_why, where, err, stage, reason) => {
    const flasher = new FakeFlasher();
    if (where === 'connect') flasher.connectError = err;
    else flasher.writeError = err;
    const { s } = await session({ flasher });
    await s.start();
    expect(s.state).toMatchObject({ stage: 'failed', error: { stage, reason } });
    expect(flasher.releases).toBe(1); // the port is always released
  });
});

describe('session rules', () => {
  it('ignores a second start() while active', async () => {
    const parts = partSource();
    const { s } = await session({ parts });
    const a = s.start();
    const b = s.start();
    await Promise.all([a, b]);
    expect(parts.calls).toBe(1);
  });

  it('retry() from failed restarts at downloading', async () => {
    const flasher = new FakeFlasher();
    flasher.writeError = new PortLostError('lost');
    const { s, stages } = await session({ flasher });
    await s.start();
    expect(s.state.stage).toBe('failed');
    flasher.writeError = null;
    await s.retry();
    expect(s.state.stage).toBe('awaiting-reconnect');
    expect(s.state.error).toBeNull();
    const all = stages();
    expect(all.slice(all.indexOf('failed') + 1, all.indexOf('failed') + 2)).toEqual(['downloading']);
  });

  it('retry() does nothing unless failed or mismatch', async () => {
    const parts = partSource();
    const { s } = await session({ parts });
    await s.retry();
    expect(parts.calls).toBe(0);
  });

  it('confirm() gives succeeded for the target version, mismatch otherwise', async () => {
    const a = await session();
    await a.s.start();
    expect(a.s.confirm('1.0.3')).toBe('succeeded');
    expect(a.s.state.stage).toBe('succeeded');

    const b = await session();
    await b.s.start();
    expect(b.s.confirm('1.0.2')).toBe('mismatch');
    expect(b.s.state).toMatchObject({ stage: 'mismatch', got: '1.0.2' });
    expect(b.s.confirm(null)).toBe('mismatch');
  });

  it('isFirmwareUpdateActive() is true from download to reconnect, false after', async () => {
    let seenWhileWriting = false;
    const flasher = new FakeFlasher();
    flasher.write = async () => {
      seenWhileWriting = isFirmwareUpdateActive();
    };
    const { s } = await session({ flasher });
    expect(isFirmwareUpdateActive()).toBe(false);
    await s.start();
    expect(seenWhileWriting).toBe(true);
    expect(isFirmwareUpdateActive()).toBe(true); // awaiting-reconnect still counts
    s.confirm('1.0.3');
    expect(isFirmwareUpdateActive()).toBe(false);
  });

  it('end() closes an abandoned session', async () => {
    const { s } = await session();
    await s.start();
    s.end();
    expect(s.state.stage).toBe('idle');
    expect(isFirmwareUpdateActive()).toBe(false);
  });

  it('a failed session is not active', async () => {
    const flasher = new FakeFlasher();
    flasher.connectError = new SyncError('x');
    const { s } = await session({ flasher });
    await s.start();
    expect(isFirmwareUpdateActive()).toBe(false);
  });
});
