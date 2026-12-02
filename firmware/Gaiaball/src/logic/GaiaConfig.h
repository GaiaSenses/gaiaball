#pragma once
#include <stdint.h>

#include "ImuSelection.h"
#include "MagAxisRemap.h"
#include "MagCalibration.h"

// Runtime configuration. Defaults are the legacy firmware values.
// Wire format: see TlvCodec.h and firmware/docs/protocol.md.
namespace gaia {

struct GaiaConfig {
  // IMU mounting calibration quaternion (w,x,y,z). Persisted in the NVS blob only:
  // no TLV register, set exclusively by the 0x14 calibration command. Kept first so
  // the 4-byte-aligned array adds no padding.
  float mountQuat[4] = {1.0f, 0.0f, 0.0f, 0.0f};

  // Magnetometer hard/soft-iron calibration (TLV 0x1E, one 24-byte record). Fixed
  // point: hard iron in 0.1 uT, soft iron in 1/4096. Defaults = no calibration.
  // Kept next to mountQuat so the int16 arrays stay naturally aligned.
  int16_t magHardIron[3] = {0, 0, 0};
  int16_t magSoftIron[9] = {kMagSoftIronOne, 0, 0, 0, kMagSoftIronOne, 0, 0, 0,
                            kMagSoftIronOne};

  uint8_t orientationMode = 0;  // 0=Quat6 relative, 1=Quat9
  // Target output rate. Drives BOTH the notify throttle and the MPU-9250 sample
  // rate (SMPLRT_DIV picked so the chip samples at or just above this rate).
  uint8_t imuNotifyHz = 50;  // 10..200
  uint8_t slerpAmount = 0;   // 0..100, 0=off (used when quatSmoothMode == 1)

  // --- IMU front-end -------------------------------------------------------
  // Anti-alias filter of the MPU-9250. 0 = auto: the driver picks the widest DLPF
  // whose cut-off still sits below 40 % of the output rate, so content that the
  // SMPLRT_DIV decimation would fold back into the band is removed first.
  // 1..7 force DLPF_CFG (1=184, 2=92, 3=41, 4=20, 5=10, 6=5, 7=3600 Hz).
  uint8_t imuDlpfMode = 0;
  // Gyroscope full scale: 0=+-250, 1=+-500, 2=+-1000, 3=+-2000 dps. Smaller is finer
  // (0.0076 / 0.0153 / 0.0305 / 0.061 dps per LSB) but clips sooner; a spun ball
  // easily passes 500 dps, so +-1000 is the default. The gyroscope is not on the
  // wire, so this choice is invisible to clients.
  uint8_t gyroFsSel = 2;

  // --- fusion (revised Madgwick / x-io Fusion, logic/Ahrs.h) ---------------
  uint16_t fusionGainX100 = 50;      // 0..500 -> gain 0.00..5.00 (0.50 default)
  uint8_t accelRejectionDeg = 10;    // 0 = off
  uint8_t magRejectionDeg = 10;      // 0 = off
  uint8_t rejectionTimeoutS = 5;     // 0 = disables both rejection features

  // --- gyroscope bias tracker (logic/GyroBias.h) ---------------------------
  uint16_t biasRestThDpsX100 = 200;  // rest = deviation below 2.00 dps
  uint16_t biasMaxDpsX100 = 1000;    // plausibility bound / clip: 10.00 dps
  uint8_t biasTauS = 4;              // estimate time constant at rest

  // --- orientation output smoothing (logic/QuatSmoother.h) -----------------
  uint8_t quatSmoothMode = 0;        // 0=off, 1=fixed slerp (legacy), 2=1-euro
  uint16_t oneEuroFcMinX100 = 100;   // 1.00 Hz cut-off while still
  uint16_t oneEuroBetaX1000 = 20;    // 0.020 Hz per dps of angular speed
  // Hampel spike filter on the published accelerometer, k x 10. 0 = off.
  uint8_t accelHampelKX10 = 0;
  // EMA low-pass on the published accelerometer counts. 0 = off (raw passthrough);
  // 1..1000 = alpha*1000 (smaller = smoother).
  uint16_t accelLpAlphaX1000 = 0;

  // IMU chip on this ball (TLV 0x34, logic/ImuSelection.h): 0 = off, 1 = ICM-20948,
  // 2 = GY-91 (MPU-9250 or MPU-6500), 3 = automatic (the factory default: the bus is
  // probed at boot). Takes effect at the next boot.
  uint8_t imuChip = 3;
  // Magnetometer axis remap (TLV 0x36): index into the 24 proper signed permutations of
  // logic/MagAxisRemap.h. The default reproduces the existing {+Y, +X, -Z} mapping.
  uint8_t magAxisRemap = kMagRemapDefault;

