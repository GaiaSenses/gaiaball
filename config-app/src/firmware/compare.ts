// The installed firmware against the latest release (data-model §5): one of five states, plus
// what an update does to the settings saved in the ball (FR-021).
import type { Manifest } from './manifest';
import { compareSemver, parseSemver } from './semver';

export interface InstalledVersion {
  transport: 'ble' | 'usb';
  /** As reported (TLV 0x38 or the serial reply); null = not reported. */
  version: string | null;
  /** PROTO from the serial reply; BLE leaves it null. */
  protocol: number | null;
  readAt: Date;
}

export type VersionState = 'outdated' | 'unknown' | 'up-to-date' | 'newer' | 'unavailable';
export type SettingsImpact = 'kept' | 'may-reset' | 'unknown';

export interface VersionComparison {
  state: VersionState;
  /** The raw installed text, kept for display even when it does not parse. */
  installed: string | null;
  latest: string | null;
  /** For update/reinstall offers only; null for `newer` and `unavailable`. */
  settings: SettingsImpact | null;
}

export function compareVersions(installed: InstalledVersion, latest: Manifest | null): VersionComparison {
  const raw = installed.version;
  if (!latest) return { state: 'unavailable', installed: raw, latest: null, settings: null };
  const pub = parseSemver(latest.version);
  const have = raw === null ? null : parseSemver(raw);
  if (!pub) return { state: 'unavailable', installed: raw, latest: null, settings: null };
  if (!have) return { state: 'unknown', installed: raw, latest: latest.version, settings: 'unknown' };

  const order = compareSemver(have, pub);
  if (order > 0) return { state: 'newer', installed: raw, latest: latest.version, settings: null };

  const since = parseSemver(latest.config.sameSchemaSince);
  const settings: SettingsImpact = since && compareSemver(have, since) >= 0 ? 'kept' : 'may-reset';
  return { state: order < 0 ? 'outdated' : 'up-to-date', installed: raw, latest: latest.version, settings };
}
