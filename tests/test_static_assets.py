"""Page JS/CSS lives in static files, not inline in the templates."""
import os
import re
from pathlib import Path

import pytest

TEMPLATES = Path("src/sale_monitor/web/templates")
STATIC = Path("src/sale_monitor/web/static")


def _app(tmp_path):
    for k, v in {
        "HISTORY_DB": str(tmp_path / "h.db"),
        "STATE_FILE": str(tmp_path / "s.json"),
        "CONFIG_FILE": str(tmp_path / "c.json"),
        "PRODUCTS_CSV": str(tmp_path / "p.csv"),
    }.items():
        os.environ[k] = v
    from sale_monitor.web.app import create_app
    app = create_app()
    app.config["TESTING"] = True
    return app


def test_templates_carry_no_large_inline_scripts():
    for tpl in TEMPLATES.glob("*.html"):
        html = tpl.read_text()
        for block in re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", html, re.S):
            lines = block.count("\n")
            assert lines <= 30, f"{tpl.name}: {lines}-line inline script"


def test_every_referenced_asset_exists(tmp_path):
    app = _app(tmp_path)
    client = app.test_client()
    pages = ["/", "/manage", "/alerts", "/failures", "/savings", "/settings",
             "/product/detail"]
    seen = 0
    for page in pages:
        html = client.get(page).get_data(as_text=True)
        for url in re.findall(r'(?:src|href)="(/static/[^"]+)"', html):
            path, _, query = url.partition("?")
            assert (STATIC / path[len("/static/"):]).exists(), f"{page} -> {url}"
            resp = client.get(url)
            assert resp.status_code == 200, f"{url} -> {resp.status_code}"
            seen += 1
    assert seen > 0


def test_asset_urls_are_versioned(tmp_path):
    html = _app(tmp_path).test_client().get("/").get_data(as_text=True)
    assets = re.findall(r'(?:src|href)="(/static/(?:js|css)/[^"]+)"', html)
    assert assets, "no versioned static assets on the dashboard"
    for url in assets:
        assert re.search(r"\?v=\d+$", url), url


def test_version_changes_when_a_file_changes(tmp_path, monkeypatch):
    app = _app(tmp_path)
    with app.test_request_context("/"):
        asset = app.jinja_env.globals["asset"]
        first = asset("js/app.js")
        target = STATIC / "js/app.js"
        stat = target.stat()
        try:
            os.utime(target, (stat.st_atime, stat.st_mtime + 60))
            assert asset("js/app.js") != first
        finally:
            os.utime(target, (stat.st_atime, stat.st_mtime))


def test_missing_asset_still_renders_a_url(tmp_path):
    app = _app(tmp_path)
    with app.test_request_context("/"):
        url = app.jinja_env.globals["asset"]("js/does-not-exist.js")
        assert url.endswith("js/does-not-exist.js")


@pytest.mark.parametrize("name", [
    "js/app.js", "js/api-key.js", "js/tracking-params.js", "js/index.js",
    "js/manage.js", "js/product-detail.js", "js/retailers.js", "js/settings.js",
    "css/app.css", "css/index.css",
])
def test_extracted_assets_are_present_and_jinja_free(name):
    src = (STATIC / name).read_text(encoding="utf-8")
    assert src.strip()
    # Jinja is not evaluated in static files; anything left would be a bug.
    assert "{{" not in src and "{%" not in src, name


class TestNoDuplicateGlobals:
    """Two scripts on one page must not define the same global function.

    They did: `formatPrice`, `escapeHtml` and `timeAgo` each existed in
    `app.js` *and* a page script with different bodies, so whichever loaded
    last silently won.
    """

    #: Loaded on every page, in this order, before the page script.
    SHARED = ["app.js", "api-key.js", "tracking-params.js"]

    @staticmethod
    def _top_level_functions(name):
        src = (STATIC / "js" / name).read_text(encoding="utf-8")
        return set(re.findall(
            r"^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(", src, re.M))

    def test_shared_scripts_do_not_collide_with_each_other(self):
        seen = {}
        for name in self.SHARED:
            for fn in self._top_level_functions(name):
                assert fn not in seen, f"{fn} defined in both {seen[fn]} and {name}"
                seen[fn] = name

    @pytest.mark.parametrize("page", [
        "index.js", "manage.js", "product-detail.js", "alerts.js",
        "failures.js", "savings.js", "settings.js", "compare.js", "retailers.js",
    ])
    def test_page_script_does_not_shadow_a_shared_global(self, page):
        shared = set()
        for name in self.SHARED:
            shared |= self._top_level_functions(name)
        clashes = sorted(self._top_level_functions(page) & shared)
        assert clashes == [], f"{page} redefines shared global(s): {clashes}"

    def test_shared_helpers_live_in_app_js(self):
        """The consolidated helpers must not drift back into page scripts."""
        app = self._top_level_functions("app.js")
        for fn in ("formatPrice", "escapeHtml", "timeAgo", "getMerchant",
                   "parseUtcIso", "isMobile", "fontSizeForDevice"):
            assert fn in app, f"{fn} is no longer defined in app.js"

    def test_format_price_guards_nan(self):
        """The surviving implementation must be the strict one."""
        src = (STATIC / "js" / "app.js").read_text(encoding="utf-8")
        body = src[src.index("function formatPrice"):]
        body = body[:body.index("\n}")]
        assert "isNaN" in body, "formatPrice lost its NaN guard in the merge"


class TestComparePage:
    """The template and its script existed with no route to reach them."""

    def test_compare_route_renders(self, tmp_path):
        resp = _app(tmp_path).test_client().get("/compare")
        assert resp.status_code == 200
        assert b"Competitive Comparison" in resp.data

    def test_compare_script_is_loaded(self, tmp_path):
        html = _app(tmp_path).test_client().get("/compare").get_data(as_text=True)
        assert "js/compare.js" in html

    def test_every_nav_target_resolves(self, tmp_path):
        """A nav link to a route that doesn't exist is a 404 in the menu."""
        client = _app(tmp_path).test_client()
        html = client.get("/").get_data(as_text=True)
        targets = {
            m for m in re.findall(r'<a href="(/[^"#]*)"', html)
            if not m.startswith("/api/")
        }
        assert targets, "no nav links found"
        for target in sorted(targets):
            assert client.get(target).status_code == 200, target

    def test_compare_appears_once_in_each_menu(self, tmp_path):
        html = _app(tmp_path).test_client().get("/compare").get_data(as_text=True)
        # One desktop entry and one inside #mobile-menu.
        assert html.count('href="/compare"') == 2
        mobile = html.split('id="mobile-menu"', 1)[1]
        assert mobile.count('href="/compare"') == 1

    def test_compare_js_does_not_double_the_currency_symbol(self):
        """formatPrice already prefixes '$'; a literal one gave "$$801.00"."""
        src = (STATIC / "js" / "compare.js").read_text(encoding="utf-8")
        assert "$${formatPrice(" not in src