  uint8_t audioEnabled = 1;
  uint16_t audioFastAlphaX1000 = 250;  // 1..1000
  uint16_t audioSlowAlphaX1000 = 995;  // 1..1000
  uint16_t debounceMs = 3000;  // minimum time between two breath fires (ms)
  uint8_t potControlsThreshold = 1;
  // Breath threshold in dBFS, stored unsigned as -dBFS x 100 (0..9000; 3550 = -35.5 dBFS).
  // Used when potControlsThreshold == 0.
  uint16_t breathThresholdNegDbX100 = 3550;
  uint8_t breathMetric = 0;    // 0 = RMS, 1 = peak
  uint8_t breathDetector = 0;  // 0 = absolute, 1 = adaptive
  uint8_t breathRearmDb = 6;   // re-arm below threshold - this many dB (0..20)
  // Breath band-pass (HP then LP, see FilterCascade) applied to the mic stream before the
  // RMS / peak detector. Q is x100 and is the gain exactly at the cutoff at any slope:
  // 71 = 0.71 = flat Butterworth (-3 dB), 100 = 0 dB, 500 = +14 dB resonant peak.
  // Slopes in dB/octave: 6, 12, 18, 24, 36 or 48. Validation enforces lpHz > hpHz.
  uint8_t audioBpfEnabled = 1;
  // Raw 2 kHz audio stream (AudioChunkPacket). Off by default: it is only needed to
  // tune the band-pass against the live spectrum, and while on it costs ~45 ms/s of
  // BLE air time -- more than every other packet on the link put together.
  uint8_t audioRawStream = 0;
  // RMS (and peak) window of the microphone levels, ms (TLV 0x2F, 5..200, applied live).
  // Rounded to whole 5 ms I2S blocks. Was fixed at 20 ms before this register existed.
  uint16_t audioWindowMs = 50;
  uint16_t audioHpHz = 10;     // 1..7000
  uint16_t audioHpQX100 = 71;  // 10..2000 (500 until schema v8, see migrateStoredConfig)
  uint16_t audioLpHz = 200;    // 1..7000
  uint16_t audioLpQX100 = 71;  // 10..2000
  uint8_t audioHpSlopeDbOct = 12;  // TLV 0x38: 6, 12, 18, 24, 36, 48
  uint8_t audioLpSlopeDbOct = 12;  // TLV 0x39
  // Breath discriminators (v10), on top of the band-pass and the line: what tells a breath
  // from other loud low sound (see BreathParams, StillnessDetector). Each has an off value.
  // Coherence limit x100 (TLV 0x3A, 0..100): fire only while the left/right coherence of
  // the band-passed microphones is below this; 100 = off.
  uint8_t breathCoherenceMaxX100 = 60;
  // Centre-to-centre distance between the two microphones, 0.1 mm (TLV 0x3B, 1..2000): it
  // sets the lags the coherence searches. 154 = 15.4 mm, M1-M2 on the board (KiCAD).
  uint16_t micSpacingMmX10 = 154;
  // The fire condition must hold without a break this long, ms (TLV 0x3C, 0..2000; 0 = off).
  uint16_t breathMinDurationMs = 120;
  // Breath only while the ball is held still (TLV 0x3D, 0/1): artists blow only on a ball
  // held still; turning it is navigating the globe, and turning hands are loud.
  uint8_t breathStillOnly = 1;
  // Moving = NET angular speed (tremor averaged out, see StillnessDetector) above this,
  // deg/s (TLV 0x3E, 1..2000) ...
  uint16_t stillMaxDps = 20;
  // ... or |acceleration| more than this away from 1 g, mg (TLV 0x3F, 10..4000) ...
  uint16_t stillMaxAccelMg = 300;
  // ... and it counts as moving for this long after the last such sample, ms (TLV 0x42,
  // 0..5000): the ball must be still this long before a breath can fire.
  uint16_t stillHoldMs = 300;
  // Time constant of the angular-velocity average that cancels hand tremor, ms (TLV 0x43,
  // 10..1000).
  uint16_t stillWindowMs = 100;
  // Potentiometer EMA alpha x1000 (300 = legacy 0.3).
  uint16_t potEmaAlphaX1000 = 300;

