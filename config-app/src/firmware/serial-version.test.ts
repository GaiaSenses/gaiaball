// Reading the firmware version over the USB serial port (contracts/firmware-version-channels.md).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSerialPort } from './fake-serial-port';
import { wasOpened } from './serial-access';
import { readSerialVersion } from './serial-version';

let port: FakeSerialPort;

beforeEach(() => {
  vi.useFakeTimers();
  port = new FakeSerialPort();
});

afterEach(() => {
  vi.useRealTimers();
});

const answerVersion = (text: string) => (port.onWrite = (w) => (w === 'GB?VER\n' ? text : undefined));

describe('readSerialVersion', () => {
  it('opens at 115200, clears DTR/RTS and asks GB?VER', async () => {
    answerVersion('\r\nGB VER 1.0.3 PROTO 1\r\n');
    const r = await readSerialVersion(port.asPort());
    expect(r).toEqual({ version: '1.0.3', protocol: 1 });
    expect(port.openCalls).toEqual([expect.objectContaining({ baudRate: 115200 })]);
    expect(port.signals).toContainEqual({ dataTerminalReady: false, requestToSend: false });
    expect(port.written[0]).toBe('GB?VER\n');
  });

  it('marks the port as opened right after open() succeeds, even without an answer', async () => {
    const p = readSerialVersion(port.asPort());
    await vi.advanceTimersByTimeAsync(0);
    expect(wasOpened(port.asPort())).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await p).toEqual({ version: null, protocol: null });
  });

  it('rethrows an open() rejection unchanged and does not mark the port', async () => {
    const err = new DOMException('Failed to open serial port.', 'NetworkError');
    port.openErrors = [err];
    await expect(readSerialVersion(port.asPort())).rejects.toBe(err);
    expect(wasOpened(port.asPort())).toBe(false);
  });

  it('repeats GB?VER every 250 ms until an answer', async () => {
    const p = readSerialVersion(port.asPort());
    await vi.advanceTimersByTimeAsync(1000);
    expect(port.written.filter((w) => w === 'GB?VER\n').length).toBe(5); // t = 0, 250, 500, 750, 1000
    port.push('GB VER 1.0.3 PROTO 1\n');
    expect(await p).toEqual({ version: '1.0.3', protocol: 1 });
    const before = port.written.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(port.written.length).toBe(before); // stopped asking
  });

  it('ignores log lines and finds the answer split across chunks', async () => {
    const p = readSerialVersion(port.asPort());
    await vi.advanceTimersByTimeAsync(0);
    port.push('[I][app] Gaiaball v2 booting\r\n[W][imu] not found\r\nGB VE');
    port.push('R 1.1.0-dev PRO');
    port.push('TO 1\r\n[I][ble] advertising\r\n');
    expect(await p).toEqual({ version: '1.1.0-dev', protocol: 1 });
  });

  it('does not accept a malformed reply', async () => {
    const p = readSerialVersion(port.asPort());
    await vi.advanceTimersByTimeAsync(0);
    port.push('GB VER 1.0 PROTO 1\r\nGB VER  PROTO\r\nxGB VER 1.0.3 PROTO 1\r\n');
    await vi.advanceTimersByTimeAsync(4000);
    expect(await p).toEqual({ version: null, protocol: null });
  });

  it('gives up after 4 s (firmware older than the query)', async () => {
    const p = readSerialVersion(port.asPort());
    await vi.advanceTimersByTimeAsync(3999);
    let done = false;
    void p.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual({ version: null, protocol: null });
  });

  describe('always closes the port, so esptool can open it again', () => {
    it('after an answer', async () => {
      answerVersion('GB VER 1.0.3 PROTO 1\r\n');
      await readSerialVersion(port.asPort());
      expect(port.closeCalls).toBe(1);
      expect(port.isOpen).toBe(false);
    });

    it('after the 4 s timeout', async () => {
      const p = readSerialVersion(port.asPort());
      await vi.advanceTimersByTimeAsync(4000);
      await p;
      expect(port.closeCalls).toBe(1);
      expect(port.isOpen).toBe(false);
    });

    it('after a read error (cable pulled)', async () => {
      const p = readSerialVersion(port.asPort());
      await vi.advanceTimersByTimeAsync(0);
      port.fail();
      expect(await p).toEqual({ version: null, protocol: null });
      expect(port.closeCalls).toBe(1);
      expect(port.isOpen).toBe(false);
    });

    it('and a second read on the same port works', async () => {
      answerVersion('GB VER 1.0.3 PROTO 1\r\n');
      await readSerialVersion(port.asPort());
      answerVersion('GB VER 1.0.4 PROTO 1\r\n');
      expect(await readSerialVersion(port.asPort())).toEqual({ version: '1.0.4', protocol: 1 });
      expect(port.openCalls.length).toBe(2);
      expect(port.closeCalls).toBe(2);
    });
  });
});
