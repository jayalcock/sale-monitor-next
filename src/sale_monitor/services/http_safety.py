"""SSRF-safe HTTP fetching for user-supplied URLs.

The web app fetches pages and images from URLs that users type in, so
every request (including each redirect hop) must be restricted to public
hosts.  ``requests`` follows redirects blindly, which would let a public
URL 302 to an internal address; ``safe_get`` follows them manually and
re-validates each hop instead.

Fetching also goes out through ``curl_cffi`` impersonating Chrome rather
than through ``requests``.  Bot managers in front of several retailers
(Patagonia's Akamai/Salesforce Commerce Cloud setup among them) score the
TLS ClientHello and the HTTP version, not just the headers: ``requests``
is HTTP/1.1-only and presents Python's TLS fingerprint, and those sites
answer it with an HTTP 200 "waiting room" page carrying no product data.
Impersonation is what makes those fetches return the real page; see
``_IDENTITY_HEADERS`` for the headers that must not leak through it.
"""
import ipaddress
import logging
import os
import socket
from typing import Any, Optional, Tuple, Type
from urllib.parse import urljoin, urlparse

import requests

#: ``None`` when curl_cffi is not installed, in which case every fetch falls
#: back to plain ``requests`` and bot-managed retailers stay unreachable.
curl_requests: Any = None
#: curl_cffi's errors do not inherit from ``requests.RequestException``, so
#: ``transport_get`` catches these and re-raises as one.
_CURL_ERRORS: Tuple[Type[BaseException], ...] = ()

try:  # optional: falls back to plain requests when unavailable
    from curl_cffi import requests as _curl_requests_mod
    from curl_cffi.requests.errors import RequestsError as _CurlRequestsError

    curl_requests = _curl_requests_mod
    _CURL_ERRORS = (_CurlRequestsError,)
except ImportError:  # pragma: no cover - exercised only on installs without it
    pass

logger = logging.getLogger(__name__)

MAX_REDIRECTS = 5

_FORBIDDEN_HOSTS = {"localhost", "localhost.localdomain"}

#: Browser profile curl_cffi impersonates.  Set ``HTTP_IMPERSONATE=""`` to
#: disable and fall back to plain ``requests`` (the test suite does this so
#: ``requests_mock`` can intercept).
IMPERSONATE = os.getenv("HTTP_IMPERSONATE", "chrome").strip()

#: Headers that assert *who the client is*.  curl_cffi sets these to match
#: the impersonated browser, and letting a caller's value through breaks the
#: disguise: a Chrome TLS fingerprint arriving with our own
#: ``SaleMonitor/1.0`` User-Agent is refused just as reliably as plain
#: ``requests`` is.  ``Connection`` is dropped because it is an HTTP/1-only
#: hop header that is illegal over HTTP/2.
#: Either a ``requests.Response`` or a ``curl_cffi`` one, depending on which
#: transport served the request.  The two are interface-compatible over what
#: this codebase touches (``status_code``, ``headers``, ``text``, ``content``,
#: ``iter_content``, ``close``, ``raise_for_status``), so callers need not care.
Response = Any

_IDENTITY_HEADERS = frozenset({
    "user-agent", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform",
    "connection",
})


def _headers_for_impersonation(headers) -> Optional[dict]:
    """Strip client-identity headers so they cannot contradict the disguise.

    Everything else the caller asked for (``Accept``, ``Accept-Language``,
    ``Sec-Fetch-*``, image-specific values) is preserved — only the headers
    that name the client are dropped.
    """
    if not headers:
        return None
    return {k: v for k, v in headers.items() if k.lower() not in _IDENTITY_HEADERS}


def transport_get(url: str, *, headers=None, timeout=30, stream=False,
                  allow_redirects=False, session=None) -> Response:
    """Perform one GET with no SSRF validation of its own.

    Callers that accept user-supplied URLs must go through ``safe_get``;
    this is the shared transport underneath it.  Errors are re-raised as
    ``requests.RequestException`` so existing handlers keep working
    regardless of which client actually made the request.
    """
    if IMPERSONATE and curl_requests is not None:
        try:
            return curl_requests.get(
                url,
                headers=_headers_for_impersonation(headers),
                timeout=timeout,
                stream=stream,
                allow_redirects=allow_redirects,
                impersonate=IMPERSONATE,
            )
        except _CURL_ERRORS as exc:
            raise requests.RequestException(str(exc)) from exc
    getter = session.get if session is not None else requests.get
    return getter(url, headers=headers, timeout=timeout, stream=stream,
                  allow_redirects=allow_redirects)


