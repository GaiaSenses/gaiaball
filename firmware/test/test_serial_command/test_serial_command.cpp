// The USB serial version query (contracts/firmware-version-channels.md): "GB?VER" in, one
// "GB VER <version> PROTO <n>" line out.
#include <unity.h>
#include <cstring>
#include "../../Gaiaball/src/logic/SerialCommand.h"

using namespace gaia;

static SerialCommand feedAll(SerialCommandParser &p, const char *s) {
  SerialCommand last = SerialCommand::None;
  for (const char *c = s; *c; c++) {
    const SerialCommand r = p.feed(static_cast<uint8_t>(*c));
    if (r != SerialCommand::None) last = r;
  }
  return last;
}

void setUp(void) {}
void tearDown(void) {}

void test_version_query_with_lf(void) {
  SerialCommandParser p;
  TEST_ASSERT_EQUAL(SerialCommand::Version, feedAll(p, "GB?VER\n"));
}

void test_version_query_with_crlf(void) {
  SerialCommandParser p;
  TEST_ASSERT_EQUAL(SerialCommand::Version, feedAll(p, "GB?VER\r\n"));
}

void test_only_the_line_end_yields_the_command(void) {
  SerialCommandParser p;
  const char *s = "GB?VER";
  for (const char *c = s; *c; c++) TEST_ASSERT_EQUAL(SerialCommand::None, p.feed(static_cast<uint8_t>(*c)));
  TEST_ASSERT_EQUAL(SerialCommand::Version, p.feed('\n'));
}

void test_split_across_feeds_and_repeated(void) {
  SerialCommandParser p;
  TEST_ASSERT_EQUAL(SerialCommand::None, feedAll(p, "GB?V"));
  TEST_ASSERT_EQUAL(SerialCommand::Version, feedAll(p, "ER\n"));
  TEST_ASSERT_EQUAL(SerialCommand::Version, feedAll(p, "GB?VER\nGB?VER\n"));
}

void test_unknown_lines_are_ignored(void) {
  SerialCommandParser p;
  TEST_ASSERT_EQUAL(SerialCommand::None, feedAll(p, "hello\n"));
  TEST_ASSERT_EQUAL(SerialCommand::None, feedAll(p, "GB?FOO\n"));
  TEST_ASSERT_EQUAL(SerialCommand::None, feedAll(p, "gb?ver\n"));
  TEST_ASSERT_EQUAL(SerialCommand::None, feedAll(p, "GB?VER extra\n"));
  TEST_ASSERT_EQUAL(SerialCommand::None, feedAll(p, "\n\r\n"));
  TEST_ASSERT_EQUAL(SerialCommand::Version, feedAll(p, "GB?VER\n"));
}

void test_long_line_is_dropped_then_parsing_recovers(void) {
  SerialCommandParser p;
  char line[64];
  memset(line, 'x', 40);
  memcpy(line + 40, "GB?VER\n", 8);  // 46 bytes before '\n': over 32, so the whole line is dropped
  TEST_ASSERT_EQUAL(SerialCommand::None, feedAll(p, line));
  TEST_ASSERT_EQUAL(SerialCommand::Version, feedAll(p, "GB?VER\n"));
}

void test_noise_before_the_command_on_the_same_line_is_not_a_match(void) {
  SerialCommandParser p;
  TEST_ASSERT_EQUAL(SerialCommand::None, feedAll(p, "\x01\x02GB?VER\n"));
}

void test_reply_format(void) {
  char out[64];
  const size_t n = formatVersionReply(out, sizeof(out), "1.0.3", 1);
  TEST_ASSERT_EQUAL_STRING("\r\nGB VER 1.0.3 PROTO 1\r\n", out);
  TEST_ASSERT_EQUAL_UINT32(strlen("\r\nGB VER 1.0.3 PROTO 1\r\n"), n);
}

void test_reply_needs_room(void) {
  char out[10];
  memset(out, 'Z', sizeof(out));
  TEST_ASSERT_EQUAL_UINT32(0, formatVersionReply(out, sizeof(out), "1.0.3", 1));
}

int main(int, char **) {
  UNITY_BEGIN();
  RUN_TEST(test_version_query_with_lf);
  RUN_TEST(test_version_query_with_crlf);
  RUN_TEST(test_only_the_line_end_yields_the_command);
  RUN_TEST(test_split_across_feeds_and_repeated);
  RUN_TEST(test_unknown_lines_are_ignored);
  RUN_TEST(test_long_line_is_dropped_then_parsing_recovers);
  RUN_TEST(test_noise_before_the_command_on_the_same_line_is_not_a_match);
  RUN_TEST(test_reply_format);
  RUN_TEST(test_reply_needs_room);
  return UNITY_END();
}
