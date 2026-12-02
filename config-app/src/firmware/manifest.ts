// The firmware release manifest (contracts/release-manifest.md), validated before any part is
// downloaded. firmware/scripts/make_manifest.py applies the same rules in CI.
import { compareSemver, parseSemver } from './semver';

export type PartName = 'bootloader' | 'partitions' | 'boot_app0' | 'app';

export interface FirmwarePart {
  name: PartName;
  /** Bare file name, resolved against the manifest's URL. */
  file: string;
  offset: number;
  size: number;
  sha256: string;
}

export interface Manifest {
  schema: 1;
  name: 'gaiaball-firmware';
  version: string;
  tag: string;
  commit: string;
  publishedAt: string;
  chip: 'ESP32';
  flash: { mode: string; freq: string; size: string };
  /** Saved-settings compatibility (FR-021): the NVS schema of this release and since when it holds. */
  config: { schemaVersion: number; sameSchemaSince: string };
  /** Always the 4 parts, in flash order. */
  parts: FirmwarePart[];
}

export type ManifestError = { error: 'schema' | 'invalid'; detail: string };

/** Flash layout of the ESP32 default partition table. */
const PARTS: readonly [PartName, number][] = [
  ['bootloader', 0x1000],
  ['partitions', 0x8000],
  ['boot_app0', 0xe000],
  ['app', 0x10000],
];
const NVS_START = 0x9000;
const NVS_END = 0xe000;
const APP_MAX = 0x140000;
const FILE = /^[a-z0-9_.-]+\.bin$/;
const SHA256 = /^[0-9a-f]{64}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

class Invalid extends Error {}
function check(ok: boolean, detail: string): asserts ok {
  if (!ok) throw new Invalid(detail);
}

/** Returns the manifest with typed fields, or why it cannot be used. Unknown fields are ignored. */
export function validateManifest(json: unknown): Manifest | ManifestError {
  if (!isObj(json)) return { error: 'invalid', detail: 'not a JSON object' };
  if (json.schema !== 1) return { error: 'schema', detail: `schema ${String(json.schema)} is not 1` };
  try {
    check(json.name === 'gaiaball-firmware', 'name');
    check(json.chip === 'ESP32', 'chip');
    const version = typeof json.version === 'string' ? parseSemver(json.version) : null;
    check(version !== null, 'version is not semver');
    check(version.prerelease.length === 0, 'version has a pre-release part');
    check(json.tag === `firmware-v${json.version}`, 'tag does not match the version');
    check(typeof json.commit === 'string', 'commit');
    check(typeof json.publishedAt === 'string', 'publishedAt');

    const cfg = json.config;
    check(isObj(cfg), 'config is missing');
    check(isInt(cfg.schemaVersion) && cfg.schemaVersion >= 1 && cfg.schemaVersion <= 255, 'config.schemaVersion');
    const since = typeof cfg.sameSchemaSince === 'string' ? parseSemver(cfg.sameSchemaSince) : null;
    check(since !== null && since.prerelease.length === 0, 'config.sameSchemaSince is not a release version');
    check(compareSemver(since, version) <= 0, 'config.sameSchemaSince is after the version');

    check(Array.isArray(json.parts) && json.parts.length === PARTS.length, 'parts must list exactly 4 entries');
    const byName = new Map<string, Obj>();
    for (const p of json.parts) {
      check(isObj(p) && typeof p.name === 'string' && !byName.has(p.name), 'parts must name each part once');
      byName.set(p.name, p);
    }
    const parts: FirmwarePart[] = [];
    for (const [name, offset] of PARTS) {
      const p = byName.get(name);
      check(p !== undefined, `parts is missing ${name}`);
      check(p.offset === offset, `${name} offset`);
      check(typeof p.file === 'string' && FILE.test(p.file), `${name} file`);
      check(typeof p.sha256 === 'string' && SHA256.test(p.sha256), `${name} sha256`);
      check(isInt(p.size) && p.size > 0, `${name} size`);
      check(!(offset < NVS_END && offset + p.size > NVS_START), `${name} overlaps NVS`);
      if (name === 'app') check(p.size <= APP_MAX, 'app is larger than its partition');
      parts.push({ name, file: p.file as string, offset, size: p.size, sha256: p.sha256 as string });
    }
    for (let i = 1; i < parts.length; i++) {
      check(parts[i - 1].offset + parts[i - 1].size <= parts[i].offset, `${parts[i - 1].name} overlaps ${parts[i].name}`);
    }

    const flash = isObj(json.flash) ? json.flash : {};
    return {
      schema: 1,
      name: 'gaiaball-firmware',
      version: json.version as string,
      tag: json.tag as string,
      commit: json.commit as string,
      publishedAt: json.publishedAt as string,
      chip: 'ESP32',
      flash: { mode: String(flash.mode ?? 'keep'), freq: String(flash.freq ?? 'keep'), size: String(flash.size ?? 'keep') },
      config: { schemaVersion: cfg.schemaVersion, sameSchemaSince: cfg.sameSchemaSince as string },
      parts,
    };
  } catch (e) {
    if (e instanceof Invalid) return { error: 'invalid', detail: e.message };
    throw e;
  }
}

export function isManifestError(r: Manifest | ManifestError): r is ManifestError {
  return 'error' in r;
}
