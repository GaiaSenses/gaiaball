"""Tests for next_version.py (contracts/release-workflow.md, "Version computation")."""

import subprocess
import sys
import unittest
from pathlib import Path

from next_version import NextVersionError, compute_next

SCRIPT = Path(__file__).with_name("next_version.py")


def tags(*patches, base="1.0"):
    return [f"firmware-v{base}.{p}" for p in patches]


class ComputeNext(unittest.TestCase):
    def test_first_release(self):
        self.assertEqual(compute_next("1.0\n", []), "1.0.0")

    def test_patch_follows_the_highest_tag(self):
        self.assertEqual(compute_next("1.0", tags(0, 1, 2, 3, 4)), "1.0.5")

    def test_order_of_tags_does_not_matter(self):
        self.assertEqual(compute_next("1.0", tags(4, 0, 10, 2)), "1.0.11")

    def test_new_minor_starts_at_zero(self):
        self.assertEqual(compute_next("1.1", tags(0, 1, 2)), "1.1.0")

    def test_versions_must_only_go_up(self):
        with self.assertRaisesRegex(NextVersionError, "versions must only go up"):
            compute_next("1.0", tags(0) + ["firmware-v1.1.0"])
        with self.assertRaisesRegex(NextVersionError, "versions must only go up"):
            compute_next("1.9", ["firmware-v2.0.0"])

    def test_bad_version_file(self):
        for bad in ["1", "1.0.0", "", "a.b", "01.0", "1.00"]:
            with self.assertRaises(NextVersionError, msg=bad):
                compute_next(bad, [])

    def test_ignores_other_tags(self):
        noise = ["v0.1.0", "v1.0.0", "firmware-vX", "firmware-v1.0", "firmware-v1.0.7-rc.1", ""]
        self.assertEqual(compute_next("1.0", tags(0, 1) + noise), "1.0.2")

    def test_pr_suffix(self):
        self.assertEqual(compute_next("1.0", tags(0, 1, 2, 3, 4), pr=12), "1.0.5-pr.12")


class Cli(unittest.TestCase):
    def run_cli(self, version_text, tag_lines, *extra):
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            vf = Path(d) / "VERSION"
            vf.write_text(version_text)
            return subprocess.run(
                [sys.executable, str(SCRIPT), "--version-file", str(vf), *extra],
                input="\n".join(tag_lines),
                capture_output=True,
                text=True,
            )

    def test_prints_the_version(self):
        r = self.run_cli("1.0\n", tags(0, 1))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "1.0.2")

    def test_pr_flag(self):
        r = self.run_cli("1.0\n", [], "--pr", "7")
        self.assertEqual(r.stdout.strip(), "1.0.0-pr.7")

    def test_error_exits_non_zero_with_message(self):
        r = self.run_cli("1.0\n", ["firmware-v2.0.0"])
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("versions must only go up", r.stderr)
        self.assertEqual(r.stdout, "")


if __name__ == "__main__":
    unittest.main()
