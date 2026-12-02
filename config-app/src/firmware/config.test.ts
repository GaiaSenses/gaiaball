import { describe, expect, it } from 'vitest';
import { firmwareBaseUrl } from './config';

describe('firmwareBaseUrl', () => {
  it('defaults to the same-origin mirror under the app base', () => {
    expect(firmwareBaseUrl({ BASE_URL: '/gaiaball/' })).toBe('/gaiaball/firmware/latest/');
    expect(firmwareBaseUrl({ BASE_URL: '/' })).toBe('/firmware/latest/');
  });

  it('uses VITE_FIRMWARE_BASE_URL when set, always ending with a slash', () => {
    expect(firmwareBaseUrl({ BASE_URL: '/', VITE_FIRMWARE_BASE_URL: 'http://localhost:8080/fw' })).toBe(
      'http://localhost:8080/fw/',
    );
    expect(firmwareBaseUrl({ BASE_URL: '/', VITE_FIRMWARE_BASE_URL: '/local/' })).toBe('/local/');
  });

  it('ignores a blank override', () => {
    expect(firmwareBaseUrl({ BASE_URL: '/x/', VITE_FIRMWARE_BASE_URL: '  ' })).toBe('/x/firmware/latest/');
  });
});
