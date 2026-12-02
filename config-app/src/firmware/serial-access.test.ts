// Classifying Web Serial failures (research R8a, contracts/ui-messages.md "Open-failure
// classification"). Chromium rejects every failed open() with the same NetworkError, so the
// page decides from the OS and from whether this port already opened in this page.
import { describe, expect, it } from 'vitest';
import {
  classifyOpenError,
  classifyRequestPortError,
  detectHostPlatform,
  markOpened,
  wasOpened,
  type HostOs,
} from './serial-access';

const networkError = () => new DOMException('Failed to open serial port.', 'NetworkError');
const invalidState = () => new DOMException('The port is already open.', 'InvalidStateError');

describe('detectHostPlatform', () => {
  it.each([
    ['Linux', 'linux'],
    ['Windows', 'windows'],
    ['macOS', 'macos'],
    ['Chrome OS', 'chromeos'],
    ['Chromium OS', 'chromeos'],
    ['Android', 'other'],
    ['', 'other'],
  ])('userAgentData.platform %j → %s', (platform, os) => {
    expect(detectHostPlatform({ userAgentData: { platform, brands: [] }, userAgent: '' }).os).toBe(os);
  });

  it.each([
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', 'linux'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0', 'windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0', 'macos'],
    ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/131.0', 'chromeos'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131.0 Mobile', 'other'],
    ['Mozilla/5.0 (X11; FreeBSD amd64)', 'linux'],
    ['curl/8.0', 'other'],
  ])('falls back to the user agent: %s → %s', (userAgent, os) => {
    expect(detectHostPlatform({ userAgent }).os).toBe(os);
  });

  it('flags a plain Chromium build (maybe the Ubuntu snap)', () => {
    const brands = [{ brand: 'Not)A;Brand' }, { brand: 'Chromium' }];
    expect(detectHostPlatform({ userAgentData: { platform: 'Linux', brands }, userAgent: '' }).chromiumBrandOnly).toBe(true);
  });

  it.each(['Google Chrome', 'Microsoft Edge', 'Opera'])('does not flag %s', (brand) => {
    const brands = [{ brand: 'Chromium' }, { brand: 'Not_A Brand' }, { brand }];
    expect(detectHostPlatform({ userAgentData: { platform: 'Linux', brands }, userAgent: '' }).chromiumBrandOnly).toBe(false);
  });

  it('does not flag when there is no brand information', () => {
    expect(detectHostPlatform({ userAgent: 'X11; Linux' }).chromiumBrandOnly).toBe(false);
  });
});

describe('classifyOpenError', () => {
  const others: HostOs[] = ['windows', 'macos', 'chromeos', 'other'];

  it('InvalidStateError is port-busy on every OS', () => {
    for (const os of ['linux', ...others] as HostOs[]) {
      expect(classifyOpenError(invalidState(), { os, openedBefore: false })).toBe('port-busy');
      expect(classifyOpenError(invalidState(), { os, openedBefore: true })).toBe('port-busy');
    }
  });

  it('NetworkError on Linux for a never-opened port is port-denied', () => {
    expect(classifyOpenError(networkError(), { os: 'linux', openedBefore: false })).toBe('port-denied');
  });

  it('NetworkError on Linux after a successful open is port-busy', () => {
    expect(classifyOpenError(networkError(), { os: 'linux', openedBefore: true })).toBe('port-busy');
  });

  it.each(others)('NetworkError on %s is port-busy', (os) => {
    expect(classifyOpenError(networkError(), { os, openedBefore: false })).toBe('port-busy');
  });

  it('an unknown error behaves like NetworkError', () => {
    expect(classifyOpenError(new Error('boom'), { os: 'linux', openedBefore: false })).toBe('port-denied');
    expect(classifyOpenError('weird', { os: 'windows', openedBefore: false })).toBe('port-busy');
  });
});

describe('classifyRequestPortError', () => {
  it('NotFoundError (picker cancelled or empty) is no-port', () => {
    expect(classifyRequestPortError(new DOMException('No port selected by the user.', 'NotFoundError'))).toBe('no-port');
  });
});

describe('markOpened / wasOpened', () => {
  it('remembers each SerialPort object separately', () => {
    const a = {} as SerialPort;
    const b = {} as SerialPort;
    expect(wasOpened(a)).toBe(false);
    markOpened(a);
    expect(wasOpened(a)).toBe(true);
    expect(wasOpened(b)).toBe(false);
  });
});
