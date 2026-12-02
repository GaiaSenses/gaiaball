"""Computes the next firmware release version (contracts/release-workflow.md, "Version computation").

    BASE   = firmware/VERSION ("MAJOR.MINOR", edited by hand)
    LAST   = highest PATCH among tags firmware-v$BASE.*  (none -> -1)
    VERSION= $BASE.(LAST + 1)

Usage: git tag --list 'firmware-v*' | python3 next_version.py --version-file firmware/VERSION [--pr N]
Prints X.Y.Z (or X.Y.Z-pr.N for pull requests, never published) and exits non-zero on errors.
"""

import argparse
import re
import sys

BASE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)$")
TAG = re.compile(r"^firmware-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")


class NextVersionError(ValueError):
    pass


def compute_next(version_file_text, tags, pr=None):
    base = version_file_text.strip()
    m = BASE.match(base)
    if not m:
        raise NextVersionError(f"firmware/VERSION must be MAJOR.MINOR (e.g. 1.0), got {base!r}")
    major, minor = int(m.group(1)), int(m.group(2))

    released = []
    for tag in tags:
        t = TAG.match(tag.strip())
        if t:  # Pd tags (v*) and malformed or pre-release firmware tags are ignored
            released.append(tuple(int(x) for x in t.groups()))

    if released:
        newest = max(released)
        if (major, minor) < newest[:2]:
            raise NextVersionError(
                f"versions must only go up: firmware/VERSION is {base} but firmware-v"
                f"{newest[0]}.{newest[1]}.{newest[2]} already exists"
            )

    last = max((p for (ma, mi, p) in released if (ma, mi) == (major, minor)), default=-1)
    version = f"{major}.{minor}.{last + 1}"
    return f"{version}-pr.{pr}" if pr is not None else version


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--version-file", required=True)
    ap.add_argument("--pr", type=int, help="pull request number: adds -pr.N (never published)")
    args = ap.parse_args(argv)
    try:
        with open(args.version_file, encoding="utf-8") as f:
            text = f.read()
        print(compute_next(text, sys.stdin.read().splitlines(), args.pr))
    except (OSError, NextVersionError) as e:
        print(f"next_version: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
