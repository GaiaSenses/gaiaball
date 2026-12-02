// @vitest-environment happy-dom
// The Conexão panel: the PIN result the ball confirms (TLV 0x37), the lock badge, and GATT errors in Portuguese.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountConnectionPanel } from './connection-panel';
import type { GaiaballClient } from '../ble/gaiaball-client';
import type { LockState } from '../ble/unlock-state';
import { TLV } from '../protocol/tlv';
import { FakeSerialPort } from '../firmware/fake-serial-port';
import type { LatestManifest } from '../firmware/release-source';
import type { Manifest } from '../firmware/manifest';
import type { HostPlatform } from '../firmware/serial-access';
import type { Flasher, PartSource, WriteRequest } from '../firmware/update-session';

class FakeClient extends EventTarget {
  connected = false;
  deviceName = 'Globo_1';
  pins: string[] = [];
  result: LockState | Error = 'unlocked';
  async unlock(pin: string): Promise<LockState> {
    this.pins.push(pin);
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
  async sendCommand(): Promise<void> {}
  status(connected: boolean): void {
    this.connected = connected;
    this.dispatchEvent(new CustomEvent('status', { detail: { connected, name: this.deviceName } }));
  }
  config(lock: number | null): void {
    const regs = new Map<number, DataView>([[TLV.imuNotifyHz, new DataView(new Uint8Array([50]).buffer)]]);
    if (lock !== null) regs.set(TLV.unlockState, new DataView(new Uint8Array([lock]).buffer));
    this.dispatchEvent(new CustomEvent('config', { detail: regs }));
  }
}

let root: HTMLElement;
let client: FakeClient;
const q = <T extends HTMLElement>(sel: string): T => root.querySelector<T>(sel)!;
const msg = (): string => q('[data-el=msg]').textContent!;
const badge = (): HTMLElement => q('[data-el=lock]');
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const unlockWith = async (pin: string): Promise<void> => {
  q<HTMLInputElement>('[data-el=pin]').value = pin;
  q('[data-act=unlock]').click();
  await settle();
};

/** navigator.serial double: requestPort answers from a queue, getPorts lists what was granted. */
class FakeSerial extends EventTarget {
  next: (FakeSerialPort | Error)[] = [];
  granted: FakeSerialPort[] = [];
  requests = 0;
  async requestPort(): Promise<SerialPort> {
    this.requests++;
    const n = this.next.shift();
    if (!n) throw new DOMException('No port selected by the user.', 'NotFoundError');
    if (n instanceof Error) throw n;
    if (!this.granted.includes(n)) this.granted.push(n);
    return n.asPort();
  }
  async getPorts(): Promise<SerialPort[]> {
    return this.granted.map((p) => p.asPort());
  }
}

function manifestAt(version: string): Manifest {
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
    parts: [],
  };
}

/** Records what the update session asked of the port; never touches a real one. */
class FakeFlasher implements Flasher {
  ports: SerialPort[] = [];
  writes: WriteRequest[] = [];
  resets = 0;
  releases = 0;
  /** Resolves write() when set; lets a test look at the page mid-write. */
  gate: Promise<void> | null = null;
  async connect(port: SerialPort): Promise<void> {
    this.ports.push(port);
  }
  async write(req: WriteRequest): Promise<void> {
    this.writes.push(req);
    await this.gate;
  }
  async hardReset(): Promise<void> {
    this.resets++;
  }
  async release(): Promise<void> {
    this.releases++;
  }
}

let serial: FakeSerial;
let fetchManifest: ReturnType<typeof vi.fn<(signal?: AbortSignal) => Promise<LatestManifest>>>;
let flasher: FakeFlasher;
const partSource: PartSource = { downloadParts: async () => [] };

function mountPanel(opts: { platform?: HostPlatform; serial?: FakeSerial | null } = {}): void {
  document.body.innerHTML = '<section id="c"></section>';
  root = document.getElementById('c')!;
  mountConnectionPanel(root, client as unknown as GaiaballClient, {
    serial: opts.serial === null ? undefined : ((opts.serial ?? serial) as unknown as Serial),
    fetchManifest,
    platform: opts.platform ?? { os: 'windows', chromiumBrandOnly: false },
    createFlasher: () => flasher,
    partSource,
  });
}

beforeEach(() => {
  client = new FakeClient();
  serial = new FakeSerial();
  flasher = new FakeFlasher();
  fetchManifest = vi.fn(async () => ({ state: 'ok', manifest: manifestAt('1.0.1') }) as LatestManifest);
  mountPanel();
  client.status(true);
});

