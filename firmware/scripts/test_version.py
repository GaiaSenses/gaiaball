"""Tests for the PlatformIO pre-script's pure part (python3 -m unittest discover -s scripts)."""

import unittest

from version import VersionError, resolve_version


class ResolveVersion(unittest.TestCase):
    def test_local_build_uses_base_dev(self):
        self.assertEqual(resolve_version(None, "1.0\n"), "1.0.0-dev")
        self.assertEqual(resolve_version("", "2.3"), "2.3.0-dev")

    def test_ci_value_wins(self):
        self.assertEqual(resolve_version("1.0.3", "1.0"), "1.0.3")
        self.assertEqual(resolve_version("1.0.5-pr.12", "1.0"), "1.0.5-pr.12")

    def test_rejects_bad_ci_values(self):
        for bad in ["1.0", "1.0.0+abc", "v1.0.0", "1.0.0-" + "x" * 30]:
            with self.assertRaises(VersionError, msg=bad):
                resolve_version(bad, "1.0")

    def test_rejects_bad_version_file(self):
        for bad in ["1", "1.0.0", "x.y", ""]:
            with self.assertRaises(VersionError, msg=bad):
                resolve_version(None, bad)
        with self.assertRaises(VersionError):
            resolve_version(None, None)


if __name__ == "__main__":
    unittest.main()
