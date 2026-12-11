"""Build-boundary tests; no downloads, package installs or production access."""
import gzip
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

BUILD = Path(__file__).resolve().parents[1] / "build"
sys.dont_write_bytecode = True


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


repository = module("nexus_repository", BUILD / "repository.py")
collector = module("nexus_collector", BUILD / "collect-debs.py")
sha = lambda data: hashlib.sha256(data).hexdigest()


class OfflineRepositoryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="nexus-offline-repository-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.debs = self.root / "debs"
        self.debs.mkdir()
        data = b"synthetic package bytes; no executable fixture"
        self.filename = "freeradius_1.0_amd64.deb"
        (self.debs / self.filename).write_bytes(data)
        self.package = {"Package": "freeradius", "Version": "1.0", "Architecture": "amd64", "Filename": "pool/f/" + self.filename, "Size": str(len(data)), "SHA256": sha(data)}
        self.index = "\n".join(f"{name}: {('./' + self.filename) if name == 'Filename' else value}" for name, value in self.package.items()) + "\n\n"
        self.manifest = {"format": 1, "architecture": "amd64", "solver": "apt", "apt_resolved": True, "preserve_installed_roots": True, "allow_removals": False, "roots": sorted(repository.REQUIRED_PACKAGES), "target_base": {"dpkg_status_sha256": "a" * 64, "installed_package_count": 200}, "packages": [self.package]}
        self.write_repository()

    def write_repository(self):
        plain = self.index.encode()
        compressed = gzip.compress(plain, mtime=0)
        (self.debs / "Packages").write_bytes(plain)
        (self.debs / "Packages.gz").write_bytes(compressed)
        self.manifest["repository_sha256"] = {"Packages": sha(plain), "Packages.gz": sha(compressed)}
        (self.debs / "manifest.json").write_text(json.dumps(self.manifest), encoding="utf-8")

    def test_base_aware_authenticated_delta_accepts_already_installed_roots(self):
        result = repository.verify_repository(self.debs)
        self.assertEqual(result["package_count"], 1)
        self.assertEqual(result["target_base"], self.manifest["target_base"])

    def test_candidate_or_empty_status_plans_cannot_become_release_media(self):
        for field, invalid in [("target_base", None), ("solver", "python"), ("apt_resolved", False), ("allow_removals", True), ("preserve_installed_roots", False), ("roots", ["freeradius"])]:
            original = self.manifest[field]
            self.manifest[field] = invalid
            self.write_repository()
            with self.assertRaises(ValueError):
                repository.verify_repository(self.debs)
            self.manifest[field] = original

    def test_modified_package_or_index_is_rejected(self):
        original = (self.debs / self.filename).read_bytes()
        (self.debs / self.filename).write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "bytes differ"):
            repository.verify_repository(self.debs)
        (self.debs / self.filename).write_bytes(original)
        (self.debs / "Packages").write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "index checksum"):
            repository.verify_repository(self.debs)

    def test_old_unselected_closure_files_cannot_enter_new_media(self):
        (self.debs / "libsystemd0_unplanned_amd64.deb").write_bytes(b"stale library")
        with self.assertRaisesRegex(ValueError, "stale or unplanned"):
            repository.verify_repository(self.debs)

    def test_even_rehashed_indexes_cannot_reference_remote_or_unplanned_files(self):
        for filename in ("https://example.test/package.deb", "./../escape.deb", "./unplanned.deb"):
            original = self.index
            self.index = self.index.replace("./" + self.filename, filename)
            self.write_repository()
            with self.assertRaises(ValueError):
                repository.verify_repository(self.debs)
            self.index = original

    def test_index_metadata_must_match_authenticated_package_plan(self):
        self.index = self.index.replace("Version: 1.0", "Version: 2.0")
        self.write_repository()
        with self.assertRaisesRegex(ValueError, "authenticated package metadata"):
            repository.verify_repository(self.debs)

    def test_target_status_records_exact_bytes_and_rejects_incomplete_foreign_base(self):
        status = self.root / "status"
        text = "\n\n".join(f"Package: {name}\nStatus: install ok installed\nArchitecture: amd64\nVersion: 1.0" for name in ("dpkg", "systemd", "libsystemd0")) + "\n"
        status.write_text(text, encoding="utf-8")
        data, installed, base = collector.target_status(status)
        self.assertEqual(base["dpkg_status_sha256"], sha(status.read_bytes()))
        self.assertEqual(base["installed_package_count"], 3)
        self.assertEqual(data, status.read_bytes())
        self.assertIn("systemd", installed)
        for invalid in (text.replace("amd64", "arm64"), text.replace("Package: systemd", "Package: unrelated")):
            status.write_text(invalid, encoding="utf-8")
            with self.assertRaises(ValueError):
                collector.target_status(status)

    def test_apt_delta_uses_captured_base_and_does_not_require_installed_roots_in_uris(self):
        calls = []
        record = {**self.package, "Filename": "pool/f/" + self.filename}
        output = f"'https://archive.ubuntu.com/ubuntu/{record['Filename']}' {self.filename} {record['Size']} SHA256:{record['SHA256']}\n"
        def command(args, **options):
            calls.append((args, options))
            return SimpleNamespace(stdout=output)
        with patch.object(collector, "run", command):
            selected, _ = collector.apt_closure(self.root, self.root / "keyring", [], [record], ["freeradius", "openssl"], b"captured exact base", {"openssl": {"Status": "install ok installed"}})
        self.assertEqual(selected, [record])
        args, options = calls[0]
        self.assertIn("--no-upgrade", args)
        self.assertIn("--no-remove", args)
        self.assertEqual((self.root / "apt-isolated/state/status").read_bytes(), b"captured exact base")
        self.assertEqual(Path(options["env"]["APT_CONFIG"]).read_text(), 'Dir::Etc::parts "-";\nDir::Etc::main "/dev/null";\n')


if __name__ == "__main__":
    unittest.main()
