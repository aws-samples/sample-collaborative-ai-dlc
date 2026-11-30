"""Tests for scripts/check_docs.py. Run: uv run python -m unittest discover -s scripts/test -p 'test_*.py'"""

import contextlib
import importlib.util
import io
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
FIXTURES = HERE / "fixtures" / "docs-check"

spec = importlib.util.spec_from_file_location("check_docs", ROOT / "scripts" / "check_docs.py")
check_docs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_docs)

SITE_URL = "https://example.github.io/proj/"
REPO_URL = "https://github.com/example/proj"
CONFIG = f'site_name = "t"\nsite_url = "{SITE_URL}"\nrepo_url = "{REPO_URL}"\n'


def write(root: Path, files: dict[str, str]) -> Path:
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return root


class Project(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)

    def project(self, nav: str, files: dict[str, str], outside: str = "") -> Path:
        write(self.root, {"zensical.toml": CONFIG + f"nav = {nav}\n"})
        write(self.root, {f"docs/{k}": v for k, v in files.items()})
        if outside:
            write(self.root, {"scripts/docs-outside-menu.toml": outside})
        return self.root

    def run_cli(self, *args: str) -> tuple[int, str]:
        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            code = check_docs.main(["--root", str(self.root), *args])
        return code, err.getvalue()


class NavTests(Project):
    def test_nav_target_without_file_fails_and_names_the_entry(self):
        self.project('["index.md", { "Roadmap" = "roadmap/index.md" }]', {"index.md": "# Home\n"})
        code, err = self.run_cli("--phase", "pre")
        self.assertEqual(code, 1)
        self.assertIn("roadmap/index.md", err)
        self.assertIn("zensical.toml", err)

    def test_nested_nav_and_external_links(self):
        self.project(
            '[{ "A" = ["index.md", { "B" = ["b/page.md"] }] }, { "Ext" = "https://example.com/x" }]',
            {"index.md": "# H\n", "b/page.md": "# P\n"},
        )
        self.assertEqual(self.run_cli("--phase", "pre")[0], 0)

    def test_new_page_outside_nav_fails_and_says_how_to_register_it(self):
        self.project('["index.md"]', {"index.md": "# H\n", "new/page.md": "# N\n"})
        code, err = self.run_cli("--phase", "pre")
        self.assertEqual(code, 1)
        self.assertIn("docs/new/page.md", err)
        self.assertIn("`nav` in zensical.toml", err)
        self.assertIn("scripts/docs-outside-menu.toml", err)

    def test_outside_menu_entry_with_reason_passes(self):
        self.project(
            '["index.md"]',
            {"index.md": "# H\n", "dev/notes.md": "# N\n"},
            '[outside_menu]\n"dev/notes.md" = "design record"\n',
        )
        self.assertEqual(self.run_cli("--phase", "pre")[0], 0)

    def test_outside_menu_list_must_stay_honest(self):
        self.project(
            '["index.md", "dev/notes.md"]',
            {"index.md": "# H\n", "dev/notes.md": "# N\n", "dev/other.md": "# O\n"},
            '[outside_menu]\n"dev/notes.md" = "listed and in nav"\n"dev/other.md" = " "\n"gone.md" = "deleted"\n',
        )
        _, err = self.run_cli("--phase", "pre")
        self.assertIn("'dev/notes.md' is in the nav and in [outside_menu]", err)
        self.assertIn("'dev/other.md' needs a reason", err)
        self.assertIn("lists 'gone.md', which does not exist", err)

    def test_missing_nav_and_mailto_entries(self):
        write(self.root, {"zensical.toml": CONFIG, "docs/index.md": "# H\n"})
        self.assertIn("no `nav`", self.run_cli("--phase", "pre")[1])
        self.project('["index.md", { "Mail" = "mailto:a@example.com" }]', {"index.md": "# H\n"})
        self.assertEqual(self.run_cli("--phase", "pre")[0], 0)

    def test_repository_nav_has_no_problems(self):
        config, docs, _ = check_docs.load_config(ROOT)
        outside = check_docs.tomllib.loads(
            (ROOT / "scripts" / "docs-outside-menu.toml").read_text(encoding="utf-8")
        )["outside_menu"]
        self.assertEqual(check_docs.check_nav(config, docs, outside), [])


