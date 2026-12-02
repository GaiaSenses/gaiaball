#include "SerialCommand.h"

#include <cstdio>
#include <cstring>

namespace gaia {

namespace {
constexpr char kVersionQuery[] = "GB?VER";
}

SerialCommand SerialCommandParser::feed(uint8_t byte) {
  if (byte != '\n') {
    if (len_ < kMaxLine)
      line_[len_++] = static_cast<char>(byte);
    else
      overflow_ = true;
    return SerialCommand::None;
  }
  size_t n = len_;
  if (n > 0 && line_[n - 1] == '\r') n--;  // accept "\r\n"
  const bool match = !overflow_ && n == sizeof(kVersionQuery) - 1 && memcmp(line_, kVersionQuery, n) == 0;
  len_ = 0;
  overflow_ = false;
  return match ? SerialCommand::Version : SerialCommand::None;
}

size_t formatVersionReply(char *out, size_t cap, const char *version, uint8_t protocol) {
  if (version == nullptr || out == nullptr) return 0;
  const int need = snprintf(nullptr, 0, "\r\nGB VER %s PROTO %u\r\n", version, static_cast<unsigned>(protocol));
  if (need <= 0 || static_cast<size_t>(need) + 1 > cap) return 0;
  snprintf(out, cap, "\r\nGB VER %s PROTO %u\r\n", version, static_cast<unsigned>(protocol));
  return static_cast<size_t>(need);
}

}  // namespace gaia
