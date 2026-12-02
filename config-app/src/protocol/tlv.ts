// Config TLV codec (characteristic ...0004): records of `id u8 | len u8 | value`, little-endian.
// Registry mirrors firmware/docs/protocol.md.

export const TLV = {
  orientationMode: 0x01,
  imuNotifyHz: 0x02, // 10..200; also drives the MPU-9250 sample rate
  slerpAmount: 0x03,
  accelLpAlphaX1000: 0x04, // 0 = off (raw)
  imuDlpfMode: 0x05, // 0 = auto (anti-alias picked from the rate)
  gyroFsSel: 0x06, // 0=+-250, 1=+-500, 2=+-1000, 3=+-2000 dps
  fusionGainX100: 0x07,
  accelRejectionDeg: 0x08, // 0 = off
  magRejectionDeg: 0x09, // 0 = off
  rejectionTimeoutS: 0x0a, // 0 = disables both rejections
  biasRestThDpsX100: 0x0b,
  biasMaxDpsX100: 0x0c,
  biasTauS: 0x0d,
  quatSmoothMode: 0x0e, // 0=off, 1=slerp fixo, 2=1 euro
  oneEuroFcMinX100: 0x0f,
  oneEuroBetaX1000: 0x1c,
  accelHampelKX10: 0x1d, // 0 = off
  magCal: 0x1e, // 24 bytes: 3x int16 hard iron (0.1 uT) + 9x int16 soft iron (1/4096)
  audioEnabled: 0x10,
  audioFastAlphaX1000: 0x11,
  audioSlowAlphaX1000: 0x12,
  debounceMs: 0x13,
  potControlsThreshold: 0x14,
  // 0x15 (the old fixed threshold, in counts) is RETIRED and reserved: the firmware rejects any write containing it.
  audioBpfEnabled: 0x16,
  audioRawStream: 0x1f,
  audioHpHz: 0x17,
  audioHpQX100: 0x18,
  audioLpHz: 0x19,
  audioLpQX100: 0x1a,
  audioHpSlopeDbOct: 0x38, // 6, 12, 18, 24, 36 or 48 dB/octave (any other value fails the whole write)
  audioLpSlopeDbOct: 0x39,
  // Breath discriminators (firmware v10): coherence limit x100 (100 = off), mic spacing in
  // 0.1 mm, minimum duration ms (0 = off), breath only with the ball still (0/1) and what
  // "still" means (net angular speed, acceleration, hold, tremor-averaging window).
  breathCoherenceMaxX100: 0x3a,
  micSpacingMmX10: 0x3b,
  breathMinDurationMs: 0x3c,
  breathStillOnly: 0x3d,
  stillMaxDps: 0x3e,
  stillMaxAccelMg: 0x3f,
  stillHoldMs: 0x42,
  stillWindowMs: 0x43,
  potEmaAlphaX1000: 0x1b,
  co2Enabled: 0x20,
  // 0x21 is reserved (was co2ChecksumVariant; the SC8-CO2-5K frame format is fixed).
  co2StaleTimeoutMs: 0x22,
  virtualPeakPpm: 0x23,
  // 0x24 is RETIRED and reserved (was virtualDelayMs): the virtual CO2 pulse starts on the breath itself.
  virtualHoldMs: 0x25,
  co2RawLogMode: 0x26,
  // 0x27 is reserved (was co2Protocol; the SC8-CO2-5K streams actively, nothing to pick).
  co2EmaAlphaX1000: 0x28, // 1000 = no smoothing
  co2TriggerPpm: 0x29, // 400..10000: ppm above which the Co2Packet trigger flag is set
  co2TriggerHystPpm: 0x2a, // 0..2000: the flag clears below trigger - hysteresis
  soundLedPin: 0x30,
  co2LedPin: 0x31,
  co2AlertPpm: 0x32,
  imuChip: 0x34, // 0 = off, 1 = ICM-20948, 2 = GY-91 (MPU-9250, or MPU-6500: no mag), 3 = automatic (default: detect at boot, then save the chip found); takes effect after a reboot
  imuDetected: 0x35, // READ-ONLY (never write it: the whole write fails). bits 0-1 = selection at boot, bit 2 = sensor found, bits 4-5 = chip in use
  unlockState: 0x37, // READ-ONLY, like 0x35: 0 locked / 1 unlocked / 2 locked out (5 wrong PINs, 30 s), for the READING connection
  firmwareVersion: 0x44, // READ-ONLY, like 0x35 (not 0x38: that is audioHpSlopeDbOct): ASCII semver (5-31 bytes) after the registers; absent = older firmware
  magAxisRemap: 0x36, // 0..23, index into the fixed table of magnetometer axis mappings (default 8 = +Y +X -Z)
  // 0x33 is reserved (was statusLedPin; removed with the legacy LED command).
  bleName: 0x40,
  pin: 0x41,
  serialLogEnabled: 0x50, // default 0: serial formatting steals CPU
  navMode: 0x60, // 0 off, 1 mirror, 2 joystick
  navNotifyHz: 0x61, // 10..200
  navRef: 0x62, // 8 bytes: i32 latE6 + i32 lonE6
  joyMaxSpeedDegS: 0x63, // 1..720
  joyFullAngleDeg: 0x64, // 5..90
  joyCurveX10: 0x65, // 10..40
  navStartDegS: 0x66, // 1..200; must stay above navStopDegS
  navStopDegS: 0x67, // 1..100
  navStopMs: 0x68, // 50..5000
  joyStartDegSX10: 0x69, // 1..2000; must stay above joyStopDegSX10
  joyStopDegSX10: 0x6a, // 1..2000
  breathThresholdNegDbX100: 0x2b, // u16 0..9000; threshold = -value/100 dBFS (3550 = -35.5)
  breathMetric: 0x2c, // 0 RMS / 1 peak
  breathDetector: 0x2d, // 0 absolute / 1 adaptive
  breathRearmDb: 0x2e, // 0..20 dB
  audioWindowMs: 0x2f, // 5..200 ms, RMS/peak window (rounded to 5 ms blocks); applied live
} as const;