class TermsTests(Project):
    def terms(self, text: str, name: str = "guide.md") -> list[str]:
        self.project(f'["index.md", "{name}"]', {"index.md": "# H\n", name: text})
        return check_docs.check_terms(self.root / "docs")

    def test_retired_terms_are_found(self):
        for text in [
            "An owner or admin can do this.",
            "Owner / Admin picks it.",
            "Ask the Space Admin.",
            "The project owner decides.",
            "| Admin      | Yes |",
            "| Admin / Owner | Yes |",
            "An owner, or admin, decides.",
        ]:
            with self.subTest(text=text):
                self.assertEqual(len(self.terms(text)), 1)

    def test_current_wording_passes(self):
        for text in [
            "A Platform Admin sets this. Space Owners manage members.",
            "Only a platform-admin may do this. An owner or admin of the platform admin group.",
            "Open **Admin → Trackers**. Run `aws cognito-idp admin-create-user`.",
            "| Owner | Yes |",
        ]:
            with self.subTest(text=text):
                self.assertEqual(self.terms(text), [])

    def test_only_the_migration_note_is_exempt(self):
        self.project(
            '["index.md"]',
            {
                "index.md": "# H\n",
                "development/membership-migration.md": "Existing space Admins become Owners.\n",
                "using-the-platform/projects.md": "An owner or admin.\n",
            },
        )
        (error,) = check_docs.check_terms(self.root / "docs")
        self.assertIn("docs/using-the-platform/projects.md:1", error)

    def test_message_names_file_line_and_replacement(self):
        (error,) = self.terms("ok\nspace admin here\n")
        self.assertIn("docs/guide.md:2", error)
        self.assertIn("Owner, Member and Viewer", error)