describe('Desbloquear says what the ball answered', () => {
  it('confirms the unlock and shows the badge', async () => {
    await unlockWith('1234');
    expect(client.pins).toEqual(['1234']);
    expect(msg()).toMatch(/^Desbloqueada/);
    expect(badge().textContent).toBe('Desbloqueada');
    expect(badge().hidden).toBe(false);
    expect(badge().dataset.state).toBe('unlocked');
  });

  it('says the PIN is wrong, and when the ball stops accepting PINs', async () => {
    client.result = 'locked';
    await unlockWith('9999');
    expect(msg()).toMatch(/PIN incorreto/);
    expect(badge().textContent).toBe('Bloqueada');
    client.result = 'locked-out';
    await unlockWith('9999');
    expect(msg()).toMatch(/30 s/);
    expect(badge().textContent).toBe('Bloqueada por 30 s');
  });


  it('explains a GATT failure in Portuguese instead of the bare Chrome text', async () => {
    client.result = new DOMException('GATT operation failed for unknown reason.', 'NetworkError');
    await unlockWith('1234');
    expect(msg()).toMatch(/^A bola não respondeu pelo Bluetooth/);
    expect(msg()).toMatch(/desbloqueie outra vez/);
  });
});

describe('Conectar', () => {
  it('clears the previous message, so an old "Desbloqueada" never shows while connecting', async () => {
    await unlockWith('1234');
    client.status(false);
    (client as unknown as { connect: () => Promise<void> }).connect = () => new Promise(() => {});
    q('[data-act=toggle]').click();
    expect(msg()).toBe('');
    expect(q('[data-el=status]').textContent).toBe('Conectando…');
  });
});

describe('lock badge follows every configuration read and the link', () => {
  it('shows Bloqueada after the automatic read on connect, and clears on disconnect', () => {
    expect(badge().hidden).toBe(true);
    client.config(0);
    expect(badge().textContent).toBe('Bloqueada');
    expect(badge().hidden).toBe(false);
    client.config(1);
    expect(badge().textContent).toBe('Desbloqueada');
    client.status(false);
    expect(badge().hidden).toBe(true);
  });

  it('stays hidden when the read has no 0x37 (older firmware)', () => {
    client.config(null);
    expect(badge().hidden).toBe(true);
  });
});

describe('lockout badge', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('goes back to Bloqueada once the 30 s window is over', async () => {
    vi.useFakeTimers();
    client.result = 'locked-out';
    q<HTMLInputElement>('[data-el=pin]').value = '9999';
    q('[data-act=unlock]').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(badge().textContent).toBe('Bloqueada por 30 s');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(badge().textContent).toBe('Bloqueada por 30 s');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(badge().textContent).toBe('Bloqueada');
  });

  it('another refused PIN during the lockout does not extend it (the ball counts from the last wrong PIN it compared)', async () => {
    vi.useFakeTimers();
    client.result = 'locked-out';
    q<HTMLInputElement>('[data-el=pin]').value = '9999';
    q('[data-act=unlock]').click();
    await vi.advanceTimersByTimeAsync(20_000);
    q('[data-act=unlock]').click(); // refused without comparing: the window does not move
    await vi.advanceTimersByTimeAsync(10_000);
    expect(badge().textContent).toBe('Bloqueada');
  });

  it('a later answer wins over the pending switch', async () => {
    vi.useFakeTimers();
    client.result = 'locked-out';
    q<HTMLInputElement>('[data-el=pin]').value = '9999';
    q('[data-act=unlock]').click();
    await vi.advanceTimersByTimeAsync(0);
    client.status(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(badge().hidden).toBe(true);
  });
});

// ------------------------------------------------------------------ firmware (US2)

/** Visible text of an element: hidden subtrees skipped, whitespace collapsed. */
const visible = (el: Element | null): string => {
  if (!el) return '';
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll('[hidden]').forEach((h) => h.remove());
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
};
const fwText = (): string => visible(root.querySelector('[data-el=fw]'));
const fwButton = (label: string): HTMLButtonElement | undefined =>
  Array.from(root.querySelectorAll<HTMLButtonElement>('[data-el=fw] button, [data-act=usb]')).find(
    (b) => b.textContent === label && !b.closest('[hidden]') && !b.hidden,
  );
const usbButton = (): HTMLButtonElement => q<HTMLButtonElement>('[data-act=usb]');
const ascii = (t: string) => Array.from(t, (c) => c.charCodeAt(0));

