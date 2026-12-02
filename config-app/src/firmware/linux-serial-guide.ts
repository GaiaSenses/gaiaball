// Linux: step-by-step guide to let the browser use the USB serial port (FR-019a). The pt-BR copy
// is verbatim from contracts/ui-messages.md. The guide only shows text and copies commands to the
// clipboard: it never runs anything nor touches the port.

export type GuideVariant = 'port-denied' | 'no-port';
export type GuideEvent = 'retry' | 'pick-again';

export interface LinuxSerialGuide {
  destroy(): void;
  on(event: GuideEvent, cb: () => void): void;
}

/** Inline content: plain text, **bold** text, or a command shown in <code> with a Copiar button. */
type Seg = string | { b: string } | { cmd: string };

const SNAP: Seg[] = [
  'Usa o Chromium instalado pela Central de Aplicativos do Ubuntu (snap)? Rode também ',
  { cmd: 'sudo snap connect chromium:raw-usb' },
  ' e abra o Chromium de novo. Se ainda assim não funcionar, use o Google Chrome ou o Microsoft Edge.',
];

function inline(parent: HTMLElement, segs: Seg[]): void {
  for (const s of segs) {
    if (typeof s === 'string') parent.append(s);
    else if ('b' in s) {
      const strong = document.createElement('strong');
      strong.textContent = s.b;
      parent.append(strong);
    } else {
      const code = document.createElement('code');
      code.textContent = s.cmd;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'copy';
      copy.dataset.copy = s.cmd;
      copy.textContent = 'Copiar';
      copy.setAttribute('aria-label', `Copiar o comando ${s.cmd}`);
      copy.addEventListener('click', () => {
        void navigator.clipboard
          ?.writeText(s.cmd)
          .then(() => {
            copy.textContent = 'Copiado';
            setTimeout(() => (copy.textContent = 'Copiar'), 1500);
          })
          .catch(() => {});
      });
      parent.append(' ', code, ' ', copy);
    }
  }
}

function para(parent: HTMLElement, segs: Seg[], cls?: string): HTMLParagraphElement {
  const p = document.createElement('p');
  if (cls) p.className = cls;
  inline(p, segs);
  parent.append(p);
  return p;
}

export function renderLinuxSerialGuide(
  root: HTMLElement,
  opts: { variant: GuideVariant; chromiumBrandOnly: boolean },
): LinuxSerialGuide {
  const handlers: Record<GuideEvent, (() => void)[]> = { retry: [], 'pick-again': [] };
  const box = document.createElement('div');
  box.className = 'fw-guide';
  box.setAttribute('role', 'region');
  const title = document.createElement('h4');
  box.append(title);
  const ol = document.createElement('ol');
  const step = (segs: Seg[], extra?: (li: HTMLLIElement) => void): void => {
    const li = document.createElement('li');
    inline(li, segs);
    extra?.(li);
    ol.append(li);
  };

  let action: { label: string; event: GuideEvent };
  if (opts.variant === 'port-denied') {
    title.textContent = 'O Linux não deu permissão para o navegador usar a porta USB';
    box.setAttribute('aria-label', title.textContent);
    para(box, [
      'Isso se resolve uma vez só, numa configuração do Linux. Não é preciso instalar nada, mas você vai precisar da senha de administrador do computador.',
    ]);
    step(['Abra o Terminal (no Ubuntu: Ctrl+Alt+T).']);
    step(
      [
        'Cole este comando e aperte Enter. Ele pede a sua senha, e nada aparece na tela enquanto você digita:',
        { cmd: 'sudo usermod -aG dialout $USER' },
      ],
      (li) => {
        para(li, ['No Arch Linux e no Manjaro o grupo se chama uucp:', { cmd: 'sudo usermod -aG uucp $USER' }], 'note');
        para(
          li,
          ['Se aparecer que você não está no arquivo sudoers, peça a quem administra o computador para rodar o comando.'],
          'note',
        );
      },
    );
    step([
      'Salve o que estiver aberto, saia da sessão do Linux (ou reinicie o computador) e entre de novo. Só fechar o navegador não basta.',
    ]);
    step(['Abra o Config-App de novo e clique em ', { b: 'Conectar por cabo USB' }, '.'], (li) => {
      para(li, ['Para conferir, rode', { cmd: 'groups' }, ' no Terminal: a lista deve ter dialout (ou uucp).'], 'note');
    });
    box.append(ol);
    if (opts.chromiumBrandOnly) para(box, SNAP);
    para(box, [
      'Já fez tudo isso? Então a porta pode estar em uso por outro programa (monitor serial, Arduino IDE, PlatformIO ou outra aba do Config-App). Feche-o e clique em ',
      { b: 'Tentar de novo' },
      '.',
    ]);
    action = { label: 'Tentar de novo', event: 'retry' };
  } else {
    title.textContent = 'Nenhuma gaiaball apareceu na lista';
    box.setAttribute('aria-label', title.textContent);
    step([
      'Confira se o cabo USB é de dados (não só de carga), se a gaiaball está ligada e tente outra porta USB do computador.',
    ]);
    if (opts.chromiumBrandOnly) step(SNAP);
    step([
      'Se a gaiaball aparece e logo some da lista, o programa brltty (usado com displays braille) pode estar tomando a porta. ',
      { b: 'Se você não usa display braille' },
      ', rode',
      { cmd: 'sudo apt remove brltty' },
      ' e reconecte o cabo.',
    ]);
    box.append(ol);
    action = { label: 'Procurar de novo', event: 'pick-again' };
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'primary';
  btn.textContent = action.label;
  btn.addEventListener('click', () => handlers[action.event].forEach((cb) => cb()));
  const row = document.createElement('div');
  row.className = 'row';
  row.append(btn);
  box.append(row);
  root.append(box);

  return {
    destroy: () => box.remove(),
    on: (event, cb) => void handlers[event].push(cb),
  };
}