class AppLinkTests(Project):
    PAGE = '<h2 id="domains">Domains</h2><a name="legacy"></a>'

    def setUp(self):
        super().setUp()
        self.project('["index.md"]', {"index.md": "# H\n"})
        write(
            self.root,
            {
                "site/index.html": "<h1 id='home'>x</h1>",
                "site/guide/page/index.html": self.PAGE,
                "site/guide/index.html": "<h1 id='guide'>g</h1>",
                "site/assets/logo.png": "png",
                "site/assets/a b.png": "png",
                "site/guide/v1.2/index.html": "<h1 id='v'>v</h1>",
                "outside/index.html": "<h1>outside the site</h1>",
            },
        )

    def links(self, source: str, name: str = "frontend/src/Card.tsx") -> list[str]:
        write(self.root, {name: source})
        config, _, site = check_docs.load_config(self.root)
        return check_docs.check_app_links(config, self.root, site, self.root / "frontend/src")

    def test_valid_links_in_all_three_forms_pass(self):
        source = (
            f'const a = "{SITE_URL}guide/page/#domains";\n'
            f'const b = `{REPO_URL}/blob/main/docs/guide/page.md#legacy`;\n'
            "const c = 'docs/guide/index.md';\n"
            f"const d = '{SITE_URL}';\n"
            f"const e = '{REPO_URL}/blob/main/docs/index.md#home';\n"
        )
        self.assertEqual(self.links(source), [])

    def test_missing_page_fails_with_file_and_line(self):
        (error,) = self.links(f'x\nconst a = "{SITE_URL}guide/renamed/";\n')
        self.assertIn("frontend/src/Card.tsx:2", error)
        self.assertIn("guide/renamed/", error)

    def test_missing_anchor_fails(self):
        (error,) = self.links(f'const a = "{SITE_URL}guide/page/#gone";\n')
        self.assertIn("guide/page/#gone", error)

    def test_blob_link_with_missing_anchor_and_bare_path_with_missing_page(self):
        errors = self.links(
            f"const a = '{REPO_URL}/blob/main/docs/guide/page.md#gone';\nconst b = 'docs/nope.md';\n"
        )
        self.assertEqual(len(errors), 2)

    def test_query_punctuation_assets_and_encoded_anchors(self):
        source = (
            f'const a = "{SITE_URL}guide/page/?utm=1#domains";\n'
            f"// not a link: {SITE_URL}guide/page/.\n"
            f"const b = `{SITE_URL}assets/logo.png`;\n"
            f"const c = '{SITE_URL}guide/page/#do%6Dains';\n"
        )
        self.assertEqual(self.links(source), [])

    def test_explicit_html_pages_and_their_anchors_are_checked(self):
        source = (
            f'const a = "{SITE_URL}guide/page/index.html#domains";\n'
            f"const b = '{SITE_URL}assets/logo.png#x';\n"
            f"const c = '{SITE_URL}assets/a%20b.png';\n"
            f"const d = '{SITE_URL}guide/v1.2';\n"
        )
        self.assertEqual(self.links(source), [])
        (error,) = self.links(f'const a = "{SITE_URL}guide/page/index.html#gone";\n')
        self.assertIn("guide/page/index.html#gone", error)
        (error,) = self.links(f'const a = "{SITE_URL}using-the-platform/deleted.html";\n')
        self.assertIn("using-the-platform/deleted.html", error)

    def test_files_named_in_a_url_must_exist_in_the_site(self):
        # Zensical builds page.md as page/index.html: page.html and page.md are 404s.
        source = (
            f"const a = '{SITE_URL}assets/gone.png';\n"
            f"const b = '{SITE_URL}guide/page.html';\n"
            f"const c = '{SITE_URL}guide/page.md';\n"
            f"const d = '{SITE_URL}../outside/index.html';\n"
        )
        errors = self.links(source)
        self.assertEqual(len(errors), 4, errors)
        for line in range(1, 5):
            self.assertTrue(any(f"Card.tsx:{line}:" in e for e in errors), (line, errors))

    def test_unrelated_paths_are_not_docs_links_when_urls_are_unset(self):
        write(self.root, {"zensical.toml": 'site_name = "t"\nnav = ["index.md"]\n'})
        errors = self.links("fetch('/api/x'); const h = '/health';\n")
        self.assertEqual(len(errors), 1)
        self.assertIn("recognised 0 docs link(s)", errors[0])
        self.assertNotIn("api/x", errors[0])

    def test_no_links_at_all_fails(self):
        (error,) = self.links("const a = 1;\n")
        self.assertIn("recognised 0 docs link(s)", error)

    def test_link_shape_the_extractor_misses_fails(self):
        source = (
            f'const ok = "{SITE_URL}guide/page/";\n'
            f"const slug = (s: string) => `{SITE_URL}guide/${{s}}/`;\n"
        )
        (error,) = self.links(source)
        self.assertIn("recognised 1 docs link(s)", error)
        self.assertIn("mentions the docs 2 time(s)", error)

    def test_docs_url_calls_are_checked_like_links(self):
        source = (
            "const a = docsUrl('guide/page', 'domains');\n"
            "const b = docsUrl(\n  'guide/page.md',\n  '#legacy',\n);\n"
            'const c = docsUrl("guide/", undefined, version);\n'
            "const d = docsUrl('index');\n"
        )
        self.assertEqual(self.links(source), [])

    def test_docs_url_with_missing_anchor_or_page_fails(self):
        source = (
            "x\nconst a = docsUrl('guide/page', 'gone');\n"
            "const b = docsUrl(\n  'guide/renamed',\n  'domains',\n);\n"
        )
        errors = self.links(source)
        self.assertEqual(len(errors), 2, errors)
        self.assertIn("Card.tsx:2:", errors[0])
        self.assertIn("guide/page#gone", errors[0])
        self.assertIn("Card.tsx:3:", errors[1])
        self.assertIn("guide/renamed", errors[1])

    def test_docs_url_with_a_non_literal_argument_fails(self):
        source = (
            "const PAGE = 'guide/page';\n"
            "export function docsUrl(path: string) {}\n"
            "const a = docsUrl('guide/page');\n"
            "const b = docsUrl(PAGE);\n"
            "const c = docsUrl(`guide/${slug}`);\n"
        )
        (error,) = self.links(source)
        self.assertIn("recognised 1 docs link(s)", error)
        self.assertIn("mentions the docs 3 time(s)", error)

    def test_docs_url_with_a_non_literal_anchor_fails(self):
        source = (
            "const a = docsUrl('guide/page', ANCHOR);\n"
            "const b = docsUrl('guide/page', `${anchor}`);\n"
            "const c = docsUrl('guide/page', undefined, version);\n"
            "const d = docsUrl('guide/page',\n);\n"
        )
        (error,) = self.links(source)
        self.assertIn("recognised 2 docs link(s)", error)
        self.assertIn("mentions the docs 4 time(s)", error)

    def test_visible_docs_path_next_to_a_docs_url_link_is_unchecked(self):
        source = "const a = <a href={docsUrl('guide/page')}>docs/guide/page.md</a>;\n"
        (error,) = self.links(source)
        self.assertIn("recognised 1 docs link(s)", error)
        self.assertIn("mentions the docs 2 time(s)", error)
        self.assertEqual(self.links("const a = <a href={docsUrl('guide/page')}>guide/page.md</a>;\n"), [])

    def test_docs_url_with_the_parenthesis_on_the_next_line_is_counted(self):
        source = (
            "const a = docsUrl('guide/page');\n"
            "const b = docsUrl\n  (PAGE);\n"
        )
        (error,) = self.links(source)
        self.assertIn("recognised 1 docs link(s)", error)
        self.assertIn("mentions the docs 2 time(s)", error)

    def test_missing_frontend_dir_fails(self):
        config, _, site = check_docs.load_config(self.root)
        (error,) = check_docs.check_app_links(config, self.root, site, self.root / "nowhere")
        self.assertIn("--frontend", error)

    def test_relative_frontend_path_is_accepted(self):
        write(self.root, {"frontend/src/Card.tsx": f'const a = "{SITE_URL}guide/page/";\n'})
        code, _ = self.run_cli("--phase", "post", "--frontend", str(self.root / "frontend/../frontend/src"))
        self.assertEqual(code, 0)

    def test_comments_and_test_files_are_not_checked(self):
        ok = f"const ok = '{SITE_URL}guide/';\n"
        self.assertEqual(self.links(ok + "// see docs/missing.md\n * docs/missing.md\n"), [])
        write(self.root, {"frontend/src/Card.test.tsx": "const a = 'docs/missing.md';\n"})
        self.assertEqual(self.links(ok), [])

    def test_unbuilt_site_says_how_to_build(self):
        shutil.rmtree(self.root / "site")
        code, err = self.run_cli("--phase", "post")
        self.assertEqual(code, 1)
        self.assertIn("zensical build --strict", err)

    def test_repository_links_resolve_in_the_built_site(self):
        site = ROOT / "site"
        if not site.is_dir():
            self.skipTest("site/ is not built; run zensical build --strict first")
        config, _, _ = check_docs.load_config(ROOT)
        links = list(check_docs.app_links(ROOT / "frontend/src", config["site_url"], config["repo_url"]))
        self.assertTrue(links, "no docs links were found in frontend/src")
        self.assertEqual(check_docs.check_app_links(config, ROOT, site, ROOT / "frontend/src"), [])