function configWithVersion(version: string | null): void {
  const regs = new Map<number, DataView>([[TLV.imuNotifyHz, new DataView(new Uint8Array([50]).buffer)]]);
  if (version !== null) regs.set(TLV.firmwareVersion, new DataView(Uint8Array.from(ascii(version)).buffer));
  client.dispatchEvent(new CustomEvent('config', { detail: regs }));
}

function answeringPort(version = '1.0.1'): FakeSerialPort {
  const port = new FakeSerialPort();
  port.onWrite = (w) => (w === 'GB?VER\n' ? `GB VER ${version} PROTO 1\r\n` : undefined);
  return port;
}

const networkError = () => new DOMException('Failed to open serial port.', 'NetworkError');
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await settle();
};

describe('firmware version over BLE', () => {
  it('renders outdated when the ball reports 1.0.0 and 1.0.1 is published', async () => {
    configWithVersion('1.0.0');
    await flush();
    expect(fwText()).toContain('Firmware instalado: 1.0.0 · Mais recente: 1.0.1 — há uma atualização disponível.');
    expect(fwText()).toContain('Para atualizar, conecte a gaiaball pelo cabo USB.');
  });

  it('renders unknown when the config read has no 0x44', async () => {
    configWithVersion(null);
    await flush();
    expect(fwText()).toContain('Firmware instalado: versão desconhecida (anterior ao suporte a versões) · Mais recente: 1.0.1.');
  });

  it('a failed manifest renders unavailable, and the BLE panel keeps working', async () => {
    fetchManifest.mockResolvedValue({ state: 'unavailable', reason: 'network' });
    mountPanel();
    client.status(true);
    configWithVersion('1.0.0');
    await flush();
    expect(fwText()).toContain('Não foi possível consultar a versão mais recente');
    await unlockWith('1234');
    expect(msg()).toMatch(/^Desbloqueada/);
  });

  it('fetches the manifest once per page load, and again on Tentar de novo', async () => {
    fetchManifest.mockResolvedValue({ state: 'unavailable', reason: 'timeout' });
    fetchManifest.mockClear(); // count only this page load, not the beforeEach mount
    mountPanel();
    client.status(true);
    configWithVersion('1.0.0');
    configWithVersion('1.0.0');
    await flush();
    expect(fetchManifest).toHaveBeenCalledTimes(1);
    fetchManifest.mockResolvedValue({ state: 'ok', manifest: manifestAt('1.0.1') });
    fwButton('Tentar de novo')!.click();
    await flush();
    expect(fetchManifest).toHaveBeenCalledTimes(2);
    expect(fwText()).toContain('há uma atualização disponível');
  });
});

