"""Compare the product identifiers different retailers publish."""
import re
from typing import Any, Dict, Optional, Set

_BARCODE_KEYS = ("gtin", "gtin13", "gtin14", "gtin12")


def barcodes(identifiers: Optional[Dict[str, Any]]) -> Set[str]:
    """Barcodes, without the zero padding that makes a UPC-12, an EAN-13 and
    a GTIN-14 of one product look different."""
    found = set()
    for key in _BARCODE_KEYS:
        digits = re.sub(r"[\s-]", "", str((identifiers or {}).get(key) or ""))
        if digits.isdigit() and len(digits) >= 8 and digits.strip("0"):
            found.add(digits.lstrip("0"))
    return found


def _normalize_part(value: Any) -> str:
    return re.sub(r"[^a-z0-9]", "", str(value or "").lower())


def _part_numbers(identifiers: Optional[Dict[str, Any]]) -> Set[str]:
    """MPN plus any SKU that looks like a maker's model number.

    A digits-only SKU is usually a shop's own stock number, so two shops
    sharing one means nothing.
    """
    ids = identifiers or {}
    mpn, sku = _normalize_part(ids.get("mpn")), _normalize_part(ids.get("sku"))
    parts = {mpn} if len(mpn) >= 4 else set()
    if len(sku) >= 5 and re.search(r"[a-z]", sku) and re.search(r"\d", sku):
        parts.add(sku)
    return parts


def match_level(ours: Optional[Dict[str, Any]], theirs: Optional[Dict[str, Any]]) -> str:
    """How sure the identifiers make us that two listings are one product.

    ``barcode`` or ``part_number``: confirmed.  ``different``: both publish a
    barcode and they disagree (another size, colour or bundle).
    ``possible``: nothing to compare.
    """
    our_codes, their_codes = barcodes(ours), barcodes(theirs)
    if our_codes & their_codes:
        return "barcode"
    if our_codes and their_codes:
        return "different"
    if _part_numbers(ours) & _part_numbers(theirs):
        return "part_number"
    return "possible"
