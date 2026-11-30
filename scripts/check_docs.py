#!/usr/bin/env python3
"""Checks that `zensical build --strict` does not make.

Strict mode reports broken links and anchors between pages. It does not report
a nav entry without a file, a page that no menu reaches, or a link from the app
to a page that was renamed. This script covers those, and a few retired terms.

    uv run python scripts/check_docs.py              # before and after the build
    uv run python scripts/check_docs.py --phase pre  # nav, orphans, terms
    uv run python scripts/check_docs.py --phase post # app links against site/

Links from the app are recognised in four forms: `'docs/page.md'`, a URL of the
published site, a GitHub blob link, and a `docsUrl('page'[, 'anchor'])` call with
string literals (the anchor may be `undefined`), which may span lines. Limits: a
link built with a template placeholder (`${slug}`) or a `docsUrl()` call with a
non-literal page or anchor is not resolved, and is reported as an unchecked
mention; so is a bare `docs/page.md` in visible text, even next to a `docsUrl()`
link to the same page (label such a link without the `docs/` path); a call
through a member, with type arguments or under another name (`lib.docsUrl(`,
`docsUrl<T>(`, `import { docsUrl as d }`) is neither checked nor counted. A
source line that starts with `//`, `/*` or `*` is treated as a comment. Other
comments are read as code, so they can report a link that is not there: a JSX
comment (`{/* ... */}`), a `//` comment after code, and a line inside a block
comment that does not start with `*`. A GitHub blob link with `?plain=1` or a
line anchor (`#L10`) is reported as an error, not skipped. In the terms check,
a line that names "platform admin" is exempt as a whole. External links are not
checked here.

`pre` needs only the sources. `post` reads the built site, so run
`uv run zensical build --strict` first. Standard library only (Python 3.12+).
"""

from __future__ import annotations

import argparse
import re
import sys
import tomllib
from html.parser import HTMLParser
from pathlib import Path, PurePosixPath
from urllib.parse import unquote

# Retired wording. Each entry: (label, regex, flags). The role names changed to
# Owner, Member and Viewer; "platform admin" is a different, current role.
TERMS = [
    ("owner or admin", r"\bowners?\s*(?:,\s*)?(?:or|/)\s*admins?\b", re.IGNORECASE),
    ("space admin", r"\bspace[ -]admins?\b", re.IGNORECASE),
    ("project owner", r"\bproject[ -]owners?\b", re.IGNORECASE),
    ("Admin as a Space role (table row)", r"^\s*\|\s*Admin\s*\|", 0),
    ("Admin / Owner as Space roles", r"\bAdmin\s*/\s*Owner\b", 0),
]
# A line that names the platform role is fine.
TERMS_ALLOWED_LINE = re.compile(r"platform[ -]admin", re.IGNORECASE)
# Pages exempt from the terms check, relative to the docs directory, with the
# reason. The migration note describes the retired role on purpose.
TERMS_ALLOWED_FILES = {
    "development/membership-migration.md": "documents the retired Admin role and its migration",
}

OUTSIDE_MENU_HINT = (
    "Register it in `nav` in zensical.toml. If it should stay out of the menu, "
    "add it with a reason under [outside_menu] in scripts/docs-outside-menu.toml."
)
URL_CHARS = r"[^\s\"'`)<>${}\\]"


def load_config(root: Path) -> tuple[dict, Path, Path]:
    config = tomllib.loads((root / "zensical.toml").read_text(encoding="utf-8"))
    return config, root / config.get("docs_dir", "docs"), root / config.get("site_dir", "site")


def nav_targets(nav) -> list[str]:
    """Flatten the nav into page paths; external links are not pages."""
    found = []
    for item in nav:
        if isinstance(item, str):
            found.append(item)
        elif isinstance(item, dict):
            for value in item.values():
                found += nav_targets(value) if isinstance(value, list) else [value]
    return [t for t in found if "://" not in t and not t.startswith(("mailto:", "#"))]


def check_nav(config: dict, docs: Path, outside: dict[str, str]) -> list[str]:
    errors = []
    if "nav" not in config:
        return ["zensical.toml has no `nav`; the menu would be built from the file tree. Add one."]
    targets = nav_targets(config["nav"])
    for target in targets:
        if not (docs / target).is_file():
            errors.append(
                f"nav entry '{target}' has no file under {docs.name}/. "
                "Create the page or remove the entry from `nav` in zensical.toml."
            )
    pages = {p.relative_to(docs).as_posix() for p in docs.rglob("*.md")}
    for page in sorted(pages - set(targets) - set(outside)):
        errors.append(f"page {docs.name}/{page} is not in the menu. {OUTSIDE_MENU_HINT}")
    for page in sorted(set(outside) & set(targets)):
        errors.append(f"'{page}' is in the nav and in [outside_menu]. Remove it from [outside_menu].")
    for page in sorted(set(outside) - pages):
        errors.append(f"[outside_menu] lists '{page}', which does not exist. Remove the entry.")
    for page, reason in outside.items():
        if not str(reason).strip():
            errors.append(f"[outside_menu] entry '{page}' needs a reason.")
    return errors


