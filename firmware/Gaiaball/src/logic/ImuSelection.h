#pragma once
#include <stdint.h>

#include "ImuFrontEnd.h"

namespace gaia {

// What the operator stored in TLV 0x34 (imuChip). Auto, the factory default, probes the
// bus at boot, drives whichever of the two supported chips answers and saves it as the
// choice (detectedImuToSave); the manual choices stay for a ball where detection must be
// overridden, and Off for one with no IMU.
enum class ImuSelection : uint8_t { Off = 0, Icm20948 = 1, Mpu9250 = 2, Auto = 3 };

// Stored byte -> selection. Out of range (a corrupt blob: the codec refuses it on write)
// means Off: an IMU that is visibly off beats probing a bus nobody configured.
inline ImuSelection imuSelectionFromConfig(uint8_t stored) {
  return stored <= static_cast<uint8_t>(ImuSelection::Auto) ? static_cast<ImuSelection>(stored)
                                                            : ImuSelection::Off;
}

// The drivers ImuService::begin() tries, in this order, on every boot attempt.
struct ImuProbePlan {
  uint8_t count;
  ImuChip chips[2];
};

// Auto tries the MPU family first because its probe only READS WHO_AM_I (0x75: 0x70,
// 0x71 or 0x73), and an ICM-20948 answers 0x48 there, so the MPU driver lets it go
// without a single write. The ICM probe comes second because it WRITES REG_BANK_SEL
// (0x7F) before reading WHO_AM_I (0x00 = 0xEA), and 0x7F does not exist on the MPU.
inline ImuProbePlan imuProbePlan(ImuSelection sel) {
  switch (sel) {
    case ImuSelection::Icm20948: return {1, {ImuChip::Icm20948, ImuChip::None}};
    case ImuSelection::Mpu9250: return {1, {ImuChip::Mpu9250, ImuChip::None}};
    case ImuSelection::Auto: return {2, {ImuChip::Mpu9250, ImuChip::Icm20948}};
    default: return {0, {ImuChip::None, ImuChip::None}};
  }
}

// Auto resolves once: after a boot in auto that found a chip, that chip becomes the stored
// choice (TLV 0x34 = 1 or 2), so the next boots drive it directly and the app shows it.
// True with `chip` set when there is something to save; false (and `chip` untouched) for
// a manual choice, off, or auto that found nothing (auto stays and probes again).
inline bool detectedImuToSave(ImuSelection bootSelection, ImuChip active, uint8_t &chip) {
  if (bootSelection != ImuSelection::Auto || active == ImuChip::None) return false;
  chip = static_cast<uint8_t>(active);
  return true;
}

// First NVS schema (ConfigStore "ver") written by firmware that knows auto-detection.
// 9 and 10 are the band-pass and breath-discriminator schemas, which came first.
constexpr uint8_t kImuAutoSchema = 11;

// A ball that receives this firmware re-detects its IMU on the first boot, whatever it
// had saved before (0 "not configured", or a chip picked by hand): every value stored
// under an older schema loads as Auto, and detectedImuToSave() then stores the chip
// found. Values saved from schema 11 on (off, a chip, auto) are kept.
inline uint8_t migrateImuChip(uint8_t stored, uint8_t storedSchema) {
  return storedSchema < kImuAutoSchema ? static_cast<uint8_t>(ImuSelection::Auto) : stored;
}

}  // namespace gaia
