import type { GaiaballClient, StatusDetail } from '../ble/gaiaball-client.ts';
import { PresetStore } from '../presets/preset-store.ts';
import { decodeNavRef, encodeNavRef, encodeTlv, navRefToString, parseNavRefString, TLV, type TlvWrite } from '../protocol/tlv.ts';
import { potRawToDbfs, type SensorsSample } from '../protocol/packets.ts';
import { isToggleOn, renderSwitch, renderToggle, setSwitchValue, setToggleValue, type SwitchOptions } from '../ui/switch.ts';
import { infoDot } from './info.ts';
import type { ConfigReadDetail, ConfigReadState } from '../ble/auto-read.ts';
import { applyLabel, populatePlan } from './config-sync.ts';
import { stripView } from './config-status.ts';
import type { Co2Levels } from './chart-model.ts';
import { bleErrorMessage, lockStateFrom } from '../ble/unlock-state.ts';
import { isFirmwareUpdateActive } from '../firmware/update-session.ts';
import { DEFAULT_SLOPE_DB_OCT, SLOPES_DB_OCT, slopeLabel } from '../metrics/filter-response.ts';
import { migratePresetRegs } from '../presets/preset-store.ts';

type Kind = 'number' | 'range' | 'checkbox' | 'select' | 'text' | 'pin' | 'navref' | 'switch';
export interface Field {
  id: number;
  label: string;
  kind: Kind;
  /** Didactic tooltip (the "i" dot): what the parameter does + its unit. */
  info: string;
  min?: number;
  max?: number;
  /** Static list, or a function of the configuration currently in the form (e.g. DLPF labels follow imuChip). */
  options?: [number, string][] | ((cfg: Map<number, unknown>) => [number, string][]);
  /** Per-filter on/off toggle: the register value that means "filter OFF". */
  offValue?: number;
  /** Value restored in the input when the toggle is turned on with nothing sensible. */
  onDefault?: number;
  /** Hides the row while false; re-evaluated when navMode changes and after every populate. */
  visible?: (cfg: Map<number, unknown>) => boolean;
  /**
   * Wire units per displayed unit (×10 registers are shown in °/s with one decimal). The form
   * shows value/scale; getValue converts back. min/max stay in wire units.
   */
  scale?: number;
  /** switch only: the two choices; the second one is the "checked" side. */
  switchOptions?: SwitchOptions;
  /** switch only: text shown under the row for the chosen value. */
  describe?: (v: number) => string;
  /** The form shows -value/scale and writes round(-x*scale); min/max stay in wire units (so the shown range is -max..-min). */
  negate?: boolean;
  /** Input step in DISPLAY units (default 1/scale). */
  step?: number;
  /** Decimals shown in the form for a scaled field (default log10(scale)). */
  decimals?: number;
  /** Disables the input (it stays visible) while false; re-evaluated with `visible`. */
  enabled?: (cfg: Map<number, unknown>) => boolean;
}
interface Group { title: string; fields: Field[] }

/** Band-pass slopes on offer (TLV 0x38 / 0x39): Butterworth of order slope/6 (the order is in the info). */
const SLOPE_OPTIONS: [number, string][] = SLOPES_DB_OCT.map((s) => [s, slopeLabel(s)]);
const SLOPE_INFO = (side: 'abaixo' | 'acima'): string =>
  `Quanto o filtro atenua a cada oitava ${side} do corte, longe dele: um Butterworth de ordem = inclinação ÷ 6 `
  + '(6 = 1ª ordem, 12 = 2ª, 18 = 3ª, 24 = 4ª, 36 = 6ª, 48 = 8ª). 12 dB/oit (um biquad) é o padrão; 24 dB/oit corta o dobro por oitava, e assim por diante. Cada 12 dB/oit a mais '
  + 'custa mais um estágio de filtro no ESP32 por microfone (48 dB/oit = 4 estágios), ainda leve. Em 6 dB/oit '
  + '(1ª ordem) não há Q. Unidade: decibéis por oitava (dB/oit).';
const Q_INFO = 'Ganho exatamente no corte, ×100, em qualquer inclinação: 71 = 0,71 = −3 dB (Butterworth, banda plana, '
  + 'o padrão); 100 = 0 dB; 500 = +14 dB, um pico ressonante que realça justamente a frequência do corte. A inclinação '
  + 'longe do corte não muda com o Q: vem da opção Inclinação. Some em 6 dB/oit, que não tem Q. Adimensional.';
/** Slope in the form, the default while the field is empty or the ball never reported it. */
const slopeOf = (cfg: Map<number, unknown>, id: number): number => {
  const v = cfg.get(id);
  return typeof v === 'number' ? v : DEFAULT_SLOPE_DB_OCT;
};

/** Wire value -> number shown in the form (scale and negate applied). */
export function toDisplay(f: Pick<Field, 'scale' | 'negate'>, wire: number): number {
  const v = wire / (f.scale ?? 1);
  return f.negate ? -v : v;
}
/** Wire value -> the text of the number box, with the field's decimals. */
export function toDisplayText(f: Pick<Field, 'scale' | 'negate' | 'decimals'>, wire: number): string {
  return toDisplay(f, wire).toFixed(f.decimals ?? (f.scale ? Math.round(Math.log10(f.scale)) : 0));
}
/** Number typed in the form -> wire value. Never returns -0. */
export function fromDisplay(f: Pick<Field, 'scale' | 'negate' | 'step'>, shown: number): number {
  // An integer step (rearm, in whole dB) must never put a fraction on the wire.
  if (!f.scale && !f.negate) return f.step !== undefined && Number.isInteger(f.step) ? Math.round(shown) : shown;
  const w = Math.round((f.negate ? -shown : shown) * (f.scale ?? 1));
  return w === 0 ? 0 : w;
}

const DETECTOR_ABSOLUTE = 'Dispara quando o som de qualquer microfone passa da linha. O que você vê no gráfico é o que dispara. Numa sala barulhenta, suba a linha.';
const DETECTOR_ADAPTIVE = 'Aprende o ruído da sala em cerca de 3 segundos e dispara quando o som sobe acima dele pelo valor da sensibilidade. Ajusta-se sozinho ao ambiente; a linha do gráfico sobe e desce com o ruído, e o disparo pode vir um instante depois de a curva cruzá-la.';

export const resolveOptions = (f: Field, cfg: Map<number, unknown>): [number, string][] =>
  typeof f.options === 'function' ? f.options(cfg) : (f.options ?? []);

/**
 * DLPF labels per chip. The register value is the same index on both chips, but the cut-offs
 * differ: MPU-9250 DLPF_CFG 1..7 = 184/92/41/20/10/5/3600 Hz; ICM-20948 GYRO_DLPFCFG 1..7 =
 * 151.8/119.5/51.2/23.9/11.6/5.7/361.4 Hz. Index 7 (3600 / 361.4 Hz) is not offered: against a
 * 10-200 Hz output it is no filter at all, only aliasing. The ICM accel cut-offs differ slightly from its
 * gyro ones (the firmware writes the same index to both): these are the gyro values.
 */
export function dlpfOptions(chip: number): [number, string][] {
  const auto: [number, string] = [0, 'automático'];
  if (chip === 1) return [auto, [1, '151,8 Hz'], [2, '119,5 Hz'], [3, '51,2 Hz'], [4, '23,9 Hz'], [5, '11,6 Hz'], [6, '5,7 Hz']];
  if (chip === 2) return [auto, [1, '184 Hz'], [2, '92 Hz'], [3, '41 Hz'], [4, '20 Hz'], [5, '10 Hz'], [6, '5 Hz']];
  // IMU not selected: the cut-off depends on the chip, so only the index is honest.
  return [auto, ...[1, 2, 3, 4, 5, 6].map((i): [number, string] => [i, `índice ${i} (depende do IMU)`])];
}

/** Registers that describe one physical ball and must never travel in a preset. */
export const isPerBall = (f: Field): boolean =>
  f.id === TLV.pin || f.id === TLV.imuChip || f.id === TLV.navRef;

/** Display names of the IMU choices (index = TLV 0x34 value). */
const IMU_NAMES = ['desligado', 'ICM-20948', 'GY-91 (MPU-9250 ou MPU-6500)', 'automático'];
/** TLV 0x34 value of "automático", the factory default: the ball probes the bus at boot. */
const IMU_AUTO = 3;
/** Chip actually driven since boot, from TLV 0x35 bits 4-5 (0 = none). */
const chipInUse = (detected: number): number => (detected >> 4) & 0x03;

/**
 * True when `selected` is what the ball runs since boot: the same selection, or, after a boot in
 * automático, the chip it found (the ball saves that chip as 0x34, so the form reads it back
 * while 0x35 still says automático).
 */
const bootMatches = (selected: number, detected: number): boolean => {
  const boot = detected & 0x03, chip = chipInUse(detected);
  return boot === selected || (boot === IMU_AUTO && chip !== 0 && selected === chip);
};

/**
 * Chip whose DLPF cut-offs the labels show: the selection, or, in automático, the chip the ball
 * reports in use (0x35 bits 4-5), unknown (0) until a read brings it.
 */
export function dlpfChip(cfg: Map<number, unknown>): number {
  const sel = Number(cfg.get(TLV.imuChip) ?? 0);
  if (sel !== IMU_AUTO) return sel;
  const det = cfg.get(TLV.imuDetected);
  return typeof det === 'number' ? chipInUse(det) : 0;
}

/**
 * True while a reboot is needed for the IMU choice to take effect. The reference is what runs since
 * boot (imuDetected: the selection, or the chip automático found and saved) when known, because
 * after Aplicar the stored value already equals the selection yet the running firmware still drives
 * the old chip; before the first imuDetected it falls back to the value read from the device.
 */
export function imuRebootPending(selected: number, readChip: number | undefined, detected: number | undefined): boolean {
  if (detected !== undefined) return !bootMatches(selected, detected);
  return readChip !== undefined && selected !== readChip;
}

/**
 * One-line IMU state from TLV 0x35 (bits 0-1 selection at boot, bit 2 found, bits 4-5 chip in
 * use) and the live selection.
 */
export function imuStatusText(detected: number | undefined, selected: number): string {
  if (detected === undefined) {
    if (selected === 0 || selected === IMU_AUTO) return IMU_NAMES[selected];
    return `${IMU_NAMES[selected] ?? '?'} selecionado`;
  }
  const boot = detected & 0x03, found = (detected & 0x04) !== 0, chip = chipInUse(detected);
  if (!bootMatches(selected, detected)) return 'trocado, aguardando reinício';
  if (boot === 0) return IMU_NAMES[0];
  if (boot === IMU_AUTO) {
    if (chip === 0) return 'automático: nenhum IMU encontrado';
    return found ? `automático: ${IMU_NAMES[chip]} ok` : `automático: ${IMU_NAMES[chip]} encontrado, mas não iniciou`;
  }
  if (!found) return `${IMU_NAMES[boot]} selecionado, não encontrado`;
  return `${IMU_NAMES[boot]} ok`;
}

/**
 * Name of the IMU actually running, for the status strip: the selection at boot (imuDetected
 * bits 0-1) or, in automático, the chip it found (bits 4-5), with a note when it was not found.
 * Without 0x35 it falls back to what imuStatusText says for the stored selection.
 */
export function imuInUseName(detected: number | undefined, selected: number): string {
  if (detected === undefined) return imuStatusText(undefined, selected);
  const boot = detected & 0x03;
  if (boot === 0) return imuStatusText(detected, boot);
  if (boot === IMU_AUTO) {
    const chip = chipInUse(detected);
    return chip === 0 ? 'nenhum IMU detectado' : `${IMU_NAMES[chip]}, detectado automaticamente`;
  }
  return (detected & 0x04) !== 0 ? IMU_NAMES[boot] : `${IMU_NAMES[boot]} (não encontrado)`;
}

const isJoystick = (cfg: Map<number, unknown>): boolean => Number(cfg.get(TLV.navMode)) === 2;

