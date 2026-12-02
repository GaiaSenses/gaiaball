/**
 * The real Flasher, over esptool-js 0.7.1 (research R3). esptool-js is loaded on demand, so it
 * stays out of the initial bundle. Errors are turned into the session's error classes; the
 * session maps those to FailureReason.
 */
import type { ESPLoader, IEspLoaderTerminal, Transport } from 'esptool-js';
import { md5Hex } from './md5';
import { markOpened } from './serial-access';
import { PortLostError, PortOpenError, SyncError, VerifyError, type Flasher, type WriteRequest } from './update-session';

/** Baud rate the stub switches to for writing; the ROM sync always runs at 115200. */
export const FLASH_BAUD = 460_800;
export const ROM_BAUD = 115_200;

type EsptoolModule = Pick<typeof import('esptool-js'), 'ESPLoader' | 'Transport' | 'ESPError'>;

export interface EsptoolFlasherOptions {
  /** Loads esptool-js; tests pass a fake. */
  load?: () => Promise<EsptoolModule>;
  /** esptool-js log lines (chip, MAC, progress). */
  log?: (line: string) => void;
}

/** Web Serial errors that mean open() itself failed (classified by classifyOpenError). */
const OPEN_ERRORS = new Set(['NetworkError', 'InvalidStateError', 'SecurityError', 'NotFoundError']);

export class EsptoolFlasher implements Flasher {
  private lib: EsptoolModule | null = null;
  private transport: Transport | null = null;
  private loader: ESPLoader | null = null;
  private port: SerialPort | null = null;
  private lost = false;
  private readonly onLost = () => {
    this.lost = true;
  };

  private readonly opts: EsptoolFlasherOptions;

  constructor(opts: EsptoolFlasherOptions = {}) {
    this.opts = opts;
  }

  async connect(port: SerialPort): Promise<void> {
    this.lib ??= await (this.opts.load ?? (() => import('esptool-js')))();
    this.port = port;
    this.lost = false;
    port.addEventListener('disconnect', this.onLost);
    // Transport.connect() opens the port itself: it must be closed here (the version read closes
    // it; this guards against anything that left it open).
    if (port.readable !== null) await port.close().catch(() => {});

    try {
      await this.attempt(port, FLASH_BAUD);
    } catch (first) {
      if (this.isOpenFailure(first, port)) throw new PortOpenError(first);
      if (this.lost) throw new PortLostError('The serial port was lost while connecting');
      // Some cables or hubs fail above 115200: one more try without the baud change.
      await this.closeTransport();
      try {
        await this.attempt(port, ROM_BAUD);
      } catch (second) {
        if (this.isOpenFailure(second, port)) throw new PortOpenError(second);
        if (this.lost) throw new PortLostError('The serial port was lost while connecting');
        throw new SyncError(second instanceof Error ? second.message : String(second));
      }
    }
  }

  async write(req: WriteRequest, onProgress: (fileIndex: number, written: number, total: number) => void): Promise<void> {
    const loader = this.loader;
    if (!loader) throw new SyncError('Not connected');
    try {
      await loader.writeFlash({ ...req, reportProgress: onProgress, calculateMD5Hash: md5Hex });
    } catch (e) {
      if (this.lost || (e instanceof DOMException && e.name === 'NetworkError')) {
        throw new PortLostError(e instanceof Error ? e.message : 'The serial port was lost');
      }
      if (e instanceof Error && /MD5/i.test(e.message)) throw new VerifyError(e.message);
      throw e;
    }
  }

  async hardReset(): Promise<void> {
    await this.loader?.after('hard_reset');
  }

  async release(): Promise<void> {
    await this.closeTransport();
    const port = this.port;
    if (port) {
      if (port.readable !== null) await port.close().catch(() => {});
      port.removeEventListener('disconnect', this.onLost);
    }
    this.port = null;
  }

  private async attempt(port: SerialPort, baudrate: number): Promise<void> {
    const lib = this.lib!;
    this.transport = new lib.Transport(port, false);
    this.loader = new lib.ESPLoader({ transport: this.transport, baudrate, romBaudrate: ROM_BAUD, terminal: this.terminal() });
    try {
      await this.loader.main('default_reset');
    } finally {
      if (port.readable !== null) markOpened(port);
    }
  }

  /** open() failed: the port never opened and Web Serial threw one of its open errors. */
  private isOpenFailure(e: unknown, port: SerialPort): boolean {
    return port.readable === null && e instanceof DOMException && OPEN_ERRORS.has(e.name);
  }

  private async closeTransport(): Promise<void> {
    const t = this.transport;
    this.transport = null;
    this.loader = null;
    if (t) await t.disconnect().catch(() => {});
  }

  private terminal(): IEspLoaderTerminal {
    const log = this.opts.log ?? (() => {});
    let line = '';
    return {
      clean: () => {
        line = '';
      },
      write: (data: string) => {
        line += data;
      },
      writeLine: (data: string) => {
        log(line + data);
        line = '';
      },
    };
  }
}