def check_terms(docs: Path) -> list[str]:
    errors = []
    for path in sorted(docs.rglob("*.md")):
        rel = path.relative_to(docs).as_posix()
        if rel in TERMS_ALLOWED_FILES:
            continue
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if TERMS_ALLOWED_LINE.search(line):
                continue
            for label, pattern, flags in TERMS:
                if re.search(pattern, line, flags):
                    errors.append(
                        f"{docs.name}/{rel}:{number}: retired term '{label}'. Space roles are "
                        "Owner, Member and Viewer; write 'Platform Admin' for the platform role."
                    )
    return errors


class IdCollector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.ids: set[str] = set()

    def handle_starttag(self, tag, attrs):
        for name, value in attrs:
            if name == "id" or (name == "name" and tag == "a"):
                self.ids.add(value or "")


def page_ids(html_file: Path, cache: dict[Path, set[str]]) -> set[str]:
    if html_file not in cache:
        collector = IdCollector()
        collector.feed(html_file.read_text(encoding="utf-8"))
        cache[html_file] = collector.ids
    return cache[html_file]


# `docsUrl('page')` or `docsUrl('page', 'anchor')` with string literals, as in
# frontend/src/lib/docsUrl.ts. The anchor may also be `undefined`; a third
# argument (the version) may follow only after it. Any other second argument
# (a constant, a template) leaves the call unmatched, so it counts as unchecked.
DOCS_URL_CALL = re.compile(
    r"(?<![\w.$])docsUrl\s*\(\s*(['\"`])([^'\"`$\\]*)\1\s*"
    r"(?:,\s*)?(?:\)|,\s*(?:(['\"`])([^'\"`$\\]*)\3|undefined)\s*[,)])"
)
# Every call, literal or not, for the raw count; the definition is not a call.
DOCS_URL_MENTION = r"(?<![\w.$])(?<!function )docsUrl\s*\("


def app_links(frontend: Path, site_url: str, repo_url: str):
    """Yield (file, line number, kind, docs page path, anchor) for each link to the docs."""
    end = r"(?=[\s\"'`)<>]|$)"
    patterns = [(re.compile(rf"[\"'`]docs/({URL_CHARS}+?\.md)(?:#({URL_CHARS}*))?[\"'`]"), "md")]
    if site_url.strip():
        site = re.escape(site_url.rstrip("/"))
        patterns.append((re.compile(rf"{site}/([^\s\"'`)<>${{}}\\?#]*?)(?:\?[^\s\"'`)<>#]*)?(?:#({URL_CHARS}*))?{end}"), "url"))
    if repo_url.strip():
        repo = re.escape(repo_url.rstrip("/"))
        patterns.append((re.compile(rf"{repo}/(?:blob|tree)/[\w.-]+/docs/({URL_CHARS}+?\.md)(?:#({URL_CHARS}*))?{end}"), "md"))
    lines_by_file: dict[Path, list[tuple[int, str]]] = {}
    for path, number, line in source_lines(frontend):
        lines_by_file.setdefault(path, []).append((number, line))
        for pattern, kind in patterns:
            for match in pattern.finditer(line):
                target, anchor = match.group(1), match.group(2)
                yield path, number, kind, target, unquote(anchor) if anchor else anchor
    for path, lines in lines_by_file.items():
        text = "\n".join(line for _, line in lines)  # a call may span lines
        for match in DOCS_URL_CALL.finditer(text):
            number = lines[text.count("\n", 0, match.start())][0]
            anchor = (match.group(4) or "").removeprefix("#") or None
            yield path, number, "page", match.group(2), anchor


def source_lines(frontend: Path):
    """Yield (file, line number, text) for the app's code lines, without tests and comments."""
    for path in sorted(frontend.rglob("*")):
        if path.suffix not in {".ts", ".tsx"} or ".test." in path.name or "__tests__" in path.parts:
            continue
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if not line.lstrip().startswith(("//", "*", "/*")):
                yield path, number, line


