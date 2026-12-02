// The "Firmware" block of the Conexão panel: the installed version against the latest release
// (contracts/ui-messages.md), what to do next, and USB failures (with the Linux guide, FR-019a).
import type { VersionComparison } from './compare';
import { button, el } from './dom';
import { renderFailure } from './failure-view';
import type { LinuxSerialGuide } from './linux-serial-guide';
import {
  ADVANCED,
  BLE_NEEDS_USB,
  CONNECT_BLE,
  CONNECT_USB,
  NO_WEB_SERIAL,
  READING_VERSION,
  REINSTALL,
  RETRY,
  SCHEMA_TOO_NEW,
  UPDATE,
  USB_ONLY_NOTE,
  renderRich,
  versionMessage,
  type FailureReason,
} from './messages';
import type { HostPlatform } from './serial-access';

export type FirmwareStatusEvent = 'connect-usb' | 'connect-ble' | 'retry-manifest' | 'update' | 'reinstall';

export interface FirmwareStatus {
  showReading(): void;
  /** `unavailableReason` refines the `unavailable` state (e.g. 'schema' → reload the page). */
  show(c: VersionComparison, transport: 'ble' | 'usb', unavailableReason?: string): void;
  setBleConnected(connected: boolean): void;
  /** USB failure; on Linux, port-denied/no-port mount the guide and return it. */
  showFailure(reason: FailureReason): LinuxSerialGuide | null;
  clearFailure(): void;
  reset(): void;
  /** Disables the update/reinstall buttons while an update session runs (FR-015). */
  setBusy(busy: boolean): void;
  on(event: FirmwareStatusEvent, cb: () => void): void;
}

export interface FirmwareStatusOptions {
  serialSupported: boolean;
  platform: HostPlatform;
}

export function mountFirmwareStatus(root: HTMLElement, opts: FirmwareStatusOptions): FirmwareStatus {
  const handlers = new Map<FirmwareStatusEvent, (() => void)[]>();
  const emit = (e: FirmwareStatusEvent) => () => (handlers.get(e) ?? []).forEach((cb) => cb());

  const block = el('div', { class: 'fw-block', 'data-el': 'fw' });
  const msg = el('p', { class: 'fw-msg', 'data-el': 'fw-msg', role: 'status' });
  const next = el('div', { class: 'fw-next', 'data-el': 'fw-next' });
  const usbOnly = el('div', { class: 'fw-note', 'data-el': 'fw-usb-only' });
  const problem = el('div', { class: 'fw-problem', 'data-el': 'fw-problem', role: 'alert' });
  usbOnly.hidden = true;
  block.append(msg, next, usbOnly, problem);
  root.append(block);

  let transport: 'ble' | 'usb' | null = null;
  let bleConnected = false;
  let guide: LinuxSerialGuide | null = null;
  let busy = false;
  /** The update/reinstall buttons currently shown (FR-012, FR-013). */
  let flashButtons: HTMLButtonElement[] = [];

  const renderUsbOnly = (): void => {
    usbOnly.hidden = !(transport === 'usb' && !bleConnected);
  };
  usbOnly.append(el('p', {}, USB_ONLY_NOTE), button(CONNECT_BLE, emit('connect-ble')));

  const clearFailure = (): void => {
    guide?.destroy();
    guide = null;
    problem.replaceChildren();
  };

  return {
    showReading() {
      clearFailure();
      next.replaceChildren();
      msg.textContent = READING_VERSION;
    },

    show(c, t, unavailableReason) {
      clearFailure();
      transport = t;
      msg.replaceChildren();
      renderRich(msg, versionMessage(c));
      next.replaceChildren();
      if (c.state === 'unavailable') {
        if (unavailableReason === 'schema') next.append(el('p', { class: 'fw-hint' }, SCHEMA_TOO_NEW));
        next.append(button(RETRY, emit('retry-manifest')));
      } else if (t === 'ble' && (c.state === 'outdated' || c.state === 'unknown')) {
        if (opts.serialSupported) {
          next.append(el('p', { class: 'fw-hint' }, BLE_NEEDS_USB), button(CONNECT_USB, emit('connect-usb')));
        } else {
          next.append(el('p', { class: 'fw-hint' }, NO_WEB_SERIAL));
        }
      }
      // Flashing is USB only (FR-013), and never offered for a newer local build (FR-012b).
      flashButtons = [];
      if (t === 'usb' && (c.state === 'outdated' || c.state === 'unknown')) {
        flashButtons = [button(UPDATE, emit('update'), 'primary')];
        next.append(flashButtons[0]);
      } else if (t === 'usb' && c.state === 'up-to-date') {
        flashButtons = [button(REINSTALL, emit('reinstall'))];
        const advanced = el('details');
        advanced.append(el('summary', {}, ADVANCED), flashButtons[0]);
        next.append(advanced);
      }
      for (const b of flashButtons) b.disabled = busy;
      renderUsbOnly();
    },

    setBleConnected(connected) {
      bleConnected = connected;
      renderUsbOnly();
    },

    showFailure(reason) {
      clearFailure();
      if (msg.textContent === READING_VERSION) msg.textContent = '';
      guide = renderFailure(problem, reason, opts.platform);
      return guide;
    },

    clearFailure,

    reset() {
      clearFailure();
      transport = null;
      msg.textContent = '';
      next.replaceChildren();
      flashButtons = [];
      renderUsbOnly();
    },

    setBusy(b) {
      busy = b;
      for (const btn of flashButtons) btn.disabled = b;
    },

    on(event, cb) {
      const list = handlers.get(event) ?? [];
      list.push(cb);
      handlers.set(event, list);
    },
  };
}
