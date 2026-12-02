// The only module that fetches firmware files (Constitution II): the latest release's manifest
// and its flash parts, from the same-origin mirror the Pages deploy keeps (firmwareBaseUrl).
import { firmwareBaseUrl } from './config';
import { isManifestError, validateManifest, type Manifest } from './manifest';

export const MANIFEST_TIMEOUT_MS = 8000;
export const STALL_TIMEOUT_MS = 20_000;

export type ManifestUnavailableReason = 'network' | 'http' | 'json' | 'schema' | 'invalid' | 'timeout' | 'aborted';

export type LatestManifest =
  | { state: 'ok'; manifest: Manifest }
  | { state: 'unavailable'; reason: ManifestUnavailableReason };

/** A part could not be downloaded: network error, HTTP error, abort or 20 s without data. */
export class DownloadError extends Error {
  readonly reason = 'download' as const;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DownloadError';
  }
}

function linkAbort(outer: AbortSignal | undefined, inner: AbortController): () => void {
  if (!outer) return () => {};
  const onAbort = () => inner.abort(outer.reason);
  if (outer.aborted) inner.abort(outer.reason);
  else outer.addEventListener('abort', onAbort, { once: true });
  return () => outer.removeEventListener('abort', onAbort);
}

/** The latest published firmware, validated; never throws. Gives up after 8 s. */
export async function fetchLatestManifest(signal?: AbortSignal): Promise<LatestManifest> {
  const ctrl = new AbortController();
  const unlink = linkAbort(signal, ctrl);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, MANIFEST_TIMEOUT_MS);
  const unavailable = (reason: ManifestUnavailableReason): LatestManifest => ({
    state: 'unavailable',
    reason: timedOut ? 'timeout' : ctrl.signal.aborted ? 'aborted' : reason,
  });
  try {
    let res: Response;
    try {
      res = await fetch(`${firmwareBaseUrl()}manifest.json`, { cache: 'no-cache', signal: ctrl.signal });
    } catch {
      return unavailable('network');
    }
    if (!res.ok) return unavailable('http');
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return unavailable('json');
    }
    const m = validateManifest(json);
    return isManifestError(m) ? unavailable(m.error) : { state: 'ok', manifest: m };
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

/** Resolves with p, or rejects when ctrl aborts or after STALL_TIMEOUT_MS (which aborts ctrl). */
function withStallGuard<T>(p: Promise<T>, ctrl: AbortController): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(ctrl.signal.reason ?? new DOMException('aborted', 'AbortError'));
    };
    const timer = setTimeout(() => ctrl.abort(new DOMException('no data for 20 s', 'TimeoutError')), STALL_TIMEOUT_MS);
    if (ctrl.signal.aborted) return onAbort();
    ctrl.signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        clearTimeout(timer);
        ctrl.signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        ctrl.signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

async function downloadOne(url: string, signal: AbortSignal | undefined, onBytes: (n: number) => void): Promise<Uint8Array> {
  const ctrl = new AbortController();
  const unlink = linkAbort(signal, ctrl);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const res = await withStallGuard(fetch(url, { cache: 'no-cache', signal: ctrl.signal }), ctrl);
    if (!res.ok) throw new DownloadError(`HTTP ${res.status} for ${url}`);
    if (!res.body) {
      const all = new Uint8Array(await withStallGuard(res.arrayBuffer(), ctrl));
      onBytes(all.length);
      return all;
    }
    reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await withStallGuard(reader.read(), ctrl);
      if (done) break;
      chunks.push(value);
      length += value.length;
      onBytes(value.length);
    }
    const out = new Uint8Array(length);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  } catch (e) {
    throw e instanceof DownloadError ? e : new DownloadError(`could not download ${url}`, { cause: e });
  } finally {
    reader?.cancel().catch(() => {});
    unlink();
  }
}

/**
 * Downloads the manifest's parts in order, one Uint8Array each, from the same place as the
 * manifest. Progress counts bytes against the sum of the manifest sizes. Sizes and SHA-256 are
 * checked by the update session, not here. Rejects with DownloadError (reason 'download').
 */
export async function downloadParts(
  manifest: Manifest,
  opts: { signal?: AbortSignal; onProgress?: (received: number, total: number) => void } = {},
): Promise<Uint8Array[]> {
  const base = firmwareBaseUrl();
  const total = manifest.parts.reduce((sum, p) => sum + p.size, 0);
  let received = 0;
  const out: Uint8Array[] = [];
  for (const part of manifest.parts) {
    out.push(
      await downloadOne(`${base}${part.file}`, opts.signal, (n) => {
        received += n;
        opts.onProgress?.(Math.min(received, total), total);
      }),
    );
  }
  return out;
}
