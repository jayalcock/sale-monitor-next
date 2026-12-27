"""Competitive comparison-group helpers shared by several blueprints."""
import re
from collections import Counter
from difflib import SequenceMatcher

from sale_monitor.domain.identifiers import barcodes


def _auto_keys(identifiers: dict) -> list:
    """Identifiers that mark two listings as one product, preferred first.

    A digits-only SKU is usually a shop's own stock number, so it only counts
    when the page gives nothing better.
    """
    keys = [identifiers['mpn']] if identifiers.get('mpn') else []
    codes = sorted(barcodes(identifiers))
    sku = identifiers.get('sku')
    if sku and (not (keys or codes) or not str(sku).isdigit()):
        keys.append(sku)
    return keys + codes


def build_comparison_groups(state: dict, products: list, base_currency: str) -> list:
    """Group products by explicit CSV group, manual link or shared identifier.

    A CSV group stands alone. Otherwise products belong together when they
    share a manual group_key or *any* identifier (mpn/sku/barcode): shops
    publish different subsets, so comparing one preferred identifier each
    would miss pairs that agree on another.
    Returns a list of groups: [{group_key, source, identifiers, items: [{name,url,current_price,price_in_base,currency,last_checked,removable}]}]

    ``source`` describes the group's first member only, and a group can mix
    sources, so ``removable`` says per item whether unlinking takes it out.
    """
    # Map url->product for names and CSV group
    name_by_url = {p.url: p.name for p in products}
    csv_group_by_url = {p.url: p.group for p in products if p.group}

    # Helper to compute price_in_base from state when available
    def _item_row(u: str, st: dict) -> dict:
        cur_price = st.get('current_price')
        cur_currency = (st.get('currency') or 'CAD').upper()
        price_in_base = st.get('price_in_base')
        return {
            'name': name_by_url.get(u, u),
            'url': u,
            'current_price': cur_price,
            'currency': cur_currency,
            'price_in_base': price_in_base if isinstance(price_in_base, (int, float)) else None,
            'last_checked': st.get('last_checked'),
        }

    # Each group is a list of members; joining two groups merges the lists.
    group_of: dict = {}  # key -> its group
    groups: list = []
    for url, st in state.items():
        if not isinstance(st, dict):
            continue
        ident = st.get('identifiers') or {}
        auto = _auto_keys(ident)
        csv_group, manual_key = csv_group_by_url.get(url), st.get('group_key')
        if csv_group:
            source, keys = 'csv', [csv_group]
        elif manual_key:
            source, keys = 'manual', [manual_key, *auto]
        else:
            source, keys = 'auto', auto
        if not keys:
            continue

        joined: list = []
        for key in keys:
            other = group_of.get(key)
            if other is not None and not any(other is g for g in joined):
                joined.append(other)
        target = joined[0] if joined else []
        if not joined:
            groups.append(target)
        for other in joined[1:]:
            target.extend(other)
            groups = [g for g in groups if g is not other]
        target.append({'url': url, 'state': st, 'source': source, 'keys': keys,
                       'auto': auto, 'identifiers': ident})
        for member in target:
            for key in member['keys']:
                group_of[key] = target

    result = []
    for members in groups:
        # Only keep groups with at least 2 items (competitive set)
        if len(members) < 2:
            continue
        uses = Counter(key for m in members for key in set(m['keys']))
        # Name the group after its strongest source, by a key members share.
        lead = min(members, key=lambda m: ('csv', 'manual', 'auto').index(m['source']))
        group_key = next((k for k in lead['keys'] if uses[k] > 1), lead['keys'][0])
        items = []
        for m in members:
            # Unlinking only drops the manual key: CSV groups are edited on the
            # Manage page, and a matching identifier would regroup the product.
            regroups = any(uses[k] > 1 for k in m['auto'])
            items.append({**_item_row(m['url'], m['state']),
                          'removable': m['source'] == 'manual' and not regroups})
        result.append({'group_key': group_key, 'source': members[0]['source'],
                       'identifiers': members[0]['identifiers'], 'items': items})

    # Sort items by price_in_base when available
    for g in result:
        try:
            g['items'].sort(key=lambda x: (float(x['price_in_base']) if isinstance(x.get('price_in_base'), (int, float, str)) and str(x.get('price_in_base')).strip() != '' else float('inf')))
        except (TypeError, ValueError):
            pass
    return result


def normalize_name(name: str) -> str:
    """Normalize product names for fuzzy comparison.

    Lowercase, remove punctuation, common tokens (brand noise), and collapse spaces.
    """
    if not isinstance(name, str):
        return ''
    n = name.lower()
    # Remove punctuation
    n = re.sub(r"[\-_/\\.,'\"]", " ", n)
    # Remove common noise tokens
    stop = {
        'inc', 'llc', 'ltd', 'co', 'company', 'shop', 'store', 'official',
        'bike', 'cycles', 'bikes', 'usa', 'canada', 'u.s.', 'ca',
    }
    tokens = [t for t in re.split(r"\s+", n) if t and t not in stop]
    return ' '.join(tokens).strip()


def similar(a: str, b: str) -> float:
    """Return similarity ratio between two strings using SequenceMatcher."""
    return SequenceMatcher(None, a, b).ratio()


def numeric_tokens(name: str) -> frozenset:
    """Digit sequences from a normalized product name (model numbers, sizes,
    port counts, versions).

    Names whose numeric tokens differ are different SKUs no matter how
    similar the rest of the string is ("Switch Pro Max 16 PoE" vs
    "Switch Pro Max 24 PoE"), so suggestion pairing requires equal sets.
    """
    return frozenset(re.findall(r"\d+(?:\.\d+)?", normalize_name(name)))
