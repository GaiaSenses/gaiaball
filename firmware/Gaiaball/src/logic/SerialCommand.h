#pragma once
#include <cstddef>
#include <cstdint>

namespace gaia {

// The USB serial version query (contracts/firmware-version-channels.md). The Config-App sends
// "GB?VER\n" (or "\r\n") over the CP2102 at 115200 8N1 and the firmware answers with one line,
// "GB VER <version> PROTO <n>", whatever the log setting. Pure logic: no Arduino includes, so
// the native tests link it.
enum class SerialCommand : uint8_t { None, Version };

class SerialCommandParser {
 public:
  static constexpr size_t kMaxLine = 32;  // longer lines are dropped whole

  // Feeds one received byte. Returns the command when a complete, recognized line ends here;
  // None otherwise (including for unknown lines, which are ignored silently).
  SerialCommand feed(uint8_t byte);

 private:
  char line_[kMaxLine];
  size_t len_ = 0;
  bool overflow_ = false;
};

// Writes "\r\nGB VER <version> PROTO <protocol>\r\n" (NUL-terminated) and returns its length
// without the NUL, or 0 if version is null or out does not fit it. The leading CRLF puts the
// reply at the start of a line even if a log line was being printed.
size_t formatVersionReply(char *out, size_t cap, const char *version, uint8_t protocol);

}  // namespace gaia