const GROUPS: Group[] = [
  { title: 'Aquisição', fields: [
    { id: TLV.imuChip, label: 'IMU', kind: 'select',
      options: [IMU_AUTO, 1, 2, 0].map((i): [number, string] => [i, IMU_NAMES[i]]),
      info: 'Qual chip de movimento está soldado nesta bola. O mesmo firmware serve aos dois (ICM-20948 ou GY-91). Em “automático”, o padrão de fábrica, a bola descobre sozinha no boot qual dos dois está ligado e grava o chip encontrado: daí em diante este campo mostra o chip, e a linha “IMU em uso” diz que ele foi detectado automaticamente. Escolher “automático” de novo faz a bola detectar outra vez no próximo boot (útil se o sensor for trocado). Ao receber este firmware, toda bola volta ao automático uma vez. Alguns GY-91 vêm com um MPU-6500 no lugar do MPU-9250: o automático reconhece os dois e, se for escolher à mão, escolha GY-91 do mesmo jeito, que ele funciona igual com a orientação de 6 eixos que este app usa. Escolha um chip à mão só se a detecção errar; nesse caso a bola procura apenas aquele chip. “Desligado” deixa a bola sem IMU (sem procurar nada no barramento). Trocar só vale depois de REINICIAR a bola (o barramento é inicializado uma vez, no boot). Sem unidade.' },
    { id: TLV.imuNotifyHz, label: 'Taxa (Hz)', kind: 'number', min: 10, max: 200,
      info: 'Quantas amostras de orientação a bola envia por segundo via BLE; também reconfigura a amostragem da IMU. Unidade: hertz (Hz), de 10 a 200.' },
    { id: TLV.gyroFsSel, label: 'Faixa do giroscópio', kind: 'select',
      options: [[0, '±250 °/s'], [1, '±500 °/s'], [2, '±1000 °/s'], [3, '±2000 °/s']],
      info: 'Fundo de escala do giroscópio. Mais estreito mede mais fino (±250 → 0,0076 °/s por bit; ±2000 → 0,061 °/s) e essa resolução é integrada direto na deriva da orientação. Estreito demais satura: uma bola girada na mão passa fácil de 500 °/s e a fusão precisa reiniciar. O giroscópio não vai no fio, então mudar a faixa não afeta nenhum cliente. Seleção, sem unidade.' },
    { id: TLV.imuDlpfMode, label: 'Filtro anti-serrilhamento (DLPF)', kind: 'select',
      options: (cfg) => dlpfOptions(dlpfChip(cfg)),
      info: 'Passa-baixas interno do IMU (os cortes mostrados dependem do chip escolhido em “IMU”; no ICM-20948 o acelerômetro tem cortes ligeiramente diferentes, e os rótulos são os do giroscópio), aplicado ANTES da decimação para a taxa de saída. A decimação não faz média: o que passar acima da metade da taxa volta dobrado para dentro da banda (aliasing) e depois é indistinguível de movimento real — é assim que vibração entra como tremor lento. “Automático” escolhe o corte mais largo que ainda fica abaixo da metade da taxa (a 50 Hz → 20 Hz no MPU-9250 e 11,6 Hz no ICM-20948, cujos cortes ficam um índice acima do limite e por isso caem um índice mais estreito). O índice 7 (sem filtro útil) não é oferecido. Unidade: hertz (Hz).' },
  ] },
  { title: 'Fusão (AHRS)', fields: [
    { id: TLV.fusionGainX100, label: 'Ganho da fusão (×100)', kind: 'number', min: 0, max: 500,
      info: 'Peso do acelerômetro contra o giroscópio — na prática, a frequência de corte do filtro complementar. Ganho baixo confia no giroscópio (saída lisa, mais deriva); ganho alto corrige rápido (mais ruído e mais erro durante aceleração). 50 = 0,50, o padrão do algoritmo. Adimensional (×100).' },
    { id: TLV.accelRejectionDeg, label: 'Rejeição de aceleração (°)', kind: 'number', min: 0, max: 90,
      offValue: 0, onDefault: 10,
      info: 'Se a inclinação indicada pelo acelerômetro discordar da estimada por mais que este ângulo, o acelerômetro é ignorado naquela amostra. É o que impede uma bola arremessada, rolada ou sacudida de “tombar” a orientação: durante a aceleração o sensor aponta para a resultante, não para baixo. 0 desliga. Unidade: graus (°); 10° serve para quase tudo.' },
    { id: TLV.rejectionTimeoutS, label: 'Tempo até recuperação (s)', kind: 'number', min: 0, max: 60,
      offValue: 0, onDefault: 5,
      info: 'Se a discordância persistir por mais que este tempo, o firmware conclui que o errado é a estimativa (e não o sensor) e volta a usá-lo. Sem isso, uma perturbação longa deixaria a bola só com o giroscópio, derivando livremente. 0 desliga a rejeição de aceleração. Unidade: segundos (s).' },
  ] },
  { title: 'Bias do giroscópio', fields: [
    { id: TLV.biasRestThDpsX100, label: 'Limiar de repouso (×100 °/s)', kind: 'number', min: 1, max: 2000,
      info: 'Quanto a taxa pode oscilar em torno da própria média para a bola contar como parada. O teste é feito na OSCILAÇÃO, não no valor absoluto — por isso funciona mesmo quando o offset do giroscópio é grande, que é justamente quando mais se precisa dele. 200 = 2,00 °/s. Unidade: °/s ×100.' },
    { id: TLV.biasMaxDpsX100, label: 'Offset máximo plausível (×100 °/s)', kind: 'number', min: 1, max: 5000,
      info: 'Até quanto o firmware aceita como offset de fábrica. Serve de trava na estimativa e também impede que uma rotação lenta e constante seja aprendida como offset. O datasheet do MPU-9250 admite ±5 °/s, então 1000 (= 10,00 °/s) deixa margem. Unidade: °/s ×100.' },
    { id: TLV.biasTauS, label: 'Constante de tempo (s)', kind: 'number', min: 1, max: 60,
      info: 'Rapidez com que a estimativa converge enquanto a bola está parada: maior = mais estável e mais lento. Com 4 s a estimativa se assenta em cerca de 15 s de repouso. Unidade: segundos (s).' },
  ] },
  { title: 'Suavização da saída', fields: [
    { id: TLV.quatSmoothMode, label: 'Modo', kind: 'select',
      options: [[0, 'desligada'], [1, 'slerp fixo (legado)'], [2, 'filtro 1€ (adaptativo)']],
      info: 'Como a orientação é suavizada antes de ir para o fio. O “slerp fixo” atrasa tudo igualmente (no máximo ~190 ms a 50 Hz, perceptível como resposta elástica). O “filtro 1€” muda a frequência de corte conforme a velocidade angular: filtra forte com a bola quase parada e quase nada durante um movimento rápido. Sem unidade.' },
    { id: TLV.slerpAmount, label: 'Slerp fixo: intensidade', kind: 'range', min: 0, max: 100,
      offValue: 0, onDefault: 20,
      info: 'Intensidade do slerp de um polo, usada apenas no modo “slerp fixo”: 0 = sem filtro, 100 = máximo (≈190 ms de atraso a 50 Hz). Escala 0–100, sem unidade.' },
    { id: TLV.oneEuroFcMinX100, label: '1€: corte mínimo (×100 Hz)', kind: 'number', min: 1, max: 5000,
      info: 'Frequência de corte com a bola parada: menor = menos tremor, mais atraso enquanto nada se move. 100 = 1,00 Hz. Unidade: Hz ×100 (só no modo filtro 1€).' },
    { id: TLV.oneEuroBetaX1000, label: '1€: beta (×1000)', kind: 'number', min: 0, max: 10000,
      info: 'Quanto o corte sobe por cada °/s de velocidade angular: maior = menos atraso no movimento rápido. 20 = 0,020 Hz por °/s. Adimensional ×1000 (só no modo filtro 1€).' },
    { id: TLV.accelLpAlphaX1000, label: 'Aceleração: filtro EMA (×1000)', kind: 'number', min: 0, max: 1000,
      offValue: 0, onDefault: 300,
      info: 'Média móvel exponencial da aceleração publicada (não entra na fusão, que sempre usa a leitura crua). Valor = alfa ×1000: 1000 = sem filtro; menor = mais liso e mais lento. Adimensional (0–1000).' },
    { id: TLV.accelHampelKX10, label: 'Aceleração: filtro de espícula (k ×10)', kind: 'number', min: 0, max: 100,
      offValue: 0, onDefault: 30,
      info: 'Compara cada amostra nova com a mediana das 5 últimas e a substitui pela mediana se ela se afastar mais de k desvios robustos (MAD). Remove leitura corrompida do I²C sem adicionar atraso nenhum — ao contrário da EMA, que espalharia a espícula pelas amostras seguintes. 0 desliga; 30 = k 3,0. Adimensional ×10.' },
  ] },
  { title: 'Áudio', fields: [
    { id: TLV.audioEnabled, label: 'Detector de sopro', kind: 'checkbox',
      info: 'Liga o detector de sopro. Desligado, nenhum sopro é reconhecido e os campos do detector ficam inativos; os microfones continuam medindo: o RMS e o pico seguem para os gráficos e para o Pd, e o passa-banda e o stream cru continuam valendo. Liga/desliga, sem unidade.' },
    { id: TLV.breathDetector, label: 'Tipo de detector', kind: 'switch',
      switchOptions: [{ value: 0, label: 'Absoluto' }, { value: 1, label: 'Adaptativo' }],
      describe: (v) => (v === 1 ? DETECTOR_ADAPTIVE : DETECTOR_ABSOLUTE),
      info: 'Como o sopro é reconhecido. Absoluto: compara o som com uma linha fixa. Adaptativo: compara o som com o ruído da sala, que ele aprende sozinho. Escolha de duas opções, sem unidade.' },
    { id: TLV.potControlsThreshold, label: 'Fonte da sensibilidade', kind: 'switch',
      switchOptions: [{ value: 1, label: 'Potenciômetro' }, { value: 0, label: 'Valor fixo' }],
      info: 'Potenciômetro: o botão físico da bola ajusta a sensibilidade em tempo real (de −60 a 0 dBFS). Valor fixo: vale o número do campo “Sensibilidade”. Escolha de duas opções, sem unidade.' },
    { id: TLV.breathMetric, label: 'Medida', kind: 'switch',
      switchOptions: [{ value: 0, label: 'RMS' }, { value: 1, label: 'Pico' }],
      info: 'Que medida do som o detector compara com a linha. RMS: energia média da janela, mais estável. Pico: a amostra mais alta, reage a estalos curtos (e lê 3 dB abaixo do RMS para o mesmo som senoidal). Escolha de duas opções, sem unidade.' },
    { id: TLV.breathThresholdNegDbX100, label: 'Sensibilidade (dBFS)', kind: 'number', min: 0, max: 9000,
      scale: 100, negate: true, step: 0.5,
      enabled: (cfg) => cfg.get(TLV.potControlsThreshold) === 0,
      info: 'No detector absoluto é a linha: o som precisa passar dela para disparar (−35,5 dBFS por padrão; mais perto de 0 = menos sensível). No adaptativo é o quanto o som precisa subir acima do ruído da sala. De −90 a 0, em passos de 0,5. Só vale com a fonte “Valor fixo”, quando a caixa fica editável; com o potenciômetro, a caixa mostra ao vivo o valor do botão físico e fica travada. Unidade: dBFS (0 = fundo de escala).' },
    { id: TLV.breathRearmDb, label: 'Rearme (dB)', kind: 'number', min: 0, max: 20, step: 1,
      info: 'Quanto o som precisa cair abaixo da linha para um novo sopro poder disparar. Evita que um sopro longo dispare várias vezes. De 0 a 20, de 1 em 1. Unidade: decibéis (dB).' },
    { id: TLV.debounceMs, label: 'Debounce (s)', kind: 'number', min: 0, max: 65535,
      scale: 1000, step: 0.1, decimals: 1,
      info: 'Intervalo mínimo entre dois sopros reconhecidos, para o mesmo sopro não disparar duas vezes. De 0 a 65,5, em passos de 0,1 (3 por padrão). Unidade: segundos (s).' },
    { id: TLV.audioFastAlphaX1000, label: 'Alfa rápido (×1000)', kind: 'number', min: 0, max: 1000,
      visible: (cfg) => cfg.get(TLV.breathDetector) === 1,
      info: 'Só no detector adaptativo. Velocidade do envelope rápido do detector de sopro (segue o pico). Valor = alfa EMA ×1000: maior = resposta mais rápida. Adimensional.' },
    { id: TLV.audioSlowAlphaX1000, label: 'Alfa lento (×1000)', kind: 'number', min: 0, max: 1000,
      visible: (cfg) => cfg.get(TLV.breathDetector) === 1,
      info: 'Só no detector adaptativo. Velocidade da linha de base (ruído ambiente) do detector; deve ser bem menor que o alfa rápido. Valor = alfa EMA ×1000. Adimensional.' },
    { id: TLV.audioWindowMs, label: 'Janela do RMS (ms)', kind: 'number', min: 5, max: 200, step: 5,
      info: 'Duração do trecho de som usado para calcular o RMS (e o pico) de cada microfone. Janela maior = nível mais estável, porém mais lento para subir e para cair; janela menor = reage mais rápido, oscila mais. O firmware arredonda para blocos de 5 ms. Vale na hora, sem reiniciar. De 5 a 200, de 5 em 5 (50 por padrão). Unidade: milissegundos (ms).' },
    { id: TLV.potEmaAlphaX1000, label: 'Suavização do potenciômetro (EMA ×1000)', kind: 'number', min: 1, max: 1000,
      offValue: 1000, onDefault: 300,
      info: 'Média móvel exponencial da leitura do potenciômetro (tira o chiado do ADC). Valor = alfa ×1000: 1000 = sem filtro. Adimensional.' },
    { id: TLV.audioBpfEnabled, label: 'Filtro passa-banda (sopro)', kind: 'checkbox',
      info: 'Atenua o que fica fora da faixa típica do sopro (abaixo do high-pass e acima do low-pass) antes do detector, do RMS e do pico. O corte é gradual, na inclinação escolhida, não uma parede: o painel Sensores desenha a resposta real do filtro sobre o espectro. Liga/desliga, sem unidade.' },
    { id: TLV.audioHpHz, label: 'High-pass (Hz)', kind: 'number', min: 1, max: 7000,
      info: 'Corte inferior do passa-banda: atenua o que fica abaixo dele (vibração, manuseio da bola). Unidade: hertz (Hz).' },
    { id: TLV.audioHpSlopeDbOct, label: 'Inclinação do high-pass', kind: 'select', options: SLOPE_OPTIONS,
      info: SLOPE_INFO('abaixo') },
    { id: TLV.audioHpQX100, label: 'Q do high-pass (×100)', kind: 'number', min: 10, max: 2000,
      visible: (cfg) => slopeOf(cfg, TLV.audioHpSlopeDbOct) !== 6, info: Q_INFO },
    { id: TLV.audioLpHz, label: 'Low-pass (Hz)', kind: 'number', min: 1, max: 7000,
      info: 'Corte superior do passa-banda: atenua o que fica acima dele. Precisa ficar acima do high-pass. Unidade: hertz (Hz).' },
    { id: TLV.audioLpSlopeDbOct, label: 'Inclinação do low-pass', kind: 'select', options: SLOPE_OPTIONS,
      info: SLOPE_INFO('acima') },
    { id: TLV.audioLpQX100, label: 'Q do low-pass (×100)', kind: 'number', min: 10, max: 2000,
      visible: (cfg) => slopeOf(cfg, TLV.audioLpSlopeDbOct) !== 6, info: Q_INFO },
    { id: TLV.audioRawStream, label: 'Stream de áudio cru (2 kHz)', kind: 'checkbox',
      info: 'Envia o áudio mono decimado a 2 kHz para desenhar o espectro no painel Sensores. Ligue só para ajustar os cortes do passa-banda: enquanto está ligado ele consome ~4,3 kB/s e ~45 ms de tempo de ar por segundo — mais que todos os outros pacotes somados. O RMS e o pico não dependem dele (vêm medidos do firmware em cada pacote de orientação). Liga/desliga, sem unidade.' },
  ] },
  { title: 'Sopro: descartar outros sons', fields: [
    { id: TLV.breathCoherenceMaxX100, label: 'Coerência máxima entre os microfones', kind: 'number', min: 0, max: 100,
      scale: 100, step: 0.05, decimals: 2, offValue: 100, onDefault: 60,
      info: 'Separa o sopro do som que vem de longe. Voz, música ou uma batida na mesa chegam aos dois microfones como a mesma onda, então os dois sinais (depois do passa-banda) ficam quase iguais: coerência perto de 1. O sopro é turbulência na entrada de cada microfone, diferente em cada um: coerência perto de 0. O sopro só dispara enquanto a coerência estiver ABAIXO deste valor. O painel Sensores mostra a coerência ao vivo, com este limite marcado. Com ruído independente nos dois lados, a coerência medida em janelas de 50 ms fica perto de 0,13 e quase nunca passa de 0,60. 1,00 desliga. Adimensional, de 0,00 a 1,00 (0,60 por padrão).' },
    { id: TLV.micSpacingMmX10, label: 'Distância entre os microfones (mm)', kind: 'number', min: 1, max: 2000,
      scale: 10, step: 0.1, decimals: 1,
      info: 'Distância de centro a centro entre os dois microfones. Define quanto um som pode chegar atrasado de um microfone ao outro (distância ÷ 343 m/s) e, por isso, os atrasos que a coerência procura. Na placa atual (KiCAD, M1 e M2) são 15,4 mm: 45 µs, menos de uma amostra a 16 kHz. Mude só se os microfones mudarem de lugar. Unidade: milímetros (mm), de 0,1 a 200,0.' },
    { id: TLV.breathMinDurationMs, label: 'Duração mínima do sopro (ms)', kind: 'number', min: 0, max: 2000, step: 10,
      offValue: 0, onDefault: 120,
      info: 'O som precisa ficar acima da linha (e não coerente) sem interrupção por este tempo para o sopro disparar. A fala tem pausas entre as sílabas e uma batida acaba em dezenas de milissegundos; o sopro é contínuo. Todo sopro reconhecido passa a chegar este tempo mais tarde. 0 desliga. Unidade: milissegundos (ms), de 0 a 2000 (120 por padrão).' },
    { id: TLV.breathStillOnly, label: 'Sopro só com a bola parada', kind: 'checkbox',
      info: 'O sopro só é reconhecido com a bola parada na mão: girar a bola é navegar o globo, e as mãos que giram fazem barulho grave (dedos sobre a casca e sobre os furos dos microfones, atrito, batidas). O tremor natural da mão não conta como movimento (veja “Parada: média do giro”). Enquanto a bola se move nada dispara, e o sopro só vale depois que ela fica parada pelo “Parada: tempo mínimo”. O painel Sensores mostra ao vivo a rotação da bola e se ela conta como parada. Liga/desliga, sem unidade.' },
    { id: TLV.stillMaxDps, label: 'Parada: rotação máxima (°/s)', kind: 'number', min: 1, max: 2000,
      info: 'Rotação LÍQUIDA (o tremor da mão já descontado) acima da qual a bola conta como em movimento. Parada na mão, com tremor, a rotação líquida fica perto de 5 °/s; um giro deliberado passa de 30. 20 é o mesmo valor em que o globo começa a se mover no modo Espelho. Unidade: graus por segundo (°/s), de 1 a 2000.' },
    { id: TLV.stillMaxAccelMg, label: 'Parada: aceleração máxima (mg)', kind: 'number', min: 10, max: 4000,
      info: 'Quanto a aceleração pode se afastar de 1 g (a gravidade, que o acelerômetro lê em repouso em qualquer posição) com a bola ainda contando como parada: pega batidas e sacudidas. Usa a leitura crua, amostra por amostra, antes dos filtros da aceleração publicada. Unidade: miligravidade (mg), de 10 a 4000.' },
    { id: TLV.stillHoldMs, label: 'Parada: tempo mínimo (ms)', kind: 'number', min: 0, max: 5000, step: 10,
      info: 'Quanto tempo a bola precisa ficar parada, depois do último giro ou batida, para um sopro poder disparar. Evita que o fim de um gesto conte como “parada”. Unidade: milissegundos (ms), de 0 a 5000.' },
    { id: TLV.stillWindowMs, label: 'Parada: média do giro (ms)', kind: 'number', min: 10, max: 1000, step: 10,
      info: 'Constante de tempo da média da velocidade de rotação (como vetor), que é o que separa o tremor do giro. A mão treme a 8–12 Hz, para lá e para cá, e essa média cancela o tremor (com 100 ms, um tremor de 10 Hz fica ~6 vezes menor), enquanto um giro de verdade se soma. Maior = tolera mais tremor, demora mais para perceber um giro (com 100 ms, um giro de 60 °/s é percebido em ~40 ms). Unidade: milissegundos (ms), de 10 a 1000.' },
  ] },
  { title: 'CO₂', fields: [
    { id: TLV.co2Enabled, label: 'Sensor de CO₂ (SC8)', kind: 'checkbox',
      info: 'Liga a leitura do sensor SC8 na UART (o firmware apenas escuta — nunca transmite, pois qualquer consulta emudece o sensor). Desligado, a bola manda 600 ppm no lugar da leitura e os campos do sensor ficam inativos; o pulso virtual do sopro e o gatilho continuam valendo. Liga/desliga, sem unidade.' },
    { id: TLV.co2StaleTimeoutMs, label: 'Timeout de dado velho (ms)', kind: 'number', min: 0, max: 65535,
      info: 'Sem quadro novo do sensor por esse tempo, a leitura é marcada como desatualizada (stale). Unidade: milissegundos (ms).' },
    { id: TLV.virtualPeakPpm, label: 'Pico virtual (ppm)', kind: 'number', min: 0, max: 65535,
      info: 'Valor de CO₂ simulado enviado ao site quando um sopro é detectado — dispara a composição sem esperar a resposta lenta do sensor real (T90 < 3 min). Unidade: ppm.' },
    { id: TLV.virtualHoldMs, label: 'Duração virtual (s)', kind: 'number', min: 0, max: 65535,
      scale: 1000, step: 0.1, decimals: 1,
      info: 'Tempo que o pulso virtual permanece ativo antes de voltar à leitura real. O pulso começa no próprio sopro, sem atraso: o pacote de CO₂ com o pico sai na hora para quem estiver conectado. De 0 a 65,5, em passos de 0,1 (10 por padrão); 0 desliga o pulso. Unidade: segundos (s).' },
    { id: TLV.co2EmaAlphaX1000, label: 'Suavização (EMA ×1000)', kind: 'number', min: 1, max: 1000,
      offValue: 1000, onDefault: 300,
      info: 'Média móvel exponencial das leituras reais de CO₂. Valor = alfa ×1000: 1000 = sem filtro; menor = mais liso, porém mais atraso. Adimensional.' },
    { id: TLV.co2TriggerPpm, label: 'Gatilho de CO₂ (ppm)', kind: 'number', min: 400, max: 10000,
      info: 'Concentração de CO₂ a partir da qual a bola marca o gatilho no pacote de CO₂ (o site usa esse bit para disparar a composição, sem precisar conhecer o limiar). O ar de uma sala fica perto de 400–800 ppm; um sopro perto do sensor passa de 2000 ppm. Atenção: o sopro só abre uma composição se o “Pico virtual (ppm)” (registro 0x23, padrão 2100) estiver ACIMA deste gatilho, porque é esse pico que o pulso virtual informa; com o gatilho igual ou acima do pico, só o CO₂ real dispara. Vale na hora. Unidade: partes por milhão (ppm), de 400 a 10000.' },
    { id: TLV.co2TriggerHystPpm, label: 'Histerese do gatilho (ppm)', kind: 'number', min: 0, max: 2000,
      info: 'Folga para o gatilho desligar: depois de disparar, ele só volta a zero quando o CO₂ cai abaixo do gatilho MENOS este valor. Evita que uma leitura oscilando em torno do limiar fique ligando e desligando. 0 = desliga assim que cair abaixo do gatilho. Unidade: ppm, de 0 a 2000.' },
    { id: TLV.co2RawLogMode, label: 'Log bruto', kind: 'checkbox',
      info: 'Imprime no log serial cada quadro recebido do sensor, em hexadecimal — só para diagnóstico de bancada; desligue depois. Liga/desliga, sem unidade.' },
  ] },
  { title: 'Navegação do globo', fields: [
    { id: TLV.navMode, label: 'Modo de navegação', kind: 'select', options: [[0, 'Desligado'], [1, 'Espelho'], [2, 'Joystick']],
      info: 'Como a rotação da bola move o globo no site. ESPELHO: a rotação da bola é refletida exatamente no globo, sem zona morta nem trava de norte (girou 30° na mão, o globo girou 30°). JOYSTICK: inclinar ou girar a bola a partir do zero faz o globo girar continuamente naquela direção, com velocidade que cresce com o desvio; devolvendo a bola ao zero, o globo para. DESLIGADO: a bola não move o globo. Mudar o modo (ou o ponto de referência, ou zerar a orientação) leva o globo de volta ao ponto de referência; os demais parâmetros de navegação valem na hora, sem reiniciar. Seleção, sem unidade.' },
    { id: TLV.joyMaxSpeedDegS, label: 'Velocidade máxima (°/s)', kind: 'number', min: 1, max: 720, visible: isJoystick,
      info: 'Só no modo Joystick. Velocidade com que o globo gira quando a bola está inclinada pelo “ângulo da velocidade máxima” ou mais. Maior = o globo corre mais rápido com a bola bem inclinada. Unidade: graus por segundo (°/s), de 1 a 720.' },
    { id: TLV.joyFullAngleDeg, label: 'Ângulo da velocidade máxima (°)', kind: 'number', min: 5, max: 90, visible: isJoystick,
      info: 'Só no modo Joystick. Quanto a bola precisa estar afastada do zero para o globo atingir a velocidade máxima; abaixo disso a velocidade cresce gradualmente. Menor = mais sensível (basta inclinar um pouco). Unidade: graus (°), de 5 a 90.' },
    { id: TLV.joyCurveX10, label: 'Curva de resposta (p)', kind: 'number', min: 10, max: 40, scale: 10, visible: isJoystick,
      info: 'Só no modo Joystick. Forma como a velocidade cresce com o desvio: velocidade = máxima × (desvio ÷ ângulo da velocidade máxima)^p. Com p = 1,0 a resposta é linear; com p = 3,0 o começo é bem suave (inclinações pequenas quase não movem o globo, as grandes aceleram forte), bom para ajuste fino. Adimensional, de 1,0 a 4,0.' },
    { id: TLV.navNotifyHz, label: 'Taxa de envio (Hz)', kind: 'number', min: 10, max: 200,
      info: 'Quantas posições do globo (latitude, longitude e rumo) a bola envia por segundo via BLE. Mais alto = movimento mais fluido no site, mais tráfego Bluetooth. A bola manda uma posição a cada N amostras da orientação, com N = máx(1, arredondar(Taxa (Hz) da orientação ÷ este valor)); a taxa real é a da orientação ÷ N e nunca passa dela (ex.: orientação 50 Hz e navegação 200 Hz dão 50 Hz; orientação 200 Hz e navegação 60 Hz dão N = 3, ~66,7 Hz). Unidade: hertz (Hz), de 10 a 200.' },
    { id: TLV.navRef, label: 'Ponto de referência (lat, lon)', kind: 'navref',
      info: 'Lugar do mundo mostrado no centro da tela quando a bola está na posição zero (norte para cima). O padrão é Campinas/SP (−22,905556; −47,060833). Digite latitude (−90 a 90, negativa = sul) e longitude (−180 a 180, negativa = oeste) em graus, com até 6 casas decimais. Mudar o ponto de referência leva o globo para lá. Com uma âncora ativa (comando 0x17, que o site do GaiaSenses envia ao conectar), a posição zero mostra o ponto da âncora, não este; mudar o ponto de referência descarta a âncora. Não entra nos presets, por ser da instalação desta bola. Unidade: graus (°).' },
    { id: TLV.navStartDegS, label: 'Espelho: velocidade de partida (°/s)', kind: 'number', min: 1, max: 200,
      info: 'No modo Espelho, velocidade angular do globo a partir da qual ele passa a ser considerado “em movimento”. A velocidade é medida numa janela de ~100 ms, para que o tremor da mão não conte como movimento. Parado, o globo também volta a “em movimento” quando a bola gira 3° a partir de onde parou, mesmo devagar (um giro lento e deliberado chega ao site). Precisa ser MAIOR que a velocidade de parada. Vale na hora. Unidade: graus por segundo (°/s), de 1 a 200.' },
    { id: TLV.navStopDegS, label: 'Espelho: velocidade de parada (°/s)', kind: 'number', min: 1, max: 100,
      info: 'No modo Espelho, velocidade abaixo da qual o globo começa a contar como parando; precisa durar o “tempo para considerar parado”. Precisa ser MENOR que a de partida (a diferença evita que o estado fique alternando). Vale na hora. Unidade: °/s, de 1 a 100.' },
    { id: TLV.navStopMs, label: 'Tempo para considerar parado (ms)', kind: 'number', min: 50, max: 5000,
      info: 'Quanto tempo a velocidade precisa ficar abaixo do limiar de parada para o globo ser declarado “parado” (usado nos dois modos). Maior = menos falsos “parado” durante um gesto lento. Vale na hora. Unidade: milissegundos (ms), de 50 a 5000.' },
    { id: TLV.joyStartDegSX10, label: 'Joystick: velocidade de partida (°/s)', kind: 'number', min: 1, max: 2000, scale: 10,
      info: 'No modo Joystick, velocidade COMANDADA (a que o desvio da bola pede) a partir da qual o globo passa a se mover. Precisa ser MAIOR que a de parada. Vale na hora. Unidade: °/s, de 0,1 a 200,0 (um decimal).' },
    { id: TLV.joyStopDegSX10, label: 'Joystick: velocidade de parada (°/s)', kind: 'number', min: 1, max: 2000, scale: 10,
      info: 'No modo Joystick, velocidade comandada abaixo da qual o globo começa a contar como parando (depois do “tempo para considerar parado”). Precisa ser MENOR que a de partida. Vale na hora. Unidade: °/s, de 0,1 a 200,0 (um decimal).' },
  ] },
  // No LEDs group on purpose: the LED GPIOs (sound = D2/GPIO2, CO2 = D1/GPIO4)
  // follow the board, and the CO2 alert threshold stays on the firmware default.
  // The TLV registers (0x30/0x31/0x32) still exist and read-back records for ids
  // without a UI field are skipped by populate().
  { title: 'Sistema', fields: [
    { id: TLV.serialLogEnabled, label: 'Log serial (USB)', kind: 'checkbox',
      info: 'Mensagens de log pela USB. Desligado por padrão: formatar texto rouba CPU do caminho crítico de aquisição. Liga/desliga, sem unidade.' },
    { id: TLV.bleName, label: 'Nome BLE (≤16)', kind: 'text',
      info: 'Nome anunciado via Bluetooth (1 a 16 bytes). O site encontra a bola pelo UUID do serviço, então mudar o nome não quebra nada.' },
    { id: TLV.pin, label: 'Novo PIN (4 dígitos)', kind: 'pin',
      info: 'Troca o PIN que desbloqueia comandos e escritas sensíveis. Somente escrita: nunca é lido do dispositivo. Exatamente 4 dígitos.' },
  ] },
];
const FIELDS = GROUPS.flatMap((g) => g.fields);

