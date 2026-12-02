// The esptool-js adapter, with a fake esptool-js: what it passes to writeFlash, the 115200 retry,
// and how esptool/Web Serial errors become the session's error classes.
import { beforeEach, describe, expect, it } from 'vitest';
import { EsptoolFlasher, FLASH_BAUD, ROM_BAUD } from './esptool-flasher';
import { md5Hex } from './md5';
import { wasOpened } from './serial-access';
import { PortLostError, PortOpenError, SyncError, VerifyError, type WriteRequest } from './update-session';

class FakePort extends EventTarget {
  readable: object | null = null;
  openError: unknown = null;
  opens = 0;
  closes = 0;
  async open(): Promise<void> {
    this.opens++;
    if (this.openError) throw this.openError;
    this.readable = {};
  }
  async close(): Promise<void> {
    this.closes++;
    this.readable = null;
  }
  asPort(): SerialPort {
    return this as unknown as SerialPort;
  }
}

class ESPError extends Error {}

interface LoaderOpts {
  transport: { device: FakePort };
  baudrate: number;
  romBaudrate: number;
}

/** Per test: how main() and writeFlash() behave, by attempt. */
let mainBehaviour: ((attempt: number, port: FakePort) => Promise<void>) | null;
let writeBehaviour: ((port: FakePort) => Promise<void>) | null;
let loaders: LoaderOpts[];
let writes: Record<string, unknown>[];
let afters: string[];

const fakeLib = {
  ESPError,
  Transport: class {
    readonly device: FakePort;
    constructor(device: FakePort) {
      this.device = device;
    }
    async disconnect(): Promise<void> {
      if (this.device.readable) await this.device.close();
    }
  },
  ESPLoader: class {
    readonly o: LoaderOpts;
    constructor(o: LoaderOpts) {
      this.o = o;
      loaders.push(o);
    }
    async main(mode: string): Promise<string> {
      expect(mode).toBe('default_reset');
      await this.o.transport.device.open();
      await mainBehaviour?.(loaders.length, this.o.transport.device);
      return 'ESP32';
    }
    async writeFlash(opts: Record<string, unknown>): Promise<void> {
      writes.push(opts);
      (opts.reportProgress as (i: number, w: number, t: number) => void)(0, 1, 1);
      await writeBehaviour?.(this.o.transport.device);
    }
    async after(mode: string): Promise<void> {
      afters.push(mode);
    }
  },
};

const flasher = () => new EsptoolFlasher({ load: async () => fakeLib as never });
const REQ: WriteRequest = {
  fileArray: [{ data: new Uint8Array([1, 2]), address: 0x1000 }],
  flashMode: 'keep',
  flashFreq: 'keep',
  flashSize: 'keep',
  eraseAll: false,
  compress: true,
};

beforeEach(() => {
  mainBehaviour = null;
  writeBehaviour = null;
  loaders = [];
  writes = [];
  afters = [];
});

describe('EsptoolFlasher', () => {
  it('connects at 460800 with the ROM sync at 115200, and writes with the session options', async () => {
    const port = new FakePort();
    const f = flasher();
    await f.connect(port.asPort());
    expect(loaders.map((l) => [l.baudrate, l.romBaudrate])).toEqual([[FLASH_BAUD, ROM_BAUD]]);
    expect(wasOpened(port.asPort())).toBe(true);

    const progress: number[][] = [];
    await f.write(REQ, (...a) => progress.push(a));
    expect(writes[0]).toMatchObject({ flashMode: 'keep', flashFreq: 'keep', flashSize: 'keep', eraseAll: false, compress: true });
    expect(writes[0].fileArray).toBe(REQ.fileArray);
    expect(writes[0].calculateMD5Hash).toBe(md5Hex);
    expect(progress).toEqual([[0, 1, 1]]);

    await f.hardReset();
    expect(afters).toEqual(['hard_reset']);
    await f.release();
    expect(port.readable).toBeNull();
  });

  it('closes a port left open before esptool-js opens it', async () => {
    const port = new FakePort();
    port.readable = {};
    await flasher().connect(port.asPort());
    expect(port.closes).toBe(1);
    expect(port.opens).toBe(1);
  });

  it('an open() failure is a PortOpenError carrying the DOMException, with no retry', async () => {
    const port = new FakePort();
    const err = new DOMException('Failed to open serial port.', 'NetworkError');
    port.openError = err;
    const e = await flasher().connect(port.asPort()).catch((x) => x);
    expect(e).toBeInstanceOf(PortOpenError);
    expect((e as PortOpenError).openError).toBe(err);
    expect(loaders).toHaveLength(1);
    expect(wasOpened(port.asPort())).toBe(false);
  });

  it('a failure at 460800 retries once at 115200', async () => {
    mainBehaviour = async (attempt) => {
      if (attempt === 1) throw new ESPError('Failed to change baud');
    };
    const port = new FakePort();
    await flasher().connect(port.asPort());
    expect(loaders.map((l) => l.baudrate)).toEqual([FLASH_BAUD, ROM_BAUD]);
  });

  it('two sync failures are a SyncError', async () => {
    mainBehaviour = async () => {
      throw new ESPError('Failed to connect with the device');
    };
    const e = await flasher().connect(new FakePort().asPort()).catch((x) => x);
    expect(e).toBeInstanceOf(SyncError);
    expect(loaders).toHaveLength(2);
  });

  it('an MD5 mismatch is a VerifyError', async () => {
    writeBehaviour = async () => {
      throw new ESPError('MD5 of file does not match data in flash!');
    };
    const f = flasher();
    await f.connect(new FakePort().asPort());
    await expect(f.write(REQ, () => {})).rejects.toBeInstanceOf(VerifyError);
  });

  it('the cable pulled mid-write is a PortLostError', async () => {
    writeBehaviour = async (port) => {
      port.dispatchEvent(new Event('disconnect'));
      throw new ESPError('Timeout');
    };
    const f = flasher();
    await f.connect(new FakePort().asPort());
    await expect(f.write(REQ, () => {})).rejects.toBeInstanceOf(PortLostError);
  });

  it('any other write error is passed through (the session maps it to write)', async () => {
    const boom = new ESPError('Failed to write to target RAM');
    writeBehaviour = async () => {
      throw boom;
    };
    const f = flasher();
    await f.connect(new FakePort().asPort());
    await expect(f.write(REQ, () => {})).rejects.toBe(boom);
  });
});
