import { type GaiaballClient, type StatusDetail } from '../ble/gaiaball-client.ts';
import { bleErrorMessage, lockBadgeText, lockStateFrom, unlockResultMessage, type LockState } from '../ble/unlock-state.ts';
import { decorateInfo } from './info.ts';
import { compareVersions, type InstalledVersion } from '../firmware/compare.ts';
import { EsptoolFlasher } from '../firmware/esptool-flasher.ts';
import { mountFirmwareStatus, type FirmwareStatus } from '../firmware/firmware-status.ts';
import { CONNECT_BLE, CONNECT_USB, NO_WEB_SERIAL } from '../firmware/messages.ts';
import { fetchLatestManifest, type LatestManifest } from '../firmware/release-source.ts';
import {
  classifyOpenError,
  classifyRequestPortError,
  detectHostPlatform,
  wasOpened,
  type HostPlatform,
  type OpenFailure,
} from '../firmware/serial-access.ts';
import { readSerialVersion } from '../firmware/serial-version.ts';
import { openUpdateDialog, type UpdateDialog } from '../firmware/update-dialog.ts';
import {
  UpdateSession,
  isFirmwareUpdateActive,
  type Flasher,
  type PartSource,
  type UpdateKind,
} from '../firmware/update-session.ts';
import { decodeFirmwareVersion } from '../protocol/tlv.ts';

// Factory reset (0x12) is intentionally NOT exposed here: too dangerous for a bench panel.
const COMMANDS: { label: string; opcode: number; confirm?: string }[] = [
  { label: 'Zerar orientação', opcode: 0x10 },
  { label: 'Calibrar montagem', opcode: 0x14, confirm: 'Calibrar a montagem agora? Mantenha o globo parado na posição de referência.' },
  { label: 'Salvar no dispositivo', opcode: 0x11 },
  { label: 'Reiniciar', opcode: 0x13, confirm: 'Reiniciar o dispositivo? A conexão será perdida.' },
];

/** CommandGate::kLockoutMs: after 5 wrong PINs the ball refuses new ones for this long. */
const LOCKOUT_MS = 30_000;

/** What the panel needs from the browser; tests pass doubles. */
export interface ConnectionPanelDeps {
  /** navigator.serial, or undefined when the browser has no Web Serial (FR-020). */
  serial?: Serial;
  fetchManifest?: (signal?: AbortSignal) => Promise<LatestManifest>;
  readVersion?: typeof readSerialVersion;
  platform?: HostPlatform;
  /** One flasher per update session; defaults to esptool-js. */
  createFlasher?: () => Flasher;
  /** Where the firmware parts come from; defaults to the release mirror. */
  partSource?: PartSource;
  sha256?: (data: Uint8Array) => Promise<string>;
}

/** USB-UART bridges used on ESP32 dev boards: Silicon Labs CP210x and WCH CH34x/CH910x. */
const SERIAL_FILTERS: SerialPortFilter[] = [{ usbVendorId: 0x10c4 }, { usbVendorId: 0x1a86 }];