/**
 * On/off fields and the fields that stop having any effect while they are off. Taken from
 * what the firmware does, not from where the rows sit: audioEnabled turns off the breath
 * detector only (the microphones keep measuring, filtering and streaming), and co2Enabled
 * turns off the real sensor only (the virtual pulse and the trigger keep working, on the
 * 600 ppm fallback). The log of raw CO₂ frames also needs the serial log itself.
 */
export const GOVERNORS: ReadonlyMap<number, readonly number[]> = new Map([
  [TLV.audioEnabled, [
    TLV.breathDetector, TLV.potControlsThreshold, TLV.breathMetric, TLV.breathThresholdNegDbX100,
    TLV.breathRearmDb, TLV.debounceMs, TLV.audioFastAlphaX1000, TLV.audioSlowAlphaX1000,
    TLV.breathCoherenceMaxX100, TLV.micSpacingMmX10, TLV.breathMinDurationMs, TLV.breathStillOnly,
    TLV.stillMaxDps, TLV.stillMaxAccelMg, TLV.stillHoldMs, TLV.stillWindowMs,
  ]],
  [TLV.breathStillOnly, [TLV.stillMaxDps, TLV.stillMaxAccelMg, TLV.stillHoldMs, TLV.stillWindowMs]],
  [TLV.audioBpfEnabled, [
    TLV.audioHpHz, TLV.audioHpSlopeDbOct, TLV.audioHpQX100, TLV.audioLpHz, TLV.audioLpSlopeDbOct, TLV.audioLpQX100,
  ]],
  [TLV.co2Enabled, [TLV.co2StaleTimeoutMs, TLV.co2EmaAlphaX1000, TLV.co2RawLogMode]],
  [TLV.serialLogEnabled, [TLV.co2RawLogMode]],
]);

