#include <unity.h>
#include <cstdio>
#include <cstring>
#include <initializer_list>
#include "../../Gaiaball/src/logic/GaiaConfig.h"
#include "../../Gaiaball/src/logic/ImuSelection.h"
#include "../../Gaiaball/src/logic/ImuStatus.h"
#include "../../Gaiaball/src/logic/MagAxisRemap.h"
#include "../../Gaiaball/src/logic/MagCalibration.h"
#include "../../Gaiaball/src/logic/StatusRecords.h"
#include "../../Gaiaball/src/logic/TlvCodec.h"

using namespace gaia;

void setUp() {}
void tearDown() {}

// Applies `buf`, asserts rejection and that the full struct is byte-identical.
static void assertRejected(const uint8_t *buf, size_t len) {
  GaiaConfig c;
  c.imuNotifyHz = 33;  // non-default so a partial write would be visible
  GaiaConfig snapshot;
  std::memcpy(&snapshot, &c, sizeof c);
  TEST_ASSERT_FALSE(tlvApply(c, buf, len));
  TEST_ASSERT_TRUE(std::memcmp(&snapshot, &c, sizeof c) == 0);
}

void test_defaults_match_legacy() {
  GaiaConfig c;
  TEST_ASSERT_EQUAL(50, c.imuNotifyHz);
  TEST_ASSERT_EQUAL(250, c.audioFastAlphaX1000);
  TEST_ASSERT_EQUAL(995, c.audioSlowAlphaX1000);
  TEST_ASSERT_EQUAL(3000, c.debounceMs);
  TEST_ASSERT_EQUAL(3550, c.breathThresholdNegDbX100);
  TEST_ASSERT_EQUAL(0, c.breathMetric);
  TEST_ASSERT_EQUAL(0, c.breathDetector);
  TEST_ASSERT_EQUAL(6, c.breathRearmDb);
  TEST_ASSERT_EQUAL(10000, c.virtualHoldMs);
  TEST_ASSERT_EQUAL(50, c.audioWindowMs);
  TEST_ASSERT_EQUAL(2, c.soundLedPin);
  TEST_ASSERT_EQUAL(4, c.co2LedPin);
  TEST_ASSERT_EQUAL(0, c.accelLpAlphaX1000);   // accel filter off = legacy raw
  TEST_ASSERT_EQUAL(1, c.audioBpfEnabled);     // breath band-pass on by default
  TEST_ASSERT_EQUAL(10, c.audioHpHz);
  TEST_ASSERT_EQUAL(71, c.audioHpQX100);       // Q = 0.71: flat Butterworth band (was 5.00 until v9)
  TEST_ASSERT_EQUAL(200, c.audioLpHz);
  TEST_ASSERT_EQUAL(71, c.audioLpQX100);
  TEST_ASSERT_EQUAL(12, c.audioHpSlopeDbOct);  // 12 dB/oct = the single biquad of before v9
  TEST_ASSERT_EQUAL(12, c.audioLpSlopeDbOct);
  TEST_ASSERT_EQUAL(300, c.potEmaAlphaX1000);  // legacy 0.3
  TEST_ASSERT_EQUAL(1000, c.co2EmaAlphaX1000); // 1000 = no smoothing (legacy)
  TEST_ASSERT_EQUAL(0, c.serialLogEnabled);    // serial log OFF by default
  TEST_ASSERT_EQUAL_STRING("Globo_1", c.bleName);
  TEST_ASSERT_EQUAL_STRING("1234", c.pin);
}

void test_roundtrip() {
  GaiaConfig a;
  a.orientationMode = 1;
  a.imuNotifyHz = 30;
  a.slerpAmount = 40;
  a.audioFastAlphaX1000 = 123;
  a.breathThresholdNegDbX100 = 9000;
  a.virtualHoldMs = 60000;
  a.soundLedPin = 5;
  std::strcpy(a.bleName, "MyBall");
  std::strcpy(a.pin, "9876");

  uint8_t buf[384];
  size_t n = tlvSerialize(a, buf, sizeof buf);
  TEST_ASSERT_GREATER_THAN(0, n);

  GaiaConfig b;
  TEST_ASSERT_TRUE(tlvApply(b, buf, n));
  TEST_ASSERT_EQUAL(1, b.orientationMode);
  TEST_ASSERT_EQUAL(30, b.imuNotifyHz);
  TEST_ASSERT_EQUAL(40, b.slerpAmount);
  TEST_ASSERT_EQUAL(123, b.audioFastAlphaX1000);
  TEST_ASSERT_EQUAL(9000, b.breathThresholdNegDbX100);
  TEST_ASSERT_EQUAL(60000, b.virtualHoldMs);
  TEST_ASSERT_EQUAL(5, b.soundLedPin);
  TEST_ASSERT_EQUAL_STRING("MyBall", b.bleName);
  TEST_ASSERT_EQUAL_STRING("1234", b.pin);  // PIN excluded: stays default
  // Re-serialize must be byte-identical (full non-PIN equality).
  uint8_t buf2[384];
  size_t n2 = tlvSerialize(b, buf2, sizeof buf2);
  TEST_ASSERT_EQUAL(n, n2);
  TEST_ASSERT_EQUAL_MEMORY(buf, buf2, n);
}

void test_reject_unknown_id() {
  const uint8_t ok_then_bad[] = {0x02, 1, 20, 0x77, 1, 0};  // valid rec first
  assertRejected(ok_then_bad, sizeof ok_then_bad);
}

void test_reject_bad_length() {
  const uint8_t u16_as_1[] = {0x02, 1, 20, 0x11, 1, 5};
  assertRejected(u16_as_1, sizeof u16_as_1);
  const uint8_t u8_as_2[] = {0x01, 2, 0, 0};
  assertRejected(u8_as_2, sizeof u8_as_2);
  const uint8_t pin3[] = {0x41, 3, '1', '2', '3'};
  assertRejected(pin3, sizeof pin3);
  const uint8_t name17[] = {0x40, 17, 'a', 'a', 'a', 'a', 'a', 'a', 'a', 'a', 'a',
                            'a',  'a', 'a', 'a', 'a', 'a', 'a', 'a'};
  assertRejected(name17, sizeof name17);
  const uint8_t name0[] = {0x40, 0};
  assertRejected(name0, sizeof name0);
}

void test_reject_truncated() {
  const uint8_t trunc_value[] = {0x02, 1, 20, 0x2B, 2, 0xDE};  // live u16 cut short
  assertRejected(trunc_value, sizeof trunc_value);
  const uint8_t trunc_header[] = {0x02, 1, 20, 0x03};  // id without len
  assertRejected(trunc_header, sizeof trunc_header);
}

void test_reject_out_of_range() {
  const uint8_t hz9[] = {0x02, 1, 9};
  assertRejected(hz9, sizeof hz9);
  const uint8_t slerp101[] = {0x03, 1, 101};
  assertRejected(slerp101, sizeof slerp101);
  const uint8_t fast0[] = {0x11, 2, 0, 0};
  assertRejected(fast0, sizeof fast0);
  const uint8_t slow1001[] = {0x12, 2, 0xE9, 0x03};
  assertRejected(slow1001, sizeof slow1001);
  const uint8_t pin34[] = {0x30, 1, 34};
  assertRejected(pin34, sizeof pin34);
  const uint8_t ledpin[] = {0x31, 1, 255};
  assertRejected(ledpin, sizeof ledpin);
  const uint8_t flash6[] = {0x30, 1, 6};
  assertRejected(flash6, sizeof flash6);
  const uint8_t flash11[] = {0x31, 1, 11};
  assertRejected(flash11, sizeof flash11);
  const uint8_t nopin20[] = {0x31, 1, 20};
  assertRejected(nopin20, sizeof nopin20);
  const uint8_t nonprint[] = {0x40, 3, 'a', 0x01, 'b'};
  assertRejected(nonprint, sizeof nonprint);
  const uint8_t pinalpha[] = {0x41, 4, '1', '2', 'a', '4'};
  assertRejected(pinalpha, sizeof pinalpha);
}

void test_accept_boundaries_and_pin_write() {
  GaiaConfig c;
  const uint8_t buf[] = {0x02, 1, 10, 0x03, 1, 100, 0x11, 2, 1, 0, 0x12, 2, 0xE8, 0x03,
                         0x30, 1, 0,  0x31, 1, 33,  0x41, 4, '0', '9', '0', '9'};
  TEST_ASSERT_TRUE(tlvApply(c, buf, sizeof buf));
  TEST_ASSERT_EQUAL(10, c.imuNotifyHz);
  TEST_ASSERT_EQUAL(100, c.slerpAmount);
  TEST_ASSERT_EQUAL(1, c.audioFastAlphaX1000);
  TEST_ASSERT_EQUAL(1000, c.audioSlowAlphaX1000);
  TEST_ASSERT_EQUAL(33, c.co2LedPin);
  TEST_ASSERT_EQUAL_STRING("0909", c.pin);
  TEST_ASSERT_TRUE(tlvApply(c, buf, 0));  // empty buffer is a valid no-op
}

void test_accept_valid_output_gpio() {
  GaiaConfig c;
  const uint8_t buf[] = {0x30, 1, 13};
  TEST_ASSERT_TRUE(tlvApply(c, buf, sizeof buf));
  TEST_ASSERT_EQUAL(13, c.soundLedPin);
}

void test_reserved_ids_rejected() {
  // Reserved (removed) registers are unknown ids and must be rejected atomically:
  // 0x21 (ex-co2ChecksumVariant), 0x27 (ex-co2Protocol), 0x33 (ex-statusLedPin).
  const uint8_t exChecksum[] = {0x21, 1, 1};
  assertRejected(exChecksum, sizeof exChecksum);
  const uint8_t exProtocol[] = {0x27, 1, 0};
  assertRejected(exProtocol, sizeof exProtocol);
  const uint8_t exStatusLed[] = {0x33, 1, 18};
  assertRejected(exStatusLed, sizeof exStatusLed);
  // 0x15 (ex-thresholdFixed, replaced by the dB-based breath threshold).
  const uint8_t exThreshold[] = {0x15, 4, 0xA0, 0x86, 0x01, 0x00};
  assertRejected(exThreshold, sizeof exThreshold);
  // 0x24 (ex-virtualDelayMs: the virtual CO2 pulse starts on the breath itself).
  const uint8_t exDelay[] = {0x24, 2, 0xE8, 0x03};
  assertRejected(exDelay, sizeof exDelay);
}