describe('Conectar por cabo USB', () => {
  it('is hidden, with the FR-020 note, when the browser has no Web Serial', () => {
    mountPanel({ serial: null });
    expect(usbButton().hidden).toBe(true);
    expect(visible(root)).toContain(
      'Para atualizar o firmware use Chrome, Edge ou Opera no computador. As demais funções continuam disponíveis por Bluetooth.',
    );
  });

  it('reads the version over USB, then closes the port so the update can open it', async () => {
    const port = answeringPort('1.0.1');
    serial.next = [port];
    usbButton().click();
    await flush();
    expect(fwText()).toContain('Firmware atualizado (1.0.1).');
    expect(port.closeCalls).toBe(1);
    expect(port.isOpen).toBe(false);
  });

  it('a USB reading wins over a later BLE read', async () => {
    serial.next = [answeringPort('1.0.0')];
    usbButton().click();
    await flush();
    configWithVersion('1.0.1');
    await flush();
    expect(fwText()).toContain('Firmware instalado: 1.0.0');
  });

  describe('USB only (FR-006a)', () => {
    const NOTE = 'Conectada pelo cabo USB: aqui você vê a versão e atualiza o firmware.';

    it('shows the note and Conectar (Bluetooth) until BLE connects', async () => {
      client.status(false);
      const connect = vi.fn(() => new Promise<void>(() => {}));
      (client as unknown as { connect: () => Promise<void> }).connect = connect;
      serial.next = [answeringPort('1.0.1')];
      usbButton().click();
      await flush();
      expect(fwText()).toContain(NOTE);
      const inNote = root.querySelector<HTMLButtonElement>('[data-el=fw-usb-only] button')!;
      expect(inNote.textContent).toBe('Conectar (Bluetooth)');
      inNote.click();
      expect(connect).toHaveBeenCalledTimes(1);
      client.status(true);
      expect(fwText()).not.toContain(NOTE);
    });

    it('is not shown when BLE is already connected', async () => {
      serial.next = [answeringPort('1.0.1')];
      usbButton().click();
      await flush();
      expect(fwText()).not.toContain(NOTE);
    });
  });

  describe('access failures (FR-019a)', () => {
    it('Linux, NetworkError on the first open → guide A; Tentar de novo then works', async () => {
      mountPanel({ platform: { os: 'linux', chromiumBrandOnly: false } });
      client.status(true);
      const port = answeringPort('1.0.1');
      port.openErrors = [networkError()];
      serial.next = [port];
      usbButton().click();
      await flush();
      expect(fwText()).toContain('O Linux não deu permissão para o navegador usar a porta USB');
      expect(fwText()).toContain('sudo usermod -aG dialout $USER');
      fwButton('Tentar de novo')!.click();
      await flush();
      expect(serial.requests).toBe(1); // same port, no picker
      expect(fwText()).toContain('Firmware atualizado (1.0.1).');
      expect(root.querySelector('.fw-guide')).toBeNull();
    });

    it('Linux, a port that opened before and now fails → port-busy, no guide', async () => {
      mountPanel({ platform: { os: 'linux', chromiumBrandOnly: false } });
      client.status(true);
      const port = answeringPort('1.0.1');
      serial.next = [port];
      usbButton().click();
      await flush();
      port.openErrors = [networkError()];
      serial.next = [port];
      usbButton().click();
      await flush();
      expect(fwText()).toContain('A porta USB está em uso por outro programa ou aba.');
      expect(root.querySelector('.fw-guide')).toBeNull();
    });

    it.each(['windows', 'macos'] as const)('%s, NetworkError → port-busy, never the Linux guide', async (os) => {
      mountPanel({ platform: { os, chromiumBrandOnly: false } });
      client.status(true);
      const port = answeringPort();
      port.openErrors = [networkError()];
      serial.next = [port];
      usbButton().click();
      await flush();
      expect(fwText()).toContain('A porta USB está em uso por outro programa ou aba.');
      expect(root.querySelector('.fw-guide')).toBeNull();
    });

    it('Linux, picker cancelled → guide B; Procurar de novo opens the picker again', async () => {
      mountPanel({ platform: { os: 'linux', chromiumBrandOnly: false } });
      client.status(true);
      serial.next = [];
      usbButton().click();
      await flush();
      expect(fwText()).toContain('Nenhuma gaiaball apareceu na lista');
      expect(fwText()).toContain('sudo apt remove brltty');
      serial.next = [answeringPort('1.0.1')];
      fwButton('Procurar de novo')!.click();
      await flush();
      expect(serial.requests).toBe(2);
      expect(fwText()).toContain('Firmware atualizado (1.0.1).');
    });

    it('Windows, picker cancelled → CP210x driver hint', async () => {
      serial.next = [];
      usbButton().click();
      await flush();
      expect(fwText()).toContain('Talvez falte o driver do chip CP2102 (Silicon Labs CP210x) — veja o guia.');
    });
  });
});

// ------------------------------------------------------------------ update over USB (US3)

