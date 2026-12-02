// @vitest-environment happy-dom
// The Firmware block: one message per VersionComparison state (contracts/ui-messages.md).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VersionComparison } from './compare';
import { mountFirmwareStatus, type FirmwareStatus } from './firmware-status';

/** Visible text: hidden subtrees are skipped, whitespace collapsed. */
const text = (el: Element | null): string => {
  if (!el) return '';
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll('[hidden]').forEach((h) => h.remove());
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
};
const cmp = (state: VersionComparison['state'], installed: string | null, latest: string | null): VersionComparison => ({
  state,
  installed,
  latest,
  settings: state === 'newer' || state === 'unavailable' ? null : 'kept',
});

let root: HTMLElement;
let fw: FirmwareStatus;

function mount(opts: Partial<Parameters<typeof mountFirmwareStatus>[1]> = {}): void {
  fw = mountFirmwareStatus(root, { serialSupported: true, platform: { os: 'windows', chromiumBrandOnly: false }, ...opts });
}

const msg = () => text(root.querySelector('[data-el=fw-msg]'));
const buttons = () => Array.from(root.querySelectorAll<HTMLButtonElement>('button')).filter((b) => !b.closest('[hidden]'));
const button = (label: string) => buttons().find((b) => b.textContent === label);

beforeEach(() => {
  root = document.createElement('div');
  document.body.appendChild(root);
  mount();
});

afterEach(() => root.remove());

describe('version messages, verbatim', () => {
  it.each([
    [cmp('outdated', '1.0.2', '1.0.3'), 'Firmware instalado: 1.0.2 · Mais recente: 1.0.3 — há uma atualização disponível.'],
    [cmp('unknown', null, '1.0.3'), 'Firmware instalado: versão desconhecida (anterior ao suporte a versões) · Mais recente: 1.0.3.'],
    [cmp('up-to-date', '1.0.3', '1.0.3'), 'Firmware atualizado (1.0.3).'],
    [
      cmp('newer', '1.1.0-dev', '1.0.3'),
      'Firmware instalado: 1.1.0-dev · Publicado: 1.0.3 — esta gaiaball tem uma versão mais nova que a publicada (build de desenvolvimento).',
    ],
    [
      cmp('unavailable', '1.0.2', null),
      'Firmware instalado: 1.0.2 · Não foi possível consultar a versão mais recente (sem internet ou serviço indisponível).',
    ],
    [
      cmp('unavailable', null, null),
      'Firmware instalado: versão desconhecida · Não foi possível consultar a versão mais recente (sem internet ou serviço indisponível).',
    ],
  ])('%#: %s', (c, expected) => {
    fw.show(c, 'ble');
    expect(msg()).toBe(expected);
  });

  it('puts the versions in bold', () => {
    fw.show(cmp('outdated', '1.0.2', '1.0.3'), 'ble');
    expect(Array.from(root.querySelectorAll('[data-el=fw-msg] strong')).map((s) => s.textContent)).toEqual(['1.0.2', '1.0.3']);
  });

  it('tells to reload the page when the manifest has a newer schema', () => {
    fw.show(cmp('unavailable', '1.0.2', null), 'ble', 'schema');
    expect(text(root)).toContain('Versão do Config-App antiga: recarregue a página.');
  });
});

describe('over BLE', () => {
  it.each(['outdated', 'unknown'] as const)('%s points to the USB cable', (state) => {
    const onUsb = vi.fn();
    fw.on('connect-usb', onUsb);
    fw.show(cmp(state, state === 'unknown' ? null : '1.0.2', '1.0.3'), 'ble');
    expect(text(root)).toContain('Para atualizar, conecte a gaiaball pelo cabo USB.');
    button('Conectar por cabo USB')!.click();
    expect(onUsb).toHaveBeenCalledTimes(1);
  });

  it('shows the FR-020 note instead when the browser has no Web Serial', () => {
    root.innerHTML = '';
    mount({ serialSupported: false });
    fw.show(cmp('outdated', '1.0.2', '1.0.3'), 'ble');
    expect(text(root)).toContain(
      'Para atualizar o firmware use Chrome, Edge ou Opera no computador. As demais funções continuam disponíveis por Bluetooth.',
    );
    expect(button('Conectar por cabo USB')).toBeUndefined();
  });

  it.each(['up-to-date', 'newer'] as const)('%s has no USB hint', (state) => {
    fw.show(cmp(state, '1.0.3', '1.0.3'), 'ble');
    expect(text(root)).not.toContain('Para atualizar, conecte');
  });

  it('never shows the flash buttons (FR-013)', () => {
    for (const state of ['outdated', 'unknown', 'up-to-date', 'newer', 'unavailable'] as const) {
      fw.show(cmp(state, '1.0.2', '1.0.3'), 'ble');
      expect(button('Atualizar firmware')).toBeUndefined();
      expect(button('Reinstalar a versão atual')).toBeUndefined();
    }
  });
});