/** True while some on/off field that governs `id` is off in `cfg` (a missing value counts as on). */
export function governedOff(id: number, cfg: ReadonlyMap<number, unknown>): boolean {
  for (const [gov, ids] of GOVERNORS) {
    if (ids.includes(id) && cfg.has(gov) && Number(cfg.get(gov)) === 0) return true;
  }
  return false;
}

/** Spectrum band as the form shows it right now (the filters the person is choosing); an empty field is null. */
export interface FormBand {
  enabled: boolean;
  hpHz: number | null;
  hpQX100: number | null;
  hpSlopeDbOct: number | null;
  lpHz: number | null;
  lpQX100: number | null;
  lpSlopeDbOct: number | null;
  /** Some band control was edited since the last read or apply (it is not on the ball yet). */
  edited: boolean;
}
export interface BandSource {
  current(): FormBand;
  /** Calls `fn` now and on every change of the band-pass controls. */
  subscribe(fn: (b: FormBand) => void): void;
}
/** Registers whose edits move the spectrum's band. */
const BAND_IDS: ReadonlySet<number> = new Set([
  TLV.audioBpfEnabled, TLV.audioHpHz, TLV.audioHpQX100, TLV.audioHpSlopeDbOct,
  TLV.audioLpHz, TLV.audioLpQX100, TLV.audioLpSlopeDbOct,
]);
/** CO2 trigger and virtual peak as the form shows them (the CO2 meter's mark and scale). */
export interface Co2Source {
  current(): Co2Levels;
  /** Calls `fn` now and on every change of the two fields (typed, read from the ball, preset, default). */
  subscribe(fn: (c: Co2Levels) => void): void;
}
/** The breath discriminators as the form shows them, for the Sopro card. */
export interface BreathForm {
  /** Coherence limit 0..1, or null when off (1,00) or empty. */
  coherenceLimit: number | null;
  /** "Sopro só com a bola parada"; null when not set. */
  stillOnly: boolean | null;
  /** Net angular speed above which the ball moves, deg/s; null when empty. */
  maxDps: number | null;
}
export interface BreathSource {
  current(): BreathForm;
  /** Calls `fn` now and on every change of those fields (typed, read from the ball, preset, default). */
  subscribe(fn: (b: BreathForm) => void): void;
}
/** Registers whose edits change the Sopro card's marks. */
const BREATH_FORM_IDS: ReadonlySet<number> = new Set([TLV.breathCoherenceMaxX100, TLV.breathStillOnly, TLV.stillMaxDps]);
/** The breath metric as the form shows it (true = peak, false = RMS, null = not set). */
export interface MetricSource {
  current(): boolean | null;
  /** Calls `fn` now and on every change of the RMS/Pico switch (clicked, read from the ball, preset). */
  subscribe(fn: (peak: boolean | null) => void): void;
}
/** Registers whose edits move the CO2 meter's trigger mark or scale. */
const CO2_IDS: ReadonlySet<number> = new Set([TLV.co2TriggerPpm, TLV.virtualPeakPpm]);
const byId = (id: number): Field => FIELDS.find((f) => f.id === id)!;

/**
 * Fields shown in the main tab: what someone changes while OPERATING the globe.
 * Everything else is signal-chain tuning and lives under "Avançado", so the panel a
 * person meets first is short enough to read. Both tabs stay in the DOM, so a value
 * tuned under Avançado is still collected and applied.
 */
const BASIC_IDS: ReadonlySet<number> = new Set([
  TLV.imuChip, TLV.imuNotifyHz, TLV.quatSmoothMode,
  TLV.audioEnabled, TLV.breathDetector, TLV.potControlsThreshold, TLV.breathMetric, TLV.breathThresholdNegDbX100, TLV.breathRearmDb, TLV.debounceMs,
  TLV.audioBpfEnabled,
  // Three of the navigation fields (joyMaxSpeedDegS, joyFullAngleDeg, joyCurveX10) only show in joystick mode.
  TLV.navMode, TLV.joyMaxSpeedDegS, TLV.joyFullAngleDeg, TLV.joyCurveX10,
  TLV.co2Enabled, TLV.co2TriggerPpm, TLV.virtualPeakPpm, TLV.virtualHoldMs,
  TLV.bleName, TLV.pin,
]);