describe('update flow (T053)', () => {
  const dialog = (): Element | null => document.querySelector('.fw-dialog');
  const dlgText = (): string => visible(dialog());
  const dlgButton = (label: string): HTMLButtonElement | undefined =>
    Array.from(dialog()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((b) => b.textContent === label);

  /** A ball on 1.0.0 over USB whose version answer follows `ball.version`. */
  async function usbBall(platform?: HostPlatform): Promise<{ port: FakeSerialPort; ball: { version: string } }> {
    if (platform) {
      mountPanel({ platform });
      client.status(true);
    }
    const ball = { version: '1.0.0' };
    const port = new FakeSerialPort();
    port.onWrite = (w) => (w === 'GB?VER\n' ? `GB VER ${ball.version} PROTO 1\r\n` : undefined);
    serial.next = [port];
    usbButton().click();
    await flush();
    return { port, ball };
  }

  async function updateToAwaitingReconnect(): Promise<{ port: FakeSerialPort; ball: { version: string } }> {
    const r = await usbBall();
    fwButton('Atualizar firmware')!.click();
    await flush();
    expect(dlgText()).toContain('Atualizar de 1.0.0 para 1.0.1?');
    dlgButton('Atualizar')!.click();
    await flush();
    expect(dlgText()).toContain('Reconecte a gaiaball para continuar.');
    r.ball.version = '1.0.1';
    return r;
  }

  it('Atualizar firmware → confirm → the session writes the picked port → Reconectar por USB → Pronto', async () => {
    const { port } = await updateToAwaitingReconnect();
    expect(flasher.ports).toEqual([port.asPort()]);
    expect(flasher.resets).toBe(1);
    expect(flasher.releases).toBe(1);

    dlgButton('Reconectar por USB')!.click();
    await flush();
    expect(serial.requests).toBe(1); // the authorized port was reused: no picker
    expect(dlgText()).toContain('Pronto! A gaiaball está com o firmware 1.0.1.');
    expect(fwText()).toContain('Firmware atualizado (1.0.1).');
    dlgButton('Fechar')!.click();
    expect(dialog()).toBeNull();
  });

  it('Reinstalar a versão atual runs the same flow', async () => {
    fetchManifest.mockResolvedValue({ state: 'ok', manifest: manifestAt('1.0.0') });
    mountPanel();
    client.status(true);
    await usbBall();
    fwButton('Reinstalar a versão atual')!.click();
    await flush();
    expect(dialog()!.querySelector('h3')!.textContent).toBe('Reinstalar a versão atual');
    dlgButton('Atualizar')!.click();
    await flush();
    expect(flasher.writes).toHaveLength(1);
  });

  it('Reconectar por Bluetooth confirms on the next config read', async () => {
    await updateToAwaitingReconnect();
    client.status(false); // the reboot dropped the BLE link
    const connect = vi.fn(async () => {
      client.status(true);
    });
    (client as unknown as { connect: () => Promise<void> }).connect = connect;
    dlgButton('Reconectar por Bluetooth')!.click();
    await flush();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(dlgText()).toContain('Conferindo a versão instalada…');
    configWithVersion('1.0.1');
    await flush();
    expect(dlgText()).toContain('Pronto! A gaiaball está com o firmware 1.0.1.');
    expect(fwText()).toContain('Firmware atualizado (1.0.1).');
  });

  it('a ball that comes back on the old version is a mismatch, with Tentar de novo', async () => {
    const { ball } = await updateToAwaitingReconnect();
    ball.version = '1.0.0';
    dlgButton('Reconectar por USB')!.click();
    await flush();
    expect(dlgText()).toContain('A gaiaball reconectou com a versão 1.0.0, mas era esperada 1.0.1.');
    expect(dlgButton('Tentar de novo')).toBeDefined();
  });

  it('a reconnect whose open() fails shows the failure and keeps the reconnect buttons', async () => {
    const { port } = await updateToAwaitingReconnect();
    port.openErrors = [networkError()];
    dlgButton('Reconectar por USB')!.click();
    await flush();
    expect(dlgText()).toContain('A porta USB está em uso por outro programa ou aba.');
    expect(dlgButton('Reconectar por USB')!.disabled).toBe(false);
  });

  it('Linux: a reconnect with no authorized port mounts guide B, whose Procurar de novo opens the picker', async () => {
    const { ball } = await usbBall({ os: 'linux', chromiumBrandOnly: false });
    fwButton('Atualizar firmware')!.click();
    await flush();
    dlgButton('Atualizar')!.click();
    await flush();
    ball.version = '1.0.1';
    serial.granted = []; // the port is gone from getPorts()
    dlgButton('Reconectar por USB')!.click();
    await flush();
    expect(dlgText()).toContain('Nenhuma gaiaball apareceu na lista');
    const other = answeringPort('1.0.1');
    serial.next = [other];
    Array.from(dialog()!.querySelectorAll<HTMLButtonElement>('.fw-guide button'))
      .find((b) => b.textContent === 'Procurar de novo')!
      .click();
    await flush();
    expect(serial.requests).toBe(2);
    expect(dlgText()).toContain('Pronto! A gaiaball está com o firmware 1.0.1.');
  });

  it('while the ball is being written, the update button is disabled and closing the tab asks first', async () => {
    let open!: () => void;
    flasher.gate = new Promise((r) => (open = r));
    await usbBall();
    fwButton('Atualizar firmware')!.click();
    await flush();
    dlgButton('Atualizar')!.click();
    await flush();
    expect(dlgText()).toContain('Gravando o firmware…');
    expect(fwButton('Atualizar firmware')!.disabled).toBe(true);
    expect(usbButton().disabled).toBe(true);
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    open();
    await flush();
    expect(dlgText()).toContain('Reconecte a gaiaball');
  });

  it('Cancelar closes the dialog without touching the ball', async () => {
    await usbBall();
    fwButton('Atualizar firmware')!.click();
    await flush();
    dlgButton('Cancelar')!.click();
    expect(dialog()).toBeNull();
    expect(flasher.ports).toHaveLength(0);
    expect(fwButton('Atualizar firmware')!.disabled).toBe(false);
  });
});