void test_filter_registers_and_band_rule() {
  GaiaConfig c;
  const uint8_t buf[] = {0x04, 2, 0x2C, 0x01,   // accelLpAlphaX1000 = 300
                         0x16, 1, 0,            // band-pass off
                         0x17, 2, 30, 0,        // hp 30 Hz
                         0x18, 2, 0x47, 0x00,   // hp Q 0.71
                         0x19, 2, 0xF4, 0x01,   // lp 500 Hz
                         0x1A, 2, 0x47, 0x00,   // lp Q 0.71
                         0x1B, 2, 0x64, 0x00,   // pot alpha 100
                         0x28, 2, 0xF4, 0x01,   // co2 ema 500
                         0x50, 1, 1,            // serial log on
                         0x02, 1, 200};         // imu rate 200 Hz
  TEST_ASSERT_TRUE(tlvApply(c, buf, sizeof buf));
  TEST_ASSERT_EQUAL(300, c.accelLpAlphaX1000);
  TEST_ASSERT_EQUAL(0, c.audioBpfEnabled);
  TEST_ASSERT_EQUAL(30, c.audioHpHz);
  TEST_ASSERT_EQUAL(500, c.audioLpHz);
  TEST_ASSERT_EQUAL(100, c.potEmaAlphaX1000);
  TEST_ASSERT_EQUAL(500, c.co2EmaAlphaX1000);
  TEST_ASSERT_EQUAL(1, c.serialLogEnabled);
  TEST_ASSERT_EQUAL(200, c.imuNotifyHz);
  // Band rule on the FINAL state: lp must stay above hp, whether the collision
  // comes in one write or against the stored value.
  const uint8_t inverted[] = {0x17, 2, 0xF4, 0x01, 0x19, 2, 100, 0};  // hp 500 > lp 100
  assertRejected(inverted, sizeof inverted);
  const uint8_t hpOverStoredLp[] = {0x17, 2, 0xC8, 0};  // hp 200 == default lp 200
  assertRejected(hpOverStoredLp, sizeof hpOverStoredLp);
  const uint8_t rate201[] = {0x02, 1, 201};  // above the 200 Hz cap
  assertRejected(rate201, sizeof rate201);
  const uint8_t rate9[] = {0x02, 1, 9};
  assertRejected(rate9, sizeof rate9);
}

void test_reject_duplicate_led_pins() {
  // Final-state check: a write that lands both LED functions on one GPIO must fail
  // atomically, whether the collision is with a default or inside the same buffer.
  const uint8_t soundOnCo2[] = {0x30, 1, 4};  // sound -> co2's default pin
  assertRejected(soundOnCo2, sizeof soundOnCo2);
  const uint8_t co2OnSound[] = {0x31, 1, 2};  // co2 -> sound's default pin
  assertRejected(co2OnSound, sizeof co2OnSound);
  const uint8_t inBuffer[] = {0x30, 1, 18, 0x31, 1, 18};  // collision within buffer
  assertRejected(inBuffer, sizeof inBuffer);
  GaiaConfig c;
  const uint8_t distinct[] = {0x30, 1, 18, 0x31, 1, 19};
  TEST_ASSERT_TRUE(tlvApply(c, distinct, sizeof distinct));
  TEST_ASSERT_EQUAL(18, c.soundLedPin);
  TEST_ASSERT_EQUAL(19, c.co2LedPin);
  // Last-one-wins still applies before the distinctness check.
  const uint8_t lastWins[] = {0x30, 1, 4, 0x30, 1, 5};
  GaiaConfig d;
  TEST_ASSERT_TRUE(tlvApply(d, lastWins, sizeof lastWins));
  TEST_ASSERT_EQUAL(5, d.soundLedPin);
}

void test_shorter_name_clears_old_tail() {
  GaiaConfig c;  // "Globo_1"
  const uint8_t buf[] = {0x40, 2, 'H', 'i'};
  TEST_ASSERT_TRUE(tlvApply(c, buf, sizeof buf));
  TEST_ASSERT_EQUAL_STRING("Hi", c.bleName);
  TEST_ASSERT_EQUAL(0, c.bleName[3]);
}

void test_serialize_cap_too_small() {
  GaiaConfig c;
  uint8_t buf[384];
  size_t full = tlvSerialize(c, buf, sizeof buf);
  TEST_ASSERT_GREATER_THAN(0, full);
  TEST_ASSERT_EQUAL(0, tlvSerialize(c, buf, full - 1));
}

void test_pin_not_serialized() {
  GaiaConfig c;
  std::strcpy(c.pin, "5678");
  uint8_t buf[384];
  size_t n = tlvSerialize(c, buf, sizeof buf);
  size_t i = 0;
  while (i < n) {
    TEST_ASSERT_NOT_EQUAL(0x41, buf[i]);
    i += 2 + buf[i + 1];
  }
  TEST_ASSERT_EQUAL(n, i);
  for (size_t k = 0; k + 3 < n; k++)  // PIN bytes absent anywhere
    TEST_ASSERT_TRUE(std::memcmp(buf + k, "5678", 4) != 0);
}

// --- tlvApplyLenient: the NVS persistence path (unknown ids skipped, invariants
// --- restored) so a config saved by one firmware version loads on another.

void test_lenient_roundtrip_from_serialize() {
  GaiaConfig a;
  a.orientationMode = 1;
  a.imuNotifyHz = 30;
  a.virtualHoldMs = 60000;
  a.soundLedPin = 5;
  std::strcpy(a.bleName, "MyBall");
  std::strcpy(a.pin, "9876");
  uint8_t buf[384];
  const size_t n = tlvSerialize(a, buf, sizeof buf);
  TEST_ASSERT_GREATER_THAN(0, n);
  GaiaConfig b;
  TEST_ASSERT_GREATER_THAN(0, tlvApplyLenient(b, buf, n));
  TEST_ASSERT_EQUAL(1, b.orientationMode);
  TEST_ASSERT_EQUAL(30, b.imuNotifyHz);
  TEST_ASSERT_EQUAL(60000, b.virtualHoldMs);
  TEST_ASSERT_EQUAL(5, b.soundLedPin);
  TEST_ASSERT_EQUAL_STRING("MyBall", b.bleName);
  TEST_ASSERT_EQUAL_STRING("1234", b.pin);  // PIN never applied by the lenient path
}

void test_lenient_skips_unknown_and_invalid() {
  GaiaConfig c;
  const uint8_t buf[] = {0x77, 1, 9,          // unknown id: skipped (future register)
                         0x02, 1, 30,         // valid: applied
                         0x03, 1, 101,        // out of range: skipped
                         0x41, 4, '0', '0', '0', '0',  // PIN record: never applied
                         0x32, 2, 0xB8, 0x0B};         // valid: applied (3000)
  TEST_ASSERT_EQUAL(2, tlvApplyLenient(c, buf, sizeof buf));
  TEST_ASSERT_EQUAL(30, c.imuNotifyHz);
  TEST_ASSERT_EQUAL(0, c.slerpAmount);  // untouched default
  TEST_ASSERT_EQUAL(3000, c.co2AlertPpm);
  TEST_ASSERT_EQUAL_STRING("1234", c.pin);
}

void test_lenient_stops_at_truncation() {
  GaiaConfig c;
  const uint8_t buf[] = {0x02, 1, 30, 0x2B, 2, 1};  // u16 cut short
  TEST_ASSERT_EQUAL(1, tlvApplyLenient(c, buf, sizeof buf));
  TEST_ASSERT_EQUAL(30, c.imuNotifyHz);
  TEST_ASSERT_EQUAL(3550, c.breathThresholdNegDbX100);  // untouched default
  TEST_ASSERT_EQUAL(0, tlvApplyLenient(c, nullptr, 0));  // empty is a no-op
}

void test_lenient_restores_cross_field_invariants() {
  // Individually valid records that break the invariants together: the lenient load
  // must end on a sane state (defaults restored for the broken pair).
  GaiaConfig c;
  const uint8_t samePin[] = {0x30, 1, 18, 0x31, 1, 18};
  tlvApplyLenient(c, samePin, sizeof samePin);
  TEST_ASSERT_EQUAL(2, c.soundLedPin);
  TEST_ASSERT_EQUAL(4, c.co2LedPin);
  GaiaConfig d;
  const uint8_t inverted[] = {0x17, 2, 0xF4, 0x01, 0x19, 2, 100, 0};  // hp 500, lp 100
  tlvApplyLenient(d, inverted, sizeof inverted);
  TEST_ASSERT_EQUAL(10, d.audioHpHz);
  TEST_ASSERT_EQUAL(200, d.audioLpHz);
}

// ------------------------------------------------ IMU / fusion registers (v7)

void test_imu_fusion_defaults() {
  GaiaConfig c;
  TEST_ASSERT_EQUAL(0, c.imuDlpfMode);          // 0 = auto (anti-alias from the rate)
  TEST_ASSERT_EQUAL(2, c.gyroFsSel);            // +-1000 dps: headroom for a spun ball
  TEST_ASSERT_EQUAL(50, c.fusionGainX100);      // 0.50, the x-io Fusion default
  TEST_ASSERT_EQUAL(10, c.accelRejectionDeg);   // degrees
  TEST_ASSERT_EQUAL(10, c.magRejectionDeg);     // degrees
  TEST_ASSERT_EQUAL(5, c.rejectionTimeoutS);
  TEST_ASSERT_EQUAL(200, c.biasRestThDpsX100);  // 2.00 dps of deviation
  TEST_ASSERT_EQUAL(1000, c.biasMaxDpsX100);    // 10.00 dps plausibility bound
  TEST_ASSERT_EQUAL(4, c.biasTauS);
  TEST_ASSERT_EQUAL(0, c.quatSmoothMode);       // off, as the legacy slerp default
  TEST_ASSERT_EQUAL(100, c.oneEuroFcMinX100);   // 1.00 Hz
  TEST_ASSERT_EQUAL(20, c.oneEuroBetaX1000);    // 0.020 Hz per dps
  TEST_ASSERT_EQUAL(0, c.accelHampelKX10);      // spike filter off
  TEST_ASSERT_EQUAL(0, c.magHardIron[0]);       // no magnetometer calibration
  TEST_ASSERT_EQUAL(kMagSoftIronOne, c.magSoftIron[0]);
  TEST_ASSERT_EQUAL(0, c.magSoftIron[1]);
  TEST_ASSERT_EQUAL(kMagSoftIronOne, c.magSoftIron[4]);
  TEST_ASSERT_EQUAL(kMagSoftIronOne, c.magSoftIron[8]);
}