export function mountConnectionPanel(root: HTMLElement, client: GaiaballClient, deps: ConnectionPanelDeps = {}): void {
  root.innerHTML = `
    <h2>Conexão</h2>
    <div class="row"><button data-act="toggle" type="button" class="primary">${CONNECT_BLE}</button>
      <span data-el="status" class="status">Desconectado</span></div>
    <div class="row" data-info="PIN de 4 dígitos que desbloqueia comandos e escritas de configuração nesta conexão (padrão de fábrica: 1234). O desbloqueio expira ao desconectar. Ao lado do botão aparece o que a bola informa: Bloqueada, Desbloqueada ou Bloqueada por 30 s (depois de 5 PINs errados seguidos). Firmware antigo não informa: nele, com PIN errado, os comandos são silenciosamente ignorados."><input data-el="pin" type="password" inputmode="numeric" maxlength="4"
      pattern="[0-9]{4}" placeholder="PIN" autocomplete="off" aria-label="PIN" />
      <button data-act="unlock" type="button">Desbloquear</button>
      <span data-el="lock" class="lock-state" hidden></span></div>
    <div class="row" data-el="cmds" data-info="Comandos enviados à bola (exigem desbloqueio). “Zerar orientação” define a postura atual como referência (e, na navegação, leva o globo ao ponto de referência — ou ao ponto da âncora, se houver uma ativa: o site do GaiaSenses ancora a bola com o comando 0x17 ao conectar). O zero não é gravado, e não precisa: a bola é ligada apoiada numa superfície plana e essa postura do boot já é a referência (não existe uma “frente” marcada, o movimento é relativo a ela). Zerar só serve para trocar a referência sem religar, com a bola parada na superfície; “Calibrar montagem” grava como a placa está montada dentro do globo; “Salvar no dispositivo” persiste a configuração na memória NVS; “Reiniciar” reinicia o firmware."></div>
    <p class="msg" data-el="msg" role="status"></p>
    <h3>Firmware</h3>
    <div class="row"><button data-act="usb" type="button">${CONNECT_USB}</button></div>
    <p class="fw-hint" data-el="no-serial" hidden>${NO_WEB_SERIAL}</p>`;
  const q = <T extends HTMLElement>(sel: string): T => root.querySelector<T>(sel)!;
  const toggle = q<HTMLButtonElement>('[data-act=toggle]');
  const unlock = q<HTMLButtonElement>('[data-act=unlock]');
  const pin = q<HTMLInputElement>('[data-el=pin]');
  const statusEl = q('[data-el=status]');
  const msg = q('[data-el=msg]');
  const lock = q('[data-el=lock]');
  const gated: (HTMLButtonElement | HTMLInputElement)[] = [unlock, pin];

  const report = (text: string): void => { msg.textContent = text; };
  const run = async (fn: () => Promise<void>, ok: string): Promise<void> => {
    try { await fn(); report(ok); }
    catch (e) { report(bleErrorMessage(e)); }
  };
  /** What the ball says about this connection (TLV 0x37); hidden when it cannot tell or the link is down. */
  let lockoutEnd: ReturnType<typeof setTimeout> | undefined;
  const showLock = (state: LockState): void => {
    // The ball's window runs from the last wrong PIN it COMPARED; the ones it refuses during the
    // lockout do not move it, so an answer that finds the window already open keeps its end.
    if (state === 'locked-out' && lockoutEnd !== undefined) return;
    clearTimeout(lockoutEnd);
    lockoutEnd = undefined;
    lock.textContent = lockBadgeText(state);
    lock.dataset.state = state;
    lock.hidden = state === 'unknown';
    if (state === 'locked-out') lockoutEnd = setTimeout(() => { lockoutEnd = undefined; showLock('locked'); }, LOCKOUT_MS);
  };

  for (const c of COMMANDS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = c.label;
    b.addEventListener('click', () => {
      if (c.confirm && !confirm(c.confirm)) return;
      void run(() => client.sendCommand(c.opcode), `${c.label}: enviado.`);
    });
    q('[data-el=cmds]').appendChild(b);
    gated.push(b);
  }
  decorateInfo(root);

  const render = (d: StatusDetail): void => {
    toggle.textContent = d.connected ? 'Desconectar' : CONNECT_BLE;
    statusEl.textContent = d.connected ? `Conectado: ${d.name ?? 'dispositivo'}` : 'Desconectado';
    for (const el of gated) el.disabled = !d.connected;
    if (!d.connected) showLock('unknown'); // the unlock dies with the connection
  };

  toggle.addEventListener('click', () => {
    if (client.connected) { client.disconnect(); return; }
    toggle.disabled = true;
    statusEl.textContent = 'Conectando…';
    report('');
    void run(() => client.connect(), 'Conectado.').finally(() => {
      toggle.disabled = false;
      render({ connected: client.connected, name: client.deviceName });
    });
  });
  unlock.addEventListener('click', () => {
    void (async () => {
      try {
        const state = await client.unlock(pin.value);
        showLock(state);
        report(unlockResultMessage(state));
      } catch (e) {
        report(bleErrorMessage(e));
      }
    })();
  });
  // Every configuration read (automatic on connect, Aplicar's read-back) carries the state.
  client.addEventListener('config', (ev) => showLock(lockStateFrom((ev as CustomEvent<Map<number, DataView>>).detail)));
  client.addEventListener('status', (ev) => render((ev as CustomEvent<StatusDetail>).detail));
  render({ connected: false, name: null });

  mountFirmwareSection(root, client, deps, () => toggle.click());
}

