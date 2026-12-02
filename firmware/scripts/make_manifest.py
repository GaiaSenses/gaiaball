"""Builds and validates the firmware release manifest (contracts/release-manifest.md).

Build mode collects the 4 flash parts into --out, then writes manifest.json and SHA256SUMS.txt:

    python3 make_manifest.py --build-dir .pio/build/esp32dev --boot-app0 <boot_app0.bin> \
        --version 1.0.3 --commit <sha> --out dist/firmware \
        --config-store Gaiaball/src/services/ConfigStore.h [--prev-manifest prev.json] [--release]

--release (pushes to main) rejects pre-release versions; PR builds ("1.0.5-pr.12") run without it.

Validate mode re-checks an existing manifest (always with release rules) and, when the part files
sit next to it, their size and SHA-256:

    python3 make_manifest.py --validate config-app/dist/firmware/latest/manifest.json

The Config-App applies the same rules in config-app/src/firmware/manifest.ts.
"""

import argparse
import datetime
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

NVS_START, NVS_END = 0x9000, 0xE000
APP_MAX = 0x140000  # app0 partition size in the default partition table
# (name, file in the build dir or "boot_app0", served file name, offset)
PARTS = [
    ("bootloader", "bootloader.bin", 0x1000),
    ("partitions", "partitions.bin", 0x8000),
    ("boot_app0", "boot_app0.bin", 0xE000),
    ("app", "firmware.bin", 0x10000),
]
SEMVER = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$"
)
SCHEMA_CONST = re.compile(r"constexpr\s+uint8_t\s+kConfigSchemaVersion\s*=\s*(\d+)")
FILE_NAME = re.compile(r"^[a-z0-9_.-]+\.bin$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
COMMIT = re.compile(r"^[0-9a-f]{40}$")


class ManifestError(ValueError):
    pass


def parse_semver(text):
    if not isinstance(text, str) or not 5 <= len(text) <= 31:
        return None
    m = SEMVER.match(text)
    if not m:
        return None
    pre = m.group(4).split(".") if m.group(4) else []
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), pre)


def compare_semver(a, b):
    """Semver 2.0.0 precedence (§11) for parsed versions: -1, 0 or 1."""
    if a[:3] != b[:3]:
        return -1 if a[:3] < b[:3] else 1
    pa, pb = a[3], b[3]
    if not pa or not pb:
        return (len(pb) > len(pa)) - (len(pa) > len(pb)) if (pa or pb) else 0
    for x, y in zip(pa, pb):
        if x == y:
            continue
        xn, yn = x.isdigit(), y.isdigit()
        if xn and yn:
            return -1 if int(x) < int(y) else 1
        if xn != yn:
            return -1 if xn else 1
        return -1 if x < y else 1
    return (len(pa) > len(pb)) - (len(pa) < len(pb))


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def read_config_schema(config_store):
    text = Path(config_store).read_text(encoding="utf-8")
    found = SCHEMA_CONST.findall(text)
    if len(found) != 1:
        raise ManifestError(
            f"expected exactly one kConfigSchemaVersion in {config_store}, found {len(found)}"
        )
    return int(found[0])


def same_schema_since(version, schema, prev_manifest):
    """The oldest release with this same config schema (contract "Saved-settings compatibility")."""
    if prev_manifest is None:
        return version
    prev = json.loads(Path(prev_manifest).read_text(encoding="utf-8"))
    cfg = prev.get("config") if isinstance(prev, dict) else None
    if not isinstance(cfg, dict) or not isinstance(cfg.get("schemaVersion"), int):
        return version
    if schema < cfg["schemaVersion"]:
        raise ManifestError(
            f"config schemaVersion went down: {cfg['schemaVersion']} in the previous release, "
            f"{schema} now (raise kConfigSchemaVersion, never lower it)"
        )
    if schema == cfg["schemaVersion"] and parse_semver(cfg.get("sameSchemaSince")):
        return cfg["sameSchemaSince"]
    return version