// The raw 2 kHz audio stream is now opt-in: it is the single most expensive thing on
// the link (~45 ms/s of air time, 53 % of the total before this change), so it must
// default to off and survive a reboot once the user turns it on.
void test_raw_audio_stream_defaults_off_and_roundtrips() {
  GaiaConfig c;
  TEST_ASSERT_EQUAL(0, c.audioRawStream);
  const uint8_t on[] = {0x1F, 1, 1};
  TEST_ASSERT_TRUE(tlvApply(c, on, sizeof on));
  TEST_ASSERT_EQUAL(1, c.audioRawStream);
  const uint8_t bad[] = {0x1F, 1, 2};  // boolean register: only 0/1
  TEST_ASSERT_FALSE(tlvApply(c, bad, sizeof bad));
  TEST_ASSERT_EQUAL(1, c.audioRawStream);  // rejected write changes nothing
  const uint8_t off[] = {0x1F, 1, 0};
  TEST_ASSERT_TRUE(tlvApply(c, off, sizeof off));
  TEST_ASSERT_EQUAL(0, c.audioRawStream);
}

// Band-pass slopes (0x38 HP, 0x39 LP): only the standard 6/12/18/24/36/48 dB/oct; any
// other value fails the whole write, and the pair round-trips through the serializer.
void test_band_slopes_accept_only_standard_values() {
  for (uint8_t v : {6, 12, 18, 24, 36, 48}) {
    GaiaConfig c;
    const uint8_t buf[] = {0x38, 1, v, 0x39, 1, v};
    TEST_ASSERT_TRUE(tlvApply(c, buf, sizeof buf));
    TEST_ASSERT_EQUAL(v, c.audioHpSlopeDbOct);
    TEST_ASSERT_EQUAL(v, c.audioLpSlopeDbOct);
  }
  for (uint8_t v : {0, 5, 7, 30, 42, 49, 54, 255}) {
    const uint8_t hp[] = {0x02, 1, 20, 0x38, 1, v};  // a valid record first: all or nothing
    assertRejected(hp, sizeof hp);
    const uint8_t lp[] = {0x39, 1, v};
    assertRejected(lp, sizeof lp);
  }
  const uint8_t u16[] = {0x38, 2, 24, 0};  // u8 register
  assertRejected(u16, sizeof u16);

  GaiaConfig a;
  a.audioHpSlopeDbOct = 48;
  a.audioLpSlopeDbOct = 18;
  uint8_t buf[384];
  const size_t n = tlvSerialize(a, buf, sizeof buf);
  GaiaConfig b;
  TEST_ASSERT_TRUE(tlvApply(b, buf, n));
  TEST_ASSERT_EQUAL(48, b.audioHpSlopeDbOct);
  TEST_ASSERT_EQUAL(18, b.audioLpSlopeDbOct);
}

// A stored invalid slope (a hand-edited NVS, a future value) is skipped on the lenient
// load and the default stays.
void test_lenient_load_skips_invalid_slope() {
  GaiaConfig c;
  const uint8_t buf[] = {0x38, 1, 30, 0x39, 1, 36};
  TEST_ASSERT_EQUAL(1, tlvApplyLenient(c, buf, sizeof buf));
  TEST_ASSERT_EQUAL(12, c.audioHpSlopeDbOct);
  TEST_ASSERT_EQUAL(36, c.audioLpSlopeDbOct);
}

// Before schema v9 the band-pass Q default was 500 (Q 5.00). A config saved by an older
// firmware that still holds 500 moves to the new flat default; any other Q is the
// person's and stays; a v9 save is final (500 chosen again sticks).
void test_band_q_migration_from_pre_v9() {
  GaiaConfig old;
  old.audioHpQX100 = 500;
  old.audioLpQX100 = 500;
  migrateStoredConfig(old, 8);
  TEST_ASSERT_EQUAL(71, old.audioHpQX100);
  TEST_ASSERT_EQUAL(71, old.audioLpQX100);

  GaiaConfig tuned;
  tuned.audioHpQX100 = 500;  // untouched old default
  tuned.audioLpQX100 = 300;  // tuned by hand
  migrateStoredConfig(tuned, 0);  // no "ver" key at all
  TEST_ASSERT_EQUAL(71, tuned.audioHpQX100);
  TEST_ASSERT_EQUAL(300, tuned.audioLpQX100);

  GaiaConfig chosen;
  chosen.audioHpQX100 = 500;
  chosen.audioLpQX100 = 500;
  migrateStoredConfig(chosen, 9);
  TEST_ASSERT_EQUAL(500, chosen.audioHpQX100);
  TEST_ASSERT_EQUAL(500, chosen.audioLpQX100);
}

void test_imu_fusion_registers_roundtrip() {
  const uint8_t buf[] = {
      0x05, 1, 4,           // imuDlpfMode = 4 (20 Hz)
      0x06, 1, 1,           // gyroFsSel = 1 (+-500 dps)
      0x07, 2, 0x96, 0x00,  // fusionGainX100 = 150
      0x08, 1, 15,          // accelRejectionDeg
      0x09, 1, 20,          // magRejectionDeg
      0x0A, 1, 8,           // rejectionTimeoutS
      0x0B, 2, 0x2C, 0x01,  // biasRestThDpsX100 = 300
      0x0C, 2, 0xB8, 0x0B,  // biasMaxDpsX100 = 3000
      0x0D, 1, 10,          // biasTauS
      0x0E, 1, 2,           // quatSmoothMode = one euro
      0x0F, 2, 0xC8, 0x00,  // oneEuroFcMinX100 = 200
      0x1C, 2, 0x32, 0x00,  // oneEuroBetaX1000 = 50
      0x1D, 1, 30,          // accelHampelKX10 = 3.0
  };
  GaiaConfig c;
  TEST_ASSERT_TRUE(tlvApply(c, buf, sizeof buf));
  TEST_ASSERT_EQUAL(4, c.imuDlpfMode);
  TEST_ASSERT_EQUAL(1, c.gyroFsSel);
  TEST_ASSERT_EQUAL(150, c.fusionGainX100);
  TEST_ASSERT_EQUAL(15, c.accelRejectionDeg);
  TEST_ASSERT_EQUAL(20, c.magRejectionDeg);
  TEST_ASSERT_EQUAL(8, c.rejectionTimeoutS);
  TEST_ASSERT_EQUAL(300, c.biasRestThDpsX100);
  TEST_ASSERT_EQUAL(3000, c.biasMaxDpsX100);
  TEST_ASSERT_EQUAL(10, c.biasTauS);
  TEST_ASSERT_EQUAL(2, c.quatSmoothMode);
  TEST_ASSERT_EQUAL(200, c.oneEuroFcMinX100);
  TEST_ASSERT_EQUAL(50, c.oneEuroBetaX1000);
  TEST_ASSERT_EQUAL(30, c.accelHampelKX10);
}

void test_imu_fusion_registers_reject_out_of_range() {
  const uint8_t dlpf[] = {0x05, 1, 8};             // only 0..7
  const uint8_t fs[] = {0x06, 1, 4};               // only 0..3
  const uint8_t gain[] = {0x07, 2, 0xF5, 0x01};    // 501 > 500
  const uint8_t reject[] = {0x08, 1, 91};          // > 90 deg
  const uint8_t mode[] = {0x0E, 1, 3};             // only 0..2
  const uint8_t restTh[] = {0x0B, 2, 0x00, 0x00};  // 0 would freeze rest detection
  assertRejected(dlpf, sizeof dlpf);
  assertRejected(fs, sizeof fs);
  assertRejected(gain, sizeof gain);
  assertRejected(reject, sizeof reject);
  assertRejected(mode, sizeof mode);
  assertRejected(restTh, sizeof restTh);
}

// --------------------------------------------- magnetometer calibration (0x1E)

// 24-byte record: 3 x int16 hard iron (0.1 uT) + 9 x int16 soft iron (1/4096).
static void buildMagCalRecord(uint8_t *out, const int16_t hard[3], const int16_t soft[9]) {
  out[0] = 0x1E;
  out[1] = 24;
  for (int i = 0; i < 3; i++) {
    out[2 + 2 * i] = (uint8_t)(hard[i] & 0xFF);
    out[3 + 2 * i] = (uint8_t)((uint16_t)hard[i] >> 8);
  }
  for (int i = 0; i < 9; i++) {
    out[8 + 2 * i] = (uint8_t)(soft[i] & 0xFF);
    out[9 + 2 * i] = (uint8_t)((uint16_t)soft[i] >> 8);
  }
}

void test_mag_calibration_roundtrip() {
  const int16_t hard[3] = {250, -1200, 70};
  const int16_t soft[9] = {4300, -60, 12, -60, 3900, 5, 12, 5, 4150};
  uint8_t buf[26];
  buildMagCalRecord(buf, hard, soft);
  GaiaConfig c;
  TEST_ASSERT_TRUE(tlvApply(c, buf, sizeof buf));
  for (int i = 0; i < 3; i++) TEST_ASSERT_EQUAL_INT16(hard[i], c.magHardIron[i]);
  for (int i = 0; i < 9; i++) TEST_ASSERT_EQUAL_INT16(soft[i], c.magSoftIron[i]);

  uint8_t ser[512];
  const size_t n = tlvSerialize(c, ser, sizeof ser);
  TEST_ASSERT_TRUE(n > 0);
  GaiaConfig back;
  TEST_ASSERT_TRUE(tlvApply(back, ser, n));
  for (int i = 0; i < 9; i++) TEST_ASSERT_EQUAL_INT16(soft[i], back.magSoftIron[i]);
}

void test_mag_calibration_rejects_bad_length_and_singular_matrix() {
  uint8_t shortRec[] = {0x1E, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0};
  assertRejected(shortRec, sizeof shortRec);
  // A zero diagonal would silently zero the magnetometer: refuse it.
  const int16_t hard[3] = {0, 0, 0};
  const int16_t soft[9] = {0, 0, 0, 0, 4096, 0, 0, 0, 4096};
  uint8_t buf[26];
  buildMagCalRecord(buf, hard, soft);
  assertRejected(buf, sizeof buf);
}

// --- dual-IMU registers: imuChip (0x34), magAxisRemap (0x36) ----------------------

