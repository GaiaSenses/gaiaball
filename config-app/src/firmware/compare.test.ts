// The VersionComparison table (data-model §5), including the settings impact (FR-021).
import { describe, expect, it } from 'vitest';
import { compareVersions, type InstalledVersion } from './compare';
import type { Manifest } from './manifest';

function latest(version: string, sameSchemaSince = '1.0.0'): Manifest {
  return {
    schema: 1,
    name: 'gaiaball-firmware',
    version,
    tag: `firmware-v${version}`,
    commit: 'a'.repeat(40),
    publishedAt: '2026-12-05T14:02:11Z',
    chip: 'ESP32',
    flash: { mode: 'keep', freq: 'keep', size: 'keep' },
    config: { schemaVersion: 8, sameSchemaSince },
    parts: [],
  };
}

function installed(version: string | null, transport: 'ble' | 'usb' = 'ble'): InstalledVersion {
  return { transport, version, protocol: transport === 'usb' ? 1 : null, readAt: new Date(0) };
}

describe('compareVersions', () => {
  it.each([
    ['1.0.2', '1.0.3', 'outdated'],
    ['1.0.3', '1.0.3', 'up-to-date'],
    ['1.0.4', '1.0.3', 'newer'],
    ['1.0.0-dev', '1.0.0', 'outdated'],
    ['1.1.0-dev', '1.0.5', 'newer'],
    ['1.0.5-pr.12', '1.0.5', 'outdated'],
  ])('%s vs latest %s → %s', (have, pub, state) => {
    const c = compareVersions(installed(have), latest(pub));
    expect(c.state).toBe(state);
    expect(c.installed).toBe(have);
    expect(c.latest).toBe(pub);
  });

  it('installed null with a known latest → unknown', () => {
    const c = compareVersions(installed(null), latest('1.0.3'));
    expect(c.state).toBe('unknown');
    expect(c.installed).toBeNull();
  });

  it('an unparseable installed string → unknown, keeping the raw text', () => {
    const c = compareVersions(installed('v1-beta'), latest('1.0.3'));
    expect(c.state).toBe('unknown');
    expect(c.installed).toBe('v1-beta');
  });

  it('latest missing → unavailable, still reporting the installed version', () => {
    const c = compareVersions(installed('1.0.2', 'usb'), null);
    expect(c).toMatchObject({ state: 'unavailable', installed: '1.0.2', latest: null, settings: null });
    expect(compareVersions(installed(null), null).state).toBe('unavailable');
  });

  describe('settings impact', () => {
    it('kept when installed ≥ sameSchemaSince', () => {
      expect(compareVersions(installed('1.0.4'), latest('1.0.5', '1.0.0')).settings).toBe('kept');
      expect(compareVersions(installed('1.0.0'), latest('1.0.5', '1.0.0')).settings).toBe('kept');
    });

    it('may-reset when installed < sameSchemaSince', () => {
      expect(compareVersions(installed('1.0.4'), latest('1.1.0', '1.1.0')).settings).toBe('may-reset');
      expect(compareVersions(installed('1.0.0-dev'), latest('1.0.3', '1.0.0')).settings).toBe('may-reset');
    });

    it('unknown when the installed version is unknown', () => {
      expect(compareVersions(installed(null), latest('1.0.3')).settings).toBe('unknown');
      expect(compareVersions(installed('garbage'), latest('1.0.3')).settings).toBe('unknown');
    });

    it('kept for a reinstall of the same version', () => {
      expect(compareVersions(installed('1.0.3'), latest('1.0.3', '1.0.3')).settings).toBe('kept');
    });

    it('null when no update is offered (newer, unavailable)', () => {
      expect(compareVersions(installed('1.0.9'), latest('1.0.3')).settings).toBeNull();
      expect(compareVersions(installed('1.0.3'), null).settings).toBeNull();
    });
  });
});
