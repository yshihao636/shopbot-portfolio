"""Build the static portfolio, PRD, cases and recorded demo into a fresh empty directory."""
from html import escape
import re
import subprocess
from urllib.parse import unquote, urlsplit
import argparse
import os
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_OUT = (HERE / "dist").resolve()
REPO_ROOT = HERE.parent.resolve()
FILES = {"index.html": "index.html", "prototype/index.html": "prototype/index.html"}
DIRS = {"prototype/assets": "prototype/assets", "prototype/pages": "prototype/pages"}


def validate_path(path: Path) -> None:
    if str(path).replace("\\", "/").startswith(("//?/", "//./")) or (path.drive and not path.root):
        raise ValueError(f"unsupported Windows path: {path}")
    for part in path.parts[1:] if path.anchor else path.parts:
        if part == "..":
            continue
        if (any(c in '<>:"|?*' or ord(c) < 32 for c in part)
                or (os.name == "nt" and (part.endswith((" ", ".")) or Path(part).is_reserved()))):
            raise ValueError(f"invalid path component: {part!r}")


def within(path: Path, root: Path) -> bool:
    if Path(os.path.normcase(path)).is_relative_to(os.path.normcase(root)):
        return True
    # Existing ancestors can also name the same directory via a Windows short name.
    return os.name == "nt" and root.exists() and any(
        p.exists() and os.path.samefile(p, root) for p in (path, *path.parents)
    )


def linked(path: Path) -> bool:
    return path.is_symlink() or (sys.platform == "win32" and path.is_junction())


def validate_products(out: Path) -> None:
    files = {Path(dst) for dst in FILES.values()}
    dirs = {parent for file in files for parent in file.parents}
    for src, dst in DIRS.items():
        source = HERE / src
        dirs.add(Path(dst))
        for item in source.rglob("*"):
            (dirs if item.is_dir() else files).add(Path(dst) / item.relative_to(source))

    def failed(error):
        raise ValueError(f"cannot inspect output directory: {error}") from error

    for root, subdirs, names in os.walk(out, onerror=failed, followlinks=False):
        for name in subdirs + names:
            item = Path(root) / name
            rel = item.relative_to(out)
            if linked(item) or not ((rel in dirs and item.is_dir()) or (rel in files and item.is_file())):
                raise ValueError(f"unexpected output entry: {item}")


def build(out: Path, *, default_out: Path = DEFAULT_OUT, repo_root: Path = REPO_ROOT) -> int:
    raw_out = out
    validate_path(raw_out)
    for path in (raw_out, *raw_out.absolute().parents):
        if linked(path) or (path.exists() and not path.is_dir()):
            raise ValueError(f"expected a directory without links: {path}")
    out = raw_out.resolve()
    validate_path(out)
    repo_root = repo_root.resolve()
    # A dist link resolved at import time must never grant permission to clean its destination.
    default_path = HERE / "dist" if default_out is DEFAULT_OUT else default_out
    dedicated = out == default_path.resolve() and not any(
        linked(path) for path in (default_path, *default_path.absolute().parents)
    )
    if (out == out.parent or within(HERE, out) or within(repo_root, out)
            or (within(out, repo_root) and not dedicated)):
        raise ValueError(f"unsafe output directory: {out}")
    if out.exists() and any(out.iterdir()):
        if not dedicated:
            raise ValueError(f"output directory must be empty: {out}")
        validate_products(out)
        shutil.rmtree(out)
    for src, dst in FILES.items():
        (out / dst).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(HERE / src, out / dst)
    for src, dst in DIRS.items():
        shutil.copytree(HERE / src, out / dst)
    return sum(1 for p in out.rglob("*") if p.is_file())


def article(source: Path, target: Path, prefix: str) -> None:
    html = subprocess.check_output([
        "pandoc", "-f", "gfm-raw_html", "-t", "html5", "--wrap=none", "--syntax-highlighting=none", str(source)
    ]).decode("utf8")

    def local(match):
        href, body = match.groups()
        link = urlsplit(href)
        if link.scheme in {"http", "https"} or href.startswith("#"):
            return match[0]
        path = (source.parent / unquote(link.path)).resolve()
        if path.parent == HERE / "cases" and path.suffix == ".md" and path.is_file():
            return f'<a href="{prefix}cases/{path.stem}.html">{body}</a>'
        if path == REPO_ROOT / "shopbot 智能客服PRD.md":
            return f'<a href="{prefix}prd.html">{body}</a>'
        return body

    html = re.sub(r'<a href="([^"]+)"[^>]*>(.*?)</a>', local, html, flags=re.S)
    title = escape(source.read_text(encoding="utf8").splitlines()[0].lstrip("# "))
    target.write_text(f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="{prefix}site.css"><title>{title} · ShopBot</title></head>
<body><header><nav><a class="wordmark" href="{prefix}index.html">ShopBot</a>
<a href="{prefix}replay/index.html">回放</a><a href="{prefix}prototype/index.html">原型</a>
<a href="{prefix}cases/exp13.html">实验 13</a><a href="{prefix}prd.html">PRD</a></nav></header>
<main class="reader"><article>{html}</article><footer><a href="{prefix}index.html">← 返回首页</a>
<a href="{prefix}cases/economics.html">查看 SQL 漏斗 →</a></footer></main></body></html>""", encoding="utf8")


def publish(target: Path) -> int:
    # Full artifacts include hashed asset names. Never clean or reuse a previous output.
    validate_path(target)
    if not any(linked(p) for p in (target, *target.absolute().parents)) and target.is_dir() and any(target.iterdir()):
        raise ValueError(f"output directory must be empty: {target}")
    build(target)
    out = target.resolve()
    shutil.copyfile(HERE / "site.css", out / "site.css")
    for path in out.rglob("*.html"):
        text = path.read_text(encoding="utf8")
        text = re.sub(r'(href="(?:\.\./)*cases/[\w-]+)\.md"', r'\1.html"', text)
        text = text.replace('../shopbot%20智能客服PRD.md', 'prd.html').replace(
            '../prototype/demo/web/index.html', 'replay/index.html')
        path.write_text(text, encoding="utf8")
    (out / "cases").mkdir()
    for page in (HERE / "cases").glob("*.md"):
        article(page, out / "cases" / (page.stem + ".html"), "../")
    article(REPO_ROOT / "shopbot 智能客服PRD.md", out / "prd.html", "")
    demo = REPO_ROOT / "prototype/demo"
    subprocess.run(["node", "node_modules/vite/bin/vite.js", "build", "--config", "web/vite.config.ts",
                    "--mode", "portfolio", "--base", "./", "--outDir", str(out / "replay")],
                   cwd=demo, check=True)
    return sum(1 for p in out.rglob("*") if p.is_file())


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("out", type=Path, nargs="?", default=HERE / "dist")
    target = parser.parse_args(argv).out
    try:
        count = publish(target)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f"build_site: {error}", file=sys.stderr)
        return 2
    print(f"site={target.resolve()} files={count}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
