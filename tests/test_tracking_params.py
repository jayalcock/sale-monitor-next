"""Tests for the canonical tracking-parameter set.

The URL is the primary key across state.json, price_history and the
products table, so these tests guard both directions: tracking noise must
be strippable, and parameters that select a product or its price must
never be stripped.
"""
from sale_monitor.domain.tracking_params import (is_tracking_param,
                                                 strip_tracking_params)


class TestIsTrackingParam:
    def test_google_click_ids(self):
        # gbraid/wbraid replaced gclid for privacy-restricted traffic and
        # were missing from both original hardcoded lists.
        for p in ('gclid', 'gbraid', 'wbraid', 'gad_source', 'gad_campaignid',
                  'srsltid', 'dclid', 'gclsrc'):
            assert is_tracking_param(p), p

    def test_other_networks_and_campaign_tooling(self):
        for p in ('fbclid', 'msclkid', 'ttclid', 'mc_cid', '_ga',
                  '_branch_match_id'):
            assert is_tracking_param(p), p

    def test_prefix_families(self):
        for p in ('utm_source', 'utm_anything_new', 'pd_rd_i', 'pf_rd_m'):
            assert is_tracking_param(p), p

    def test_case_insensitive(self):
        assert is_tracking_param('GCLID')
        assert is_tracking_param('UTM_Source')

    def test_handles_empty_and_none(self):
        assert not is_tracking_param('')
        assert not is_tracking_param(None)

    def test_product_selecting_params_are_never_tracking(self):
        """Stripping any of these changes which product or price is shown."""
        for p in ('dwvar_84031_color',   # Patagonia colour variant
                  'variant',             # Shopify variant id
                  'country', 'currency',  # Shopify locale — changes the price
                  'pid',                 # Sonos/Salesforce product id
                  'sku', 'id', 'productId'):
            assert not is_tracking_param(p), p


class TestStripTrackingParams:
    def test_strips_the_real_exposure_lights_url(self):
        """The URL actually stored in production, tracking and all."""
        url = ('https://steedcycles.com/products/exposure-lights-toro-mk16'
               '?variant=52342006186291&country=CA&currency=CAD'
               '&utm_medium=product_sync&utm_source=google'
               '&gad_source=1&gad_campaignid=19828178623'
               '&gbraid=0AAAAABy618B2di2gUK35aCBmr9CnMUwzQ&gclid=CjwKCAjw48TU')
        out = strip_tracking_params(url)
        assert 'variant=52342006186291' in out
        assert 'country=CA' in out
        assert 'currency=CAD' in out
        for gone in ('utm_', 'gad_source', 'gad_campaignid', 'gbraid', 'gclid'):
            assert gone not in out, gone

    def test_preserves_patagonia_colour_variant(self):
        url = ('https://www.patagonia.ca/product/mens-micro-puff-insulated-hoody'
               '/84031.html?dwvar_84031_color=GLCB&gclid=abc123')
        out = strip_tracking_params(url)
        assert 'dwvar_84031_color=GLCB' in out
        assert 'gclid' not in out

    def test_url_without_query_is_untouched(self):
        url = 'https://ca.store.ui.com/ca/en/products/u7-pro'
        assert strip_tracking_params(url) == url

    def test_all_tracking_leaves_no_dangling_question_mark(self):
        out = strip_tracking_params('https://example.com/p?gclid=x&utm_source=y')
        assert out == 'https://example.com/p'

    def test_preserves_duplicate_and_blank_values(self):
        url = 'https://example.com/p?size=M&size=L&note=&gclid=x'
        out = strip_tracking_params(url)
        assert 'size=M' in out and 'size=L' in out
        assert 'note=' in out
        assert 'gclid' not in out


class TestTemplatesUseTheSharedSet:
    """Guards against a hardcoded list creeping back into a template."""

    def _render(self, tmp_path, path):
        import os
        for k, v in {
            'HISTORY_DB': str(tmp_path / 'h.db'),
            'STATE_FILE': str(tmp_path / 's.json'),
            'CONFIG_FILE': str(tmp_path / 'c.json'),
            'PRODUCTS_CSV': str(tmp_path / 'p.csv'),
        }.items():
            os.environ[k] = v
        from sale_monitor.web.app import create_app
        app = create_app()
        app.config['TESTING'] = True
        return app.test_client().get(path).get_data(as_text=True)

    def test_pages_receive_the_injected_set(self, tmp_path):
        # The set now reaches the page as a JSON island that
        # static/js/tracking-params.js reads (the JS itself lives in a
        # static file and so can't carry Jinja).
        for path in ('/', '/manage', '/product/detail'):
            html = self._render(tmp_path, path)
            assert 'id="sm-tracking-params"' in html, path
            assert 'js/tracking-params.js' in html, path
            # A param that exists only in the shared Python set, proving the
            # value came from there rather than a template literal.
            assert 'gbraid' in html, path

    def test_tracking_script_reads_the_island(self):
        from pathlib import Path
        src = (Path('src/sale_monitor/web/static/js/tracking-params.js')
               .read_text(encoding='utf-8'))
        assert 'sm-tracking-params' in src
        assert 'SM_IS_TRACKING_PARAM' in src
        # The canonical list must not be duplicated in the JS.
        assert 'gclid' not in src

    def test_no_template_keeps_its_own_list(self, tmp_path):
        for path in ('/manage', '/product/detail'):
            html = self._render(tmp_path, path)
            assert 'trackingParams = [' not in html, path
            assert "new Set(['gclid'" not in html, path

    def test_no_static_script_keeps_its_own_list(self):
        from pathlib import Path
        for js in Path('src/sale_monitor/web/static/js').glob('*.js'):
            if js.name == 'tracking-params.js':
                continue
            src = js.read_text(encoding='utf-8')
            assert 'trackingParams = [' not in src, js.name
            assert "new Set(['gclid'" not in src, js.name
