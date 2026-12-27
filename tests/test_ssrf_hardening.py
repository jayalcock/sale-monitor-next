"""SSRF checks: address classification and post-connection verification."""
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from sale_monitor.services import http_safety
from sale_monitor.services.http_safety import (_is_blocked_ip,
                                               connected_ip_is_public,
                                               is_obviously_non_public_url,
                                               is_public_url, safe_get)
import ipaddress


class TestBlockedRanges:
    @pytest.mark.parametrize("addr", [
        "10.0.0.1", "127.0.0.1", "192.168.1.1", "172.16.0.1",
        "169.254.169.254",          # cloud metadata
        "0.0.0.0", "255.255.255.255",
        "100.64.0.1", "100.100.100.100",  # CGNAT — also Tailscale's range
        "::1", "fc00::1", "fe80::1",
        "::ffff:127.0.0.1", "::ffff:10.0.0.1",
        "64:ff9b::7f00:1",          # NAT64 embedding 127.0.0.1
    ])
    def test_blocked(self, addr):
        assert _is_blocked_ip(ipaddress.ip_address(addr)) is True

    @pytest.mark.parametrize("addr", [
        "8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700::1111",
    ])
    def test_allowed(self, addr):
        assert _is_blocked_ip(ipaddress.ip_address(addr)) is False

    def test_tailscale_range_is_refused_at_add_time(self):
        assert is_obviously_non_public_url("https://100.64.1.2/admin") is True

    def test_nat64_literal_is_refused(self):
        assert is_obviously_non_public_url("https://[64:ff9b::7f00:1]/x") is True

    def test_ordinary_product_url_is_allowed(self):
        assert is_obviously_non_public_url(
            "https://www.curvecycling.com/products/x") is False


class TestConnectedIpVerification:
    """The hostname is resolved once for the check and again by the
    transport; a short-TTL record can differ between the two."""

    def test_rejects_a_response_that_came_from_a_private_address(self):
        resp = SimpleNamespace(primary_ip="10.1.2.3", url="https://evil.test/")
        assert connected_ip_is_public(resp) is False

    def test_rejects_cgnat_peer(self):
        resp = SimpleNamespace(primary_ip="100.64.9.9", url="https://evil.test/")
        assert connected_ip_is_public(resp) is False

    def test_accepts_a_public_peer(self):
        resp = SimpleNamespace(primary_ip="93.184.216.34", url="https://example.com/")
        assert connected_ip_is_public(resp) is True

    def test_missing_peer_info_is_not_fatal(self):
        """Plain `requests` does not expose it; that path must still work."""
        assert connected_ip_is_public(SimpleNamespace(url="https://example.com/")) is True
        assert connected_ip_is_public(SimpleNamespace(primary_ip=None)) is True

    def test_safe_get_discards_a_rebound_response(self):
        """The check passes, then the transport lands on an internal host."""
        closed = {"n": 0}

        class Resp:
            status_code = 200
            headers: dict = {}
            text = "internal secrets"
            primary_ip = "10.0.0.5"
            url = "https://rebind.test/"

            def close(self):
                closed["n"] += 1

        with patch.object(http_safety, "is_public_url", return_value=True):
            with patch.object(http_safety, "transport_get", return_value=Resp()):
                result = safe_get("https://rebind.test/")

        assert result is None, "internal response was handed back to the caller"
        assert closed["n"] == 1, "rebound response was not closed"

    def test_safe_get_returns_a_legitimate_response(self):
        class Resp:
            status_code = 200
            headers: dict = {}
            text = "<html>ok</html>"
            primary_ip = "93.184.216.34"
            url = "https://example.com/"

            def close(self):
                pass

        with patch.object(http_safety, "is_public_url", return_value=True):
            with patch.object(http_safety, "transport_get", return_value=Resp()):
                result = safe_get("https://example.com/")
        assert result is not None
        assert result.status_code == 200

    def test_a_redirect_hop_to_an_internal_address_is_blocked(self):
        """The redirect target passes the name check but resolves internally."""
        class Redirect:
            status_code = 302
            headers = {"Location": "https://rebind.test/next"}
            primary_ip = "93.184.216.34"
            url = "https://example.com/"

            def close(self):
                pass

        class Internal:
            status_code = 200
            headers: dict = {}
            text = "internal"
            primary_ip = "192.168.0.10"
            url = "https://rebind.test/next"

            def close(self):
                pass

        responses = iter([Redirect(), Internal()])
        with patch.object(http_safety, "is_public_url", return_value=True):
            with patch.object(http_safety, "transport_get",
                              side_effect=lambda *a, **k: next(responses)):
                assert safe_get("https://example.com/") is None
