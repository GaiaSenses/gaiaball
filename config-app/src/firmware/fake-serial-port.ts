// A Web Serial port double for tests: real streams, recorded writes and signals, and hooks to
// answer writes or fail open(). Never imported by the app.

export class FakeSerialPort {
  readable: ReadableStream<Uint8Array> | null = null;
  writable: WritableStream<Uint8Array> | null = null;
  openCalls: SerialOptions[] = [];
  closeCalls = 0;
  signals: SerialOutputSignals[] = [];
  written: string[] = [];
  /** Errors thrown by the next open() calls, in order (null = succeed). */
  openErrors: (unknown | null)[] = [];
  /** Called for every write; return text to push back to the reader. */
  onWrite: ((text: string) => string | void) | null = null;
  info: SerialPortInfo = { usbVendorId: 0x10c4, usbProductId: 0xea60 };
  private ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;

  async open(options: SerialOptions): Promise<void> {
    if (this.openErrors.length) {
      const err = this.openErrors.shift();
      if (err) throw err;
    }
    if (this.readable || this.writable) throw new DOMException('The port is already open.', 'InvalidStateError');
    this.openCalls.push(options);
    this.readable = new ReadableStream<Uint8Array>({ start: (c) => void (this.ctrl = c) });
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        const text = new TextDecoder().decode(chunk);
        this.written.push(text);
        const answer = this.onWrite?.(text);
        if (answer) queueMicrotask(() => this.push(answer));
      },
    });
  }

  async close(): Promise<void> {
    if (!this.readable && !this.writable) throw new DOMException('The port is already closed.', 'InvalidStateError');
    if (this.readable?.locked || this.writable?.locked) throw new TypeError('Cannot close a locked stream');
    this.readable = null;
    this.writable = null;
    this.ctrl = null;
    this.closeCalls++;
  }

  async setSignals(signals: SerialOutputSignals): Promise<void> {
    this.signals.push(signals);
  }

  getInfo(): SerialPortInfo {
    return this.info;
  }

  get isOpen(): boolean {
    return this.readable !== null;
  }

  /** Sends text from the "ball" to the page. */
  push(text: string): void {
    try {
      this.ctrl?.enqueue(new TextEncoder().encode(text));
    } catch {
      // stream already cancelled
    }
  }

  /** Makes the readable stream error, like a cable pulled out. */
  fail(err: unknown = new DOMException('The device has been lost.', 'NetworkError')): void {
    this.ctrl?.error(err);
  }

  asPort(): SerialPort {
    return this as unknown as SerialPort;
  }
}