// Re-serialises cfg but drops every record with the given id, to fake a blob written by
// firmware that did not know that register.
static size_t tlvSerializeWithout(const GaiaConfig &c, uint8_t *out, size_t cap, uint8_t skipId) {
  uint8_t full[384];
  const size_t n = tlvSerialize(c, full, sizeof full);
  size_t w = 0;
  for (size_t i = 0; i + 2 <= n;) {
    const size_t rec = 2u + full[i + 1];
    if (full[i] != skipId) {
      TEST_ASSERT_TRUE(w + rec <= cap);
      memcpy(out + w, full + i, rec);
      w += rec;
    }
    i += rec;
  }
  return w;
}

void test_default_config_detects_the_imu(void) {
  GaiaConfig c;
  TEST_ASSERT_EQUAL_UINT8(3, c.imuChip);  // the factory ball probes the bus at boot
  TEST_ASSERT_EQUAL(ImuSelection::Auto, imuSelectionFromConfig(c.imuChip));
  TEST_ASSERT_EQUAL_UINT8(kMagRemapDefault, c.magAxisRemap);
}

void test_imu_selection_from_stored_byte(void) {
  TEST_ASSERT_EQUAL(ImuSelection::Off, imuSelectionFromConfig(0));
  TEST_ASSERT_EQUAL(ImuSelection::Icm20948, imuSelectionFromConfig(1));
  TEST_ASSERT_EQUAL(ImuSelection::Mpu9250, imuSelectionFromConfig(2));
  TEST_ASSERT_EQUAL(ImuSelection::Auto, imuSelectionFromConfig(3));
  // Out of range (only a corrupt blob: the codec refuses it) means off, not a guess.
  TEST_ASSERT_EQUAL(ImuSelection::Off, imuSelectionFromConfig(4));
  TEST_ASSERT_EQUAL(ImuSelection::Off, imuSelectionFromConfig(0xFF));
}

void test_probe_plan_auto_tries_the_mpu_family_first(void) {
  // The MPU probe only READS WHO_AM_I (0x75); the ICM probe WRITES REG_BANK_SEL (0x7F)
  // first, a register the MPU does not have. Read-only probe first.
  const ImuProbePlan p = imuProbePlan(ImuSelection::Auto);
  TEST_ASSERT_EQUAL_UINT8(2, p.count);
  TEST_ASSERT_EQUAL(ImuChip::Mpu9250, p.chips[0]);
  TEST_ASSERT_EQUAL(ImuChip::Icm20948, p.chips[1]);
}

void test_probe_plan_manual_choice_tries_only_that_chip(void) {
  const ImuProbePlan icm = imuProbePlan(ImuSelection::Icm20948);
  TEST_ASSERT_EQUAL_UINT8(1, icm.count);
  TEST_ASSERT_EQUAL(ImuChip::Icm20948, icm.chips[0]);
  const ImuProbePlan mpu = imuProbePlan(ImuSelection::Mpu9250);
  TEST_ASSERT_EQUAL_UINT8(1, mpu.count);
  TEST_ASSERT_EQUAL(ImuChip::Mpu9250, mpu.chips[0]);
  TEST_ASSERT_EQUAL_UINT8(0, imuProbePlan(ImuSelection::Off).count);  // bus untouched
}

void test_any_imu_choice_saved_before_v11_becomes_auto(void) {
  // Every ball that receives this firmware re-detects its IMU on the first boot,
  // whatever it had saved: "not configured" (0) and a manual chip (1, 2) alike.
  TEST_ASSERT_EQUAL_UINT8(3, migrateImuChip(0, 8));
  TEST_ASSERT_EQUAL_UINT8(3, migrateImuChip(1, 8));
  TEST_ASSERT_EQUAL_UINT8(3, migrateImuChip(2, 8));
  TEST_ASSERT_EQUAL_UINT8(3, migrateImuChip(1, 7));
  TEST_ASSERT_EQUAL_UINT8(3, migrateImuChip(0, 0));  // no "ver" key at all
  // Saved by the band-pass (v9) or breath-discriminator (v10) firmware, which predate
  // auto-detection: auto as well.
  TEST_ASSERT_EQUAL_UINT8(3, migrateImuChip(1, 9));
  TEST_ASSERT_EQUAL_UINT8(3, migrateImuChip(2, 10));
  TEST_ASSERT_EQUAL_UINT8(11, kImuAutoSchema);
}

void test_stored_config_migration_includes_the_imu(void) {
  // ConfigStore runs one migration (migrateStoredConfig); it must carry the IMU step.
  GaiaConfig fromV10;
  fromV10.imuChip = 2;
  migrateStoredConfig(fromV10, 10);
  TEST_ASSERT_EQUAL_UINT8(3, fromV10.imuChip);
  GaiaConfig fromV11;
  fromV11.imuChip = 1;
  migrateStoredConfig(fromV11, 11);
  TEST_ASSERT_EQUAL_UINT8(1, fromV11.imuChip);
}

void test_imu_choice_saved_from_v11_on_is_kept(void) {
  // Saved by this firmware: an explicit off, a chip (picked or detected) or auto stay.
  TEST_ASSERT_EQUAL_UINT8(0, migrateImuChip(0, kImuAutoSchema));
  TEST_ASSERT_EQUAL_UINT8(1, migrateImuChip(1, kImuAutoSchema));
  TEST_ASSERT_EQUAL_UINT8(2, migrateImuChip(2, kImuAutoSchema));
  TEST_ASSERT_EQUAL_UINT8(3, migrateImuChip(3, kImuAutoSchema));
}

void test_auto_saves_the_chip_it_found(void) {
  // After a boot in auto, the chip found becomes the stored choice (TLV 0x34), so the
  // next boots drive it directly. Nothing found: nothing to save, auto stays.
  uint8_t chip = 0xFF;
  TEST_ASSERT_TRUE(detectedImuToSave(ImuSelection::Auto, ImuChip::Icm20948, chip));
  TEST_ASSERT_EQUAL_UINT8(1, chip);
  TEST_ASSERT_TRUE(detectedImuToSave(ImuSelection::Auto, ImuChip::Mpu9250, chip));
  TEST_ASSERT_EQUAL_UINT8(2, chip);
  chip = 0xFF;
  TEST_ASSERT_FALSE(detectedImuToSave(ImuSelection::Auto, ImuChip::None, chip));
  TEST_ASSERT_EQUAL_UINT8(0xFF, chip);  // untouched
  // A manual choice or off is already what is stored: nothing to save.
  TEST_ASSERT_FALSE(detectedImuToSave(ImuSelection::Icm20948, ImuChip::Icm20948, chip));
  TEST_ASSERT_FALSE(detectedImuToSave(ImuSelection::Mpu9250, ImuChip::Mpu9250, chip));
  TEST_ASSERT_FALSE(detectedImuToSave(ImuSelection::Off, ImuChip::None, chip));
  // The value to save is a valid 0x34 write.
  GaiaConfig c;
  TEST_ASSERT_TRUE(detectedImuToSave(ImuSelection::Auto, ImuChip::Mpu9250, chip));
  const uint8_t rec[] = {0x34, 1, chip};
  TEST_ASSERT_TRUE(tlvApply(c, rec, sizeof rec));
  TEST_ASSERT_EQUAL_UINT8(2, c.imuChip);
}

void test_imu_chip_out_of_range_rejects_whole_write(void) {
  GaiaConfig c;
  c.imuChip = 1;
  TEST_ASSERT_EQUAL_UINT8(50, c.imuNotifyHz);
  // Invalid 0x34 FIRST, valid 0x02 (imuNotifyHz=100) AFTER: all-or-nothing means the
  // valid record must not have been applied either.
  const uint8_t buf[] = {0x34, 1, 4, 0x02, 1, 100};
  TEST_ASSERT_FALSE(tlvApply(c, buf, sizeof(buf)));
  TEST_ASSERT_EQUAL_UINT8(1, c.imuChip);
  TEST_ASSERT_EQUAL_UINT8(50, c.imuNotifyHz);
}

void test_mag_axis_remap_out_of_range_rejects_whole_write(void) {
  GaiaConfig c;
  const uint8_t buf[] = {0x36, 1, 24, 0x02, 1, 100};
  TEST_ASSERT_FALSE(tlvApply(c, buf, sizeof(buf)));
  TEST_ASSERT_EQUAL_UINT8(kMagRemapDefault, c.magAxisRemap);
  TEST_ASSERT_EQUAL_UINT8(50, c.imuNotifyHz);
}

void test_imu_registers_accept_boundaries(void) {
  GaiaConfig c;
  const uint8_t buf[] = {0x34, 1, 3, 0x36, 1, 23};
  TEST_ASSERT_TRUE(tlvApply(c, buf, sizeof(buf)));
  TEST_ASSERT_EQUAL_UINT8(3, c.imuChip);
  TEST_ASSERT_EQUAL_UINT8(23, c.magAxisRemap);
}

void test_pre_v7_blob_loads_as_auto(void) {
  GaiaConfig c;
  c.imuChip = 2;
  c.magAxisRemap = 5;
  uint8_t buf[384];
  const size_t n = tlvSerializeWithout(c, buf, sizeof(buf), 0x34);
  GaiaConfig loaded;
  tlvApplyLenient(loaded, buf, n);
  TEST_ASSERT_EQUAL_UINT8(3, loaded.imuChip);
  TEST_ASSERT_EQUAL_UINT8(5, loaded.magAxisRemap);  // helper really kept the rest
}

void test_roundtrip_preserves_both_new_registers(void) {
  GaiaConfig c;
  c.imuChip = 2;
  c.magAxisRemap = 17;
  uint8_t buf[384];
  const size_t n = tlvSerialize(c, buf, sizeof(buf));
  GaiaConfig out;
  TEST_ASSERT_TRUE(tlvApply(out, buf, n));
  TEST_ASSERT_EQUAL_UINT8(2, out.imuChip);
  TEST_ASSERT_EQUAL_UINT8(17, out.magAxisRemap);
}

// --- imuDetected (0x35): read-only, outside the codec table -------------------------

