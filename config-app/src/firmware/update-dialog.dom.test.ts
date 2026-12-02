// @vitest-environment happy-dom
// The update dialog: exact pt-BR copy per stage (contracts/ui-messages.md), the settings sentence
// (FR-021), the beforeunload guard (FR-015) and the failure hints, with the Linux guide (FR-019a).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VersionComparison } from './compare';
import type { FailureReason } from './messages';
import type { HostPlatform } from './serial-access';
import { openUpdateDialog, type UpdateDialog } from './update-dialog';
import type { SessionState, Stage } from './update-session';

const WINDOWS: HostPlatform = { os: 'windows', chromiumBrandOnly: false };
const LINUX: HostPlatform = { os: 'linux', chromiumBrandOnly: false };

const visible = (el: Element | null): string => {
  if (!el) return '';
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll('[hidden]').forEach((h) => h.remove());
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
};

let dialog: UpdateDialog;
const box = () => document.querySelector('.fw-dialog')!;
const buttons = () => Array.from(box().querySelectorAll<HTMLButtonElement>('button')).filter((b) => !b.closest('[hidden]'));
const button = (label: string) => buttons().find((b) => b.textContent === label);

function open(settings: VersionComparison['settings'] = 'kept', platform = WINDOWS, installed: string | null = '1.0.2'): void {
  const comparison: VersionComparison = { state: installed ? 'outdated' : 'unknown', installed, latest: '1.0.3', settings };
  dialog = openUpdateDialog({ comparison, kind: 'update', platform });
}

const state = (stage: Stage, extra: Partial<SessionState> = {}): SessionState => ({
  stage,
  progress: 0,
  kind: 'update',
  target: '1.0.3',
  error: null,
  got: null,
  ...extra,
});

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(() => {
  dialog?.close();
  vi.restoreAllMocks();
});

