// Reads the firmware version over USB serial (contracts/firmware-version-channels.md): open at
// 115200, ask "GB?VER" every 250 ms, take the first "GB VER <v> PROTO <n>" line, give up after 4 s.
// The port is ALWAYS closed afterwards: esptool-js opens it itself for the update.
import { markOpened } from './serial-access';

export const SERIAL_BAUD = 115200;
const REPLY = /^GB VER (\S{5,31}) PROTO (\d+)$/;
const QUERY = new TextEncoder().encode('GB?VER\n');

export interface SerialVersion {
  version: string | null;
  protocol: number | null;
}

const NO_ANSWER: SerialVersion = { version: null, protocol: null };

async function readReply(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<SerialVersion> {
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      return NO_ANSWER; // cable pulled or port lost
    }
    if (chunk.done) return NO_ANSWER;
    buf += decoder.decode(chunk.value, { stream: true });
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      const m = REPLY.exec(line);
      if (m) return { version: m[1], protocol: Number(m[2]) };
    }
    if (buf.length > 256) buf = buf.slice(-256); // a line that never ends is not the reply
  }
}

/**
 * Expects a closed port. Rethrows an open() rejection unchanged (the caller classifies it);
 * resolves { version: null } when the ball does not answer in time (older firmware).
 */
export async function readSerialVersion(
  port: SerialPort,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<SerialVersion> {
  const timeoutMs = opts.timeoutMs ?? 4000;
  const intervalMs = opts.intervalMs ?? 250;

  await port.open({ baudRate: SERIAL_BAUD });
  markOpened(port);

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    // Both lines released: with the DevKitC auto-reset circuit this keeps EN and IO0 high.
    await port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => {});
    if (!port.readable || !port.writable) return NO_ANSWER;
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    const w = writer;
    const ask = () => void w.write(QUERY).catch(() => {});
    ask();
    ticker = setInterval(ask, intervalMs);
    const timedOut = new Promise<SerialVersion>((resolve) => {
      deadline = setTimeout(() => resolve(NO_ANSWER), timeoutMs);
    });
    return await Promise.race([readReply(reader), timedOut]);
  } finally {
    clearInterval(ticker);
    clearTimeout(deadline);
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    writer?.releaseLock();
    await port.close().catch(() => {});
  }
}
