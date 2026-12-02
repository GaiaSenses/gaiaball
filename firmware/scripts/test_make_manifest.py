"""Tests for make_manifest.py (contracts/release-manifest.md)."""

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from make_manifest import ManifestError, build_manifest, validate_manifest

SCRIPT = Path(__file__).with_name("make_manifest.py")
COMMIT = "70f94bd0c2" + "a" * 30
CONFIG_STORE = (
    "#pragma once\n"
    "constexpr uint8_t kConfigSchemaVersion = 8;  // v6: TLV persistence; v7: imuChip\n"
)


class Fixture:
    """A temp dir with a fake PlatformIO build dir, boot_app0.bin and ConfigStore.h."""

    def __init__(self, sizes=None):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.build = root / "build"
        self.build.mkdir()
        self.out = root / "out"
        sizes = {"bootloader.bin": 17536, "partitions.bin": 3072, "firmware.bin": 837104, **(sizes or {})}
        for name, size in sizes.items():
            if size is not None:
                (self.build / name).write_bytes(bytes((i * 7 + len(name)) % 256 for i in range(size)))
        self.boot_app0 = root / "boot_app0.bin"
        self.boot_app0.write_bytes(b"\xff" * 8192)
        self.config_store = root / "ConfigStore.h"
        self.config_store.write_text(CONFIG_STORE)
        self.root = root

    def build_manifest(self, version="1.0.3", **kw):
        kw.setdefault("release", True)
        return build_manifest(
            build_dir=self.build,
            boot_app0=self.boot_app0,
            version=version,
            commit=COMMIT,
            out=self.out,
            config_store=self.config_store,
            published_at="2026-12-05T14:02:11Z",
            **kw,
        )

    def prev(self, schema, since):
        p = self.root / "prev.json"
        p.write_text(json.dumps({"config": {"schemaVersion": schema, "sameSchemaSince": since}}))
        return p

    def close(self):
        self.tmp.cleanup()


