"""link_check.py 的正例与反例。只用临时目录，不读仓库里的文档。"""
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

import importlib.util

_spec = importlib.util.spec_from_file_location("link_check", Path(__file__).with_name("link_check.py"))
link_check = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(link_check)


def run(root: Path, *args: str) -> tuple[int, dict]:
    buffer = io.StringIO()
    with contextlib.redirect_stdout(buffer):
        code = link_check.main([str(root / a) if not a.startswith("--") else a for a in args], root=root)
    return code, json.loads(buffer.getvalue())


class LinkCheckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve() / "repo"
        (self.root / "docs" / "sub dir").mkdir(parents=True)
        (self.root / "docs" / "a.md").write_text("# A\n", encoding="utf-8")
        (self.root / "docs" / "sub dir" / "b 文件.md").write_text("# B\n", encoding="utf-8")
        (self.root / "assets").mkdir()
        (self.root / "assets" / "x.js").write_text("", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, name: str, text: str) -> None:
        (self.root / name).write_text(text, encoding="utf-8")

    def test_clean_file_passes(self):
        self.write("ok.md", "\n".join([
            "[a](docs/a.md) [a 的锚点](docs/a.md#a) [目录](docs/) [带空格](<docs/sub dir/b 文件.md>)",
            "[编码](docs/sub%20dir/b%20%E6%96%87%E4%BB%B6.md) [外链](https://example.com/x) [页内](#top)",
            "<a href=\"docs/a.md\">html</a>",
            "行内代码里的链接不查：`[x](missing.md)`",
            "```", "[y](missing-in-fence.md)", "```",
        ]))
        code, out = run(self.root, "ok.md")
        self.assertEqual(code, 0)
        self.assertEqual(out["summary"]["broken"], 0)
        self.assertEqual(out["summary"]["outside"], 0)
        self.assertEqual(out["summary"]["text_path"], 0)
        self.assertEqual(out["summary"]["links"], 6)

    def test_broken_link_fails(self):
        self.write("bad.md", "[缺](docs/missing.md) [好](docs/a.md)\n")
        code, out = run(self.root, "bad.md")
        self.assertEqual(code, 1)
        self.assertEqual(out["problems"][0]["broken"], ["docs/missing.md"])

    def test_links_outside_repo_fail(self):
        (self.root.parent / "outside.md").write_text("x", encoding="utf-8")
        self.write("out.md", "[上级](../outside.md) [盘符](D:/shopbot-archive/x.md) [根](/etc/hosts) [文件](file:///C:/x)\n")
        code, out = run(self.root, "out.md")
        self.assertEqual(code, 1)
        self.assertEqual(out["summary"]["outside"], 4)
        self.assertEqual(out["summary"]["broken"], 0)

    def test_text_path_fails_unless_allowed(self):
        self.write("text.md", "备份在 `D:/shopbot-archive/2026-11-26/`，另见 C:\\Users\\x。网址 https://a.b/c 不算。\n")
        code, out = run(self.root, "text.md")
        self.assertEqual(code, 1)
        self.assertEqual(out["problems"][0]["text_path"], ["C:\\Users\\x", "D:/shopbot-archive/2026-11-26/"])
        code, out = run(self.root, "text.md", "--allow-text-paths")
        self.assertEqual(code, 0)

    def test_html_file_and_directory_argument(self):
        (self.root / "site").mkdir()
        (self.root / "site" / "index.html").write_text(
            '<link href="data:,"><script src="../assets/x.js"></script><a href="../docs/nope.md">x</a>'
            '<script>\nvar a = \'<a href="pages/\' + id + \'.html">\';\n</script>', encoding="utf-8")
        code, out = run(self.root, "site")
        self.assertEqual(code, 1)
        self.assertEqual(out["summary"]["files"], 1)
        self.assertEqual(out["summary"]["links"], 2)
        self.assertEqual(out["problems"][0]["broken"], ["../docs/nope.md"])

    def test_missing_argument_is_an_error(self):
        code = link_check.main([str(self.root / "nope.md")], root=self.root)
        self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
