// A USB/update failure: the message and its hints, or, on Linux for port-denied/no-port, the
// step-by-step guide (FR-019a). Shared by the Firmware block and the update dialog.
import { el } from './dom';
import { renderLinuxSerialGuide, type LinuxSerialGuide } from './linux-serial-guide';
import { FAILURE_MESSAGE, FIRMWARE_HELP_URL, failureHints, usesLinuxGuide, type FailureReason } from './messages';
import type { HostPlatform } from './serial-access';

/** Renders into `parent`; returns the Linux guide when one was mounted. */
export function renderFailure(parent: HTMLElement, reason: FailureReason, platform: HostPlatform): LinuxSerialGuide | null {
  if (usesLinuxGuide(reason, platform.os)) {
    return renderLinuxSerialGuide(parent, { variant: reason, chromiumBrandOnly: platform.chromiumBrandOnly });
  }
  parent.append(el('p', { class: 'fail' }, FAILURE_MESSAGE[reason]));
  for (const hint of failureHints(reason, platform.os)) {
    const p = el('p', { class: 'fw-hint' });
    if (hint.endsWith('veja o guia.')) {
      p.append(hint.slice(0, -'o guia.'.length));
      p.append(el('a', { href: FIRMWARE_HELP_URL, target: '_blank', rel: 'noopener' }, 'o guia'), '.');
    } else {
      p.textContent = hint;
    }
    parent.append(p);
  }
  return null;
}
