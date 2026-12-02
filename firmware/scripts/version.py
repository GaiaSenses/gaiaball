"""PlatformIO pre-script: compiles the firmware version into every build (FR-005).

- CI sets the environment variable GAIABALL_FW_VERSION (e.g. "1.0.3" or "1.0.3-pr.12"); it must be
  semver without build metadata, 5-31 characters.
- Otherwise the version is "<MAJOR.MINOR>.0-dev", read from firmware/VERSION ("1.0").

The result goes in as the C string macro GAIABALL_FW_VERSION (see Gaiaball/src/FirmwareVersion.h).
"""

import os
import re
import sys

SEMVER = re.compile(r"^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$")
BASE = re.compile(r"^\d+\.\d+$")


class VersionError(ValueError):
    pass


def resolve_version(env_value, version_file_text):
    """Returns the version string, or raises VersionError with a readable message."""
    if env_value:
        v = env_value.strip()
        if not SEMVER.match(v) or not 5 <= len(v) <= 31:
            raise VersionError(
                f"GAIABALL_FW_VERSION={env_value!r} is not semver X.Y.Z[-pre] of 5-31 characters"
            )
        return v
    if version_file_text is None:
        raise VersionError("firmware/VERSION is missing")
    base = version_file_text.strip()
    if not BASE.match(base):
        raise VersionError(f"firmware/VERSION must be MAJOR.MINOR (e.g. 1.0), got {base!r}")
    return f"{base}.0-dev"


try:
    Import("env")  # noqa: F821 - injected by SCons when PlatformIO runs this as a pre-script
except NameError:
    env = None

if env is not None:
    path = os.path.join(env.subst("$PROJECT_DIR"), "VERSION")
    text = None
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as f:
            text = f.read()
    try:
        version = resolve_version(os.environ.get("GAIABALL_FW_VERSION"), text)
    except VersionError as e:
        sys.stderr.write(f"gaiaball firmware version: ERROR {e}\n")
        env.Exit(1)
    env.Append(CPPDEFINES=[("GAIABALL_FW_VERSION", env.StringifyMacro(version))])
    print(f"gaiaball firmware version: {version}")