type Tier = 'basico' | 'avancado';
const tierOf = (f: Field): Tier => (BASIC_IDS.has(f.id) ? 'basico' : 'avancado');

/**
 * Firmware defaults, mirroring `firmware/Gaiaball/src/logic/GaiaConfig.h`. The form is
 * pre-filled with these so no field ever starts blank: an empty number box says nothing
 * about what the device will do, while the default says exactly that. The PIN is absent
 * on purpose — it is write-only, and showing one would suggest it had been read.
 */
export const FIELD_DEFAULTS: ReadonlyMap<number, number | string> = new Map<number, number | string>([
  [TLV.imuChip, IMU_AUTO],
  [TLV.imuNotifyHz, 50],
  [TLV.gyroFsSel, 2],
  [TLV.imuDlpfMode, 0],
  [TLV.fusionGainX100, 50],
  [TLV.accelRejectionDeg, 10],
  [TLV.rejectionTimeoutS, 5],
  [TLV.biasRestThDpsX100, 200],
  [TLV.biasMaxDpsX100, 1000],
  [TLV.biasTauS, 4],
  [TLV.quatSmoothMode, 0],
  [TLV.slerpAmount, 0],
  [TLV.oneEuroFcMinX100, 100],
  [TLV.oneEuroBetaX1000, 20],
  [TLV.accelLpAlphaX1000, 0],
  [TLV.accelHampelKX10, 0],
  [TLV.audioEnabled, 1],
  [TLV.audioFastAlphaX1000, 250],
  [TLV.audioSlowAlphaX1000, 995],
  [TLV.debounceMs, 3000],
  [TLV.potControlsThreshold, 1],
  [TLV.breathThresholdNegDbX100, 3550],
  [TLV.breathMetric, 0],
  [TLV.breathDetector, 0],
  [TLV.breathRearmDb, 6],
  [TLV.potEmaAlphaX1000, 300],
  [TLV.audioBpfEnabled, 1],
  [TLV.audioHpHz, 10],
  [TLV.audioHpQX100, 71],
  [TLV.audioHpSlopeDbOct, DEFAULT_SLOPE_DB_OCT],
  [TLV.audioLpHz, 200],
  [TLV.audioLpQX100, 71],
  [TLV.audioLpSlopeDbOct, DEFAULT_SLOPE_DB_OCT],
  [TLV.audioRawStream, 0],
  [TLV.audioWindowMs, 50],
  [TLV.breathCoherenceMaxX100, 60],
  [TLV.micSpacingMmX10, 154],
  [TLV.breathMinDurationMs, 120],
  [TLV.breathStillOnly, 1],
  [TLV.stillMaxDps, 20],
  [TLV.stillMaxAccelMg, 300],
  [TLV.stillHoldMs, 300],
  [TLV.stillWindowMs, 100],
  [TLV.co2Enabled, 1],
  [TLV.co2StaleTimeoutMs, 5000],
  [TLV.virtualPeakPpm, 2100],
  [TLV.virtualHoldMs, 10000],
  [TLV.co2RawLogMode, 0],
  [TLV.co2EmaAlphaX1000, 1000],
  [TLV.co2TriggerPpm, 1200],
  [TLV.co2TriggerHystPpm, 50],
  [TLV.navMode, 1],
  [TLV.navNotifyHz, 50],
  [TLV.navRef, '-22.905556,-47.060833'],
  [TLV.joyMaxSpeedDegS, 90],
  [TLV.joyFullAngleDeg, 60],
  [TLV.joyCurveX10, 30],
  [TLV.navStartDegS, 20],
  [TLV.navStopDegS, 5],
  [TLV.navStopMs, 420],
  [TLV.joyStartDegSX10, 10],
  [TLV.joyStopDegSX10, 5],
  [TLV.serialLogEnabled, 0],
  [TLV.bleName, 'Globo_1'],
]);

/** Exported for the test that keeps the two tables honest. */
export const CONFIG_FIELDS: readonly Field[] = FIELDS;
export const BASIC_FIELD_IDS: ReadonlySet<number> = BASIC_IDS;

function decodeValue(f: Field, dv: DataView): number | string | null {
  if (f.kind === 'text') return new TextDecoder().decode(dv);
  if (f.kind === 'navref') {
    const r = decodeNavRef(dv);
    return r ? navRefToString(r) : null;
  }
  switch (dv.byteLength) {
    case 1: return dv.getUint8(0);
    case 2: return dv.getUint16(0, true);
    case 4: return dv.getUint32(0, true);
    default: return null;
  }
}

/**
 * A value read from the ball, written the way its field shows values ("na bola: X"); selects use the option label.
 * Decimals use the pt-BR comma, like the rest of the app ("2,5"; the reference point is "lat; lon").
 */
export function formatBallValue(f: Field, v: number | string, cfg: Map<number, unknown> = new Map()): string {
  if (f.kind === 'navref') {
    const r = parseNavRefString(String(v));
    return r ? `${r.lat.toFixed(6).replace('.', ',')}; ${r.lon.toFixed(6).replace('.', ',')}` : String(v);
  }
  if (f.kind === 'text' || f.kind === 'pin') return String(v);
  if (f.offValue !== undefined && Number(v) === f.offValue) return 'desligado';
  if (f.kind === 'checkbox') return Number(v) !== 0 ? 'ligado' : 'desligado';
  if (f.kind === 'switch') return f.switchOptions!.find((o) => o.value === Number(v))?.label ?? String(v);
  if (f.kind === 'select') return resolveOptions(f, cfg).find(([o]) => o === Number(v))?.[1] ?? String(v);
  if (f.scale || f.negate) return toDisplay(f, Number(v)).toFixed(f.decimals ?? (f.scale ? Math.round(Math.log10(f.scale)) : 0)).replace('.', ',');
  return String(v);
}

/** Register values as the form holds them -> what goes on the wire (navRef: "lat,lon" -> 8 bytes). */
export function toWireRegs(regs: TlvWrite[]): TlvWrite[] {
  return regs.map((r) => {
    if (r.id !== TLV.navRef || typeof r.value !== 'string') return r;
    const ref = parseNavRefString(r.value);
    if (!ref) throw new RangeError('navRef must be "lat,lon"');
    return { id: r.id, value: encodeNavRef(ref) };
  });
}

/** Validates the canonical navRef string ("lat,lon"): pt-BR message or null. */
export function navRefError(label: string, v: string): string | null {
  const ref = parseNavRefString(v);
  if (!ref) return `${label}: informe latitude e longitude numéricas.`;
  if (Math.abs(ref.lat) > 90) return `${label}: a latitude vai de −90 a 90.`;
  if (Math.abs(ref.lon) > 180) return `${label}: a longitude vai de −180 a 180.`;
  return null;
}

const STOP_RULE_DEFAULTS: ReadonlyMap<number, number> = new Map([
  [TLV.navStartDegS, 20], [TLV.navStopDegS, 5], [TLV.joyStartDegSX10, 10], [TLV.joyStopDegSX10, 5],
]);
/**
 * Mirror of the firmware cross rules on the RESULTING state (written value, else last known, else
 * default): stop < start for both modes. The firmware rejects the whole write otherwise.
 */
export function stopRuleError(regs: TlvWrite[], snapshot: ReadonlyMap<number, number | string>): string | null {
  const ids = [...STOP_RULE_DEFAULTS.keys()];
  if (!regs.some((r) => ids.includes(r.id))) return null;
  const finalV = (id: number): number =>
    Number(regs.find((r) => r.id === id)?.value ?? snapshot.get(id) ?? STOP_RULE_DEFAULTS.get(id));
  const mStart = finalV(TLV.navStartDegS), mStop = finalV(TLV.navStopDegS);
  if (mStop >= mStart)
    return `Espelho: a velocidade de parada (${mStop} °/s) precisa ser menor que a de partida (${mStart} °/s).`;
  const jStart = finalV(TLV.joyStartDegSX10), jStop = finalV(TLV.joyStopDegSX10);
  if (jStop >= jStart)
    return `Joystick: a velocidade de parada (${(jStop / 10).toFixed(1).replace('.', ',')} °/s) precisa ser menor que a de partida (${(jStart / 10).toFixed(1).replace('.', ',')} °/s).`;
  return null;
}

/** Tooltip of the Avançado tab. */
const ADVANCED_TAB_INFO = 'Ajustes da cadeia de sinais: faixa e filtro da IMU, ganho e rejeição da fusão, bias do giroscópio, parâmetros da suavização e dos filtros de áudio e CO₂. Abaixo deles ficam as métricas do fluxo e do firmware. O número diz quantos parâmetros vivem aqui; o ponto acende quando algum está fora do padrão de fábrica.';

/**
 * Mounts the configuration panel. Returns the container at the end of the Avançado tab,
 * below its fields, where main.ts places the metrics panel: it is a
 * bench tool, not something the person operating the globe needs to see.
 */
