#pragma once
#include <stdint.h>

#include "ImuFrontEnd.h"
#include "ImuSelection.h"

// Read-only status register imuDetected (TLV 0x35). It is NOT in the TlvCodec table: it is
// put in the config-read buffer by BleService::onConfigRead (StatusRecords.h), so a client write of it
// is an unknown id (the whole write fails) and it is never persisted, hence never stale.
namespace gaia {

// bits 0..1: the ImuSelection in force at BOOT (3 = auto); bit 2: the sensor was found
// and set up; bit 3: the magnetometer answered; bits 4..5: the ImuChip actually driven
// (what auto-detection found; 0 when no driver came up).
constexpr uint8_t kImuFound = 1u << 2;

// bit 3: the magnetometer answered (WHO_AM_I pair). Without it Quat9 runs as 6-axis.
constexpr uint8_t kImuMagFound = 1u << 3;

constexpr uint8_t kImuInUseShift = 4;

// C++11 constexpr: a single return statement.
constexpr uint8_t imuStatusByte(ImuSelection bootSelection, ImuChip inUse, bool found,
                                bool magFound = false) {
  return static_cast<uint8_t>((static_cast<uint8_t>(bootSelection) & 0x03u) |
                              (found ? kImuFound : 0u) | (magFound ? kImuMagFound : 0u) |
                              ((static_cast<uint8_t>(inUse) & 0x03u) << kImuInUseShift));
}

}  // namespace gaia
