/**
 * One firmware update, from the click to the confirmed version (data-model §6). The session
 * drives an injected Flasher and PartSource, so it never touches fetch, esptool-js or a real port
 * itself; tests drive it with fakes.
 */
import type { Manifest } from './manifest';
import type { FailureReason } from './messages';
import { downloadParts } from './release-source';
import { classifyOpenError, wasOpened, type HostPlatform } from './serial-access';

export type Stage =
  | 'idle'
  | 'downloading'
  | 'verifying-download'
  | 'entering-bootloader'
  | 'writing'
  | 'verifying-flash'
  | 'rebooting'
  | 'awaiting-reconnect'
  | 'confirming'
  | 'succeeded'
  | 'mismatch'
  | 'failed';

export type UpdateKind = 'update' | 'reinstall';

export interface SessionError {
  /** The stage that failed. */
  stage: Stage;
  reason: FailureReason;
}

export interface SessionState {
  stage: Stage;
  /** 0–100 within downloading and writing; 0 elsewhere. */
  progress: number;
  kind: UpdateKind;
  /** The version being installed, fixed when the session is created. */
  target: string;
  error: SessionError | null;
  /** The version read back after the update, once confirmed. */
  got: string | null;
}

/** What esptool-js's writeFlash receives (the progress callback goes separately). */
export interface WriteRequest {
  fileArray: { data: Uint8Array; address: number }[];
  flashMode: 'keep';
  flashFreq: 'keep';
  flashSize: 'keep';
  eraseAll: false;
  compress: true;
}

/** The port-level operations; esptool-flasher.ts implements them over esptool-js. */
export interface Flasher {
  /** Opens the port, resets the chip into ROM download mode and syncs. */
  connect(port: SerialPort): Promise<void>;
  /** Writes and MD5-checks every part; onProgress(fileIndex, written, total) per block. */
  write(req: WriteRequest, onProgress: (fileIndex: number, written: number, total: number) => void): Promise<void>;
  /** Restarts the ball into the new firmware. */
  hardReset(): Promise<void>;
  /** Closes the port; safe to call after any failure. */
  release(): Promise<void>;
}

export interface PartSource {
  downloadParts(
    manifest: Manifest,
    opts: { signal?: AbortSignal; onProgress?: (received: number, total: number) => void },
  ): Promise<Uint8Array[]>;
}

// ---- errors a Flasher throws, mapped to FailureReason by the session --------------------------

/** The port's open() failed; `cause` is the DOMException from Web Serial. */
export class PortOpenError extends Error {
  readonly openError: unknown;
  constructor(openError: unknown) {
    super('Could not open the serial port', { cause: openError });
    this.name = 'PortOpenError';
    this.openError = openError;
  }
}
/** The chip did not answer the bootloader sync. */
export class SyncError extends Error {
  override name = 'SyncError';
}
/** The flash MD5 of a part does not match what was sent. */
export class VerifyError extends Error {
  override name = 'VerifyError';
}
/** The port went away (cable pulled, device lost) mid-operation. */
export class PortLostError extends Error {
  override name = 'PortLostError';
}

// ---- the one session that counts for other panels (FR-015) -----------------------------------

const ACTIVE: ReadonlySet<Stage> = new Set<Stage>([
  'downloading',
  'verifying-download',
  'entering-bootloader',
  'writing',
  'verifying-flash',
  'rebooting',
  'awaiting-reconnect',
  'confirming',
]);

/** The page's newest session (one per click on Atualizar/Reinstalar). */
let current: UpdateSession | null = null;