/** Output-capable ESP32 GPIOs (excludes SPI-flash 6–11 and nonexistent pins). Mirrors firmware isValidOutputGpio. */
export const VALID_OUTPUT_GPIOS: readonly number[] = [
  0, 1, 2, 3, 4, 5, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33,
];

export interface TlvWrite {
  id: number;
  value: number | string | Uint8Array;
}

type Spec =
  | { kind: 'u8' | 'u16' | 'u32' }
  | { kind: 'str'; min: number; max: number }
  | { kind: 'bytes'; len: number };

const U8: Spec = { kind: 'u8' };
const U16: Spec = { kind: 'u16' };

const SPECS: Record<number, Spec> = {
  [TLV.orientationMode]: U8,
  [TLV.imuDlpfMode]: U8,
  [TLV.gyroFsSel]: U8,
  [TLV.fusionGainX100]: U16,
  [TLV.accelRejectionDeg]: U8,
  [TLV.magRejectionDeg]: U8,
  [TLV.rejectionTimeoutS]: U8,
  [TLV.biasRestThDpsX100]: U16,
  [TLV.biasMaxDpsX100]: U16,
  [TLV.biasTauS]: U8,
  [TLV.quatSmoothMode]: U8,
  [TLV.oneEuroFcMinX100]: U16,
  [TLV.oneEuroBetaX1000]: U16,
  [TLV.accelHampelKX10]: U8,
  [TLV.magCal]: { kind: 'bytes', len: 24 },
  [TLV.imuNotifyHz]: U8,
  [TLV.slerpAmount]: U8,
  [TLV.accelLpAlphaX1000]: U16,
  [TLV.audioBpfEnabled]: U8,
  [TLV.audioRawStream]: U8,
  [TLV.audioHpHz]: U16,
  [TLV.audioHpQX100]: U16,
  [TLV.audioLpHz]: U16,
  [TLV.audioLpQX100]: U16,
  [TLV.audioHpSlopeDbOct]: U8,
  [TLV.audioLpSlopeDbOct]: U8,
  [TLV.breathCoherenceMaxX100]: U8,
  [TLV.micSpacingMmX10]: U16,
  [TLV.breathMinDurationMs]: U16,
  [TLV.breathStillOnly]: U8,
  [TLV.stillMaxDps]: U16,
  [TLV.stillMaxAccelMg]: U16,
  [TLV.stillHoldMs]: U16,
  [TLV.stillWindowMs]: U16,
  [TLV.potEmaAlphaX1000]: U16,
  [TLV.co2EmaAlphaX1000]: U16,
  [TLV.co2TriggerPpm]: U16,
  [TLV.co2TriggerHystPpm]: U16,
  [TLV.navMode]: U8,
  [TLV.navNotifyHz]: U8,
  [TLV.navRef]: { kind: 'bytes', len: 8 },
  [TLV.joyMaxSpeedDegS]: U16,
  [TLV.joyFullAngleDeg]: U8,
  [TLV.joyCurveX10]: U8,
  [TLV.navStartDegS]: U8,
  [TLV.navStopDegS]: U8,
  [TLV.navStopMs]: U16,
  [TLV.joyStartDegSX10]: U16,
  [TLV.joyStopDegSX10]: U16,
  [TLV.serialLogEnabled]: U8,
  [TLV.audioEnabled]: U8,
  [TLV.audioFastAlphaX1000]: U16,
  [TLV.audioSlowAlphaX1000]: U16,
  [TLV.debounceMs]: U16,
  [TLV.potControlsThreshold]: U8,
  [TLV.breathThresholdNegDbX100]: U16,
  [TLV.breathMetric]: U8,
  [TLV.breathDetector]: U8,
  [TLV.breathRearmDb]: U8,
  [TLV.audioWindowMs]: U16,
  [TLV.co2Enabled]: U8,
  [TLV.co2StaleTimeoutMs]: U16,
  [TLV.virtualPeakPpm]: U16,
  [TLV.virtualHoldMs]: U16,
  [TLV.co2RawLogMode]: U8,
  [TLV.soundLedPin]: U8,
  [TLV.co2LedPin]: U8,
  [TLV.co2AlertPpm]: U16,
  [TLV.imuChip]: U8,
  [TLV.magAxisRemap]: U8,
  [TLV.bleName]: { kind: 'str', min: 1, max: 16 },
  [TLV.pin]: { kind: 'str', min: 4, max: 4 },
};