void test_status_byte_encodes_boot_selection_and_found(void) {
  // bits 0..1 selection at boot, bit 2 found, bit 3 magnetometer, bits 4..5 chip in use.
  TEST_ASSERT_EQUAL_UINT8(0x26, imuStatusByte(ImuSelection::Mpu9250, ImuChip::Mpu9250, true));
  TEST_ASSERT_EQUAL_UINT8(0x15, imuStatusByte(ImuSelection::Icm20948, ImuChip::Icm20948, true));
  TEST_ASSERT_EQUAL_UINT8(0x01, imuStatusByte(ImuSelection::Icm20948, ImuChip::None, false));
  TEST_ASSERT_EQUAL_UINT8(0x00, imuStatusByte(ImuSelection::Off, ImuChip::None, false));
  TEST_ASSERT_EQUAL_UINT8(0x04, kImuFound);
  // Bit 3: magnetometer found; independent of the other bits.
  TEST_ASSERT_EQUAL_UINT8(0x08, kImuMagFound);
  TEST_ASSERT_EQUAL_UINT8(0x1D, imuStatusByte(ImuSelection::Icm20948, ImuChip::Icm20948, true, true));
  TEST_ASSERT_EQUAL_UINT8(0x2E, imuStatusByte(ImuSelection::Mpu9250, ImuChip::Mpu9250, true, true));
  TEST_ASSERT_EQUAL_UINT8(0x00, imuStatusByte(ImuSelection::Off, ImuChip::None, false, false));
}

void test_status_byte_reports_what_auto_detection_found(void) {
  TEST_ASSERT_EQUAL_UINT8(4, kImuInUseShift);
  // Auto (3) with an ICM-20948 on the bus, magnetometer answering.
  TEST_ASSERT_EQUAL_UINT8(0x1F, imuStatusByte(ImuSelection::Auto, ImuChip::Icm20948, true, true));
  // Auto with a GY-91 carrying an MPU-6500 (no magnetometer).
  TEST_ASSERT_EQUAL_UINT8(0x27, imuStatusByte(ImuSelection::Auto, ImuChip::Mpu9250, true));
  // Auto and nothing answered: selection kept, no chip, found clear.
  TEST_ASSERT_EQUAL_UINT8(0x03, imuStatusByte(ImuSelection::Auto, ImuChip::None, false));
}

void test_0x35_is_rejected_on_write(void) {
  GaiaConfig c;
  const uint8_t buf[] = {0x35, 1, 0x06};
  TEST_ASSERT_FALSE(tlvApply(c, buf, sizeof(buf)));
  // ...and it poisons the whole write, valid records included.
  const uint8_t mixed[] = {0x02, 1, 100, 0x35, 1, 0x06};
  TEST_ASSERT_FALSE(tlvApply(c, mixed, sizeof(mixed)));
  TEST_ASSERT_EQUAL_UINT8(50, c.imuNotifyHz);
}

void test_0x35_never_appears_in_serialized_config(void) {
  GaiaConfig c;
  c.imuChip = 2;
  uint8_t buf[384];
  const size_t n = tlvSerialize(c, buf, sizeof(buf));
  TEST_ASSERT_TRUE(n > 0);
  for (size_t i = 0; i < n;) {
    TEST_ASSERT_NOT_EQUAL(0x35, buf[i]);
    i += 2u + buf[i + 1];
  }
}

void test_serialized_config_leaves_room_for_status_record(void) {
  GaiaConfig c;  // the 3-byte 0x35 and 0x37 records are appended after tlvSerialize in a 384 B buffer
  uint8_t buf[384];
  const size_t n = tlvSerialize(c, buf, sizeof(buf));
  TEST_ASSERT_TRUE(n + 6 <= sizeof(buf));
}

// --- unlockState (0x37): read-only, per reading connection, outside the codec table ---

void test_status_records_come_first(void) {
  // First, so they always sit in the first chunk of a long read: NimBLE calls onRead only for
  // that chunk and serves the blob reads from one shared value, so with two centrals a record
  // in a later chunk could carry the OTHER connection's unlock state.
  uint8_t buf[16];
  TEST_ASSERT_EQUAL_UINT32(kStatusRecordsLen, writeStatusRecords(buf, sizeof(buf), 0x0D, 1));
  const uint8_t want[] = {0x35, 1, 0x0D, 0x37, 1, 1};
  TEST_ASSERT_EQUAL_UINT32(sizeof(want), kStatusRecordsLen);
  TEST_ASSERT_EQUAL_UINT8_ARRAY(want, buf, sizeof(want));
  TEST_ASSERT_EQUAL_UINT8(0x35, kTlvImuDetected);
  TEST_ASSERT_EQUAL_UINT8(0x37, kTlvUnlockState);
  TEST_ASSERT_TRUE(kStatusRecordsLen <= 20);  // inside the first chunk even at the minimum MTU (23 - 3)
}

void test_status_records_need_room_for_both(void) {
  uint8_t buf[8] = {0};
  TEST_ASSERT_EQUAL_UINT32(0, writeStatusRecords(buf, 5, 0x05, 2));
  TEST_ASSERT_EQUAL_UINT8(0, buf[0]);
}

void test_0x37_is_rejected_on_write(void) {
  GaiaConfig c;
  const uint8_t buf[] = {0x37, 1, 0x01};
  TEST_ASSERT_FALSE(tlvApply(c, buf, sizeof(buf)));
  const uint8_t mixed[] = {0x02, 1, 100, 0x37, 1, 0x01};
  TEST_ASSERT_FALSE(tlvApply(c, mixed, sizeof(mixed)));
  TEST_ASSERT_EQUAL_UINT8(50, c.imuNotifyHz);
}

void test_0x37_never_appears_in_serialized_config(void) {
  GaiaConfig c;
  uint8_t buf[384];
  const size_t n = tlvSerialize(c, buf, sizeof(buf));
  for (size_t i = 0; i < n;) {
    TEST_ASSERT_NOT_EQUAL(0x37, buf[i]);
    i += 2u + buf[i + 1];
  }
}

// --- firmwareVersion (0x44): read-only, same for every connection, after the registers --------

void test_version_record_layout(void) {
  uint8_t buf[16] = {0};
  TEST_ASSERT_EQUAL_UINT32(7, writeVersionRecord(buf, sizeof(buf), "1.0.3"));
  const uint8_t want[] = {0x44, 5, '1', '.', '0', '.', '3'};
  TEST_ASSERT_EQUAL_UINT8_ARRAY(want, buf, sizeof(want));
  TEST_ASSERT_EQUAL_UINT8(0x44, kTlvFirmwareVersion);
}

void test_version_id_is_not_a_config_register(void) {
  // The version is a read-only status record: its id must never name a register, or a
  // client would read a register's bytes as the version (0x38 is the high-pass slope).
  GaiaConfig c;
  const uint8_t asRegister[] = {kTlvFirmwareVersion, 1, 12};
  TEST_ASSERT_FALSE(tlvApply(c, asRegister, sizeof(asRegister)));
  uint8_t buf[384];
  const size_t n = tlvSerialize(c, buf, sizeof(buf));
  TEST_ASSERT_GREATER_THAN_UINT32(0, n);
  for (size_t i = 0; i < n;) {
    TEST_ASSERT_NOT_EQUAL(kTlvFirmwareVersion, buf[i]);
    i += 2u + buf[i + 1];
  }
}

void test_version_record_needs_room(void) {
  uint8_t buf[8];
  memset(buf, 0xAA, sizeof(buf));
  TEST_ASSERT_EQUAL_UINT32(0, writeVersionRecord(buf, 6, "1.0.3"));  // needs 7
  for (uint8_t b : buf) TEST_ASSERT_EQUAL_UINT8(0xAA, b);
  TEST_ASSERT_EQUAL_UINT32(7, writeVersionRecord(buf, 7, "1.0.3"));
}

void test_version_record_rejects_bad_strings(void) {
  uint8_t buf[64] = {0};
  TEST_ASSERT_EQUAL_UINT32(0, writeVersionRecord(buf, sizeof(buf), nullptr));
  TEST_ASSERT_EQUAL_UINT32(0, writeVersionRecord(buf, sizeof(buf), "1.0"));  // under 5 chars
  TEST_ASSERT_EQUAL_UINT32(0, writeVersionRecord(buf, sizeof(buf), "1.0.0-aaaaaaaaaaaaaaaaaaaaaaaaaa"));  // 32
  TEST_ASSERT_EQUAL_UINT32(33, writeVersionRecord(buf, sizeof(buf), "1.0.0-aaaaaaaaaaaaaaaaaaaaaaaaa"));  // 31
}

void test_0x44_is_rejected_on_write(void) {
  GaiaConfig c;
  const uint8_t buf[] = {0x44, 5, '1', '.', '0', '.', '3'};
  TEST_ASSERT_FALSE(tlvApply(c, buf, sizeof(buf)));
  // ...and it poisons the whole write, valid records included.
  const uint8_t mixed[] = {0x02, 1, 100, 0x44, 5, '1', '.', '0', '.', '3'};
  TEST_ASSERT_FALSE(tlvApply(c, mixed, sizeof(mixed)));
  TEST_ASSERT_EQUAL_UINT8(50, c.imuNotifyHz);
}

void test_config_read_fits_status_config_and_version(void) {
  // BleService::onConfigRead fills one 384-byte buffer: status records, every register (with the
  // longest BLE name), then the longest version record.
  GaiaConfig c;
  memset(c.bleName, 'x', sizeof(c.bleName) - 1);
  c.bleName[sizeof(c.bleName) - 1] = 0;
  uint8_t buf[384];
  const size_t n = tlvSerialize(c, buf, sizeof(buf));
  TEST_ASSERT_TRUE(n > 0);
  TEST_ASSERT_TRUE(kStatusRecordsLen + n + 2 + 31 <= sizeof(buf));
}

// ------------------------------------------------------------- navigation registers

static size_t putRec(uint8_t *b, uint8_t id, uint32_t v, size_t n) {
  b[0] = id;
  b[1] = static_cast<uint8_t>(n);
  for (size_t i = 0; i < n; i++) b[2 + i] = static_cast<uint8_t>(v >> (8 * i));
  return 2 + n;
}

static size_t putNavRef(uint8_t *b, int32_t lat, int32_t lon) {
  b[0] = 0x62;
  b[1] = 8;
  for (int i = 0; i < 4; i++) {
    b[2 + i] = static_cast<uint8_t>(static_cast<uint32_t>(lat) >> (8 * i));
    b[6 + i] = static_cast<uint8_t>(static_cast<uint32_t>(lon) >> (8 * i));
  }
  return 10;
}

// Finds the record for `id` in a serialized config; returns its value pointer or null.
static const uint8_t *findRec(const uint8_t *buf, size_t n, uint8_t id, size_t *len = nullptr) {
  for (size_t pos = 0; pos + 2 <= n; pos += 2 + buf[pos + 1]) {
    if (buf[pos] == id) {
      if (len) *len = buf[pos + 1];
      return buf + pos + 2;
    }
  }
  return nullptr;
}