  // Sensor: SC8-CO2-5K ("YYS SC8"), active 0x42 0x4D stream, 1 frame/s. The frame
  // layout is fixed by the datasheet (see Co2FrameParser.h) — nothing to configure.
  uint8_t co2Enabled = 1;
  uint16_t co2StaleTimeoutMs = 5000;
  uint16_t virtualPeakPpm = 2100;
  // The virtual pulse starts on the breath itself (no delay: TLV 0x24 is retired) and
  // lasts virtualHoldMs.
  uint16_t virtualHoldMs = 10000;
  uint8_t co2RawLogMode = 0;
  // EMA over accepted CO2 readings, alpha x1000. 1000 = no smoothing (legacy).
  uint16_t co2EmaAlphaX1000 = 1000;

  // CO2 trigger (TLV 0x29/0x2A): the Co2Packet trigger flag rises at co2TriggerPpm and
  // falls below co2TriggerPpm - co2TriggerHystPpm.
  uint16_t co2TriggerPpm = 1200;      // 400..10000
  uint16_t co2TriggerHystPpm = 50;    // 0..2000

  // --- globe navigation (NavPacket; logic/NavMath.h, MotionSettle.h) -------
  uint8_t navMode = 1;               // 0=off, 1=mirror, 2=joystick
  uint8_t navNotifyHz = 50;          // 10..200 NavPacket rate
  int32_t navRefLatE6 = -22905556;   // reference point shown at identity: lat x 1e6 (Campinas)
  int32_t navRefLonE6 = -47060833;   // reference point lon x 1e6
  uint16_t joyMaxSpeedDegS = 90;     // 1..720 joystick speed at full tilt, deg/s
  uint8_t joyFullAngleDeg = 60;      // 5..90 tilt that commands full speed
  uint8_t joyCurveX10 = 30;          // 10..40 response exponent x 10 (30 = cubic)
  uint8_t navStartDegS = 20;         // 1..200 mirror: globe speed that starts motion, deg/s
  uint8_t navStopDegS = 5;           // 1..100 mirror: speed below which settling counts (< start)
  uint16_t navStopMs = 420;          // 50..5000 time below the stop speed to declare settled
  uint16_t joyStartDegSX10 = 10;     // 1..2000 joystick: commanded speed that starts motion, x10
  uint16_t joyStopDegSX10 = 5;       // 1..2000 joystick: commanded speed that settles, x10 (< start)

  // One pin = one function (see firmware/docs/hardware-pinout.md). Defaults follow the
  // KiCAD board: D2 "LED mic" on GPIO2, D1 "LED co2" on GPIO4. The two pins must be
  // distinct (enforced by tlvApply). The legacy BLE LED command (0x00/0x01) was
  // removed: no client ever sent it and the board has no LED for it.
  uint8_t soundLedPin = 2;  // D2 on the board
  uint8_t co2LedPin = 4;    // D1 on the board
  uint16_t co2AlertPpm = 2000;

  // Serial (USB) logging. Default OFF: log formatting steals CPU from the hot path.
  uint8_t serialLogEnabled = 0;

  char bleName[17] = {'G', 'l', 'o', 'b', 'o', '_', '1', 0};  // 1..16 printable ASCII
  char pin[5] = {'1', '2', '3', '4', 0};                       // write-only: never serialized
};

// Band-pass Q of a config saved before schema v9. Its default was 500 (Q 5.00: a +14 dB
// resonant peak at both cutoffs); v9 made the band flat by default (71, Butterworth). Every
// "Aplicar" persists the whole config, so a ball that was only ever tuned elsewhere still
// stores the old default: a stored 500 is taken to be that untouched default and moves to
// the new one. Any other value is the person's choice and stays. A config saved by v9 or
// later is never touched, so choosing 500 again sticks once it is saved.
constexpr uint8_t kBandFlatQSchemaVersion = 9;
constexpr uint16_t kOldBandQX100Default = 500;

inline void migrateStoredConfig(GaiaConfig &c, uint8_t storedVersion) {
  // IMU choice: every value saved before kImuAutoSchema loads as auto (ImuSelection.h).
  c.imuChip = migrateImuChip(c.imuChip, storedVersion);
  if (storedVersion >= kBandFlatQSchemaVersion) return;
  const GaiaConfig defaults;
  if (c.audioHpQX100 == kOldBandQX100Default) c.audioHpQX100 = defaults.audioHpQX100;
  if (c.audioLpQX100 == kOldBandQX100Default) c.audioLpQX100 = defaults.audioLpQX100;
}

}  // namespace gaia
