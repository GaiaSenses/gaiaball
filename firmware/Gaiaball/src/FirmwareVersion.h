#pragma once

// The firmware version (FR-005): a semver string the Config-App compares with the latest release.
// scripts/version.py (a PlatformIO pre-script) defines GAIABALL_FW_VERSION for every build: the
// CI value ("1.0.3") or "<MAJOR.MINOR>.0-dev" from firmware/VERSION for local builds. The fallback
// below only applies when that script did not run (e.g. a build outside PlatformIO).
#ifndef GAIABALL_FW_VERSION
#define GAIABALL_FW_VERSION "0.0.0-dev"
#endif

namespace gaia {

constexpr const char *kFirmwareVersion = GAIABALL_FW_VERSION;

// 5-31 ASCII bytes: the shortest valid semver is "1.0.0", and 31 fits one TLV record (0x44) and
// the serial reply line.
static_assert(sizeof(GAIABALL_FW_VERSION) - 1 >= 5 && sizeof(GAIABALL_FW_VERSION) - 1 <= 31,
              "GAIABALL_FW_VERSION must be 5-31 characters");

}  // namespace gaia