void test_nav_defaults() {
  GaiaConfig c;
  TEST_ASSERT_EQUAL(1200, c.co2TriggerPpm);
  TEST_ASSERT_EQUAL(50, c.co2TriggerHystPpm);
  TEST_ASSERT_EQUAL(1, c.navMode);
  TEST_ASSERT_EQUAL(50, c.navNotifyHz);
  TEST_ASSERT_EQUAL_INT32(-22905556, c.navRefLatE6);
  TEST_ASSERT_EQUAL_INT32(-47060833, c.navRefLonE6);
  TEST_ASSERT_EQUAL(90, c.joyMaxSpeedDegS);
  TEST_ASSERT_EQUAL(60, c.joyFullAngleDeg);
  TEST_ASSERT_EQUAL(30, c.joyCurveX10);
  TEST_ASSERT_EQUAL(20, c.navStartDegS);
  TEST_ASSERT_EQUAL(5, c.navStopDegS);
  TEST_ASSERT_EQUAL(420, c.navStopMs);
  TEST_ASSERT_EQUAL(10, c.joyStartDegSX10);
  TEST_ASSERT_EQUAL(5, c.joyStopDegSX10);
}

void test_nav_registers_serialize_defaults() {
  GaiaConfig c;
  uint8_t buf[384];
  const size_t n = tlvSerialize(c, buf, sizeof buf);
  TEST_ASSERT_TRUE(n > 0);
  size_t len = 0;
  const uint8_t *v = findRec(buf, n, 0x62, &len);
  TEST_ASSERT_NOT_NULL(v);
  TEST_ASSERT_EQUAL(8, len);
  int32_t lat = (int32_t)((uint32_t)v[0] | (uint32_t)v[1] << 8 | (uint32_t)v[2] << 16 | (uint32_t)v[3] << 24);
  int32_t lon = (int32_t)((uint32_t)v[4] | (uint32_t)v[5] << 8 | (uint32_t)v[6] << 16 | (uint32_t)v[7] << 24);
  TEST_ASSERT_EQUAL_INT32(-22905556, lat);
  TEST_ASSERT_EQUAL_INT32(-47060833, lon);
  const uint8_t ids[] = {0x29, 0x2A, 0x60, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6A};
  for (uint8_t id : ids) TEST_ASSERT_NOT_NULL(findRec(buf, n, id));
}

void test_nav_registers_roundtrip_every_id() {
  GaiaConfig src;
  src.co2TriggerPpm = 4321;
  src.co2TriggerHystPpm = 77;
  src.navMode = 2;
  src.navNotifyHz = 120;
  src.navRefLatE6 = 51500000;
  src.navRefLonE6 = -123456789;
  src.joyMaxSpeedDegS = 333;
  src.joyFullAngleDeg = 45;
  src.joyCurveX10 = 25;
  src.navStartDegS = 77;
  src.navStopDegS = 9;
  src.navStopMs = 1234;
  src.joyStartDegSX10 = 99;
  src.joyStopDegSX10 = 33;
  uint8_t buf[384];
  const size_t n = tlvSerialize(src, buf, sizeof buf);
  TEST_ASSERT_TRUE(n > 0);
  GaiaConfig dst;
  TEST_ASSERT_TRUE(tlvApply(dst, buf, n));
  TEST_ASSERT_EQUAL(4321, dst.co2TriggerPpm);
  TEST_ASSERT_EQUAL(77, dst.co2TriggerHystPpm);
  TEST_ASSERT_EQUAL(2, dst.navMode);
  TEST_ASSERT_EQUAL(120, dst.navNotifyHz);
  TEST_ASSERT_EQUAL_INT32(51500000, dst.navRefLatE6);
  TEST_ASSERT_EQUAL_INT32(-123456789, dst.navRefLonE6);
  TEST_ASSERT_EQUAL(333, dst.joyMaxSpeedDegS);
  TEST_ASSERT_EQUAL(45, dst.joyFullAngleDeg);
  TEST_ASSERT_EQUAL(25, dst.joyCurveX10);
  TEST_ASSERT_EQUAL(77, dst.navStartDegS);
  TEST_ASSERT_EQUAL(9, dst.navStopDegS);
  TEST_ASSERT_EQUAL(1234, dst.navStopMs);
  TEST_ASSERT_EQUAL(99, dst.joyStartDegSX10);
  TEST_ASSERT_EQUAL(33, dst.joyStopDegSX10);
  // The lenient (NVS) path restores the same values.
  GaiaConfig dst2;
  tlvApplyLenient(dst2, buf, n);
  TEST_ASSERT_EQUAL_INT32(51500000, dst2.navRefLatE6);
  TEST_ASSERT_EQUAL_INT32(-123456789, dst2.navRefLonE6);
  TEST_ASSERT_EQUAL(1234, dst2.navStopMs);
  TEST_ASSERT_EQUAL(4321, dst2.co2TriggerPpm);
}

void test_nav_ref_wire_bytes() {
  uint8_t buf[16];
  const size_t n = putNavRef(buf, 90000000, -180000000);
  GaiaConfig c;
  TEST_ASSERT_TRUE(tlvApply(c, buf, n));
  TEST_ASSERT_EQUAL_INT32(90000000, c.navRefLatE6);
  TEST_ASSERT_EQUAL_INT32(-180000000, c.navRefLonE6);
  uint8_t out[384];
  const size_t m = tlvSerialize(c, out, sizeof out);
  const uint8_t *v = findRec(out, m, 0x62);
  TEST_ASSERT_NOT_NULL(v);
  // 90000000 = 0x055D4A80 ; -180000000 = 0xF5456B00 (little-endian)
  const uint8_t expected[8] = {0x80, 0x4A, 0x5D, 0x05, 0x00, 0x6B, 0x45, 0xF5};
  TEST_ASSERT_EQUAL_HEX8_ARRAY(expected, v, 8);
}

void test_nav_registers_reject_out_of_range() {
  uint8_t b[16];
  size_t n;
  n = putNavRef(b, 90000001, 0);
  assertRejected(b, n);
  n = putNavRef(b, -90000001, 0);
  assertRejected(b, n);
  n = putNavRef(b, 0, -180000001);
  assertRejected(b, n);
  n = putNavRef(b, 0, 180000001);
  assertRejected(b, n);
  n = putRec(b, 0x60, 3, 1);
  assertRejected(b, n);
  n = putRec(b, 0x65, 9, 1);
  assertRejected(b, n);
  n = putRec(b, 0x65, 41, 1);
  assertRejected(b, n);
  n = putRec(b, 0x61, 9, 1);
  assertRejected(b, n);
  n = putRec(b, 0x61, 201, 1);
  assertRejected(b, n);
  n = putRec(b, 0x29, 399, 2);
  assertRejected(b, n);
  n = putRec(b, 0x29, 10001, 2);
  assertRejected(b, n);
  n = putRec(b, 0x2A, 2001, 2);
  assertRejected(b, n);
  n = putRec(b, 0x63, 0, 2);
  assertRejected(b, n);
  n = putRec(b, 0x63, 721, 2);
  assertRejected(b, n);
  n = putRec(b, 0x64, 4, 1);
  assertRejected(b, n);
  n = putRec(b, 0x64, 91, 1);
  assertRejected(b, n);
  n = putRec(b, 0x66, 0, 1);
  assertRejected(b, n);
  n = putRec(b, 0x66, 201, 1);
  assertRejected(b, n);
  n = putRec(b, 0x67, 0, 1);
  assertRejected(b, n);
  n = putRec(b, 0x67, 101, 1);
  assertRejected(b, n);
  n = putRec(b, 0x68, 49, 2);
  assertRejected(b, n);
  n = putRec(b, 0x68, 5001, 2);
  assertRejected(b, n);
  n = putRec(b, 0x69, 0, 2);
  assertRejected(b, n);
  n = putRec(b, 0x69, 2001, 2);
  assertRejected(b, n);
  n = putRec(b, 0x6A, 0, 2);
  assertRejected(b, n);
  n = putRec(b, 0x6A, 2001, 2);
  assertRejected(b, n);
}

void test_nav_registers_accept_boundaries() {
  uint8_t b[160];
  size_t n = 0;
  n += putRec(b + n, 0x29, 400, 2);
  n += putRec(b + n, 0x2A, 0, 2);
  n += putRec(b + n, 0x60, 0, 1);
  n += putRec(b + n, 0x61, 10, 1);
  n += putNavRef(b + n, -90000000, 180000000);
  n += putRec(b + n, 0x63, 720, 2);
  n += putRec(b + n, 0x64, 5, 1);
  n += putRec(b + n, 0x65, 40, 1);
  n += putRec(b + n, 0x66, 200, 1);
  n += putRec(b + n, 0x67, 1, 1);
  n += putRec(b + n, 0x68, 50, 2);
  n += putRec(b + n, 0x69, 2000, 2);
  n += putRec(b + n, 0x6A, 1, 2);
  GaiaConfig c;
  TEST_ASSERT_TRUE(tlvApply(c, b, n));
  TEST_ASSERT_EQUAL(400, c.co2TriggerPpm);
  TEST_ASSERT_EQUAL(200, c.navStartDegS);
  TEST_ASSERT_EQUAL_INT32(180000000, c.navRefLonE6);
  n = 0;
  n += putRec(b + n, 0x29, 10000, 2);
  n += putRec(b + n, 0x2A, 2000, 2);
  n += putRec(b + n, 0x60, 2, 1);
  n += putRec(b + n, 0x61, 200, 1);
  n += putNavRef(b + n, 90000000, -180000000);
  n += putRec(b + n, 0x63, 1, 2);
  n += putRec(b + n, 0x64, 90, 1);
  n += putRec(b + n, 0x65, 10, 1);
  n += putRec(b + n, 0x66, 100, 1);  // keeps stop(1) < start
  n += putRec(b + n, 0x67, 99, 1);
  n += putRec(b + n, 0x68, 5000, 2);
  n += putRec(b + n, 0x69, 1000, 2);
  n += putRec(b + n, 0x6A, 999, 2);
  TEST_ASSERT_TRUE(tlvApply(c, b, n));
  TEST_ASSERT_EQUAL(10000, c.co2TriggerPpm);
  TEST_ASSERT_EQUAL_INT32(-180000000, c.navRefLonE6);
  TEST_ASSERT_EQUAL(5000, c.navStopMs);
}