describe('confirm step', () => {
  const ASK = 'Atualizar de 1.0.2 para 1.0.3? Não desconecte o cabo nem feche esta aba durante a instalação.';

  it.each([
    ['kept', 'Suas configurações salvas na bola são mantidas.'],
    [
      'may-reset',
      'Atenção: esta versão muda o formato das configurações salvas. Alguns ajustes podem voltar ao valor padrão. Anote os que quiser manter antes de atualizar.',
    ],
  ] as const)('settings %s: the question, then the sentence, with Atualizar enabled', (settings, sentence) => {
    open(settings);
    expect(visible(box())).toContain(`${ASK} ${sentence}`);
    expect(button('Atualizar')!.disabled).toBe(false);
    expect(button('Cancelar')).toBeDefined();
  });

  it('settings unknown (pre-feature firmware)', () => {
    open('unknown', WINDOWS, null);
    expect(visible(box())).toContain(
      'Atenção: esta gaiaball tem um firmware antigo, sem número de versão. Alguns ajustes salvos podem voltar ao valor padrão. Anote os que quiser manter antes de atualizar.',
    );
    expect(button('Atualizar')!.disabled).toBe(false);
  });

  it('Atualizar emits start, Cancelar emits cancel', () => {
    open();
    const start = vi.fn();
    const cancel = vi.fn();
    dialog.on('start', start);
    dialog.on('cancel', cancel);
    button('Atualizar')!.click();
    button('Cancelar')!.click();
    expect(start).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('is a modal dialog', () => {
    open();
    expect(box().getAttribute('role')).toBe('dialog');
    expect(box().getAttribute('aria-modal')).toBe('true');
  });
});

describe('stages', () => {
  it.each([
    [state('downloading', { progress: 40 }), 'Baixando o firmware… 40%'],
    [state('verifying-download'), 'Conferindo o arquivo baixado…'],
    [state('entering-bootloader'), 'Preparando a gaiaball para gravação…'],
    [state('writing', { progress: 73 }), 'Gravando o firmware… 73%'],
    [state('verifying-flash'), 'Conferindo a gravação…'],
    [
      state('awaiting-reconnect'),
      'Firmware instalado. A gaiaball foi reiniciada e a conexão foi perdida durante a instalação. Reconecte a gaiaball para continuar.',
    ],
    [state('succeeded'), 'Pronto! A gaiaball está com o firmware 1.0.3.'],
    [state('mismatch', { got: '1.0.2' }), 'A gaiaball reconectou com a versão 1.0.2, mas era esperada 1.0.3.'],
  ])('%#: %s', (s, expected) => {
    open();
    dialog.setState(s);
    expect(visible(box())).toContain(expected);
  });

  it('shows a progress bar while downloading and writing', () => {
    open();
    dialog.setState(state('writing', { progress: 73 }));
    const bar = box().querySelector('progress')!;
    expect(bar.hidden).toBe(false);
    expect(bar.value).toBe(73);
    dialog.setState(state('verifying-flash'));
    expect(box().querySelector('progress')!.hidden).toBe(true);
  });

  it.each(['downloading', 'verifying-download', 'entering-bootloader', 'writing', 'verifying-flash', 'rebooting'] as const)(
    'disables every button while %s',
    (stage) => {
      open();
      dialog.setState(state(stage));
      const all = Array.from(box().querySelectorAll<HTMLButtonElement>('button')).filter((b) => !b.closest('[hidden]'));
      expect(all.length).toBeGreaterThan(0);
      for (const b of all) expect(b.disabled).toBe(true);
    },
  );

  it('confirming keeps the reconnect buttons, disabled', () => {
    open();
    dialog.setState(state('confirming'));
    expect(visible(box())).toContain('Conferindo a versão instalada…');
    expect(button('Reconectar por USB')!.disabled).toBe(true);
    expect(button('Reconectar por Bluetooth')!.disabled).toBe(true);
  });

  it('awaiting-reconnect offers both reconnects', () => {
    open();
    const usb = vi.fn();
    const ble = vi.fn();
    dialog.on('reconnect-usb', usb);
    dialog.on('reconnect-ble', ble);
    dialog.setState(state('awaiting-reconnect'));
    button('Reconectar por USB')!.click();
    button('Reconectar por Bluetooth')!.click();
    expect(usb).toHaveBeenCalledTimes(1);
    expect(ble).toHaveBeenCalledTimes(1);
  });

  it('mismatch offers Tentar de novo; succeeded offers Fechar', () => {
    open();
    const retry = vi.fn();
    const close = vi.fn();
    dialog.on('retry', retry);
    dialog.on('close', close);
    dialog.setState(state('mismatch', { got: '1.0.2' }));
    button('Tentar de novo')!.click();
    expect(retry).toHaveBeenCalledTimes(1);
    dialog.setState(state('succeeded'));
    button('Fechar')!.click();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('beforeunload guard (FR-015)', () => {
  const unload = () => {
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };

  it('asks before closing the tab during active stages, and stops asking afterwards', () => {
    open();
    expect(unload()).toBe(false);
    dialog.setState(state('writing', { progress: 10 }));
    expect(unload()).toBe(true);
    dialog.setState(state('awaiting-reconnect'));
    expect(unload()).toBe(false);
    dialog.setState(state('downloading'));
    expect(unload()).toBe(true);
    dialog.close();
    expect(unload()).toBe(false);
  });
});

describe('failures', () => {
  const failed = (reason: FailureReason) => state('failed', { error: { stage: 'writing', reason } });

  it.each([
    ['download', 'Não foi possível baixar o firmware.', 'Verifique a internet e tente de novo.'],
    ['integrity', 'O arquivo baixado está corrompido; nada foi gravado na gaiaball.', 'Tente de novo.'],
    ['port-busy', 'A porta USB está em uso por outro programa ou aba.', 'Feche monitores seriais, IDEs ou outras abas do Config-App e tente de novo.'],
    ['no-sync', 'A gaiaball não entrou em modo de gravação.', 'Segure o botão BOOT da placa, clique em Tentar de novo e solte quando a gravação começar.'],
    ['write', 'A gravação foi interrompida.', 'Isso não estraga a gaiaball: reconecte o cabo e clique em Tentar de novo.'],
    ['verify', 'A gravação foi interrompida.', 'Isso não estraga a gaiaball: reconecte o cabo e clique em Tentar de novo.'],
    ['disconnected', 'A gravação foi interrompida.', 'Isso não estraga a gaiaball: reconecte o cabo e clique em Tentar de novo.'],
  ] as const)('%s shows its message and hint, with Tentar de novo', (reason, message, hint) => {
    open();
    dialog.setState(failed(reason));
    expect(visible(box())).toContain(message);
    expect(visible(box())).toContain(hint);
    expect(button('Tentar de novo')!.disabled).toBe(false);
  });

  it('on Windows, no-port points to the CP210x driver, without the Linux guide', () => {
    open();
    dialog.setState(failed('no-port'));
    expect(visible(box())).toContain('Talvez falte o driver do chip CP2102 (Silicon Labs CP210x) — veja o guia.');
    expect(box().querySelector('.fw-guide')).toBeNull();
  });

  it('on Linux, port-denied mounts guide A, and its Tentar de novo is the dialog retry', () => {
    open('kept', LINUX);
    const retry = vi.fn();
    dialog.on('retry', retry);
    dialog.setState(failed('port-denied'));
    expect(box().querySelector('.fw-guide')).not.toBeNull();
    expect(visible(box())).toContain('sudo usermod -aG dialout $USER');
    const guideRetry = Array.from(box().querySelectorAll<HTMLButtonElement>('.fw-guide button')).find((b) => b.textContent === 'Tentar de novo')!;
    guideRetry.click();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('on Linux, no-port mounts guide B', () => {
    open('kept', LINUX);
    dialog.setState(failed('no-port'));
    expect(visible(box())).toContain('Nenhuma gaiaball apareceu na lista');
    expect(visible(box())).toContain('sudo apt remove brltty');
  });

  it('a reconnect failure shows under the reconnect buttons and clears on the next state', () => {
    open('kept', LINUX);
    dialog.setState(state('awaiting-reconnect'));
    dialog.showProblem('port-denied');
    expect(box().querySelector('.fw-guide')).not.toBeNull();
    expect(button('Reconectar por USB')).toBeDefined();
    dialog.setState(state('succeeded'));
    expect(box().querySelector('.fw-guide')).toBeNull();
  });
});
