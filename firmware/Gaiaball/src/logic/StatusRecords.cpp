#include "StatusRecords.h"

#include <cstring>

namespace gaia {

size_t writeStatusRecords(uint8_t *buf, size_t cap, uint8_t imuStatus, uint8_t unlockState) {
  if (cap < kStatusRecordsLen) return 0;
  const uint8_t records[kStatusRecordsLen] = {kTlvImuDetected, 1, imuStatus,
                                              kTlvUnlockState, 1, unlockState};
  for (size_t i = 0; i < kStatusRecordsLen; i++) buf[i] = records[i];
  return kStatusRecordsLen;
}

size_t writeVersionRecord(uint8_t *buf, size_t cap, const char *version) {
  if (version == nullptr) return 0;
  const size_t len = strnlen(version, kVersionMaxLen + 1);
  if (len < kVersionMinLen || len > kVersionMaxLen || cap < 2 + len) return 0;
  buf[0] = kTlvFirmwareVersion;
  buf[1] = static_cast<uint8_t>(len);
  memcpy(buf + 2, version, len);
  return 2 + len;
}

}  // namespace gaia