class BuildManifest(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()

    def tearDown(self):
        self.fx.close()

    def test_valid_input(self):
        m = self.fx.build_manifest()
        self.assertEqual(m["schema"], 1)
        self.assertEqual(m["name"], "gaiaball-firmware")
        self.assertEqual(m["version"], "1.0.3")
        self.assertEqual(m["tag"], "firmware-v1.0.3")
        self.assertEqual(m["commit"], COMMIT)
        self.assertEqual(m["publishedAt"], "2026-12-05T14:02:11Z")
        self.assertEqual(m["chip"], "ESP32")
        self.assertEqual(m["flash"], {"mode": "keep", "freq": "keep", "size": "keep"})
        self.assertEqual(
            [(p["name"], p["file"], p["offset"]) for p in m["parts"]],
            [
                ("bootloader", "bootloader.bin", 0x1000),
                ("partitions", "partitions.bin", 0x8000),
                ("boot_app0", "boot_app0.bin", 0xE000),
                ("app", "firmware.bin", 0x10000),
            ],
        )
        for p in m["parts"]:
            data = (self.fx.out / p["file"]).read_bytes()
            self.assertEqual(p["size"], len(data))
            self.assertEqual(p["sha256"], hashlib.sha256(data).hexdigest())
            self.assertRegex(p["sha256"], r"^[0-9a-f]{64}$")
        on_disk = json.loads((self.fx.out / "manifest.json").read_text())
        self.assertEqual(on_disk, m)

    def test_sha256sums(self):
        self.fx.build_manifest()
        lines = (self.fx.out / "SHA256SUMS.txt").read_text().splitlines()
        names = [line.split("  ", 1)[1] for line in lines]
        self.assertEqual(
            sorted(names), sorted(["bootloader.bin", "partitions.bin", "boot_app0.bin", "firmware.bin", "manifest.json"])
        )
        for line in lines:
            digest, name = line.split("  ", 1)
            self.assertEqual(digest, hashlib.sha256((self.fx.out / name).read_bytes()).hexdigest())
        # sha256sum -c accepts it
        r = subprocess.run(["sha256sum", "-c", "SHA256SUMS.txt"], cwd=self.fx.out, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_tag_matches_version(self):
        m = self.fx.build_manifest(version="1.2.0")
        self.assertEqual(m["tag"], "firmware-v1.2.0")
        m["tag"] = "firmware-v1.2.1"
        with self.assertRaisesRegex(ManifestError, "tag"):
            validate_manifest(m)

    def test_release_rejects_pre_release(self):
        with self.assertRaisesRegex(ManifestError, "pre-release"):
            self.fx.build_manifest(version="1.0.5-pr.12", release=True)

    def test_pr_build_is_allowed_without_release(self):
        m = self.fx.build_manifest(version="1.0.5-pr.12", release=False)
        self.assertEqual(m["version"], "1.0.5-pr.12")
        self.assertEqual(m["config"]["sameSchemaSince"], "1.0.5-pr.12")

    def test_bad_commit(self):
        with self.assertRaisesRegex(ManifestError, "commit"):
            build_manifest(
                build_dir=self.fx.build, boot_app0=self.fx.boot_app0, version="1.0.0", commit="abc",
                out=self.fx.out, config_store=self.fx.config_store, release=True,
            )


class PartChecks(unittest.TestCase):
    def test_missing_part_fails(self):
        fx = Fixture({"partitions.bin": None})
        try:
            with self.assertRaisesRegex(ManifestError, "partitions.bin"):
                fx.build_manifest()
        finally:
            fx.close()

    def test_part_over_nvs_fails(self):
        # partitions at 0x8000 + 0x1001 bytes reaches into NVS at 0x9000
        fx = Fixture({"partitions.bin": 0x1001})
        try:
            with self.assertRaisesRegex(ManifestError, "NVS"):
                fx.build_manifest()
        finally:
            fx.close()

    def test_app_too_large_fails(self):
        fx = Fixture({"firmware.bin": 0x140001})
        try:
            with self.assertRaisesRegex(ManifestError, "app"):
                fx.build_manifest()
        finally:
            fx.close()

    def test_app_at_limit_is_ok(self):
        fx = Fixture({"firmware.bin": 0x140000})
        try:
            m = fx.build_manifest()
            self.assertEqual(m["parts"][3]["size"], 0x140000)
        finally:
            fx.close()


class SettingsCompatibility(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()

    def tearDown(self):
        self.fx.close()

    def test_schema_read_from_config_store(self):
        m = self.fx.build_manifest()
        self.assertEqual(m["config"]["schemaVersion"], 8)

    def test_zero_or_two_matches_fail(self):
        self.fx.config_store.write_text("#pragma once\n")
        with self.assertRaisesRegex(ManifestError, "kConfigSchemaVersion"):
            self.fx.build_manifest()
        self.fx.config_store.write_text(CONFIG_STORE + CONFIG_STORE)
        with self.assertRaisesRegex(ManifestError, "kConfigSchemaVersion"):
            self.fx.build_manifest()

    def test_schema_out_of_range_fails(self):
        self.fx.config_store.write_text("constexpr uint8_t kConfigSchemaVersion = 0;\n")
        with self.assertRaisesRegex(ManifestError, "schemaVersion"):
            self.fx.build_manifest()

    def test_first_release_starts_its_own_line(self):
        m = self.fx.build_manifest(version="1.0.0")
        self.assertEqual(m["config"], {"schemaVersion": 8, "sameSchemaSince": "1.0.0"})

    def test_same_schema_copies_since(self):
        m = self.fx.build_manifest(version="1.0.3", prev_manifest=self.fx.prev(8, "1.0.0"))
        self.assertEqual(m["config"]["sameSchemaSince"], "1.0.0")

    def test_new_schema_starts_a_new_line(self):
        m = self.fx.build_manifest(version="1.0.3", prev_manifest=self.fx.prev(7, "1.0.0"))
        self.assertEqual(m["config"]["sameSchemaSince"], "1.0.3")

    def test_schema_going_down_fails(self):
        with self.assertRaisesRegex(ManifestError, "schemaVersion"):
            self.fx.build_manifest(version="1.0.3", prev_manifest=self.fx.prev(9, "1.0.0"))

    def test_previous_manifest_without_config_starts_a_new_line(self):
        p = self.fx.root / "old.json"
        p.write_text(json.dumps({"schema": 1, "version": "1.0.2"}))
        m = self.fx.build_manifest(version="1.0.3", prev_manifest=p)
        self.assertEqual(m["config"]["sameSchemaSince"], "1.0.3")

    def test_since_must_not_exceed_version(self):
        m = self.fx.build_manifest(version="1.0.3")
        m["config"]["sameSchemaSince"] = "1.0.4"
        with self.assertRaisesRegex(ManifestError, "sameSchemaSince"):
            validate_manifest(m)


class ValidateMode(unittest.TestCase):
    def setUp(self):
        self.fx = Fixture()
        self.fx.build_manifest()
        self.path = self.fx.out / "manifest.json"

    def tearDown(self):
        self.fx.close()

    def cli(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True)

    def test_valid_file_passes(self):
        r = self.cli("--validate", str(self.path))
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_rules_on_existing_file(self):
        m = json.loads(self.path.read_text())
        cases = {
            "schema": lambda m: m.update(schema=2),
            "name": lambda m: m.update(name="other"),
            "chip": lambda m: m.update(chip="ESP32-S3"),
            "pre-release": lambda m: m.update(version="1.0.3-dev", tag="firmware-v1.0.3-dev"),
            "offset": lambda m: m["parts"][1].update(offset=0x9000),
            "sha256": lambda m: m["parts"][0].update(sha256="ABC"),
            "file": lambda m: m["parts"][0].update(file="../x.bin"),
            "parts": lambda m: m["parts"].pop(),
        }
        for expect, mutate in cases.items():
            bad = json.loads(json.dumps(m))
            mutate(bad)
            self.path.write_text(json.dumps(bad))
            r = self.cli("--validate", str(self.path))
            self.assertNotEqual(r.returncode, 0, expect)
            self.assertIn(expect, r.stderr, expect)

    def test_checks_part_files_next_to_the_manifest(self):
        (self.fx.out / "firmware.bin").write_bytes(b"tampered")
        r = self.cli("--validate", str(self.path))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("firmware.bin", r.stderr)

    def test_unknown_fields_are_ignored(self):
        m = json.loads(self.path.read_text())
        m["extra"] = {"anything": True}
        self.path.write_text(json.dumps(m))
        self.assertEqual(self.cli("--validate", str(self.path)).returncode, 0)


class BuildCli(unittest.TestCase):
    def test_cli_writes_the_files(self):
        fx = Fixture()
        try:
            r = subprocess.run(
                [
                    sys.executable, str(SCRIPT),
                    "--build-dir", str(fx.build), "--boot-app0", str(fx.boot_app0),
                    "--version", "1.0.0", "--commit", COMMIT, "--out", str(fx.out),
                    "--config-store", str(fx.config_store), "--release",
                ],
                capture_output=True, text=True,
            )
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertTrue((fx.out / "manifest.json").is_file())
            self.assertTrue((fx.out / "SHA256SUMS.txt").is_file())
        finally:
            fx.close()


if __name__ == "__main__":
    unittest.main()
