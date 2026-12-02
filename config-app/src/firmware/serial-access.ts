// Why a Web Serial action failed, in terms the UI can act on (research R8a, data-model §8).
// Chromium rejects every failed open() with NetworkError "Failed to open serial port.", for a
// permission problem and a busy port alike, so the page decides from the OS and from whether
// this same port already opened in this page. Pure: no DOM, no I/O.

export type HostOs = 'linux' | 'windows' | 'macos' | 'chromeos' | 'other';

export interface HostPlatform {
  os: HostOs;
  /** Only the "Chromium" brand (after the GREASE one): a plain Chromium, maybe the Ubuntu snap. */
  chromiumBrandOnly: boolean;
}

export type OpenFailure = 'no-port' | 'port-busy' | 'port-denied';

interface NavigatorLike {
  userAgent?: string;
  userAgentData?: { platform?: string; brands?: readonly { brand: string }[] };
}

const GREASE = /not.?a.?brand/i;

function osFromPlatform(platform: string): HostOs | null {
  const p = platform.toLowerCase();
  if (p === 'linux') return 'linux';
  if (p === 'windows') return 'windows';
  if (p === 'macos') return 'macos';
  if (p === 'chrome os' || p === 'chromium os') return 'chromeos';
  if (p) return 'other';
  return null;
}

function osFromUserAgent(ua: string): HostOs {
  if (/\bCrOS\b/.test(ua)) return 'chromeos';
  if (/Android/.test(ua)) return 'other';
  if (/Windows/.test(ua)) return 'windows';
  if (/Macintosh|Mac OS X/.test(ua)) return 'macos';
  if (/Linux|X11/.test(ua)) return 'linux';
  return 'other';
}

export function detectHostPlatform(nav: NavigatorLike = navigator as NavigatorLike): HostPlatform {
  const data = nav.userAgentData;
  const os = (data?.platform !== undefined && osFromPlatform(data.platform)) || osFromUserAgent(nav.userAgent ?? '');
  const brands = (data?.brands ?? []).map((b) => b.brand).filter((b) => !GREASE.test(b));
  return { os, chromiumBrandOnly: brands.length === 1 && brands[0] === 'Chromium' };
}

function errorName(err: unknown): string {
  return typeof err === 'object' && err !== null && 'name' in err ? String((err as { name: unknown }).name) : '';
}

/** Classifies a rejected port.open() (contracts/ui-messages.md "Open-failure classification"). */
export function classifyOpenError(err: unknown, ctx: { os: HostOs; openedBefore: boolean }): OpenFailure {
  if (errorName(err) === 'InvalidStateError') return 'port-busy'; // already open in this page
  // NetworkError or anything else: only Linux has a per-user serial permission, and a port that
  // already opened here has proven it.
  return ctx.os === 'linux' && !ctx.openedBefore ? 'port-denied' : 'port-busy';
}

/** navigator.serial.requestPort() rejected: the picker was cancelled or listed no gaiaball. */
export function classifyRequestPortError(_err: unknown): OpenFailure {
  return 'no-port';
}

const opened = new WeakSet<SerialPort>();

/** Records that this port opened successfully in this page (memory only). */
export function markOpened(port: SerialPort): void {
  opened.add(port);
}

export function wasOpened(port: SerialPort): boolean {
  return opened.has(port);
}