const MAX: Record<string, number> = { u8: 0xff, u16: 0xffff, u32: 0xffffffff };

/** Encode writes; throws RangeError on unknown ids or out-of-range/ill-typed values. */
export function encodeTlv(regs: TlvWrite[]): Uint8Array {
  const parts: number[] = [];
  for (const { id, value } of regs) {
    const spec = SPECS[id];
    if (!spec) throw new RangeError(`unknown TLV id 0x${id.toString(16)}`);
    if (spec.kind === 'bytes') {
      if (!(value instanceof Uint8Array) || value.length !== spec.len) {
        throw new RangeError(`TLV 0x${id.toString(16)} expects ${spec.len} bytes`);
      }
      parts.push(id, spec.len, ...value);
    } else if (spec.kind === 'str') {
      if (typeof value !== 'string') throw new RangeError(`TLV 0x${id.toString(16)} expects a string`);
      const bytes = new TextEncoder().encode(value);
      if (bytes.length < spec.min || bytes.length > spec.max) {
        throw new RangeError(`TLV 0x${id.toString(16)} length must be ${spec.min}..${spec.max}`);
      }
      parts.push(id, bytes.length, ...bytes);
    } else {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX[spec.kind]) {
        throw new RangeError(`TLV 0x${id.toString(16)} value out of ${spec.kind} range`);
      }
      const n = spec.kind === 'u8' ? 1 : spec.kind === 'u16' ? 2 : 4;
      parts.push(id, n);
      for (let i = 0; i < n; i++) parts.push(Math.floor(value / 2 ** (8 * i)) & 0xff);
    }
  }
  return Uint8Array.from(parts);
}

/** Decode records into id -> value view. Stops at a truncated record (never throws). */
export function decodeTlv(dv: DataView): Map<number, DataView> {
  const out = new Map<number, DataView>();
  let o = 0;
  while (o + 2 <= dv.byteLength) {
    const id = dv.getUint8(o);
    const len = dv.getUint8(o + 1);
    if (o + 2 + len > dv.byteLength) break;
    out.set(id, new DataView(dv.buffer, dv.byteOffset + o + 2, len));
    o += 2 + len;
  }
  return out;
}

/**
 * The firmware version from a config read (TLV 0x44), as text: "1.0.3", "1.0.0-dev"... Null when
 * the record is absent (firmware older than it) or is not printable ASCII. The text is not
 * validated as semver here: compareVersions() reports an unparseable one as unknown.
 */
export function decodeFirmwareVersion(map: Map<number, DataView>): string | null {
  const dv = map.get(TLV.firmwareVersion);
  if (!dv || dv.byteLength === 0) return null;
  let out = '';
  for (let i = 0; i < dv.byteLength; i++) {
    const c = dv.getUint8(i);
    if (c < 0x21 || c > 0x7e) return null;
    out += String.fromCharCode(c);
  }
  return out;
}

/** Command write payload: opcode byte followed by optional argument bytes. */
export function buildCommand(opcode: number, arg?: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + (arg?.length ?? 0));
  out[0] = opcode;
  if (arg) out.set(arg, 1);
  return out;
}

/** Navigation reference point: latitude/longitude in degrees, 6 decimals on the wire (E6). */
export interface NavRef { lat: number; lon: number }

/** Builds the 8-byte navRef record (TLV 0x62): i32 latE6, i32 lonE6, little-endian. */
export function encodeNavRef(ref: NavRef): Uint8Array {
  const latE6 = Math.round(ref.lat * 1e6), lonE6 = Math.round(ref.lon * 1e6);
  if (!Number.isFinite(latE6) || latE6 < -90_000_000 || latE6 > 90_000_000) throw new RangeError('navRef latitude must be -90..90');
  if (!Number.isFinite(lonE6) || lonE6 < -180_000_000 || lonE6 > 180_000_000) throw new RangeError('navRef longitude must be -180..180');
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  dv.setInt32(0, latE6, true);
  dv.setInt32(4, lonE6, true);
  return out;
}

/** Parses the 8-byte navRef record; null on any other length. */
export function decodeNavRef(dv: DataView): NavRef | null {
  if (dv.byteLength !== 8) return null;
  return { lat: dv.getInt32(0, true) / 1e6, lon: dv.getInt32(4, true) / 1e6 };
}

/** Canonical form-state string for a navRef ("lat,lon", 6 decimals), so snapshot comparison works with ===. */
export function navRefToString(ref: NavRef): string {
  const f = (v: number): string => {
    const t = v.toFixed(6);
    return t === '-0.000000' ? '0.000000' : t;
  };
  return `${f(ref.lat)},${f(ref.lon)}`;
}

/** Inverse of navRefToString; null if not two finite numbers. */
export function parseNavRefString(s: string): NavRef | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s);
  return m ? { lat: Number(m[1]), lon: Number(m[2]) } : null;
}
