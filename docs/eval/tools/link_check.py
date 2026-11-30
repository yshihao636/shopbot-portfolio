"""Check the links in Markdown and HTML files. Read-only.

usage (from the repository root):
  python -I docs/eval/tools/link_check.py <file or directory> [...] [--allow-text-paths]

For each file it reports:
- broken: a relative link whose target file or directory does not exist;
- outside: a link that leaves the repository (an absolute path, a drive letter, file://,
  or a relative path that resolves outside the repository root);
- text_path: an absolute local path written in the text (for example D:/... or C:\\...),
  including inside code. Use --allow-text-paths to report these without failing.

Links inside fenced code blocks, inline code and HTML <script> bodies are not checked. http(s),
mailto, data and javascript links are skipped, and so are pure #anchors; anchors on file links
are not checked.
Exit 0 = clean, 1 = problems found, 2 = bad arguments.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[3]
SUFFIXES = {".md", ".html", ".htm"}
SKIP_SCHEMES = re.compile(r"^(?:https?:|mailto:|data:|javascript:|tel:)", re.I)
DRIVE = re.compile(r"^[A-Za-z]:[\\/]")
_PATH_END = r"\s`'\"<>)\]|，。；、！？（）【】「」《》"
TEXT_PATH = re.compile(rf"(?<![\w/])(?:[A-Za-z]:[\\/][^{_PATH_END}]*|file://[^{_PATH_END}]+)")
FENCE = re.compile(r"^(```|~~~).*?^\1[^\n]*$", re.M | re.S)
INLINE_CODE = re.compile(r"(`+)(?:(?!\1).)+?\1", re.S)
MD_LINK = re.compile(r"\[(?:[^\[\]\\]|\\.)*\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:\"[^\"]*\"|'[^']*'))?\s*\)")
HTML_LINK = re.compile(r"\b(?:href|src)\s*=\s*(?:\"([^\"]*)\"|'([^']*)')", re.I)
SCRIPT_BODY = re.compile(r"(<script\b[^>]*>).*?(</script\s*>)", re.I | re.S)


def link_targets(text: str, suffix: str) -> list[str]:
    if suffix == ".md":
        stripped = INLINE_CODE.sub("", FENCE.sub("", text))
        targets = [m.group(1) for m in MD_LINK.finditer(stripped)]
        targets += [m.group(1) or m.group(2) for m in HTML_LINK.finditer(stripped)]
    else:
        # Links that a script builds at run time are not static targets; keep the <script src> tag itself.
        targets = [m.group(1) or m.group(2) for m in HTML_LINK.finditer(SCRIPT_BODY.sub(r"\1\2", text))]
    return [t[1:-1] if t.startswith("<") and t.endswith(">") else t for t in targets]


def check_file(path: Path, root: Path) -> dict:
    text = path.read_text(encoding="utf-8")
    out = {"file": path.relative_to(root).as_posix(), "links": 0, "broken": [], "outside": [], "text_path": []}
    for target in link_targets(text, path.suffix.lower()):
        if not target or target.startswith("#") or SKIP_SCHEMES.match(target):
            continue
        out["links"] += 1
        bare = unquote(target.split("#", 1)[0].split("?", 1)[0])
        if not bare:
            continue
        if bare.startswith(("/", "\\")) or DRIVE.match(bare) or target.lower().startswith("file:"):
            out["outside"].append(target)
            continue
        resolved = (path.parent / bare).resolve()
        if not resolved.is_relative_to(root):
            out["outside"].append(target)
        elif not resolved.exists():
            out["broken"].append(target)
    out["text_path"] = sorted({m.group(0) for m in TEXT_PATH.finditer(text)})
    return out


def collect(args: list[str], root: Path) -> list[Path]:
    files = []
    for arg in args:
        p = Path(arg)
        p = p if p.is_absolute() else Path.cwd() / p
        if p.is_dir():
            files += sorted(f for f in p.rglob("*") if f.suffix.lower() in SUFFIXES and f.is_file())
        elif p.is_file():
            files.append(p)
        else:
            raise FileNotFoundError(arg)
    return [f.resolve() for f in files]


def main(argv=None, root: Path = ROOT) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("paths", nargs="+")
    ap.add_argument("--allow-text-paths", action="store_true")
    a = ap.parse_args(argv)
    try:
        files = collect(a.paths, root)
    except FileNotFoundError as error:
        print(f"NOT_FOUND {error}")
        return 2
    results = [check_file(f, root) for f in files]
    summary = {"files": len(results), "links": sum(r["links"] for r in results),
               "broken": sum(len(r["broken"]) for r in results),
               "outside": sum(len(r["outside"]) for r in results),
               "text_path": sum(len(r["text_path"]) for r in results)}
    problems = [r for r in results if r["broken"] or r["outside"] or r["text_path"]]
    print(json.dumps({"summary": summary, "problems": problems}, ensure_ascii=False, indent=1))
    failed = summary["broken"] or summary["outside"] or (summary["text_path"] and not a.allow_text_paths)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
