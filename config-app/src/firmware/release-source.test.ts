// The only module that fetches firmware files (Constitution II): the manifest and the parts,
// both from the same-origin mirror (firmwareBaseUrl).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadParts, fetchLatestManifest } from './release-source';
import type { Manifest } from './manifest';

const sha = (c: string) => c.repeat(64);
const MANIFEST = {
  schema: 1,
  name: 'gaiaball-firmware',
  version: '1.0.3',
  tag: 'firmware-v1.0.3',
  commit: 'a'.repeat(40),
  publishedAt: '2026-12-05T14:02:11Z',
  chip: 'ESP32',
  flash: { mode: 'keep', freq: 'keep', size: 'keep' },
  config: { schemaVersion: 8, sameSchemaSince: '1.0.0' },
  parts: [
    { name: 'bootloader', file: 'bootloader.bin', offset: 4096, size: 4, sha256: sha('a') },
    { name: 'partitions', file: 'partitions.bin', offset: 32768, size: 2, sha256: sha('b') },
    { name: 'boot_app0', file: 'boot_app0.bin', offset: 57344, size: 3, sha256: sha('c') },
    { name: 'app', file: 'firmware.bin', offset: 65536, size: 6, sha256: sha('d') },
  ],
};

/** A fetch that never answers until its signal aborts. */
function hangingFetch() {
  return vi.fn((_url: string, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  });
}

/** A body that yields the given chunks, then (optionally) never ends. */
function body(chunks: number[][], hangAfter = false): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (i < chunks.length) ctrl.enqueue(Uint8Array.from(chunks[i++]));
      else if (!hangAfter) ctrl.close();
      else return new Promise(() => {}); // stall forever
    },
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('fetchLatestManifest', () => {
  it('fetches manifest.json from the mirror without the HTTP cache and returns it validated', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify(MANIFEST), { status: 200 }));
    const r = await fetchLatestManifest();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/firmware/latest/manifest.json');
    expect(init).toMatchObject({ cache: 'no-cache' });
    expect(r.state).toBe('ok');
    if (r.state === 'ok') expect(r.manifest.version).toBe('1.0.3');
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch')), 'network'],
    ['a 404', () => Promise.resolve(new Response('nope', { status: 404 })), 'http'],
    ['invalid JSON', () => Promise.resolve(new Response('{not json', { status: 200 })), 'json'],
    ['another schema', () => Promise.resolve(new Response(JSON.stringify({ ...MANIFEST, schema: 2 }))), 'schema'],
    ['a manifest that breaks a rule', () => Promise.resolve(new Response(JSON.stringify({ ...MANIFEST, chip: 'X' }))), 'invalid'],
  ])('is unavailable on %s', async (_why, answer, reason) => {
    fetchMock.mockImplementation(answer);
    expect(await fetchLatestManifest()).toEqual({ state: 'unavailable', reason });
  });

  it('gives up after 8 s without an answer', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', hangingFetch());
    const p = fetchLatestManifest();
    await vi.advanceTimersByTimeAsync(7999);
    let settled = false;
    void p.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual({ state: 'unavailable', reason: 'timeout' });
  });

  it('stops when the caller aborts', async () => {
    vi.stubGlobal('fetch', hangingFetch());
    const ctrl = new AbortController();
    const p = fetchLatestManifest(ctrl.signal);
    ctrl.abort();
    expect(await p).toEqual({ state: 'unavailable', reason: 'aborted' });
  });
});

describe('downloadParts', () => {
  const manifest = MANIFEST as unknown as Manifest;
  const bytes: Record<string, number[][]> = {
    'bootloader.bin': [[1, 2], [3, 4]],
    'partitions.bin': [[5, 6]],
    'boot_app0.bin': [[7, 8, 9]],
    'firmware.bin': [[10, 11, 12], [13, 14, 15]],
  };

  function serveParts(over: Partial<Record<string, () => Promise<Response>>> = {}) {
    fetchMock.mockImplementation((url: string) => {
      const file = url.split('/').pop()!;
      const custom = over[file];
      if (custom) return custom();
      return Promise.resolve(new Response(body(bytes[file]), { status: 200 }));
    });
  }

  it('downloads every part in manifest order, from the mirror, without the HTTP cache', async () => {
    serveParts();
    const parts = await downloadParts(manifest, {});
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      '/firmware/latest/bootloader.bin',
      '/firmware/latest/partitions.bin',
      '/firmware/latest/boot_app0.bin',
      '/firmware/latest/firmware.bin',
    ]);
    for (const call of fetchMock.mock.calls) expect(call[1]).toMatchObject({ cache: 'no-cache' });
    expect(parts.map((p) => Array.from(p))).toEqual([[1, 2, 3, 4], [5, 6], [7, 8, 9], [10, 11, 12, 13, 14, 15]]);
  });

  it('reports monotonic progress against the sum of the manifest sizes', async () => {
    serveParts();
    const seen: [number, number][] = [];
    await downloadParts(manifest, { onProgress: (received, total) => seen.push([received, total]) });
    expect(seen.length).toBeGreaterThanOrEqual(6);
    for (const [, total] of seen) expect(total).toBe(15);
    for (let i = 1; i < seen.length; i++) expect(seen[i][0]).toBeGreaterThanOrEqual(seen[i - 1][0]);
    expect(seen[seen.length - 1][0]).toBe(15);
  });

  it('does not check sizes or hashes (the session does)', async () => {
    serveParts({ 'partitions.bin': () => Promise.resolve(new Response(body([[9, 9, 9, 9, 9]]))) });
    const parts = await downloadParts(manifest, {});
    expect(Array.from(parts[1])).toEqual([9, 9, 9, 9, 9]);
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a non-2xx status', () => Promise.resolve(new Response('x', { status: 500 }))],
  ])('rejects with reason download on %s', async (_why, answer) => {
    serveParts({ 'boot_app0.bin': answer });
    await expect(downloadParts(manifest, {})).rejects.toMatchObject({ reason: 'download' });
  });

  it('rejects with reason download when the caller aborts', async () => {
    const ctrl = new AbortController();
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      ctrl.abort();
      return Promise.reject(init?.signal?.reason ?? new DOMException('aborted', 'AbortError'));
    });
    await expect(downloadParts(manifest, { signal: ctrl.signal })).rejects.toMatchObject({ reason: 'download' });
  });

  it('rejects after 20 s without new bytes', async () => {
    vi.useFakeTimers();
    serveParts({ 'firmware.bin': () => Promise.resolve(new Response(body([[10, 11]], true))) });
    const p = downloadParts(manifest, {});
    const outcome = p.then(
      () => 'resolved',
      (e: { reason?: string }) => e.reason,
    );
    await vi.advanceTimersByTimeAsync(19_999);
    let done = false;
    void outcome.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe('download');
  });

  it('does not time out a slow download that keeps receiving bytes', async () => {
    vi.useFakeTimers();
    const chunks = Array.from({ length: 6 }, (_, i) => [i]);
    let i = 0;
    const slow = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        if (i >= chunks.length) return ctrl.close();
        await new Promise((r) => setTimeout(r, 15_000)); // every 15 s: under the 20 s stall limit
        ctrl.enqueue(Uint8Array.from(chunks[i++]));
      },
    });
    serveParts({ 'firmware.bin': () => Promise.resolve(new Response(slow)) });
    const p = downloadParts(manifest, {});
    await vi.advanceTimersByTimeAsync(6 * 15_000 + 10);
    const parts = await p;
    expect(Array.from(parts[3])).toEqual([0, 1, 2, 3, 4, 5]);
  });
});
