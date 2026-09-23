"""Canonical set of URL query parameters that carry no product identity.

Two template helpers strip tracking parameters and used to keep their own
hand-maintained lists, which had drifted apart: ``product_detail.html``
normalizes a URL for comparison against the product list, and
``manage.html`` cleans one before it is stored.  Neither knew about
Google's current ``gbraid``/``gad_*`` family, so a stored URL could keep an
expiring click ID — and the URL is the primary key across ``state.json``,
``price_history`` and the ``products`` table.  Both now read these values,
injected into every template by the context processor in ``web/app.py``.

Deliberately NOT here, because they select *which* product or price the
page shows and stripping them would silently change or break a product:

- ``dwvar_*`` — Salesforce Commerce colour/size variants (Patagonia)
- ``variant`` — Shopify variant id
- ``country`` / ``currency`` — Shopify locale; these change the price returned
- ``pid`` — Sonos/Salesforce product id

Anything added here must be a parameter the merchant ignores when
rendering the product and its price.
"""

#: Exact parameter names to drop (compared case-insensitively).
TRACKING_PARAMS = frozenset({
    # Google Ads click identifiers and campaign attribution.  gbraid/wbraid
    # replaced gclid for privacy-restricted traffic and were missing from
    # both original lists.
    "gclid", "gbraid", "wbraid", "gad_source", "gad_campaignid",
    "gclsrc", "dclid",
    # Google Shopping / Merchant Center
    "srsltid",
    # Other ad networks
    "fbclid", "msclkid", "ttclid", "twclid", "igshid", "yclid", "irclickid",
    # Email/campaign tooling
    "mc_cid", "mc_eid", "_ga", "_branch_match_id",
    # Generic referrer breadcrumbs
    "ref", "ref_", "referrer", "source", "sca_ref",
    # Amazon search/session breadcrumbs
    "dib", "dib_tag", "crid", "sprefix", "qid", "sr", "keywords", "ie", "psc",
})

#: Parameter name prefixes to drop (``utm_campaign``, Amazon's ``pd_rd_i``,
#: ``pf_rd_m``, …).  Kept as prefixes so new members of each family are
#: handled without another edit here.
TRACKING_PREFIXES = ("utm_", "pd_rd_", "pf_rd_")


def is_tracking_param(name: str) -> bool:
    """True if *name* is a tracking parameter safe to strip from a product URL."""
    key = (name or "").lower()
    return key in TRACKING_PARAMS or key.startswith(TRACKING_PREFIXES)


def strip_tracking_params(url: str) -> str:
    """Remove tracking parameters from *url*, preserving everything else.

    Parameter order and duplicates among the survivors are preserved, so
    this is safe on URLs whose query string is order-sensitive.
    """
    from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

    try:
        parsed = urlparse(url)
    except ValueError:
        return url
    if not parsed.query:
        return url
    kept = [(k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True)
            if not is_tracking_param(k)]
    return urlunparse(parsed._replace(query=urlencode(kept)))
