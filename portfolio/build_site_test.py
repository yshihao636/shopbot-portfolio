"""Exercise the site builder only against temporary output directories."""
import contextlib
from functools import partial
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_site as site


class BuildSiteTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.out = self.root / "site"
        self.repo = self.root / "repo"
        self.portfolio = self.repo / "portfolio"
        self.dist = self.portfolio / "dist"
        self.portfolio.mkdir(parents=True)
        self.build = partial(site.build, default_out=self.dist, repo_root=self.repo)

    def reject(self, path):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), patch.object(site, "build", self.build):
            self.assertEqual(site.main([str(path)]), 2)
        self.assertTrue(err.getvalue().strip())

    def test_custom_nonempty_directory_keeps_even_index_html(self):
        self.out.mkdir()
        for name in ("index.html", "private.txt"):
            with self.subTest(name=name):
                keep = self.out / name
                keep.write_bytes(b"mine")
                self.reject(self.out)
                self.assertEqual(keep.read_bytes(), b"mine")
                keep.unlink()

    def test_new_and_empty_custom_directories_copy_the_complete_site(self):
        empty = self.root / "empty"
        empty.mkdir()
        expected = {"index.html", "prototype/index.html"}
        for folder in ("prototype/assets", "prototype/pages"):
            expected.update(p.relative_to(site.HERE).as_posix()
                            for p in (site.HERE / folder).rglob("*") if p.is_file())
        for out in (self.out, empty):
            self.assertEqual(self.build(out), len(expected))
            self.assertEqual({p.relative_to(out).as_posix() for p in out.rglob("*") if p.is_file()}, expected)

    def test_repository_and_regular_file_are_protected(self):
        keep = self.portfolio / "keep"
        keep.write_bytes(b"keep")
        for path in (self.repo, self.portfolio, self.repo / "other", keep):
            with self.subTest(path=path):
                self.reject(path)
                self.assertEqual(keep.read_bytes(), b"keep")
                self.assertFalse((self.repo / "other").exists())

    if sys.platform == "win32":
        def test_device_and_drive_relative_output_rejected_before_mkdir(self):
            paths = [prefix + str(self.repo / "other") for prefix in ("\\\\?\\", "\\\\.\\", "//?/", "//./")]
            paths.append(self.repo.drive + "other")
            for path in paths:
                with self.subTest(path=path), patch.object(Path, "mkdir", side_effect=AssertionError("mkdir")):
                    self.reject(path)
            self.assertFalse((self.repo / "other").exists())

    def test_only_clean_default_can_be_rebuilt(self):
        self.dist.mkdir()
        count = self.build(self.dist)
        index = self.dist / "index.html"
        index.write_bytes(b"stale")
        self.assertEqual(self.build(self.dist), count)
        self.assertEqual(index.read_bytes(), (site.HERE / "index.html").read_bytes())
        for unknown in ("private.txt", "prototype/misc", "prototype/assets/private.txt"):
            with self.subTest(unknown=unknown):
                item = self.dist / unknown
                if item.suffix:
                    item.write_bytes(b"private")
                else:
                    item.mkdir()
                self.reject(self.dist)
                self.assertTrue(index.is_file())
                if item.suffix:
                    self.assertEqual(item.read_bytes(), b"private")
                    item.unlink()
                else:
                    item.rmdir()

    def test_invalid_windows_names_fail_before_mkdir(self):
        names = [f"bad{char}name" for char in '<>:"|?*\x01\x1f']
        if sys.platform == "win32":
            names.extend(["CON.txt", "trailing.", "trailing "])
        for name in names:
            with self.subTest(name=name), patch.object(Path, "mkdir", side_effect=AssertionError("mkdir")):
                self.reject(self.out / name / "child")
        self.assertFalse(self.out.exists())

    def test_injected_paths_are_compared_after_resolution(self):
        repo = self.repo / "nested" / ".."
        (self.repo / "nested").mkdir()
        default = repo / "portfolio/dist"
        self.build(self.dist)
        self.assertGreater(site.build(self.dist, default_out=default, repo_root=repo), 0)
        with self.assertRaises(ValueError):
            site.build(self.repo / "other", default_out=default, repo_root=repo)

    def test_linked_target_ancestor_and_generated_file_are_rejected(self):
        self.build(self.dist)
        index = self.dist / "index.html"
        for target, link in ((self.out, self.out), (self.out / "sub", self.out), (self.dist, index)):
            with self.subTest(link=link), patch.object(Path, "is_symlink", lambda p: p == link):
                self.reject(target)
                self.assertFalse(self.out.exists())
                self.assertTrue(index.is_file())

    def test_real_links_when_supported(self):
        destination = self.root / "empty"
        destination.mkdir()
        try:
            self.out.symlink_to(destination, target_is_directory=True)
        except OSError as error:
            if getattr(error, "winerror", None) != 1314 and not isinstance(error, PermissionError):
                raise
            return
        self.reject(self.out)
        self.reject(self.out / "child")
        self.dist.mkdir()
        (self.dist / "prototype").symlink_to(destination, target_is_directory=True)
        self.reject(self.dist)
        self.assertTrue((self.dist / "prototype").is_symlink())
        self.assertEqual(list(destination.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