describe('unavailable', () => {
  it('Tentar de novo refetches the manifest', () => {
    const onRetry = vi.fn();
    fw.on('retry-manifest', onRetry);
    fw.show(cmp('unavailable', '1.0.2', null), 'usb');
    button('Tentar de novo')!.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('USB-only note (FR-006a)', () => {
  const NOTE =
    'Conectada pelo cabo USB: aqui você vê a versão e atualiza o firmware. Para configurar a gaiaball, ver os sensores ou usar o áudio, conecte por Bluetooth.';

  it('shows on USB while BLE is not connected, with Conectar (Bluetooth)', () => {
    const onBle = vi.fn();
    fw.on('connect-ble', onBle);
    fw.show(cmp('up-to-date', '1.0.3', '1.0.3'), 'usb');
    expect(text(root)).toContain(NOTE);
    button('Conectar (Bluetooth)')!.click();
    expect(onBle).toHaveBeenCalledTimes(1);
  });

  it('hides once BLE connects, and comes back when it disconnects', () => {
    fw.show(cmp('up-to-date', '1.0.3', '1.0.3'), 'usb');
    fw.setBleConnected(true);
    expect(text(root)).not.toContain('Conectada pelo cabo USB');
    expect(button('Conectar (Bluetooth)')).toBeUndefined();
    fw.setBleConnected(false);
    expect(text(root)).toContain(NOTE);
  });

  it('is not shown for a BLE reading', () => {
    fw.show(cmp('up-to-date', '1.0.3', '1.0.3'), 'ble');
    expect(text(root)).not.toContain('Conectada pelo cabo USB');
  });
});

describe('reading and failures', () => {
  it('shows a reading message, then the result', () => {
    fw.showReading();
    expect(msg()).toBe('Consultando a versão do firmware…');
    fw.show(cmp('up-to-date', '1.0.3', '1.0.3'), 'usb');
    expect(msg()).toBe('Firmware atualizado (1.0.3).');
  });

  it('shows a USB failure with its hint, and clears it on the next result', () => {
    fw.showFailure('port-busy');
    expect(text(root)).toContain('A porta USB está em uso por outro programa ou aba.');
    expect(text(root)).toContain('Feche monitores seriais, IDEs ou outras abas do Config-App e tente de novo.');
    fw.show(cmp('up-to-date', '1.0.3', '1.0.3'), 'usb');
    expect(text(root)).not.toContain('A porta USB está em uso');
  });

  it('on Windows, no-port points to the CP210x driver and a data cable', () => {
    fw.showFailure('no-port');
    expect(text(root)).toContain('Nenhuma gaiaball apareceu na lista.');
    expect(text(root)).toContain('Talvez falte o driver do chip CP2102 (Silicon Labs CP210x) — veja o guia.');
    expect(text(root)).toContain('Use um cabo USB de dados (não só de carga).');
    expect(root.querySelector('.fw-guide')).toBeNull();
  });

  it('on Linux, port-denied mounts the guide and returns it', () => {
    root.innerHTML = '';
    mount({ platform: { os: 'linux', chromiumBrandOnly: false } });
    const guide = fw.showFailure('port-denied');
    expect(guide).not.toBeNull();
    expect(root.querySelector('.fw-guide')).not.toBeNull();
    expect(text(root)).toContain('sudo usermod -aG dialout $USER');
    fw.clearFailure();
    expect(root.querySelector('.fw-guide')).toBeNull();
  });

  it('reset() empties the block', () => {
    fw.show(cmp('outdated', '1.0.2', '1.0.3'), 'usb');
    fw.reset();
    expect(msg()).toBe('');
    expect(buttons().length).toBe(0);
  });
});

describe('update buttons (US3)', () => {
  it.each(['outdated', 'unknown'] as const)('USB + %s shows Atualizar firmware, which emits update', (state) => {
    const onUpdate = vi.fn();
    fw.on('update', onUpdate);
    fw.show(cmp(state, state === 'unknown' ? null : '1.0.2', '1.0.3'), 'usb');
    button('Atualizar firmware')!.click();
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(button('Reinstalar a versão atual')).toBeUndefined();
  });

  it('USB + up-to-date shows Reinstalar a versão atual only inside Opções avançadas (FR-012a)', () => {
    const onReinstall = vi.fn();
    fw.on('reinstall', onReinstall);
    fw.show(cmp('up-to-date', '1.0.3', '1.0.3'), 'usb');
    expect(button('Atualizar firmware')).toBeUndefined();
    const reinstall = button('Reinstalar a versão atual')!;
    const details = reinstall.closest('details')!;
    expect(details).not.toBeNull();
    expect(details.querySelector('summary')!.textContent).toBe('Opções avançadas');
    expect(details.open).toBe(false);
    reinstall.click();
    expect(onReinstall).toHaveBeenCalledTimes(1);
  });

  it.each(['newer', 'unavailable'] as const)('USB + %s shows neither (FR-012b)', (state) => {
    fw.show(cmp(state, '1.1.0-dev', state === 'newer' ? '1.0.3' : null), 'usb');
    expect(button('Atualizar firmware')).toBeUndefined();
    expect(button('Reinstalar a versão atual')).toBeUndefined();
  });

  it('setBusy disables the update buttons during a session', () => {
    fw.show(cmp('outdated', '1.0.2', '1.0.3'), 'usb');
    fw.setBusy(true);
    expect(button('Atualizar firmware')!.disabled).toBe(true);
    fw.setBusy(false);
    expect(button('Atualizar firmware')!.disabled).toBe(false);
  });
});
