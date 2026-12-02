// TLV 0x44 firmwareVersion (read-only, like 0x35/0x37): what the ball reports over BLE.
import { describe, expect, it } from 'vitest';
import { TLV, decodeFirmwareVersion, decodeTlv, encodeTlv } from './tlv';

const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const read = (bytes: number[]) => decodeTlv(new DataView(Uint8Array.from(bytes).buffer));

describe('TLV ids', () => {
  it('are unique: no two registers or status records share an id', () => {
    const byId = new Map<number, string[]>();
    for (const [name, id] of Object.entries(TLV)) byId.set(id, [...(byId.get(id) ?? []), name]);
    const shared = [...byId.values()].filter((names) => names.length > 1);
    expect(shared).toEqual([]);
  });
});

describe('firmwareVersion (0x44)', () => {
  it('has id 0x44', () => {
    expect(TLV.firmwareVersion).toBe(0x44);
  });

  it('decodes the version after the registers', () => {
    const regs = read([0x35, 1, 0x05, 0x37, 1, 0x00, 0x02, 1, 50, 0x44, 5, ...ascii('1.0.3')]);
    expect(decodeFirmwareVersion(regs)).toBe('1.0.3');
  });

  it('keeps a dev or PR version as text', () => {
    expect(decodeFirmwareVersion(read([0x44, 9, ...ascii('1.0.0-dev')]))).toBe('1.0.0-dev');
  });

  it('is null when the record is absent (firmware older than 0x44)', () => {
    expect(decodeFirmwareVersion(read([0x35, 1, 0x05, 0x02, 1, 50]))).toBeNull();
  });

  it('is null for an empty or non-printable record', () => {
    expect(decodeFirmwareVersion(read([0x44, 0]))).toBeNull();
    expect(decodeFirmwareVersion(read([0x44, 3, 0x00, 0x31, 0xff]))).toBeNull();
  });

  it('is read-only: encoding it throws, like 0x35 and 0x37', () => {
    expect(() => encodeTlv([{ id: 0x44, value: '1.0.3' }])).toThrow(RangeError);
    expect(() => encodeTlv([{ id: TLV.firmwareVersion, value: '1.0.3' }])).toThrow(RangeError);
  });
});