/** True while an update runs or waits for the reconnect: BLE config writes are blocked meanwhile. */
export function isFirmwareUpdateActive(): boolean {
  return current !== null && ACTIVE.has(current.state.stage);
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Thrown inside run() to end it in `failed` with this error. */
class Failure extends Error {
  readonly error: SessionError;
  constructor(error: SessionError) {
    super(`${error.stage}: ${error.reason}`);
    this.error = error;
  }
}

export interface UpdateSessionOptions {
  manifest: Manifest;
  kind: UpdateKind;
  port: SerialPort;
  flasher: Flasher;
  partSource?: PartSource;
  sha256?: (data: Uint8Array) => Promise<string>;
  platform: HostPlatform;
}

export class UpdateSession {
  private s: SessionState;
  private readonly listeners = new Set<(s: SessionState) => void>();
  private running: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private readonly partSource: PartSource;
  private readonly sha256: (data: Uint8Array) => Promise<string>;
  private opts: UpdateSessionOptions;

  constructor(opts: UpdateSessionOptions) {
    this.opts = opts;
    this.partSource = opts.partSource ?? { downloadParts };
    this.sha256 = opts.sha256 ?? sha256Hex;
    this.s = { stage: 'idle', progress: 0, kind: opts.kind, target: opts.manifest.version, error: null, got: null };
    current = this; // the newest session is the one that counts; an older one is abandoned
  }

  get state(): SessionState {
    return this.s;
  }

  get port(): SerialPort {
    return this.opts.port;
  }

  /** Called on every change (not with the current state). Returns an unsubscribe function. */
  subscribe(fn: (s: SessionState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Runs the whole flow up to awaiting-reconnect (or failed). Ignored while already running. */
  start(): Promise<void> {
    if (this.running) return this.running;
    if (this.s.stage !== 'idle') return Promise.resolve();
    return this.launch();
  }

  /**
   * From failed or mismatch, starts again at downloading. `port` replaces the session's port when
   * the cable was pulled and plugged back (Chrome hands out a new SerialPort for the same ball).
   */
  retry(port?: SerialPort): Promise<void> {
    if (this.running) return this.running;
    if (this.s.stage !== 'failed' && this.s.stage !== 'mismatch') return Promise.resolve();
    if (port) this.opts.port = port;
    return this.launch();
  }

  /** The user clicked Reconectar: the version is being read back. */
  beginConfirm(): void {
    if (this.s.stage === 'awaiting-reconnect' || this.s.stage === 'mismatch') this.set({ stage: 'confirming' });
  }

  /** The version the ball reports after the reconnect; closes the session (FR-017). */
  confirm(version: string | null): 'succeeded' | 'mismatch' {
    const ok = version !== null && version === this.s.target;
    this.set({ stage: ok ? 'succeeded' : 'mismatch', got: version, progress: 0 });
    return ok ? 'succeeded' : 'mismatch';
  }

  /** The reconnect could not read the version back: wait for another reconnect. */
  cancelConfirm(): void {
    if (this.s.stage === 'confirming') this.set({ stage: 'awaiting-reconnect' });
  }

  /** The dialog was closed: stop downloading and leave the page free. */
  end(): void {
    this.abort?.abort();
    this.set({ stage: 'idle', progress: 0 });
    if (current === this) current = null;
  }

  private launch(): Promise<void> {
    this.running = this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private set(patch: Partial<SessionState>): void {
    const next = { ...this.s, ...patch };
    if (next.stage === this.s.stage && next.progress === this.s.progress && next.error === this.s.error && next.got === this.s.got) {
      return;
    }
    this.s = next;
    for (const fn of this.listeners) fn(this.s);
  }

  private async run(): Promise<void> {
    const { manifest, flasher, port, platform } = this.opts; // port: fixed for this run
    this.set({ stage: 'downloading', progress: 0, error: null, got: null });
    try {
      const parts = await this.download(manifest);
      await this.verifyDownload(manifest, parts);

      this.set({ stage: 'entering-bootloader', progress: 0 });
      try {
        try {
          await flasher.connect(port);
        } catch (e) {
          throw new Failure({ stage: 'entering-bootloader', reason: this.connectReason(e, port, platform) });
        }

        this.set({ stage: 'writing', progress: 0 });
        const sizes = manifest.parts.map((p) => p.size);
        const total = sizes.reduce((a, b) => a + b, 0);
        const before = sizes.map((_, i) => sizes.slice(0, i).reduce((a, b) => a + b, 0));
        try {
          await flasher.write(
            {
              fileArray: manifest.parts.map((p, i) => ({ data: parts[i], address: p.offset })),
              flashMode: 'keep',
              flashFreq: 'keep',
              flashSize: 'keep',
              eraseAll: false,
              compress: true,
            },
            (i, written, partTotal) => {
              const frac = partTotal > 0 ? Math.min(1, written / partTotal) : 1;
              const pct = total > 0 ? Math.round((100 * (before[i] + frac * sizes[i])) / total) : 100;
              this.set({ progress: Math.max(this.s.progress, Math.min(100, pct)) });
            },
          );
        } catch (e) {
          throw new Failure({ stage: 'writing', reason: this.writeReason(e) });
        }

        // esptool-js already compared the MD5 of every part inside write(); this stage marks it.
        this.set({ stage: 'verifying-flash', progress: 0 });
        this.set({ stage: 'rebooting' });
        try {
          await flasher.hardReset();
        } catch {
          // The firmware is written and verified: a failed reset only means the user power-cycles.
        }
      } finally {
        await flasher.release().catch(() => {});
      }
      this.set({ stage: 'awaiting-reconnect', progress: 0 });
    } catch (e) {
      const error: SessionError =
        e instanceof Failure ? e.error : { stage: this.s.stage === 'idle' ? 'downloading' : this.s.stage, reason: 'write' };
      if (this.s.stage === 'idle') return; // ended by the user meanwhile
      this.set({ stage: 'failed', progress: 0, error });
    }
  }

  private async download(manifest: Manifest): Promise<Uint8Array[]> {
    this.abort = new AbortController();
    try {
      return await this.partSource.downloadParts(manifest, {
        signal: this.abort.signal,
        onProgress: (received, total) => {
          const pct = total > 0 ? Math.round((100 * Math.min(received, total)) / total) : 0;
          this.set({ progress: Math.max(this.s.progress, pct) });
        },
      });
    } catch {
      throw new Failure({ stage: 'downloading', reason: 'download' });
    } finally {
      this.abort = null;
    }
  }

  /** Every part must match the manifest size and SHA-256 before the port is touched. */
  private async verifyDownload(manifest: Manifest, parts: Uint8Array[]): Promise<void> {
    this.set({ stage: 'verifying-download', progress: 0 });
    const integrity = new Failure({ stage: 'verifying-download', reason: 'integrity' });
    if (parts.length !== manifest.parts.length) throw integrity;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].length !== manifest.parts[i].size) throw integrity;
      if ((await this.sha256(parts[i])) !== manifest.parts[i].sha256) throw integrity;
    }
  }

  private connectReason(e: unknown, port: SerialPort, platform: HostPlatform): FailureReason {
    if (e instanceof PortOpenError) {
      return classifyOpenError(e.openError, { os: platform.os, openedBefore: wasOpened(port) });
    }
    if (e instanceof PortLostError) return 'disconnected';
    return 'no-sync';
  }

  private writeReason(e: unknown): FailureReason {
    if (e instanceof VerifyError) return 'verify';
    if (e instanceof PortLostError) return 'disconnected';
    return 'write';
  }
}