class FixtureTests(unittest.TestCase):
    def test_broken_fixture_fails_every_pre_check(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            code = check_docs.main(["--root", str(FIXTURES / "broken"), "--phase", "pre"])
        self.assertEqual(code, 1)
        for expected in ["roadmap/index.md", "docs/orphan.md", "space admin"]:
            self.assertIn(expected, err.getvalue())


@unittest.skipUnless(shutil.which("zensical"), "zensical is not installed (use uv run)")
class StrictBuildTests(unittest.TestCase):
    """The gate itself: if a Zensical upgrade stops failing on these, this breaks first."""

    def build(self, source: Path, *extra: str):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        project = Path(tmp.name) / "project"
        shutil.copytree(source, project)
        result = subprocess.run(
            ["zensical", "build", *extra], cwd=project, capture_output=True, text=True, timeout=120
        )
        return project, result

    def test_broken_link_and_anchor_fail_strict(self):
        _, result = self.build(FIXTURES / "broken-links", "--strict")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_same_fixture_builds_without_strict(self):
        _, result = self.build(FIXTURES / "broken-links")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_fixed_links_pass_strict(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        project = Path(tmp.name)
        shutil.copytree(FIXTURES / "broken-links", project, dirs_exist_ok=True)
        (project / "docs" / "index.md").write_text("# Home\n\n[ok](other.md)\n", encoding="utf-8")
        result = subprocess.run(
            ["zensical", "build", "--strict"], cwd=project, capture_output=True, text=True, timeout=120
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_pages_carry_an_edit_link_to_main(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        project = Path(tmp.name)
        shutil.copy(ROOT / "zensical.toml", project / "zensical.toml")
        (project / "docs" / "guide").mkdir(parents=True)
        (project / "docs" / "index.md").write_text("# Home\n", encoding="utf-8")
        (project / "docs" / "guide" / "page.md").write_text("# Page\n", encoding="utf-8")
        config = (project / "zensical.toml").read_text(encoding="utf-8")
        nav_start, nav_end = config.index("nav = ["), config.index("\n]\n", config.index("nav = [")) + 3
        (project / "zensical.toml").write_text(
            config[:nav_start] + 'nav = ["index.md", "guide/page.md"]\n' + config[nav_end:],
            encoding="utf-8",
        )
        result = subprocess.run(
            ["zensical", "build"], cwd=project, capture_output=True, text=True, timeout=120
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        html = (project / "site" / "guide" / "page" / "index.html").read_text(encoding="utf-8")
        self.assertIn(
            "https://github.com/aws-samples/sample-collaborative-ai-dlc/edit/main/docs/guide/page.md", html
        )


if __name__ == "__main__":
    unittest.main()