void test_nav_registers_reject_wrong_length() {
  uint8_t b[16];
  // NavRef must be exactly 8 bytes.
  b[0] = 0x62;
  b[1] = 4;
  std::memset(b + 2, 0, 14);
  assertRejected(b, 6);
  b[1] = 9;
  assertRejected(b, 11);
  // u16 registers with 1 or 4 bytes; u8 registers with 2 bytes.
  size_t n = putRec(b, 0x29, 1200, 1);
  assertRejected(b, n);
  n = putRec(b, 0x68, 420, 4);
  assertRejected(b, n);
  n = putRec(b, 0x60, 1, 2);
  assertRejected(b, n);
  n = putRec(b, 0x6A, 5, 1);
  assertRejected(b, n);
}

void test_nav_cross_rule_start_stop() {
  uint8_t b[16];
  size_t n = putRec(b, 0x67, 20, 1);  // stop == default start (20)
  assertRejected(b, n);
  n = putRec(b, 0x66, 5, 1);  // start == default stop (5)
  assertRejected(b, n);
  n = putRec(b, 0x66, 4, 1);  // start below default stop
  assertRejected(b, n);
  n = putRec(b, 0x69, 5, 2);  // joyStart == default joyStop
  assertRejected(b, n);
  n = putRec(b, 0x6A, 10, 2);  // joyStop == default joyStart
  assertRejected(b, n);
  // Whole write rejected, including the otherwise valid first record.
  uint8_t w[32];
  n = 0;
  n += putRec(w + n, 0x68, 999, 2);
  n += putRec(w + n, 0x66, 3, 1);
  assertRejected(w, n);
}

void test_nav_cross_rule_pair_changed_together() {
  GaiaConfig c;  // default start 20 / stop 5
  uint8_t b[32];
  size_t n = 0;
  // Raising stop above the old start is fine when start rises in the same write.
  n += putRec(b + n, 0x67, 30, 1);
  n += putRec(b + n, 0x66, 40, 1);
  n += putRec(b + n, 0x6A, 15, 2);
  n += putRec(b + n, 0x69, 25, 2);
  TEST_ASSERT_TRUE(tlvApply(c, b, n));
  TEST_ASSERT_EQUAL(30, c.navStopDegS);
  TEST_ASSERT_EQUAL(40, c.navStartDegS);
  TEST_ASSERT_EQUAL(15, c.joyStopDegSX10);
  TEST_ASSERT_EQUAL(25, c.joyStartDegSX10);
  // Lowering start below the old stop is fine when stop drops in the same write.
  GaiaConfig d;
  d.navStopDegS = 10;
  d.navStartDegS = 20;
  n = 0;
  n += putRec(b + n, 0x66, 4, 1);
  n += putRec(b + n, 0x67, 2, 1);
  TEST_ASSERT_TRUE(tlvApply(d, b, n));
  TEST_ASSERT_EQUAL(4, d.navStartDegS);
  TEST_ASSERT_EQUAL(2, d.navStopDegS);
  // Order of records does not matter: the rule is on the resulting state.
  GaiaConfig e;
  n = 0;
  n += putRec(b + n, 0x66, 60, 1);
  n += putRec(b + n, 0x67, 50, 1);
  TEST_ASSERT_TRUE(tlvApply(e, b, n));
  // Duplicates: only the last value of each id counts.
  GaiaConfig f;
  n = 0;
  n += putRec(b + n, 0x67, 50, 1);  // transiently stop > start
  n += putRec(b + n, 0x66, 60, 1);
  n += putRec(b + n, 0x67, 5, 1);
  TEST_ASSERT_TRUE(tlvApply(f, b, n));
  TEST_ASSERT_EQUAL(5, f.navStopDegS);
  TEST_ASSERT_EQUAL(60, f.navStartDegS);
}

void test_nav_lenient_restores_invariants() {
  uint8_t b[32];
  size_t n = 0;
  n += putRec(b + n, 0x66, 5, 1);  // start 5
  n += putRec(b + n, 0x67, 50, 1);  // stop 50 -> violates
  n += putRec(b + n, 0x69, 7, 2);
  n += putRec(b + n, 0x6A, 7, 2);  // equal -> violates
  n += putRec(b + n, 0x68, 777, 2);  // unrelated, must survive
  GaiaConfig c;
  const size_t applied = tlvApplyLenient(c, b, n);
  TEST_ASSERT_EQUAL(5, applied);
  const GaiaConfig d;
  TEST_ASSERT_EQUAL(d.navStartDegS, c.navStartDegS);
  TEST_ASSERT_EQUAL(d.navStopDegS, c.navStopDegS);
  TEST_ASSERT_EQUAL(d.joyStartDegSX10, c.joyStartDegSX10);
  TEST_ASSERT_EQUAL(d.joyStopDegSX10, c.joyStopDegSX10);
  TEST_ASSERT_EQUAL(777, c.navStopMs);
  // A valid loaded pair is kept.
  n = 0;
  n += putRec(b + n, 0x66, 90, 1);
  n += putRec(b + n, 0x67, 30, 1);
  GaiaConfig g;
  tlvApplyLenient(g, b, n);
  TEST_ASSERT_EQUAL(90, g.navStartDegS);
  TEST_ASSERT_EQUAL(30, g.navStopDegS);
  // An old blob without any nav record loads with the defaults.
  GaiaConfig h;
  tlvApplyLenient(h, nullptr, 0);
  TEST_ASSERT_EQUAL(20, h.navStartDegS);
}

void test_nav_lenient_skips_bad_navref() {
  uint8_t b[16];
  size_t n = putNavRef(b, 95000000, 0);  // out of range: skipped, defaults kept
  GaiaConfig c;
  TEST_ASSERT_EQUAL(0, tlvApplyLenient(c, b, n));
  TEST_ASSERT_EQUAL_INT32(-22905556, c.navRefLatE6);
  n = putNavRef(b, 10000000, 20000000);
  TEST_ASSERT_EQUAL(1, tlvApplyLenient(c, b, n));
  TEST_ASSERT_EQUAL_INT32(10000000, c.navRefLatE6);
  TEST_ASSERT_EQUAL_INT32(20000000, c.navRefLonE6);
}

// ------------------------------------------------------------- breath detector registers

void test_breath_regs_accept_range() {
  const struct { uint8_t id; size_t n; uint32_t v; } ok[] = {
      {0x2B, 2, 0}, {0x2B, 2, 9000}, {0x2C, 1, 0}, {0x2C, 1, 1},
      {0x2D, 1, 0}, {0x2D, 1, 1},    {0x2E, 1, 0}, {0x2E, 1, 20}};
  for (const auto &t : ok) {
    uint8_t b[8];
    size_t n = putRec(b, t.id, t.v, t.n);
    GaiaConfig c;
    TEST_ASSERT_TRUE(tlvApply(c, b, n));
  }
  uint8_t b[16];
  size_t n = putRec(b, 0x2B, 9000, 2);
  n += putRec(b + n, 0x2C, 1, 1);
  n += putRec(b + n, 0x2D, 1, 1);
  n += putRec(b + n, 0x2E, 20, 1);
  GaiaConfig c;
  TEST_ASSERT_TRUE(tlvApply(c, b, n));
  TEST_ASSERT_EQUAL(9000, c.breathThresholdNegDbX100);
  TEST_ASSERT_EQUAL(1, c.breathMetric);
  TEST_ASSERT_EQUAL(1, c.breathDetector);
  TEST_ASSERT_EQUAL(20, c.breathRearmDb);
}

void test_breath_regs_reject_out_of_range() {
  uint8_t b[8];
  size_t n = putRec(b, 0x2B, 9001, 2);
  assertRejected(b, n);
  n = putRec(b, 0x2C, 2, 1);
  assertRejected(b, n);
  n = putRec(b, 0x2D, 2, 1);
  assertRejected(b, n);
  n = putRec(b, 0x2E, 21, 1);
  assertRejected(b, n);
}

void test_lenient_load_skips_retired_0x15() {
  uint8_t b[32];
  size_t n = putRec(b, 0x02, 33, 1);
  n += putRec(b + n, 0x15, 100000, 4);
  n += putRec(b + n, 0x2B, 4200, 2);
  GaiaConfig c;
  TEST_ASSERT_EQUAL(2, tlvApplyLenient(c, b, n));
  TEST_ASSERT_EQUAL(33, c.imuNotifyHz);
  TEST_ASSERT_EQUAL(4200, c.breathThresholdNegDbX100);
}

void test_breath_regs_serialized_and_0x15_absent() {
  GaiaConfig c;
  uint8_t buf[384];
  size_t n = tlvSerialize(c, buf, sizeof buf);
  size_t len = 0;
  const uint8_t *p = findRec(buf, n, 0x2B, &len);
  TEST_ASSERT_NOT_NULL(p);
  TEST_ASSERT_EQUAL(2, len);
  TEST_ASSERT_EQUAL(3550, p[0] | (p[1] << 8));
  TEST_ASSERT_NOT_NULL(findRec(buf, n, 0x2C));
  TEST_ASSERT_NOT_NULL(findRec(buf, n, 0x2D));
  p = findRec(buf, n, 0x2E);
  TEST_ASSERT_NOT_NULL(p);
  TEST_ASSERT_EQUAL(6, p[0]);
  TEST_ASSERT_NULL(findRec(buf, n, 0x15));
}

void test_audio_window_register() {
  GaiaConfig c;
  uint8_t b[8];
  size_t n = putRec(b, 0x2F, 120, 2);
  TEST_ASSERT_TRUE(tlvApply(c, b, n));
  TEST_ASSERT_EQUAL(120, c.audioWindowMs);
  n = putRec(b, 0x2F, 4, 2);  // below one 5 ms block
  assertRejected(b, n);
  n = putRec(b, 0x2F, 201, 2);
  assertRejected(b, n);
  uint8_t buf[384];
  GaiaConfig d;
  n = tlvSerialize(d, buf, sizeof buf);
  size_t len = 0;
  const uint8_t *p = findRec(buf, n, 0x2F, &len);
  TEST_ASSERT_NOT_NULL(p);
  TEST_ASSERT_EQUAL(2, len);
  TEST_ASSERT_EQUAL(50, p[0] | (p[1] << 8));
  TEST_ASSERT_NULL(findRec(buf, n, 0x24));
}