export function mountConfigPanel(
  root: HTMLElement, client: GaiaballClient, store: PresetStore = new PresetStore(),
  /** demo: no real link, but the form behaves as connected (main.ts fakes the device). */
  opts: { demo?: boolean } = {},
): { advancedSections: HTMLElement; band: BandSource; co2: Co2Source; metric: MetricSource; breath: BreathSource } {
  root.innerHTML = `
    <h2>Configuração</h2>
    <div data-el="strip" role="status"></div>
    <div class="row">
      <button type="button" data-act="read">Ler do dispositivo</button>
      <button type="button" data-act="apply" class="primary">Aplicar</button>
    </div>
    <p class="msg" data-el="hint">Os campos mostram os padrões de fábrica. Leia do dispositivo para ver o que está gravado — aplicar envia só o que mudou, confere a aceitação e grava de forma permanente.</p>
    <p class="msg" data-el="msg" role="status"></p>
    <div class="tabs-row">
    <div class="tabs" role="tablist" aria-label="Parâmetros">
      <button type="button" class="tab" role="tab" id="tab-basico" aria-controls="pane-basico" aria-selected="true">Básico</button>
      <button type="button" class="tab" role="tab" id="tab-avancado" aria-controls="pane-avancado" aria-selected="false" tabindex="-1">Avançado
        <span class="tab-count" data-el="advCount"></span></button>
    </div>
    <span class="tabs-info" data-el="adv-info"></span>
    </div>
    <div role="tabpanel" id="pane-basico" aria-labelledby="tab-basico" data-el="tab-basico">
      <form data-el="pane-basico" onsubmit="return false"></form>
    </div>
    <div role="tabpanel" id="pane-avancado" aria-labelledby="tab-avancado" data-el="tab-avancado" hidden>
      <form data-el="pane-avancado" onsubmit="return false"></form>
      <div class="adv-sections" data-el="adv-sections"></div>
    </div>
    <h3>Presets</h3>
    <div class="row"><input data-el="pname" type="text" placeholder="Nome do preset" aria-label="Nome do preset" />
      <button type="button" data-act="psave">Salvar preset</button></div>
    <div class="row"><select data-el="plist" aria-label="Presets salvos"></select>
      <button type="button" data-act="pload">Carregar</button>
      <button type="button" data-act="pdel">Excluir</button></div>
    <div class="row"><button type="button" data-act="pexport">Exportar JSON</button>
      <button type="button" data-act="pimport">Importar JSON</button>
      <input data-el="pfile" type="file" accept="application/json,.json" hidden /></div>
    <p class="msg" data-el="pmsg" role="status"></p>`;

  const q = <T extends HTMLElement>(sel: string): T => root.querySelector<T>(sel)!;
  const msg = q('[data-el=msg]');
  const hint = q('[data-el=hint]');
  const advCount = q('[data-el=advCount]');
  // The "i" of the Avançado tab sits next to it, not inside: the tab is itself a button, and
  // a button inside a button is invalid HTML (the browser drops it).
  q('[data-el=adv-info]').append(infoDot(ADVANCED_TAB_INFO));
  const tabs: Record<Tier, HTMLButtonElement> = {
    basico: q<HTMLButtonElement>('#tab-basico'),
    avancado: q<HTMLButtonElement>('#tab-avancado'),
  };
  const pmsg = q('[data-el=pmsg]');
  const inputs = new Map<number, HTMLInputElement | HTMLSelectElement>();
  /** On/off toggles for fields with offValue (one per filter). */
  const toggles = new Map<number, HTMLButtonElement>();
  /** On/off toggles of the on/off fields (kind 'checkbox'); the value lives in a hidden input. */
  const onOff = new Map<number, HTMLButtonElement>();
  /** Connection state: every control is disabled while there is no device. */
  let connected = client.connected || opts.demo === true;
  /** "na bola: X" under each row (the PIN has none). */
  const balls = new Map<number, HTMLElement>();
  /** The row element of every field, so `visible` can hide it. */
  const rows = new Map<number, HTMLElement>();
  /** Second input (longitude) of the navRef field; the first one lives in `inputs`. */
  let navLon!: HTMLInputElement;
  /** Slide switches by register id (the hidden input in `inputs` holds the value). */
  const switches = new Map<number, HTMLButtonElement>();
  /** Description paragraph under a switch row. */
  const descs = new Map<number, HTMLElement>();
  /**
   * Under the potentiometer source, takes the sensitivity input's place and shows the knob's
   * threshold live, locked. A separate box, never the register's input: the knob's reading must
   * not become the stored fixed value, nor mark the field as edited.
   */
  let potBox!: HTMLInputElement;
  let lastSensors: SensorsSample | null = null;

  /** Where each tier's fieldsets go. */
  const panes: Record<Tier, HTMLElement> = {
    basico: q('[data-el=pane-basico]'),
    avancado: q('[data-el=pane-avancado]'),
  };
  /** The tab panels themselves: the Avançado one also holds the panels in `adv-sections`. */
  const tabPanels: Record<Tier, HTMLElement> = {
    basico: q('[data-el=tab-basico]'),
    avancado: q('[data-el=tab-avancado]'),
  };

  // A group with fields in both tiers appears in both tabs, carrying only the fields of
  // that tier: "Áudio" keeps its operating controls up front and its envelopes behind.
  for (const g of GROUPS) {
    for (const tier of ['basico', 'avancado'] as Tier[]) {
      const fields = g.fields.filter((f) => tierOf(f) === tier);
      if (fields.length === 0) continue;
      buildGroup(g.title, fields, panes[tier]);
    }
  }

  function buildGroup(title: string, fields: readonly Field[], pane: HTMLElement): void {
    const fs = document.createElement('fieldset');
    fs.innerHTML = `<legend>${title}</legend>`;
    for (const f of fields) {
      // navRef has two inputs, so its row is a div (a <label> would bind only the first one).
      const label = document.createElement(f.kind === 'navref' || f.kind === 'switch' ? 'div' : 'label');
      label.className = 'cfg-field';
      rows.set(f.id, label);
      const name = document.createElement('span');
      name.className = 'cfg-name';
      if (f.kind === 'switch') { name.id = `cfg-name-${f.id}`; label.setAttribute('role', 'group'); label.setAttribute('aria-labelledby', name.id); }
      name.append(f.label, infoDot(f.info));
      let el: HTMLInputElement | HTMLSelectElement;
      let extra: HTMLElement | null = null;
      if (f.kind === 'navref') {
        const mk = (aria: string, lim: number): HTMLInputElement => {
          const i = document.createElement('input');
          i.type = 'number';
          i.step = '0.000001';
          i.min = String(-lim);
          i.max = String(lim);
          i.setAttribute('aria-label', `${f.label}: ${aria}`);
          i.placeholder = aria;
          return i;
        };
        const lat = mk('latitude', 90);
        navLon = mk('longitude', 180);
        el = lat;
        const wrap = document.createElement('span');
        wrap.className = 'cfg-navref';
        wrap.append(lat, navLon);
        extra = wrap;
      } else if (f.kind === 'switch') {
        // The value lives in a hidden input so the generic input/change plumbing (dirty, getValue) works unchanged.
        const hid = document.createElement('input');
        hid.type = 'hidden';
        const opts = f.switchOptions!;
        const sw = renderSwitch({
          options: opts, value: opts[0].value, label: f.label,
          onChange: (v) => {
            hid.value = String(v);
            hid.dispatchEvent(new Event('input', { bubbles: true }));
            hid.dispatchEvent(new Event('change', { bubbles: true }));
          },
        });
        hid.value = String(opts[0].value);
        switches.set(f.id, sw as HTMLButtonElement);
        el = hid;
        extra = sw;
        if (f.describe) {
          const d = document.createElement('p');
          d.className = 'cfg-desc';
          d.dataset.desc = String(f.id);
          d.id = `cfg-desc-${f.id}`;
          sw.setAttribute('aria-describedby', d.id);
          descs.set(f.id, d);
        }
      } else if (f.kind === 'checkbox') {
        // A toggle instead of a checkbox; the value lives in a hidden input, as for switches.
        const hid = document.createElement('input');
        hid.type = 'hidden';
        hid.value = '0';
        const tg = renderToggle({
          on: false, label: f.label, showState: true,
          onChange: (on) => {
            hid.value = on ? '1' : '0';
            hid.dispatchEvent(new Event('input', { bubbles: true }));
            hid.dispatchEvent(new Event('change', { bubbles: true }));
          },
        });
        onOff.set(f.id, tg);
        el = hid;
        extra = tg;
      } else if (f.kind === 'select') {
        el = document.createElement('select');
        for (const [v, t] of resolveOptions(f, new Map())) el.add(new Option(t, String(v)));
      } else {
        el = document.createElement('input');
        el.type = f.kind === 'pin' ? 'password' : f.kind === 'text' ? 'text' : f.kind;
        const lo = f.min !== undefined ? toDisplay(f, f.min) : undefined;
        const hi = f.max !== undefined ? toDisplay(f, f.max) : undefined;
        if (lo !== undefined && hi !== undefined) { el.min = String(Math.min(lo, hi)); el.max = String(Math.max(lo, hi)); }
        if (f.step !== undefined) el.step = String(f.step);
        else if (f.scale) el.step = String(1 / f.scale);
        if (f.kind === 'text') el.maxLength = 16;
        if (f.kind === 'pin') { el.maxLength = 4; el.inputMode = 'numeric'; el.autocomplete = 'off'; el.placeholder = '····'; }
      }
      el.dataset.reg = String(f.id);
      if (f.offValue !== undefined) {
        const tg = renderToggle({
          on: true, label: f.label,
          onChange: (on) => {
            label.classList.toggle('filter-off', !on);
            tg.dispatchEvent(new Event('change'));
          },
        });
        tg.classList.add('filter-toggle');
        tg.title = 'Ligar/desligar este filtro';
        name.prepend(tg);
        toggles.set(f.id, tg);
      }
      label.append(name, extra ?? el);
      if (f.id === TLV.breathThresholdNegDbX100) {
        // After the register's input, so the <label> still names that one (its first control).
        potBox = document.createElement('input');
        potBox.type = 'number';
        potBox.dataset.el = 'pot-dbfs';
        potBox.disabled = true;
        potBox.hidden = true;
        potBox.placeholder = '—';
        potBox.setAttribute('aria-label', `${f.label}: valor atual do potenciômetro`);
        label.append(potBox);
      }
      if (f.kind === 'checkbox') label.append(el);
      if (f.kind === 'switch') {
        label.append(el);
        const d = descs.get(f.id);
        if (d) label.append(d);
      }
      fs.append(label);
      if (f.id !== TLV.pin) {
        // After the row, not inside it: a label's text is the control's accessible name.
        const ball = document.createElement('p');
        ball.className = 'cfg-ball';
        ball.id = `cfg-ball-${f.id}`;
        ball.hidden = true;
        fs.append(ball);
        balls.set(f.id, ball);
        if (el.type !== 'hidden') el.setAttribute('aria-describedby', ball.id);
      }
      inputs.set(f.id, el);
      if (f.id === TLV.imuChip) {
        // Visible (not tooltip-only) because a switch silently does nothing until the ball reboots.
        // Sits outside the <label> so clicking the button does not focus the select.
        const b = document.createElement('div');
        b.className = 'banner cfg-reboot';
        b.dataset.el = 'imu-reboot';
        b.hidden = true;
        b.setAttribute('role', 'status');
        b.innerHTML = '<span>A troca de IMU só vale depois de reiniciar a bola.</span> <button type="button" data-act="imu-reboot">Reiniciar agora</button>';
        fs.append(b);
      }
    }
    pane.append(fs);
  }

  /** Last values known to be on the device (read or read-back). PIN never appears here. */
  let snapshot = new Map<number, number | string>();
  /** Fields the user (or a loaded preset) touched that the device never reported. */
  const dirty = new Set<number>();
  for (const [id, el] of inputs) {
    el.addEventListener('input', () => { dirty.add(id); refreshForm(); });
    el.addEventListener('change', () => {
      if (id === TLV.imuChip) { refreshDependentOptions(); refreshImuBanner(); }
      if (id === TLV.navMode || id === TLV.breathDetector || id === TLV.potControlsThreshold
        || id === TLV.audioHpSlopeDbOct || id === TLV.audioLpSlopeDbOct) refreshVisibility();
      if (GOVERNORS.has(id)) applyEnabled();
      if (BAND_IDS.has(id)) emitBand();
      if (CO2_IDS.has(id)) emitCo2();
      if (id === TLV.breathMetric) emitMetric();
      if (BREATH_FORM_IDS.has(id)) emitBreath();
      refreshDescribe();
      refreshForm();
    });
    if (BAND_IDS.has(id)) el.addEventListener('input', () => emitBand());
    if (CO2_IDS.has(id)) el.addEventListener('input', () => emitCo2());
    if (BREATH_FORM_IDS.has(id)) el.addEventListener('input', () => emitBreath());
  }
  navLon.addEventListener('input', () => { dirty.add(TLV.navRef); refreshForm(); });
  navLon.addEventListener('change', () => refreshForm());
  for (const [id, tg] of toggles) tg.addEventListener('change', () => {
    dirty.add(id); refreshForm(); applyEnabled();
    if (BREATH_FORM_IDS.has(id)) emitBreath();
  });

  const getValue = (f: Field): number | string | null => {
    const el = inputs.get(f.id)!;
    // A filter whose toggle is off writes its "off" value, whatever the input shows.
    if (f.offValue !== undefined && !isToggleOn(toggles.get(f.id)!)) return f.offValue;
    if (f.kind === 'checkbox') return Number(el.value) !== 0 ? 1 : 0;
    if (f.kind === 'switch') return Number(el.value);
    if (f.kind === 'text' || f.kind === 'pin') return el.value;
    if (f.kind === 'navref') {
      // One canonical string "lat,lon" (6 decimals) keeps snapshot/compare/dirty working with ===.
      if (el.value.trim() === '' || navLon.value.trim() === '') return null;
      const lat = Number(el.value), lon = Number(navLon.value);
      return Number.isFinite(lat) && Number.isFinite(lon) ? navRefToString({ lat, lon }) : null;
    }
    if (el.value.trim() === '') return null;
    return fromDisplay(f, Number(el.value));
  };
  const setValue = (f: Field, v: number | string): void => {
    const el = inputs.get(f.id)!;
    if (f.offValue !== undefined) {
      const on = Number(v) !== f.offValue;
      setToggleValue(toggles.get(f.id)!, on);
      el.closest('.cfg-field')?.classList.toggle('filter-off', !on);
      // Keep a sensible value visible while off, so turning the filter back on works. A scaled
      // field (the coherence limit, x100) shows it in display units, like any other number.
      const shown = on ? Number(v) : (f.onDefault ?? f.min ?? 0);
      el.value = f.scale || f.negate ? toDisplayText(f, shown) : String(shown);
      return;
    }
    if (f.kind === 'checkbox') {
      const on = Number(v) !== 0;
      el.value = on ? '1' : '0';
      setToggleValue(onOff.get(f.id)!, on);
    }
    else if (f.kind === 'switch') { el.value = String(v); setSwitchValue(switches.get(f.id)!, Number(v)); }
    else if (f.kind === 'navref') {
      const ref = parseNavRefString(String(v));
      el.value = ref ? ref.lat.toFixed(6) : '';
      navLon.value = ref ? ref.lon.toFixed(6) : '';
    }
    else if (f.scale || f.negate) el.value = toDisplayText(f, Number(v));
    else el.value = String(v);
  };
  /** Shows or hides rows whose `visible` depends on the form (joystick sensitivity follows navMode). */
  const refreshVisibility = (): void => {
    const view = formView();
    for (const f of FIELDS) {
      if (f.visible) rows.get(f.id)!.hidden = !f.visible(view);
    }
    applyEnabled();
    emitBand();
    emitCo2();
    emitMetric();
    emitBreath();
    refreshDescribe();
    refreshPotBox();
    refreshMarkers();
  };
  /**
   * Which controls take input. Nothing does without a device; a field governed by an on/off
   * field that is off is dimmed and locked (GOVERNORS), as is the input of a filter whose own
   * toggle is off, and a field whose `enabled` rule says no (sensitivity under the pot).
   */
  const applyEnabled = (): void => {
    const view = formView();
    for (const f of FIELDS) {
      const off = governedOff(f.id, view);
      rows.get(f.id)!.classList.toggle('cfg-off', off);
      const can = connected && !off;
      const own = f.enabled ? f.enabled(view) : true;
      const tg = toggles.get(f.id);
      const filterOn = !tg || isToggleOn(tg);
      inputs.get(f.id)!.disabled = !(can && own && filterOn);
      if (tg) tg.disabled = !can;
      const sw = switches.get(f.id);
      if (sw) sw.disabled = !can;
      const oo = onOff.get(f.id);
      if (oo) oo.disabled = !can;
      if (f.kind === 'navref') navLon.disabled = !can;
    }
  };
  /** The band-pass as the form shows it, for the spectrum's shading (it follows the controls, applied or not). */
  const formBand = (): FormBand => {
    const num = (id: number): number | null => { const v = getValue(byId(id)); return typeof v === 'number' ? v : null; };
    return {
      enabled: getValue(byId(TLV.audioBpfEnabled)) === 1,
      hpHz: num(TLV.audioHpHz),
      hpQX100: num(TLV.audioHpQX100),
      hpSlopeDbOct: num(TLV.audioHpSlopeDbOct),
      lpHz: num(TLV.audioLpHz),
      lpQX100: num(TLV.audioLpQX100),
      lpSlopeDbOct: num(TLV.audioLpSlopeDbOct),
      // Differs from the ball, like Aplicar judges it (changedFields): touching a control and
      // putting it back is not a pending change.
      edited: [...BAND_IDS].some((id) => {
        const v = getValue(byId(id));
        return snapshot.has(id) ? snapshot.get(id) !== v : dirty.has(id);
      }),
    };
  };
  const bandListeners = new Set<(b: FormBand) => void>();
  const emitBand = (): void => {
    if (bandListeners.size === 0) return;
    const b = formBand();
    for (const fn of bandListeners) fn(b);
  };
  /** CO2 trigger and virtual peak as the form shows them; an empty field is null. */
  const formCo2 = (): Co2Levels => {
    const num = (id: number): number | null => { const v = getValue(byId(id)); return typeof v === 'number' ? v : null; };
    return { triggerPpm: num(TLV.co2TriggerPpm), virtualPeakPpm: num(TLV.virtualPeakPpm) };
  };
  const co2Listeners = new Set<(c: Co2Levels) => void>();
  const emitCo2 = (): void => {
    if (co2Listeners.size === 0) return;
    const c = formCo2();
    for (const fn of co2Listeners) fn(c);
  };
  /** The discriminators as the form shows them, for the marks on the Sopro card. */
  const formBreath = (): BreathForm => {
    const num = (id: number): number | null => { const v = getValue(byId(id)); return typeof v === 'number' ? v : null; };
    const coh = num(TLV.breathCoherenceMaxX100);
    const still = num(TLV.breathStillOnly);
    return { coherenceLimit: coh !== null && coh < 100 ? coh / 100 : null, stillOnly: still === null ? null : still !== 0, maxDps: num(TLV.stillMaxDps) };
  };
  const breathListeners = new Set<(b: BreathForm) => void>();
  const emitBreath = (): void => {
    if (breathListeners.size === 0) return;
    const b = formBreath();
    for (const fn of breathListeners) fn(b);
  };
  /** RMS/Pico switch as the form shows it, for the threshold line in the charts. */
  const formMetric = (): boolean | null => {
    const v = getValue(byId(TLV.breathMetric));
    return v === 1 ? true : v === 0 ? false : null;
  };
  const metricListeners = new Set<(peak: boolean | null) => void>();
  const emitMetric = (): void => {
    if (metricListeners.size === 0) return;
    const m = formMetric();
    for (const fn of metricListeners) fn(m);
  };
  const refreshDescribe = (): void => {
    for (const f of FIELDS) {
      const d = descs.get(f.id);
      if (d && f.describe) d.textContent = f.describe(Number(inputs.get(f.id)!.value));
    }
  };
  /** One box in the Sensibilidade row: the stored value (Valor fixo) or the knob, live (Potenciômetro). */
  const refreshPotBox = (): void => {
    const pot = Number(inputs.get(TLV.potControlsThreshold)?.value) === 1;
    inputs.get(TLV.breathThresholdNegDbX100)!.hidden = pot;
    potBox.hidden = !pot;
    // Same format as the input it stands in for (scale 100: two decimals).
    potBox.value = lastSensors ? potRawToDbfs(lastSensors.potRaw).toFixed(2) : '';
  };
  client.addEventListener('sensors', (ev) => {
    lastSensors = (ev as CustomEvent<SensorsSample>).detail;
    refreshPotBox();
  });
  /** Live form values by register id, for fields whose options depend on other fields. */
  /** TLV 0x35 from the last read; has no Field because populate only keeps registers that do. */
  let imuDetected: number | undefined;
  const formView = (): Map<number, unknown> => {
    const m = new Map<number, unknown>();
    for (const f of FIELDS) m.set(f.id, getValue(f));
    m.set(TLV.imuDetected, imuDetected); // not a Field: lets automático label the DLPF of the chip found
    return m;
  };
  /** Relabel selects whose options are a function of the form (DLPF follows imuChip), keeping the value. */
  const refreshDependentOptions = (): void => {
    const view = formView();
    for (const f of FIELDS) {
      if (typeof f.options !== 'function') continue;
      const el = inputs.get(f.id) as HTMLSelectElement;
      const keep = el.value;
      el.replaceChildren(...f.options(view).map(([v, t]) => new Option(t, String(v))));
      el.value = keep;
    }
  };
  const imuBanner = q('[data-el=imu-reboot]');
  const refreshImuBanner = (): void => {
    const sel = getValue(byId(TLV.imuChip));
    const read = snapshot.get(TLV.imuChip);
    imuBanner.hidden = !(typeof sel === 'number' &&
      imuRebootPending(sel, typeof read === 'number' ? read : undefined, imuDetected));
  };
  q('[data-act=imu-reboot]').addEventListener('click', () => {
    if (!confirm('Reiniciar o dispositivo? A conexão será perdida.')) return;
    void client.sendCommand(0x13).then(() => say('Reiniciar: enviado.'), fail);
  });
  /** Maps already handed to publishExplicit: a read the person asked for, which discards edits. */
  const explicitReads = new WeakSet<Map<number, DataView>>();
  /** Preset loaded into the form and not yet applied or discarded (for the preset message). */
  let loadedPreset: string | null = null;
  /**
   * Shows what the ball reports. keepEdits (automatic read on connect, the stage bar's read-back):
   * snapshot and reported ids are refreshed and every field the person has NOT edited takes the
   * ball's value, while edited fields (typed, or set by a preset, since the last explicit read or
   * apply) keep their value and stay marked as differing from the ball. Otherwise (explicit read,
   * read-back of Aplicar) every edit is discarded.
   */
  const populate = (regs: Map<number, DataView>, keepEdits: boolean): void => {
    snapshot = new Map();
    const det = regs.get(TLV.imuDetected);
    imuDetected = det && det.byteLength === 1 ? det.getUint8(0) : undefined;
    const fieldOf = new Map<number, Field>();
    for (const f of FIELDS) {
      if (f.id === TLV.pin) continue; // firmware never sends the PIN
      const dv = regs.get(f.id);
      if (!dv) continue;
      const v = decodeValue(f, dv);
      if (v === null) continue;
      snapshot.set(f.id, v);
      fieldOf.set(f.id, f);
    }
    const plan = populatePlan(snapshot.keys(), dirty, keepEdits);
    for (const id of plan.overwrite) setValue(fieldOf.get(id)!, snapshot.get(id)!);
    dirty.clear();
    for (const id of plan.edited) dirty.add(id);
    if (!keepEdits) (inputs.get(TLV.pin) as HTMLInputElement).value = '';
    refreshDependentOptions();
    // An edit that now equals the ball needs no protection from the next automatic read.
    for (const id of [...dirty]) {
      const f = fieldOf.get(id);
      if (f && getValue(f) === snapshot.get(id)) dirty.delete(id);
    }
    refreshVisibility();
    refreshImuBanner();
    const kept = pendingCount();
    if (keepEdits && kept > 0) {
      hint.textContent = `Lido do dispositivo. ${kept} campo(s) editado(s) foram mantidos e estão marcados com o valor que a bola tem. Aplicar envia só o que mudou, confere a aceitação e grava de forma permanente.`;
      if (loadedPreset) pmsg.textContent = `Preset "${loadedPreset}" mantido no formulário depois da leitura da bola. Clique em Aplicar para enviar.`;
    } else {
      hint.textContent = 'Lido do dispositivo. Aplicar envia só o que mudou, confere a aceitação e grava de forma permanente.';
      if (loadedPreset) pmsg.textContent = `Preset "${loadedPreset}" não está mais no formulário: ele mostra os valores da bola.`;
      loadedPreset = null;
    }
    refreshForm();
  };

  /** Fills every field with the firmware default. Does NOT mark anything dirty, so a
   *  pre-filled value is never written to the device unless the person edits it. */
  const seedDefaults = (): void => {
    for (const f of FIELDS) {
      const d = FIELD_DEFAULTS.get(f.id);
      if (d !== undefined) setValue(f, d);
    }
    refreshDependentOptions();
    refreshVisibility();
  };

  /** How many advanced parameters currently sit away from the firmware default. */
  const offDefaultCount = (): number => {
    let n = 0;
    for (const f of FIELDS) {
      if (tierOf(f) !== 'avancado') continue;
      const d = FIELD_DEFAULTS.get(f.id);
      if (d === undefined) continue;
      if (getValue(f) !== d) n++;
    }
    return n;
  };

  const advTotal = FIELDS.filter((f) => tierOf(f) === 'avancado').length;
  const refreshAdvCount = (): void => {
    const off = offDefaultCount();
    advCount.textContent = String(advTotal);
    tabs.avancado.classList.toggle('has-off', off > 0);
    tabs.avancado.title = off > 0
      ? `${advTotal} parâmetros · ${off} fora do padrão de fábrica`
      : `${advTotal} parâmetros, todos no padrão de fábrica`;
  };

  const selectTab = (tier: Tier): void => {
    for (const t of ['basico', 'avancado'] as Tier[]) {
      const on = t === tier;
      tabs[t].setAttribute('aria-selected', String(on));
      tabs[t].tabIndex = on ? 0 : -1;
      tabPanels[t].hidden = !on;
    }
  };
  for (const t of ['basico', 'avancado'] as Tier[]) {
    tabs[t].addEventListener('click', () => selectTab(t));
  }
  // Arrow keys move between tabs, as a tablist is expected to.
  for (const t of ['basico', 'avancado'] as Tier[]) {
    tabs[t].addEventListener('keydown', (ev) => {
      const k = (ev as KeyboardEvent).key;
      if (k !== 'ArrowLeft' && k !== 'ArrowRight') return;
      ev.preventDefault();
      const next: Tier = t === 'basico' ? 'avancado' : 'basico';
      selectTab(next);
      tabs[next].focus();
    });
  }

  /** Validate one field value; returns a pt-BR error or null. */
  const validate = (f: Field, v: number | string | null): string | null => {
    if (v === null || (typeof v === 'number' && !Number.isFinite(v))) return `${f.label}: informe um número.`;
    if (f.kind === 'navref') return navRefError(f.label, String(v));
    if (typeof v === 'number') {
      const sc = f.scale ?? 1;
      const shown = (n: number): string => (sc === 1 ? String(n) : (n / sc).toFixed(1).replace('.', ','));
      if (!Number.isInteger(v)) return `${f.label}: use um número inteiro.`;
      if (f.min !== undefined && v < f.min) return `${f.label}: mínimo ${shown(f.min)}.`;
      if (f.max !== undefined && v > f.max) return `${f.label}: máximo ${shown(f.max)}.`;
    }
    if (f.id === TLV.pin && !/^\d{4}$/.test(String(v))) return `${f.label}: exatamente 4 dígitos.`;
    try { encodeTlv(toWireRegs([{ id: f.id, value: v }])); }
    catch (e) {
      if (e instanceof RangeError) return `${f.label}: valor inválido (${f.kind === 'text' ? 'de 1 a 16 bytes' : 'fora da faixa'}).`;
      throw e;
    }
    return null;
  };

  const say = (t: string): void => { msg.textContent = t; };
  const fail = (e: unknown): void => say(bleErrorMessage(e));
  const hasPin = (f: Field): boolean => f.id === TLV.pin;

  /** Mirror of the firmware rule: the band-pass must be a real band (LP > HP). */
  const BAND_DEFAULTS: ReadonlyMap<number, number> = new Map([[TLV.audioHpHz, 10], [TLV.audioLpHz, 200]]);
  const bandError = (regs: TlvWrite[]): string | null => {
    const ids = [...BAND_DEFAULTS.keys()];
    if (!regs.some((r) => ids.includes(r.id))) return null;
    const finalV = (id: number): number =>
      Number(regs.find((r) => r.id === id)?.value ?? snapshot.get(id) ?? BAND_DEFAULTS.get(id));
    if (finalV(TLV.audioLpHz) <= finalV(TLV.audioHpHz))
      return 'Banda inválida: o low-pass precisa ficar acima do high-pass (LP > HP).';
    return null;
  };

  /**
   * Fields that differ from the ball (PIN: only when typed; a field the ball never reported:
   * only when edited), with the form's value, before validation or the unknown-id filter.
   */
  const changedFields = (): { f: Field; v: number | string | null }[] => {
    const out: { f: Field; v: number | string | null }[] = [];
    for (const f of FIELDS) {
      const v = getValue(f);
      if (hasPin(f)) {
        if (v === '') continue;
      } else if (snapshot.has(f.id)) {
        if (snapshot.get(f.id) === v) continue;
      } else if (!dirty.has(f.id)) continue; // never reported by the device and untouched
      // A hidden row the person emptied (e.g. the Q of a 6 dB/oct cut) has nothing to send.
      if (v === null && rows.get(f.id)?.hidden) continue;
      out.push({ f, v });
    }
    return out;
  };

  /** Collect only fields that differ from the snapshot (see changedFields). */
  const collectChanged = (): { regs: TlvWrite[]; error: string | null } => {
    const regs: TlvWrite[] = [];
    for (const { f, v } of changedFields()) {
      const err = validate(f, v);
      if (err) return { regs: [], error: err };
      regs.push({ id: f.id, value: v as number | string });
    }
    const bandErr = bandError(regs);
    if (bandErr) return { regs: [], error: bandErr };
    const stopErr = stopRuleError(regs, snapshot);
    if (stopErr) return { regs: [], error: stopErr };
    return { regs, error: null };
  };

  /** How many fields Aplicar would send, counted before validation (an invalid one is still pending). */
  const pendingCount = (): number => {
    if (snapshot.size === 0) return 0;
    return changedFields().length;
  };

  const applyBtn = q<HTMLButtonElement>('[data-act=apply]');
  /**
   * Marks, while a read from the ball exists, every field whose form value is not the ball's
   * ("na bola: X"); the Aplicar label carries the number of fields it would send.
   */
  const refreshMarkers = (): void => {
    const view = snapshot.size > 0 ? formView() : null;
    for (const f of FIELDS) {
      const el = balls.get(f.id);
      if (!el) continue;
      let text = '';
      if (view && snapshot.has(f.id) && getValue(f) !== snapshot.get(f.id)) {
        text = `na bola: ${formatBallValue(f, snapshot.get(f.id)!, view)}`;
      }
      el.textContent = text;
      el.hidden = text === '' || rows.get(f.id)!.hidden;
    }
    applyBtn.textContent = applyLabel(pendingCount());
  };
  /** Everything derived from the form's current values. */
  const refreshForm = (): void => { refreshAdvCount(); refreshMarkers(); };

  /** Single path for every configuration read (button, Aplicar, connect): the panels listen to 'config'. */
  const publish = (regs: Map<number, DataView>): void => {
    explicitReads.add(regs); // the person asked for this one (button, Aplicar): it discards edits
    client.dispatchEvent(new CustomEvent('config', { detail: regs }));
  };
  const doRead = async (): Promise<void> => {
    publish(await client.readConfig());
  };

  q('[data-act=read]').addEventListener('click', () => {
    void doRead().then(() => say('Configuração lida do dispositivo.'), fail);
  });

  q('[data-act=apply]').addEventListener('click', () => {
    void (async () => {
      if (snapshot.size === 0) { say('Leia a configuração do dispositivo antes de aplicar.'); return; }
      const { regs, error } = collectChanged();
      if (error) { say(error); return; }
      if (regs.length === 0) { say('Nenhuma alteração para aplicar.'); return; }
      // The ball is being flashed or rebooting into new firmware (specs/002, FR-015).
      if (isFirmwareUpdateActive()) { say('Aguarde o fim da atualização do firmware.'); return; }
      await client.writeConfig(toWireRegs(regs));
      // The firmware cannot signal rejected writes: read back and compare.
      const back = await client.readConfig();
      const rejected: string[] = [];
      for (const r of regs) {
        if (r.id === TLV.pin) continue;
        const dv = back.get(r.id);
        const f = byId(r.id);
        const got = dv ? decodeValue(f, dv) : null;
        if (got !== r.value) rejected.push(f.label);
      }
      if (loadedPreset) { pmsg.textContent = `Preset "${loadedPreset}" enviado com Aplicar.`; loadedPreset = null; }
      publish(back);
      const pinNote = regs.some((r) => r.id === TLV.pin) ? ' Novo PIN enviado (não verificável).' : '';
      if (rejected.length > 0) {
        const lock = lockStateFrom(back);
        say(lock === 'locked' || lock === 'locked-out'
          ? `⚠ A bola está bloqueada e não aceitou as mudanças: digite o PIN em Conexão e clique em Desbloquear (vale só para esta conexão), depois Aplicar de novo.`
          : `⚠ alguns valores não foram aceitos (desbloqueou com o PIN?): ${rejected.join(', ')}.${pinNote}`);
        return;
      }
      // Changes made through this UI are meant to survive power cycles: persist now.
      await client.sendCommand(0x11);
      say(`Aplicado, verificado e salvo no dispositivo (${regs.length} registro(s)).${pinNote}`);
    })().catch(fail);
  });

  // ---- presets ----
  const plist = q<HTMLSelectElement>('[data-el=plist]');
  const pname = q<HTMLInputElement>('[data-el=pname]');
  const pfile = q<HTMLInputElement>('[data-el=pfile]');
  const refreshPresets = (select?: string): void => {
    plist.replaceChildren(...store.list().map((p) => new Option(p.name, p.name)));
    if (select) plist.value = select;
  };
  refreshPresets();

  // Start on the basic tab with every field showing the firmware default, so the panel
  // is readable before anything has been read from the device.
  seedDefaults();
  selectTab('basico');
  refreshForm();

  q('[data-act=psave]').addEventListener('click', () => {
    const name = pname.value.trim();
    if (!name) { pmsg.textContent = 'Informe um nome para o preset.'; return; }
    if (snapshot.size === 0) { pmsg.textContent = 'Leia a configuração do dispositivo antes de salvar um preset.'; return; }
    const regs: TlvWrite[] = [];
    for (const f of FIELDS) {
      if (isPerBall(f)) continue; // PIN, IMU chip and navigation reference belong to one ball
      const v = getValue(f);
      if (v === null) continue; // empty numeric field (never read): not part of the preset
      const err = validate(f, v);
      if (err) { pmsg.textContent = err; return; }
      regs.push({ id: f.id, value: v as number | string });
    }
    store.save(name, regs);
    refreshPresets(name);
    pmsg.textContent = `Preset "${name}" salvo.`;
  });
  q('[data-act=pload]').addEventListener('click', () => {
    const p = store.list().find((x) => x.name === plist.value);
    if (!p) { pmsg.textContent = 'Selecione um preset.'; return; }
    for (const r of migratePresetRegs(p.regs)) {
      const f = FIELDS.find((x) => x.id === r.id);
      // Per-ball registers (PIN, IMU chip, navigation reference) are never
      // part of a preset, even one saved by an older version that did include them.
      if (f && !isPerBall(f) && typeof r.value !== 'object') { setValue(f, r.value); dirty.add(f.id); }
    }
    loadedPreset = p.name;
    refreshVisibility();
    refreshForm();
    pmsg.textContent = `Preset "${p.name}" carregado no formulário. Clique em Aplicar para enviar.`;
  });
  q('[data-act=pdel]').addEventListener('click', () => {
    const name = plist.value;
    if (!name || !confirm(`Excluir o preset "${name}"?`)) return;
    store.remove(name);
    refreshPresets();
    pmsg.textContent = `Preset "${name}" excluído.`;
  });
  q('[data-act=pexport]').addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([store.exportJson()], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'gaiaball-presets.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  q('[data-act=pimport]').addEventListener('click', () => pfile.click());
  pfile.addEventListener('change', () => {
    const file = pfile.files?.[0];
    if (!file) return;
    void file.text().then((t) => {
      const n = store.importJson(t);
      refreshPresets();
      pmsg.textContent = n > 0 ? `${n} preset(s) importado(s).` : 'Arquivo inválido: nada foi importado.';
    }, () => { pmsg.textContent = 'Não foi possível ler o arquivo.'; }).finally(() => { pfile.value = ''; });
  });

  // ---- status strip: what the automatic read is doing, and when the values were taken ----
  const strip = q('[data-el=strip]');
  let readState: ConfigReadState | null = null;
  let okAt: Date | null = null;
  const renderStrip = (): void => {
    const sel = snapshot.get(TLV.imuChip);
    const view = stripView({
      connected, read: readState, okAt,
      chip: imuInUseName(imuDetected, typeof sel === 'number' ? sel : 0),
    });
    strip.replaceChildren();
    strip.className = view ? 'cfg-strip' : '';
    if (!view) return;
    const text = document.createElement('span');
    text.textContent = view.text;
    strip.append(text);
    if (view.retry) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.act = 'retry';
      b.textContent = 'Tentar de novo';
      b.addEventListener('click', () => client.dispatchEvent(new CustomEvent('config-retry')));
      strip.append(b);
    }
  };

  // ---- connection gating (presets stay usable offline) ----
  const actions = [q<HTMLButtonElement>('[data-act=read]'), q<HTMLButtonElement>('[data-act=apply]')];
  const render = (d: StatusDetail): void => {
    connected = d.connected;
    for (const el of actions) el.disabled = !d.connected;
    // Re-applies the enabled state of every field: connection, on/off sections and own rules.
    refreshVisibility();
    if (!d.connected) {
      if (snapshot.size > 0) hint.textContent = 'Desconectado. Os campos mostram a última leitura da bola; conecte para ver e aplicar o estado atual.';
      snapshot = new Map(); imuDetected = undefined; refreshImuBanner();
    }
    refreshForm();
    renderStrip();
  };
  client.addEventListener('status', (ev) => render((ev as CustomEvent<StatusDetail>).detail));
  client.addEventListener('config', (ev) => {
    const regs = (ev as CustomEvent<Map<number, DataView>>).detail;
    populate(regs, !explicitReads.has(regs));
    // Any read from the ball, whoever asked for it, is a fresh set of values.
    readState = 'ok';
    okAt = new Date();
    renderStrip();
  });
  client.addEventListener('config-read', (ev) => {
    const d = (ev as CustomEvent<ConfigReadDetail>).detail;
    readState = d.state;
    if (d.state === 'ok' && d.at) okAt = d.at;
    renderStrip();
  });
  render({ connected: client.connected || opts.demo === true, name: null });
  // Descriptions under the switches must read right from the first paint, connected or not (also in demo mode).
  refreshDescribe();
  return {
    advancedSections: q('[data-el=adv-sections]'),
    band: {
      current: formBand,
      subscribe: (fn: (b: FormBand) => void): void => { bandListeners.add(fn); fn(formBand()); },
    },
    co2: {
      current: formCo2,
      subscribe: (fn: (c: Co2Levels) => void): void => { co2Listeners.add(fn); fn(formCo2()); },
    },
    metric: {
      current: formMetric,
      subscribe: (fn: (peak: boolean | null) => void): void => { metricListeners.add(fn); fn(formMetric()); },
    },
    breath: {
      current: formBreath,
      subscribe: (fn: (b: BreathForm) => void): void => { breathListeners.add(fn); fn(formBreath()); },
    },
  };
}
