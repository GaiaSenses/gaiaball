// @vitest-environment happy-dom
// The Linux step-by-step guide (FR-019a): exact pt-BR copy from contracts/ui-messages.md.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderLinuxSerialGuide } from './linux-serial-guide';

const SNAP =
  'Usa o Chromium instalado pela Central de Aplicativos do Ubuntu (snap)? Rode também sudo snap connect chromium:raw-usb e abra o Chromium de novo. Se ainda assim não funcionar, use o Google Chrome ou o Microsoft Edge.';

/** Visible text without the Copiar buttons, whitespace collapsed. */
function text(el: Element): string {
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll('button').forEach((b) => b.remove());
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
}

let root: HTMLElement;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  root = document.createElement('div');
  document.body.appendChild(root);
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

afterEach(() => {
  root.remove();
  vi.unstubAllGlobals();
});

const copyButtons = () => Array.from(root.querySelectorAll<HTMLButtonElement>('button[data-copy]'));
const button = (label: string) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === label);

describe('variant A: port-denied', () => {
  beforeEach(() => renderLinuxSerialGuide(root, { variant: 'port-denied', chromiumBrandOnly: false }));

  it('renders title, intro and steps verbatim', () => {
    const t = text(root);
    for (const s of [
      'O Linux não deu permissão para o navegador usar a porta USB',
      'Isso se resolve uma vez só, numa configuração do Linux. Não é preciso instalar nada, mas você vai precisar da senha de administrador do computador.',
      'Abra o Terminal (no Ubuntu: Ctrl+Alt+T).',
      'Cole este comando e aperte Enter. Ele pede a sua senha, e nada aparece na tela enquanto você digita: sudo usermod -aG dialout $USER',
      'No Arch Linux e no Manjaro o grupo se chama uucp: sudo usermod -aG uucp $USER',
      'Se aparecer que você não está no arquivo sudoers, peça a quem administra o computador para rodar o comando.',
      'Salve o que estiver aberto, saia da sessão do Linux (ou reinicie o computador) e entre de novo. Só fechar o navegador não basta.',
      'Abra o Config-App de novo e clique em Conectar por cabo USB.',
      'Para conferir, rode groups no Terminal: a lista deve ter dialout (ou uucp).',
      'Já fez tudo isso? Então a porta pode estar em uso por outro programa (monitor serial, Arduino IDE, PlatformIO ou outra aba do Config-App). Feche-o e clique em Tentar de novo.',
    ]) {
      expect(t).toContain(s);
    }
  });

  it('numbers the four steps', () => {
    expect(root.querySelectorAll('ol > li').length).toBe(4);
  });

  it('offers Copiar for each command', () => {
    expect(copyButtons().map((b) => b.dataset.copy)).toEqual([
      'sudo usermod -aG dialout $USER',
      'sudo usermod -aG uucp $USER',
      'groups',
    ]);
  });

  it('copies the exact command', async () => {
    for (const b of copyButtons()) b.click();
    await Promise.resolve();
    expect(writeText.mock.calls.map((c) => c[0])).toEqual([
      'sudo usermod -aG dialout $USER',
      'sudo usermod -aG uucp $USER',
      'groups',
    ]);
  });

  it('has no snap paragraph for Chrome or Edge', () => {
    expect(text(root)).not.toContain('snap');
  });

  it('has Tentar de novo, not Procurar de novo', () => {
    expect(button('Tentar de novo')).toBeDefined();
    expect(button('Procurar de novo')).toBeUndefined();
  });
});

describe('variant B: no-port', () => {
  beforeEach(() => renderLinuxSerialGuide(root, { variant: 'no-port', chromiumBrandOnly: false }));

  it('renders title and steps verbatim', () => {
    const t = text(root);
    expect(t).toContain('Nenhuma gaiaball apareceu na lista');
    expect(t).toContain(
      'Confira se o cabo USB é de dados (não só de carga), se a gaiaball está ligada e tente outra porta USB do computador.',
    );
    expect(t).toContain(
      'Se a gaiaball aparece e logo some da lista, o programa brltty (usado com displays braille) pode estar tomando a porta. Se você não usa display braille, rode sudo apt remove brltty e reconecte o cabo.',
    );
    expect(t).not.toContain('dialout');
  });

  it('offers Copiar for the brltty command and Procurar de novo', () => {
    expect(copyButtons().map((b) => b.dataset.copy)).toEqual(['sudo apt remove brltty']);
    expect(button('Procurar de novo')).toBeDefined();
    expect(button('Tentar de novo')).toBeUndefined();
  });
});

describe('snap paragraph', () => {
  it.each(['port-denied', 'no-port'] as const)('appears in variant %s only for plain Chromium', (variant) => {
    renderLinuxSerialGuide(root, { variant, chromiumBrandOnly: true });
    expect(text(root)).toContain(SNAP);
    expect(copyButtons().map((b) => b.dataset.copy)).toContain('sudo snap connect chromium:raw-usb');
  });
});

describe('events and side effects', () => {
  it('Tentar de novo emits retry; Procurar de novo emits pick-again', () => {
    const a = renderLinuxSerialGuide(root, { variant: 'port-denied', chromiumBrandOnly: false });
    const retry = vi.fn();
    a.on('retry', retry);
    button('Tentar de novo')!.click();
    expect(retry).toHaveBeenCalledTimes(1);
    a.destroy();
    expect(root.childElementCount).toBe(0);

    const b = renderLinuxSerialGuide(root, { variant: 'no-port', chromiumBrandOnly: false });
    const again = vi.fn();
    b.on('pick-again', again);
    button('Procurar de novo')!.click();
    expect(again).toHaveBeenCalledTimes(1);
  });

  it('only touches the clipboard: no fetch, no navigator.serial', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const serial = vi.fn();
    Object.defineProperty(navigator, 'serial', { get: serial, configurable: true });
    renderLinuxSerialGuide(root, { variant: 'port-denied', chromiumBrandOnly: true });
    for (const b of Array.from(root.querySelectorAll('button'))) b.click();
    await Promise.resolve();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(serial).not.toHaveBeenCalled();
    delete (navigator as { serial?: unknown }).serial;
  });
});