// A config saved by older firmware still carries 0x24: the load skips it and keeps the rest.
void test_lenient_load_skips_retired_0x24() {
  uint8_t b[32];
  size_t n = putRec(b, 0x23, 2500, 2);
  n += putRec(b + n, 0x24, 1000, 2);
  n += putRec(b + n, 0x25, 17000, 2);
  GaiaConfig c;
  TEST_ASSERT_EQUAL(2, tlvApplyLenient(c, b, n));
  TEST_ASSERT_EQUAL(2500, c.virtualPeakPpm);
  TEST_ASSERT_EQUAL(17000, c.virtualHoldMs);
}

void test_default_serialized_length_fits_buffer() {
  GaiaConfig c;
  uint8_t buf[384];
  const size_t n = tlvSerialize(c, buf, sizeof buf);
  TEST_ASSERT_TRUE(n > 0);
  TEST_ASSERT_TRUE(n <= 384);
  TEST_ASSERT_TRUE(n + 3 <= 384);  // status record 0x35 is appended after it
  printf("default serialized config: %u bytes\n", (unsigned)n);
}

// --- Breath discriminators (v10): 0x3A..0x3F, 0x42 and 0x43 -----------------------

void test_breath_discriminator_registers_roundtrip() {
  GaiaConfig src;
  src.breathCoherenceMaxX100 = 75;
  src.micSpacingMmX10 = 320;
  src.breathMinDurationMs = 250;
  src.breathStillOnly = 0;
  src.stillMaxDps = 90;
  src.stillMaxAccelMg = 500;
  src.stillHoldMs = 1000;
  src.stillWindowMs = 250;
  uint8_t buf[384];
  const size_t n = tlvSerialize(src, buf, sizeof buf);
  const uint8_t ids[] = {0x3A, 0x3B, 0x3C, 0x3D, 0x3E, 0x3F, 0x42, 0x43};
  for (uint8_t id : ids) TEST_ASSERT_NOT_NULL(findRec(buf, n, id));
  GaiaConfig dst;
  TEST_ASSERT_TRUE(tlvApply(dst, buf, n));
  TEST_ASSERT_EQUAL(75, dst.breathCoherenceMaxX100);
  TEST_ASSERT_EQUAL(320, dst.micSpacingMmX10);
  TEST_ASSERT_EQUAL(250, dst.breathMinDurationMs);
  TEST_ASSERT_EQUAL(0, dst.breathStillOnly);
  TEST_ASSERT_EQUAL(90, dst.stillMaxDps);
  TEST_ASSERT_EQUAL(500, dst.stillMaxAccelMg);
  TEST_ASSERT_EQUAL(1000, dst.stillHoldMs);
  TEST_ASSERT_EQUAL(250, dst.stillWindowMs);
}

void test_breath_discriminator_registers_boundaries() {
  GaiaConfig c;
  const uint8_t lo[] = {0x3A, 1, 0, 0x3B, 2, 1, 0, 0x3C, 2, 0, 0, 0x3D, 1, 0,
                        0x3E, 2, 1, 0, 0x3F, 2, 10, 0, 0x42, 2, 0, 0, 0x43, 2, 10, 0};
  TEST_ASSERT_TRUE(tlvApply(c, lo, sizeof lo));
  TEST_ASSERT_EQUAL(0, c.breathCoherenceMaxX100);
  TEST_ASSERT_EQUAL(0, c.breathMinDurationMs);
  TEST_ASSERT_EQUAL(0, c.breathStillOnly);
  TEST_ASSERT_EQUAL(0, c.stillHoldMs);
  TEST_ASSERT_EQUAL(10, c.stillWindowMs);
  // 0x3A 100 (off), 0x3B 2000 (200 mm), 0x3C 2000, 0x3D 1, 0x3E 2000, 0x3F 4000, 0x42 5000,
  // 0x43 1000
  const uint8_t hi[] = {0x3A, 1, 100, 0x3B, 2, 0xD0, 0x07, 0x3C, 2, 0xD0, 0x07, 0x3D, 1, 1,
                        0x3E, 2, 0xD0, 0x07, 0x3F, 2, 0xA0, 0x0F, 0x42, 2, 0x88, 0x13,
                        0x43, 2, 0xE8, 0x03};
  TEST_ASSERT_TRUE(tlvApply(c, hi, sizeof hi));
  TEST_ASSERT_EQUAL(100, c.breathCoherenceMaxX100);
  TEST_ASSERT_EQUAL(2000, c.micSpacingMmX10);
  TEST_ASSERT_EQUAL(1, c.breathStillOnly);
  TEST_ASSERT_EQUAL(4000, c.stillMaxAccelMg);
  TEST_ASSERT_EQUAL(5000, c.stillHoldMs);
  TEST_ASSERT_EQUAL(1000, c.stillWindowMs);
}

void test_breath_discriminator_registers_reject_out_of_range() {
  const uint8_t bad[][4] = {
      {0x3A, 1, 101, 0},     {0x3B, 2, 0, 0},       {0x3B, 2, 0xD1, 0x07},  // 2001
      {0x3C, 2, 0xD1, 0x07}, {0x3D, 1, 2, 0},       {0x3E, 2, 0, 0},
      {0x3F, 2, 9, 0},       {0x3F, 2, 0xA1, 0x0F}, {0x42, 2, 0x89, 0x13},  // 4001, 5001
      {0x43, 2, 9, 0},       {0x43, 2, 0xE9, 0x03},                         // 9, 1001
  };
  for (const auto &b : bad) assertRejected(b, b[1] == 1 ? 3 : 4);
  const uint8_t wrongLen[] = {0x3B, 1, 5};  // u16 register sent as u8
  assertRejected(wrongLen, sizeof wrongLen);
}

int main(int, char **) {
  UNITY_BEGIN();
  RUN_TEST(test_status_byte_encodes_boot_selection_and_found);
  RUN_TEST(test_status_byte_reports_what_auto_detection_found);
  RUN_TEST(test_0x35_is_rejected_on_write);
  RUN_TEST(test_0x35_never_appears_in_serialized_config);
  RUN_TEST(test_serialized_config_leaves_room_for_status_record);
  RUN_TEST(test_status_records_come_first);
  RUN_TEST(test_status_records_need_room_for_both);
  RUN_TEST(test_0x37_is_rejected_on_write);
  RUN_TEST(test_0x37_never_appears_in_serialized_config);
  RUN_TEST(test_version_record_layout);
  RUN_TEST(test_version_id_is_not_a_config_register);
  RUN_TEST(test_version_record_needs_room);
  RUN_TEST(test_version_record_rejects_bad_strings);
  RUN_TEST(test_0x44_is_rejected_on_write);
  RUN_TEST(test_config_read_fits_status_config_and_version);
  RUN_TEST(test_default_config_detects_the_imu);
  RUN_TEST(test_imu_selection_from_stored_byte);
  RUN_TEST(test_probe_plan_auto_tries_the_mpu_family_first);
  RUN_TEST(test_probe_plan_manual_choice_tries_only_that_chip);
  RUN_TEST(test_any_imu_choice_saved_before_v11_becomes_auto);
  RUN_TEST(test_stored_config_migration_includes_the_imu);
  RUN_TEST(test_imu_choice_saved_from_v11_on_is_kept);
  RUN_TEST(test_auto_saves_the_chip_it_found);
  RUN_TEST(test_imu_chip_out_of_range_rejects_whole_write);
  RUN_TEST(test_mag_axis_remap_out_of_range_rejects_whole_write);
  RUN_TEST(test_imu_registers_accept_boundaries);
  RUN_TEST(test_pre_v7_blob_loads_as_auto);
  RUN_TEST(test_roundtrip_preserves_both_new_registers);
  RUN_TEST(test_defaults_match_legacy);
  RUN_TEST(test_roundtrip);
  RUN_TEST(test_reject_unknown_id);
  RUN_TEST(test_reject_bad_length);
  RUN_TEST(test_reject_truncated);
  RUN_TEST(test_reject_out_of_range);
  RUN_TEST(test_accept_boundaries_and_pin_write);
  RUN_TEST(test_accept_valid_output_gpio);
  RUN_TEST(test_reserved_ids_rejected);
  RUN_TEST(test_filter_registers_and_band_rule);
  RUN_TEST(test_reject_duplicate_led_pins);
  RUN_TEST(test_shorter_name_clears_old_tail);
  RUN_TEST(test_serialize_cap_too_small);
  RUN_TEST(test_pin_not_serialized);
  RUN_TEST(test_lenient_roundtrip_from_serialize);
  RUN_TEST(test_lenient_skips_unknown_and_invalid);
  RUN_TEST(test_lenient_stops_at_truncation);
  RUN_TEST(test_lenient_restores_cross_field_invariants);
  RUN_TEST(test_imu_fusion_defaults);
  RUN_TEST(test_raw_audio_stream_defaults_off_and_roundtrips);
  RUN_TEST(test_band_slopes_accept_only_standard_values);
  RUN_TEST(test_lenient_load_skips_invalid_slope);
  RUN_TEST(test_band_q_migration_from_pre_v9);
  RUN_TEST(test_imu_fusion_registers_roundtrip);
  RUN_TEST(test_imu_fusion_registers_reject_out_of_range);
  RUN_TEST(test_mag_calibration_roundtrip);
  RUN_TEST(test_mag_calibration_rejects_bad_length_and_singular_matrix);
  RUN_TEST(test_nav_defaults);
  RUN_TEST(test_nav_registers_serialize_defaults);
  RUN_TEST(test_nav_registers_roundtrip_every_id);
  RUN_TEST(test_nav_ref_wire_bytes);
  RUN_TEST(test_nav_registers_reject_out_of_range);
  RUN_TEST(test_nav_registers_accept_boundaries);
  RUN_TEST(test_nav_registers_reject_wrong_length);
  RUN_TEST(test_nav_cross_rule_start_stop);
  RUN_TEST(test_nav_cross_rule_pair_changed_together);
  RUN_TEST(test_nav_lenient_restores_invariants);
  RUN_TEST(test_nav_lenient_skips_bad_navref);
  RUN_TEST(test_breath_regs_accept_range);
  RUN_TEST(test_breath_regs_reject_out_of_range);
  RUN_TEST(test_lenient_load_skips_retired_0x15);
  RUN_TEST(test_lenient_load_skips_retired_0x24);
  RUN_TEST(test_audio_window_register);
  RUN_TEST(test_breath_regs_serialized_and_0x15_absent);
  RUN_TEST(test_default_serialized_length_fits_buffer);
  RUN_TEST(test_breath_discriminator_registers_roundtrip);
  RUN_TEST(test_breath_discriminator_registers_boundaries);
  RUN_TEST(test_breath_discriminator_registers_reject_out_of_range);
  return UNITY_END();
}
