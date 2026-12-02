// The update dialog: the confirm step with the settings sentence (FR-021), every UpdateSession
// stage with its progress (FR-014–FR-017), the failures with their hints or the Linux guide
// (FR-018, FR-019a), and the beforeunload guard while the ball is being written (FR-015).
import type { VersionComparison } from './compare';
import { button, el } from './dom';
import { renderFailure } from './failure-view';
import type { LinuxSerialGuide } from './linux-serial-guide';
import {
  RECONNECT_BLE,
  RECONNECT_USB,
  REINSTALL,
  RETRY,
  SETTINGS_SENTENCE,
  STAGE_TEXT,
  UPDATE,
  confirmText,
  mismatchText,
  renderRich,
  succeededText,
  type FailureReason,
} from './messages';
import type { HostPlatform } from './serial-access';
import type { SessionState, Stage, UpdateKind } from './update-session';

export type UpdateDialogEvent = 'start' | 'cancel' | 'retry' | 'reconnect-usb' | 'reconnect-ble' | 'pick-port' | 'close';

export interface UpdateDialog {
  setState(s: SessionState): void;
  /** A reconnect failure, shown under the reconnect buttons until the next state. */
  showProblem(reason: FailureReason): LinuxSerialGuide | null;
  on(event: UpdateDialogEvent, cb: () => void): void;
  /** Removes the dialog and the beforeunload guard; safe to call twice. */
  close(): void;
}

export interface UpdateDialogOptions {
  comparison: VersionComparison;
  kind: UpdateKind;
  platform: HostPlatform;
}

const CONFIRM = 'Atualizar';
const CANCEL = 'Cancelar';
const CLOSE = 'Fechar';

/** Closing the tab in these stages would interrupt the download or the write. */
const GUARDED: ReadonlySet<Stage> = new Set<Stage>([
  'downloading',
  'verifying-download',
  'entering-bootloader',
  'writing',
  'verifying-flash',
  'rebooting',
]);

/** Stages where every button is disabled: the session is busy. */
const BUSY: ReadonlySet<Stage> = new Set<Stage>([...GUARDED, 'confirming']);

function guardUnload(e: BeforeUnloadEvent): void {
  e.preventDefault();
  e.returnValue = ''; // older Chromium needs returnValue set
}

export function openUpdateDialog(opts: UpdateDialogOptions): UpdateDialog {
  const handlers = new Map<UpdateDialogEvent, (() => void)[]>();
  const emit = (e: UpdateDialogEvent) => (handlers.get(e) ?? []).forEach((cb) => cb());
  const latest = opts.comparison.latest ?? '';

  const overlay = el('div', { class: 'fw-overlay' });
  const box = el('div', { class: 'fw-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'fw-dialog-title' });
  const title = el('h3', { id: 'fw-dialog-title' }, opts.kind === 'reinstall' ? REINSTALL : UPDATE);
  const msg = el('p', { class: 'fw-msg', 'data-el': 'dlg-msg', role: 'status', 'aria-live': 'polite' });
  const bar = el('progress', { max: '100' });
  const problem = el('div', { class: 'fw-problem', 'data-el': 'dlg-problem', role: 'alert' });
  const actions = el('div', { class: 'row', 'data-el': 'dlg-actions' });
  bar.hidden = true;
  box.append(title, msg, bar, problem, actions);
  overlay.append(box);
  document.body.append(overlay);

  let guide: LinuxSerialGuide | null = null;
  let stage: Stage = 'idle';
  let guarded = false;
  let closed = false;

  const setGuard = (on: boolean): void => {
    if (on === guarded) return;
    guarded = on;
    if (on) window.addEventListener('beforeunload', guardUnload);
    else window.removeEventListener('beforeunload', guardUnload);
  };

  const clearProblem = (): void => {
    guide?.destroy();
    guide = null;
    problem.replaceChildren();
  };

  /** The guide's buttons: retry the step that failed, or pick a port again. */
  const mountProblem = (reason: FailureReason): LinuxSerialGuide | null => {
    clearProblem();
    guide = renderFailure(problem, reason, opts.platform);
    guide?.on('retry', () => emit(stage === 'failed' ? 'retry' : 'reconnect-usb'));
    guide?.on('pick-again', () => emit('pick-port'));
    return guide;
  };

  const setActions = (...buttons: HTMLButtonElement[]): void => {
    actions.replaceChildren(...buttons);
    buttons[0]?.focus();
  };

  const renderConfirm = (): void => {
    msg.replaceChildren(confirmText(opts.comparison.installed, latest), ' ');
    renderRich(msg, SETTINGS_SENTENCE[opts.comparison.settings ?? 'unknown']);
    setActions(button(CONFIRM, () => emit('start'), 'primary'), button(CANCEL, () => emit('cancel')));
  };

  const setState = (s: SessionState): void => {
    if (closed) return;
    stage = s.stage;
    clearProblem();
    setGuard(GUARDED.has(s.stage));
    bar.hidden = !(s.stage === 'downloading' || s.stage === 'writing');
    bar.value = s.progress;

    switch (s.stage) {
      case 'idle':
        renderConfirm();
        return;
      case 'downloading':
      case 'writing':
        msg.textContent = STAGE_TEXT[s.stage](s.progress);
        break;
      case 'verifying-download':
      case 'entering-bootloader':
      case 'verifying-flash':
      case 'rebooting':
      case 'confirming':
        msg.textContent = STAGE_TEXT[s.stage]();
        break;
      case 'awaiting-reconnect':
        msg.textContent = STAGE_TEXT['awaiting-reconnect']();
        setActions(
          button(RECONNECT_USB, () => emit('reconnect-usb'), 'primary'),
          button(RECONNECT_BLE, () => emit('reconnect-ble')),
          button(CLOSE, () => emit('close')),
        );
        return;
      case 'succeeded':
        msg.textContent = succeededText(s.target);
        setActions(button(CLOSE, () => emit('close'), 'primary'));
        return;
      case 'mismatch':
        msg.textContent = mismatchText(s.got, s.target);
        setActions(button(RETRY, () => emit('retry'), 'primary'), button(CLOSE, () => emit('close')));
        return;
      case 'failed': {
        msg.textContent = '';
        const reason = s.error?.reason ?? 'write';
        const g = mountProblem(reason);
        // With the Linux guide, its own Tentar de novo is the retry: no second one here.
        setActions(...(g ? [] : [button(RETRY, () => emit('retry'), 'primary')]), button(CLOSE, () => emit('close')));
        return;
      }
    }
    if (BUSY.has(s.stage)) {
      // The buttons stay in place but do nothing until the stage ends (FR-015): the reconnect
      // buttons while the version is read back, Atualizar/Cancelar while the ball is written.
      const labels = s.stage === 'confirming' ? [RECONNECT_USB, RECONNECT_BLE] : [CONFIRM, CANCEL];
      const idle = labels.map((label) => button(label, () => {}));
      for (const b of idle) b.disabled = true;
      actions.replaceChildren(...idle);
    }
  };

  renderConfirm();

  return {
    setState,
    showProblem(reason) {
      if (closed) return null;
      return mountProblem(reason);
    },
    on(event, cb) {
      const list = handlers.get(event) ?? [];
      list.push(cb);
      handlers.set(event, list);
    },
    close() {
      if (closed) return;
      closed = true;
      setGuard(false);
      clearProblem();
      overlay.remove();
    },
  };
}