/**
 * The Firmware block (specs/002-firmware-ota-update, US2): the version the ball reports over BLE
 * (TLV 0x38) or USB ("GB?VER"), compared with the latest release. USB only reads the version and
 * updates; everything else stays on BLE.
 */
function mountFirmwareSection(
  root: HTMLElement,
  client: GaiaballClient,
  deps: ConnectionPanelDeps,
  connectBle: () => void,
): FirmwareStatus {
  const serial = 'serial' in deps ? deps.serial : (navigator as Navigator & { serial?: Serial }).serial;
  const fetchManifest = deps.fetchManifest ?? fetchLatestManifest;
  const readVersion = deps.readVersion ?? readSerialVersion;
  const platform = deps.platform ?? detectHostPlatform();

  const usbBtn = root.querySelector<HTMLButtonElement>('[data-act=usb]')!;
  const noSerial = root.querySelector<HTMLElement>('[data-el=no-serial]')!;
  usbBtn.hidden = !serial;
  noSerial.hidden = !!serial;

  const fw = mountFirmwareStatus(root, { serialSupported: !!serial, platform });
  let manifest = fetchManifest(); // once per page load, and again on Tentar de novo
  let installed: InstalledVersion | null = null;
  /** The ball read over USB: kept for the update (US3) and preferred over BLE readings. */
  let usbPort: SerialPort | null = null;

  const refresh = async (): Promise<void> => {
    const reading = installed;
    if (!reading) return;
    const latest = await manifest;
    if (installed !== reading) return; // a newer reading took over meanwhile
    fw.show(
      compareVersions(reading, latest.state === 'ok' ? latest.manifest : null),
      reading.transport,
      latest.state === 'unavailable' ? latest.reason : undefined,
    );
  };

  const fail = (reason: OpenFailure, port: SerialPort | null): void => {
    const guide = fw.showFailure(reason);
    guide?.on('retry', () => void connectUsb(port ?? undefined));
    guide?.on('pick-again', () => void connectUsb());
  };

  /** Picks a port (or reuses `port`, with no picker), reads its version and closes it. */
  async function connectUsb(port?: SerialPort): Promise<void> {
    if (!serial) return;
    let p = port;
    if (!p) {
      try {
        p = await serial.requestPort({ filters: SERIAL_FILTERS });
      } catch (e) {
        fail(classifyRequestPortError(e), null);
        return;
      }
    }
    fw.showReading();
    usbBtn.disabled = true;
    try {
      const r = await readVersion(p);
      usbPort = p;
      installed = { transport: 'usb', version: r.version, protocol: r.protocol, readAt: new Date() };
      await refresh();
    } catch (e) {
      fail(classifyOpenError(e, { os: platform.os, openedBefore: wasOpened(p) }), p);
    } finally {
      usbBtn.disabled = false;
    }
  }

  usbBtn.addEventListener('click', () => void connectUsb());
  fw.on('connect-usb', () => void connectUsb());
  fw.on('connect-ble', connectBle);
  fw.on('retry-manifest', () => {
    manifest = fetchManifest();
    void refresh();
  });

  // ---- update over USB (US3) ------------------------------------------------------------------
  const createFlasher = deps.createFlasher ?? (() => new EsptoolFlasher({ log: (l) => console.debug(`[esptool] ${l}`) }));
  let session: UpdateSession | null = null;
  let dialog: UpdateDialog | null = null;
  let unsubscribe: (() => void) | null = null;
  /** Set by Reconectar por Bluetooth: the next config read confirms the version. */
  let confirmOverBle = false;

  /** While a session runs, nothing else may start one or open the port (FR-015). */
  const syncBusy = (): void => {
    const busy = isFirmwareUpdateActive();
    fw.setBusy(busy);
    usbBtn.disabled = busy;
  };

  /** The authorized port of the ball: the same object if Chrome still lists it, else one with the same USB ids. */
  const findAuthorizedPort = async (ref: SerialPort): Promise<SerialPort | null> => {
    if (!serial) return null;
    const ports = await serial.getPorts();
    if (ports.includes(ref)) return ref;
    const want = ref.getInfo();
    return (
      ports.find((p) => {
        const info = p.getInfo();
        return info.usbVendorId === want.usbVendorId && info.usbProductId === want.usbProductId;
      }) ?? null
    );
  };

  const closeUpdate = (): void => {
    unsubscribe?.();
    session?.end();
    dialog?.close();
    session = null;
    dialog = null;
    unsubscribe = null;
    confirmOverBle = false;
    syncBusy();
  };

  /** The version read back after the reboot closes the session and refreshes the block (FR-016, FR-017). */
  const confirmed = (version: string | null, transport: 'ble' | 'usb', protocol: number | null): void => {
    session?.confirm(version);
    installed = { transport: usbPort ? 'usb' : transport, version, protocol, readAt: new Date() };
    void refresh();
  };

  /** Reconectar por USB: the authorized port, no picker (or the picker, after guide B). */
  async function reconnectUsb(pick: boolean): Promise<void> {
    const s = session;
    const d = dialog;
    if (!s || !d || !serial) return;
    let port: SerialPort | null;
    if (pick) {
      try {
        port = await serial.requestPort({ filters: SERIAL_FILTERS });
      } catch (e) {
        d.showProblem(classifyRequestPortError(e));
        return;
      }
    } else {
      port = await findAuthorizedPort(s.port);
      if (!port) {
        d.showProblem('no-port');
        return;
      }
    }
    s.beginConfirm();
    try {
      const r = await readVersion(port);
      if (session !== s) return;
      usbPort = port;
      confirmed(r.version, 'usb', r.protocol);
    } catch (e) {
      if (session !== s) return;
      s.cancelConfirm();
      d.showProblem(classifyOpenError(e, { os: platform.os, openedBefore: wasOpened(port) }));
    }
  }

  /** Reconectar por Bluetooth: connect, and confirm on the config read that follows. */
  const reconnectBle = (): void => {
    const s = session;
    if (!s) return;
    confirmOverBle = true;
    s.beginConfirm();
    client.connect().catch(() => {
      if (session !== s || !confirmOverBle) return;
      confirmOverBle = false;
      s.cancelConfirm();
    });
  };

  /** Tentar de novo: the cable may have been pulled and plugged back, so look the port up again. */
  const retryUpdate = async (): Promise<void> => {
    const s = session;
    if (!s) return;
    const port = await findAuthorizedPort(s.port);
    void s.retry(port ?? undefined);
  };

  async function openUpdate(kind: UpdateKind): Promise<void> {
    if (session || !usbPort || !installed) return;
    const latest = await manifest;
    if (latest.state !== 'ok' || session || !usbPort || !installed) return;
    const s = new UpdateSession({
      manifest: latest.manifest,
      kind,
      port: usbPort,
      flasher: createFlasher(),
      partSource: deps.partSource,
      sha256: deps.sha256,
      platform,
    });
    const d = openUpdateDialog({ comparison: compareVersions(installed, latest.manifest), kind, platform });
    session = s;
    dialog = d;
    unsubscribe = s.subscribe((state) => {
      d.setState(state);
      syncBusy();
    });
    d.on('start', () => void s.start());
    d.on('cancel', closeUpdate);
    d.on('close', closeUpdate);
    d.on('retry', () => void retryUpdate());
    d.on('reconnect-usb', () => void reconnectUsb(false));
    d.on('pick-port', () => void reconnectUsb(true));
    d.on('reconnect-ble', reconnectBle);
  }

  fw.on('update', () => void openUpdate('update'));
  fw.on('reinstall', () => void openUpdate('reinstall'));

  client.addEventListener('config', (ev) => {
    const version = decodeFirmwareVersion((ev as CustomEvent<Map<number, DataView>>).detail);
    if (confirmOverBle && session) {
      confirmOverBle = false;
      confirmed(version, 'ble', null);
      return;
    }
    if (usbPort) return; // the USB reading wins: it is the port an update would use
    installed = { transport: 'ble', version, protocol: null, readAt: new Date() };
    void refresh();
  });
  client.addEventListener('status', (ev) => {
    const { connected } = (ev as CustomEvent<StatusDetail>).detail;
    fw.setBleConnected(connected);
    if (!connected && !usbPort) {
      installed = null;
      fw.reset();
    }
  });
  // Unplugging the cable forgets the USB reading.
  serial?.addEventListener?.('disconnect', (ev) => {
    if (usbPort && (ev as Event & { target: unknown }).target === usbPort) {
      usbPort = null;
      installed = null;
      fw.reset();
    }
  });
  return fw;
}