def raw_link_count(frontend: Path, site_url: str, repo_url: str) -> int:
    """Count every mention of the docs in the app, with a pattern much looser than app_links().

    This is the invariant behind the link check: if the strict extractor finds fewer
    links than there are mentions, some link has a shape the extractor does not know,
    and it would go unchecked.
    """
    forms = [r"(?<![\w/.-])docs/[\w./-]*\.md"]
    if site_url.strip():
        forms.insert(0, re.escape(site_url.rstrip("/")) + "/")
    if repo_url.strip():
        forms.insert(0, re.escape(repo_url.rstrip("/")) + r"/(?:blob|tree)/[\w.-]+/docs/")
    pattern = re.compile("|".join(forms))
    count = 0
    text_by_file: dict[Path, list[str]] = {}
    for path, _, line in source_lines(frontend):
        count += len(pattern.findall(line))
        text_by_file.setdefault(path, []).append(line)
    # Read calls across lines, as app_links() does, so `docsUrl` and its `(` on
    # different lines still count.
    mention = re.compile(DOCS_URL_MENTION)
    return count + sum(len(mention.findall("\n".join(lines))) for lines in text_by_file.values())


def built_page(site: Path, kind: str, target: str) -> Path:
    """Where the generated file for a docs path or a published URL path lives.

    A URL path that names a file (`page/index.html`, `assets/logo.png`) must exist as
    written; Zensical builds `page.md` as `page/index.html`, so `page.html` is a 404.
    """
    if kind == "url":
        target = unquote(target)
        named = site / target.lstrip("/")
        if not target.endswith("/") and PurePosixPath(target).suffix and not (named / "index.html").is_file():
            return named  # a file, or a directory page whose name has a dot (`guide/v1.2`)
    if kind == "page":  # normalised as docsUrl() does
        target = re.sub(r"(^|/)index$", r"\1", target.lstrip("/").removesuffix(".md"))
    if kind == "md":
        stem = PurePosixPath(target).with_suffix("")
        target = "" if stem.as_posix() == "index" else stem.as_posix().removesuffix("/index")
    target = target.strip("/")
    return site / target / "index.html" if target else site / "index.html"


def check_app_links(
    config: dict, root: Path, site: Path, frontend: Path
) -> list[str]:
    if not site.is_dir():
        return [f"{site} does not exist. Build the site first: uv run zensical build --strict"]
    if not frontend.is_dir():
        return [f"{frontend} does not exist; pass the app sources with --frontend."]
    site_url, repo_url = config.get("site_url", ""), config.get("repo_url", "")
    errors, cache, found = [], {}, 0
    for path, number, kind, target, anchor in app_links(frontend, site_url, repo_url):
        found += 1
        where = f"{path.relative_to(root).as_posix()}:{number}"
        html_file = built_page(site, kind, target)
        if not html_file.resolve().is_relative_to(site.resolve()) or not html_file.is_file():
            errors.append(
                f"{where}: the app links to docs page '{target}', which is not in the built "
                "site. Restore the page or update the link; a URL the app shows must keep working."
            )
        elif anchor and html_file.suffix.lower() == ".html" and anchor not in page_ids(html_file, cache):
            errors.append(
                f"{where}: the app links to '{target}#{anchor}', but the built page has no "
                "such anchor. Restore the heading or update the link."
            )
    raw = raw_link_count(frontend, site_url, repo_url)
    if found == 0 or found < raw:
        errors.append(
            f"recognised {found} docs link(s) in {frontend.name}/ but it mentions the docs {raw} "
            "time(s), so some links are not being checked. If a link has a new shape (for example "
            "built from a template placeholder), make it a plain string or teach app_links() the shape."
        )
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Docs checks beyond zensical build --strict.")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--phase", choices=["pre", "post", "all"], default="all")
    parser.add_argument("--site", type=Path, help="built site directory (default: site_dir)")
    parser.add_argument("--frontend", type=Path, help="app sources (default: <root>/frontend/src)")
    parser.add_argument("--outside-menu", type=Path, help="default: <root>/scripts/docs-outside-menu.toml")
    args = parser.parse_args(argv)

    root = args.root.resolve()
    config, docs, default_site = load_config(root)
    errors: list[str] = []
    if args.phase in {"pre", "all"}:
        listing = args.outside_menu or root / "scripts" / "docs-outside-menu.toml"
        outside = {}
        if listing.is_file():
            outside = tomllib.loads(listing.read_text(encoding="utf-8")).get("outside_menu", {})
        errors += check_nav(config, docs, outside) + check_terms(docs)
    if args.phase in {"post", "all"}:
        errors += check_app_links(
            config,
            root,
            (args.site or default_site).resolve(),
            (args.frontend or root / "frontend" / "src").resolve(),
        )
    for error in errors:
        print(f"error: {error}", file=sys.stderr)
    print(f"check_docs: {len(errors)} problem(s)", file=sys.stderr if errors else sys.stdout)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
