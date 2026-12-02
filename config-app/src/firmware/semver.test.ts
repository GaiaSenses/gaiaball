// Semver 2.0.0 parsing and precedence (research R10), used to compare the ball's firmware with the
// latest release.
import { describe, expect, it } from 'vitest';
import { compareSemver, formatSemver, parseSemver } from './semver';

describe('parseSemver', () => {
  it.each(['1.0.0', '1.10.3', '1.0.0-dev', '1.0.0-pr.12', '0.0.0-dev', '10.20.30'])('accepts %s', (text) => {
    const v = parseSemver(text);
    expect(v).not.toBeNull();
    expect(formatSemver(v!)).toBe(text);
  });

  it('splits the fields', () => {
    expect(parseSemver('1.10.3-pr.12')).toEqual({ major: 1, minor: 10, patch: 3, prerelease: ['pr', '12'] });
  });

  it.each([
    ['leading zero', '01.0.0'],
    ['leading zero in minor', '1.02.0'],
    ['leading zero in numeric pre-release', '1.0.0-01'],
    ['build metadata', '1.0.0+abc'],
    ['missing patch', '1.0'],
    ['missing parts', '1'],
    ['v prefix', 'v1.0.0'],
    ['empty pre-release id', '1.0.0-a..b'],
    ['trailing dash', '1.0.0-'],
    ['spaces', ' 1.0.0'],
    ['too long', '1.0.0-' + 'a'.repeat(26)],
    ['empty', ''],
  ])('rejects %s (%s)', (_why, text) => {
    expect(parseSemver(text)).toBeNull();
  });

  it('accepts exactly 31 characters', () => {
    const text = '1.0.0-' + 'a'.repeat(25);
    expect(text.length).toBe(31);
    expect(parseSemver(text)).not.toBeNull();
  });
});

describe('compareSemver (semver 2.0.0 §11)', () => {
  const ordered = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-dev',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.1',
    '1.10.0',
    '1.99.99',
    '2.0.0',
  ];

  it('orders the reference sequence', () => {
    for (let i = 0; i < ordered.length - 1; i++) {
      const a = parseSemver(ordered[i])!;
      const b = parseSemver(ordered[i + 1])!;
      expect(compareSemver(a, b), `${ordered[i]} < ${ordered[i + 1]}`).toBe(-1);
      expect(compareSemver(b, a), `${ordered[i + 1]} > ${ordered[i]}`).toBe(1);
    }
  });

  it('puts a pre-release below its release', () => {
    expect(compareSemver(parseSemver('1.0.0-dev')!, parseSemver('1.0.0')!)).toBe(-1);
  });

  it('sorts numeric pre-release ids below alphanumeric ones', () => {
    expect(compareSemver(parseSemver('1.0.0-1')!, parseSemver('1.0.0-a')!)).toBe(-1);
  });

  it('compares numeric ids as numbers', () => {
    expect(compareSemver(parseSemver('1.0.0-pr.9')!, parseSemver('1.0.0-pr.10')!)).toBe(-1);
  });

  it('returns 0 for equal versions', () => {
    expect(compareSemver(parseSemver('1.0.3')!, parseSemver('1.0.3')!)).toBe(0);
    expect(compareSemver(parseSemver('1.0.3-pr.1')!, parseSemver('1.0.3-pr.1')!)).toBe(0);
  });
});