def _is_blocked_ip(ip) -> bool:
    """True for any address a user-supplied URL must not reach.

    ``not is_global`` is the broad test — it covers ranges the individual
    flags miss, notably 100.64.0.0/10 (carrier-grade NAT, and what Tailscale
    hands out, so a peer on the host's tailnet was reachable).  The explicit
    flags stay because they are *not* a subset of it: a NAT64 address such as
    ``64:ff9b::7f00:1`` (which embeds 127.0.0.1) counts as global.
    """
    return (
        not ip.is_global
        or ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def is_obviously_non_public_url(url: str) -> bool:
    """Syntax-only screen (no DNS): True for non-http(s) URLs, local
    hostnames, and IP literals in private/loopback/reserved ranges.

    Cheap enough to run at product-add time, where a resolving check
    would make adds network-dependent; ``safe_get`` still performs the
    full resolving check on every fetch and redirect hop.
    """
    try:
        parsed = urlparse(url)
    except ValueError:
        return True
    if parsed.scheme not in ("http", "https"):
        return True
    hostname = (parsed.hostname or "").strip().rstrip(".")
    if not hostname:
        return True
    if hostname.lower() in _FORBIDDEN_HOSTS:
        return True
    # Single-label hostnames (no dot) are intranet names, not public sites
    if "." not in hostname:
        return True
    try:
        ip = ipaddress.ip_address(hostname)
    except ValueError:
        return False  # a resolvable name; safe_get re-checks what it resolves to
    return _is_blocked_ip(ip)


def is_public_url(url: str) -> bool:
    """Allow only http(s) URLs whose host resolves exclusively to public IPs."""
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    hostname = (parsed.hostname or "").strip()
    if not hostname:
        return False
    # Disallow obvious local names
    if hostname in _FORBIDDEN_HOSTS:
        return False
    try:
        infos = socket.getaddrinfo(hostname, None)
    except socket.gaierror:
        return False
    if not infos:
        return False
    for rec in infos:
        family = rec[0]
        try:
            if family == socket.AF_INET:
                ip = ipaddress.ip_address(rec[4][0])
            elif hasattr(socket, 'AF_INET6') and family == socket.AF_INET6:
                ip = ipaddress.ip_address(rec[4][0])
            else:
                # Unknown family: reject
                return False
            if _is_blocked_ip(ip):
                return False
        except (ValueError, OSError):
            return False
    return True


def connected_ip_is_public(resp) -> bool:
    """Check the address the connection actually used.

    ``is_public_url`` resolves the hostname, and the transport then resolves
    it again independently — a short-TTL record can answer the check with a
    public address and the fetch with an internal one.  The transport gives
    us no way to pin the resolved address (curl_cffi exposes neither
    ``resolve`` nor raw curl options), so instead we check what it connected
    to and discard the response if it was internal.  The bytes were read,
    but nothing parses, stores or returns them.

    Returns True when the peer address is public *or* unavailable — plain
    ``requests`` does not reliably expose it, and refusing every fetch on
    that path would break the fallback transport entirely.
    """
    peer = getattr(resp, 'primary_ip', None)
    if not peer:
        return True
    try:
        ip = ipaddress.ip_address(str(peer).strip('[]'))
    except ValueError:
        return True
    if _is_blocked_ip(ip):
        logger.warning("Blocked fetch: %s resolved to non-public address %s",
                       getattr(resp, 'url', '?'), peer)
        return False
    return True


def safe_get(url: str, *, headers=None, timeout=30, stream=False,
             max_redirects: int = MAX_REDIRECTS) -> Optional[Response]:
    """GET *url* following redirects manually, validating every hop.

    Returns the final response, or None if any hop targets a non-public
    host or the redirect chain is too long.  Raises
    ``requests.RequestException`` on network errors like plain ``get``.
    """
    current = url
    for _ in range(max_redirects + 1):
        if not is_public_url(current):
            logger.warning("Blocked fetch of non-public URL: %s", current)
            return None
        resp = transport_get(current, headers=headers, timeout=timeout,
                             stream=stream, allow_redirects=False)
        if not connected_ip_is_public(resp):
            resp.close()
            return None
        if resp.status_code in (301, 302, 303, 307, 308):
            location = resp.headers.get('Location')
            resp.close()
            if not location:
                return None
            current = urljoin(current, location)
            continue
        return resp
    logger.warning("Too many redirects fetching %s", url)
    return None
