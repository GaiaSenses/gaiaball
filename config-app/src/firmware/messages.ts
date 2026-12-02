// The pt-BR copy of the firmware UI, verbatim from contracts/ui-messages.md, in one place so the
// Firmware block and the update dialog never drift apart.
import type { SettingsImpact, VersionComparison } from './compare';
import type { HostOs } from './serial-access';

/** Inline text: plain or **bold**. */
export type Rich = (string | { b: string })[];

export function renderRich(parent: HTMLElement, rich: Rich): void {
  for (const s of rich) {
    if (typeof s === 'string') parent.append(s);
    else {
      const strong = document.createElement('strong');
      strong.textContent = s.b;
      parent.append(strong);
    }
  }
}

export const CONNECT_USB = 'Conectar por cabo USB';
export const CONNECT_BLE = 'Conectar (Bluetooth)';
export const NO_WEB_SERIAL =
  'Para atualizar o firmware use Chrome, Edge ou Opera no computador. As demais funções continuam disponíveis por Bluetooth.';
export const BLE_NEEDS_USB = 'Para atualizar, conecte a gaiaball pelo cabo USB.';
export const USB_ONLY_NOTE =
  'Conectada pelo cabo USB: aqui você vê a versão e atualiza o firmware. Para configurar a gaiaball, ver os sensores ou usar o áudio, conecte por Bluetooth.';
export const READING_VERSION = 'Consultando a versão do firmware…';
export const SCHEMA_TOO_NEW = 'Versão do Config-App antiga: recarregue a página.';
export const UPDATE = 'Atualizar firmware';
export const REINSTALL = 'Reinstalar a versão atual';
export const ADVANCED = 'Opções avançadas';
export const RETRY = 'Tentar de novo';

export function versionMessage(c: VersionComparison): Rich {
  switch (c.state) {
    case 'outdated':
      return ['Firmware instalado: ', { b: c.installed ?? '' }, ' · Mais recente: ', { b: c.latest ?? '' }, ' — há uma atualização disponível.'];
    case 'unknown':
      return ['Firmware instalado: ', { b: 'versão desconhecida' }, ' (anterior ao suporte a versões) · Mais recente: ', { b: c.latest ?? '' }, '.'];
    case 'up-to-date':
      return ['Firmware atualizado (', { b: c.installed ?? '' }, ').'];
    case 'newer':
      return [
        'Firmware instalado: ',
        { b: c.installed ?? '' },
        ' · Publicado: ',
        { b: c.latest ?? '' },
        ' — esta gaiaball tem uma versão mais nova que a publicada (build de desenvolvimento).',
      ];
    case 'unavailable':
      return [
        'Firmware instalado: ',
        { b: c.installed ?? 'versão desconhecida' },
        ' · Não foi possível consultar a versão mais recente (sem internet ou serviço indisponível).',
      ];
  }
}

// ---- update dialog ------------------------------------------------------------------------

export function confirmText(installed: string | null, latest: string): string {
  return `Atualizar de ${installed ?? 'versão desconhecida'} para ${latest}? Não desconecte o cabo nem feche esta aba durante a instalação.`;
}

export const SETTINGS_SENTENCE: Record<SettingsImpact, Rich> = {
  kept: ['Suas configurações salvas na bola são mantidas.'],
  'may-reset': [
    { b: 'Atenção:' },
    ' esta versão muda o formato das configurações salvas. Alguns ajustes podem voltar ao valor padrão. Anote os que quiser manter antes de atualizar.',
  ],
  unknown: [
    { b: 'Atenção:' },
    ' esta gaiaball tem um firmware antigo, sem número de versão. Alguns ajustes salvos podem voltar ao valor padrão. Anote os que quiser manter antes de atualizar.',
  ],
};

export const STAGE_TEXT = {
  downloading: (pct: number) => `Baixando o firmware… ${pct}%`,
  'verifying-download': () => 'Conferindo o arquivo baixado…',
  'entering-bootloader': () => 'Preparando a gaiaball para gravação…',
  writing: (pct: number) => `Gravando o firmware… ${pct}%`,
  'verifying-flash': () => 'Conferindo a gravação…',
  rebooting: () => 'Reiniciando a gaiaball…',
  'awaiting-reconnect': () =>
    'Firmware instalado. A gaiaball foi reiniciada e a conexão foi perdida durante a instalação. Reconecte a gaiaball para continuar.',
  confirming: () => 'Conferindo a versão instalada…',
} as const;

export const RECONNECT_USB = 'Reconectar por USB';
export const RECONNECT_BLE = 'Reconectar por Bluetooth';
export const succeededText = (latest: string) => `Pronto! A gaiaball está com o firmware ${latest}.`;
export const mismatchText = (got: string | null, latest: string) =>
  `A gaiaball reconectou com a versão ${got ?? 'desconhecida'}, mas era esperada ${latest}.`;

// ---- failures (UpdateSession.error.reason, and every USB action) ----------------------------

export type FailureReason =
  | 'download'
  | 'integrity'
  | 'port-busy'
  | 'port-denied'
  | 'no-port'
  | 'no-sync'
  | 'write'
  | 'verify'
  | 'disconnected';

const INTERRUPTED = {
  message: 'A gravação foi interrompida.',
  hint: 'Isso não estraga a gaiaball: reconecte o cabo e clique em Tentar de novo.',
};

export const FAILURE_MESSAGE: Record<FailureReason, string> = {
  download: 'Não foi possível baixar o firmware.',
  integrity: 'O arquivo baixado está corrompido; nada foi gravado na gaiaball.',
  'port-busy': 'A porta USB está em uso por outro programa ou aba.',
  'port-denied': 'O Linux não deu permissão para o navegador usar a porta USB.',
  'no-port': 'Nenhuma gaiaball apareceu na lista.',
  'no-sync': 'A gaiaball não entrou em modo de gravação.',
  write: INTERRUPTED.message,
  verify: INTERRUPTED.message,
  disconnected: INTERRUPTED.message,
};

export const CP210X_DRIVER_HINT = 'Talvez falte o driver do chip CP2102 (Silicon Labs CP210x) — veja o guia.';
export const DATA_CABLE_HINT = 'Use um cabo USB de dados (não só de carga).';
/** Where "veja o guia" points: the Config-App README section on updating the firmware. */
export const FIRMWARE_HELP_URL = 'https://github.com/GaiaSenses/gaiaball/blob/main/config-app/README.md#atualizar-o-firmware';

/** The one-line hints under a failure message (the Linux guide replaces them where it applies). */
export function failureHints(reason: FailureReason, os: HostOs): string[] {
  switch (reason) {
    case 'download':
      return ['Verifique a internet e tente de novo.'];
    case 'integrity':
      return ['Tente de novo.'];
    case 'port-busy':
      return ['Feche monitores seriais, IDEs ou outras abas do Config-App e tente de novo.'];
    case 'port-denied':
      return [];
    case 'no-port':
      return os === 'windows' ? [CP210X_DRIVER_HINT, DATA_CABLE_HINT] : [DATA_CABLE_HINT];
    case 'no-sync':
      return ['Segure o botão BOOT da placa, clique em Tentar de novo e solte quando a gravação começar.'];
    case 'write':
    case 'verify':
    case 'disconnected':
      return [INTERRUPTED.hint];
  }
}

/** True when the Linux step-by-step guide (FR-019a) replaces the one-line hints. */
export function usesLinuxGuide(reason: FailureReason, os: HostOs): reason is 'port-denied' | 'no-port' {
  return os === 'linux' && (reason === 'port-denied' || reason === 'no-port');
}