def validate_manifest(m, release=True, files_dir=None):
    """Raises ManifestError if m breaks a contract rule. Unknown fields are ignored."""

    def fail(msg):
        raise ManifestError(msg)

    if not isinstance(m, dict):
        fail("manifest is not a JSON object")
    if m.get("schema") != 1:
        fail(f"schema must be 1, got {m.get('schema')!r}")
    if m.get("name") != "gaiaball-firmware":
        fail(f"name must be 'gaiaball-firmware', got {m.get('name')!r}")
    if m.get("chip") != "ESP32":
        fail(f"chip must be 'ESP32', got {m.get('chip')!r}")
    version = parse_semver(m.get("version"))
    if version is None:
        fail(f"version {m.get('version')!r} is not semver")
    if release and version[3]:
        fail(f"version {m['version']} has a pre-release part; releases must not")
    if m.get("tag") != f"firmware-v{m['version']}":
        fail(f"tag must be 'firmware-v{m['version']}', got {m.get('tag')!r}")
    if not isinstance(m.get("commit"), str) or not COMMIT.match(m["commit"]):
        fail("commit must be a 40-hex SHA")

    cfg = m.get("config")
    if not isinstance(cfg, dict):
        fail("config is missing")
    schema = cfg.get("schemaVersion")
    if not isinstance(schema, int) or isinstance(schema, bool) or not 1 <= schema <= 255:
        fail(f"config.schemaVersion must be an integer 1-255, got {schema!r}")
    since = parse_semver(cfg.get("sameSchemaSince"))
    if since is None or (release and since[3]):
        fail(f"config.sameSchemaSince {cfg.get('sameSchemaSince')!r} is not a release semver")
    if compare_semver(since, version) > 0:
        fail(f"config.sameSchemaSince {cfg['sameSchemaSince']} is newer than version {m['version']}")

    parts = m.get("parts")
    if not isinstance(parts, list) or len(parts) != len(PARTS):
        fail(f"parts must list exactly {len(PARTS)} entries")
    by_name = {}
    for p in parts:
        if not isinstance(p, dict) or p.get("name") in by_name:
            fail("parts must name each of bootloader, partitions, boot_app0, app once")
        by_name[p.get("name")] = p
    ranges = []
    for name, _file, offset in PARTS:
        p = by_name.get(name)
        if p is None:
            fail(f"parts is missing {name}")
        if p.get("offset") != offset:
            fail(f"{name} offset must be {offset:#x}, got {p.get('offset')!r}")
        if not isinstance(p.get("file"), str) or not FILE_NAME.match(p["file"]):
            fail(f"{name} file {p.get('file')!r} must be a bare .bin file name")
        if not isinstance(p.get("sha256"), str) or not SHA256.match(p["sha256"]):
            fail(f"{name} sha256 must be 64 lowercase hex characters")
        size = p.get("size")
        if not isinstance(size, int) or isinstance(size, bool) or size <= 0:
            fail(f"{name} size must be a positive integer")
        if offset < NVS_END and offset + size > NVS_START:
            fail(f"{name} [{offset:#x}, {offset + size:#x}) overlaps NVS [{NVS_START:#x}, {NVS_END:#x})")
        if name == "app" and size > APP_MAX:
            fail(f"app is {size} bytes, larger than the app partition ({APP_MAX:#x})")
        ranges.append((offset, offset + size, name))
    ranges.sort()
    for (s1, e1, n1), (s2, _e2, n2) in zip(ranges, ranges[1:]):
        if e1 > s2:
            fail(f"{n1} overlaps {n2}")

    if files_dir is not None:
        for p in parts:
            f = Path(files_dir) / p["file"]
            if not f.is_file():
                continue
            data = f.read_bytes()
            if len(data) != p["size"] or hashlib.sha256(data).hexdigest() != p["sha256"]:
                fail(f"{p['file']} does not match its size or sha256 in the manifest")


def build_manifest(build_dir, boot_app0, version, commit, out, config_store,
                   prev_manifest=None, release=False, published_at=None):
    if not COMMIT.match(commit or ""):
        raise ManifestError(f"commit must be a 40-hex SHA, got {commit!r}")
    if parse_semver(version) is None:
        raise ManifestError(f"version {version!r} is not semver")
    schema = read_config_schema(config_store)
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)

    parts = []
    for name, file, offset in PARTS:
        src = Path(boot_app0) if name == "boot_app0" else Path(build_dir) / file
        if not src.is_file():
            raise ManifestError(f"missing part {name}: {src} (looked for {file})")
        dst = out / file
        shutil.copyfile(src, dst)
        parts.append({
            "name": name,
            "file": file,
            "offset": offset,
            "size": dst.stat().st_size,
            "sha256": sha256_file(dst),
        })

    manifest = {
        "schema": 1,
        "name": "gaiaball-firmware",
        "version": version,
        "tag": f"firmware-v{version}",
        "commit": commit,
        "publishedAt": published_at
        or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "chip": "ESP32",
        "flash": {"mode": "keep", "freq": "keep", "size": "keep"},
        "config": {"schemaVersion": schema, "sameSchemaSince": same_schema_since(version, schema, prev_manifest)},
        "parts": parts,
    }
    validate_manifest(manifest, release=release, files_dir=out)

    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    files = [p["file"] for p in parts] + ["manifest.json"]
    (out / "SHA256SUMS.txt").write_text(
        "".join(f"{sha256_file(out / f)}  {f}\n" for f in files), encoding="utf-8"
    )
    return manifest


def main(argv=None):
    ap = argparse.ArgumentParser(description="Build or validate the gaiaball firmware manifest.")
    ap.add_argument("--validate", metavar="MANIFEST", help="only validate an existing manifest.json")
    ap.add_argument("--build-dir")
    ap.add_argument("--boot-app0")
    ap.add_argument("--version")
    ap.add_argument("--commit")
    ap.add_argument("--out")
    ap.add_argument("--config-store")
    ap.add_argument("--prev-manifest")
    ap.add_argument("--release", action="store_true", help="reject pre-release versions (push to main)")
    args = ap.parse_args(argv)
    try:
        if args.validate:
            path = Path(args.validate)
            validate_manifest(json.loads(path.read_text(encoding="utf-8")), release=True, files_dir=path.parent)
            print(f"make_manifest: {path} is valid")
            return 0
        missing = [k for k in ("build_dir", "boot_app0", "version", "commit", "out", "config_store")
                   if not getattr(args, k)]
        if missing:
            ap.error("build mode needs " + ", ".join("--" + k.replace("_", "-") for k in missing))
        m = build_manifest(args.build_dir, args.boot_app0, args.version, args.commit, args.out,
                           args.config_store, args.prev_manifest, args.release)
        print(f"make_manifest: {m['tag']} (config schema {m['config']['schemaVersion']}, "
              f"same since {m['config']['sameSchemaSince']}) -> {args.out}")
        return 0
    except (OSError, json.JSONDecodeError, ManifestError) as e:
        print(f"make_manifest: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
