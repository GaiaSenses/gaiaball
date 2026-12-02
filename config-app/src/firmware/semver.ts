// Semver 2.0.0 without build metadata (research R10): parsing and precedence (§11).
// Version strings are 5-31 characters, so they fit TLV 0x44 and the serial reply.

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  /** Dot-separated pre-release identifiers, e.g. ['pr', '12']; empty for a release. */
  prerelease: string[];
}

const NUM = '(0|[1-9]\\d*)';
const PRE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-(${PRE_ID}(?:\\.${PRE_ID})*))?$`);
const NUMERIC = /^\d+$/;

/** Parses "X.Y.Z[-pre]"; returns null for anything else (leading zeros, build metadata, length). */
export function parseSemver(text: string): Semver | null {
  if (text.length < 5 || text.length > 31) return null;
  const m = SEMVER.exec(text);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

export function formatSemver(v: Semver): string {
  const core = `${v.major}.${v.minor}.${v.patch}`;
  return v.prerelease.length ? `${core}-${v.prerelease.join('.')}` : core;
}

function sign(n: number): -1 | 0 | 1 {
  return n < 0 ? -1 : n > 0 ? 1 : 0;
}

function compareIds(a: string, b: string): -1 | 0 | 1 {
  const an = NUMERIC.test(a);
  const bn = NUMERIC.test(b);
  if (an && bn) return sign(Number(a) - Number(b));
  if (an) return -1; // numeric ids have lower precedence than alphanumeric ones
  if (bn) return 1;
  return a < b ? -1 : a > b ? 1 : 0; // ASCII order
}

/** Semver precedence: -1 if a < b, 0 if equal, 1 if a > b. */
export function compareSemver(a: Semver, b: Semver): -1 | 0 | 1 {
  const core = sign(a.major - b.major) || sign(a.minor - b.minor) || sign(a.patch - b.patch);
  if (core) return core;
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (!ap.length || !bp.length) return sign(bp.length - ap.length); // a release ranks above its pre-releases
  for (let i = 0; i < Math.min(ap.length, bp.length); i++) {
    const c = compareIds(ap[i], bp[i]);
    if (c) return c;
  }
  return sign(ap.length - bp.length);
}
