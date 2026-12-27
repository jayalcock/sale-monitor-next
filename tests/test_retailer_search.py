"""Finding a product at other retailers. Claude is always faked here."""
import json
import time
from types import SimpleNamespace as NS

import pytest

from sale_monitor.domain.identifiers import match_level
from sale_monitor.domain.models import Product
from sale_monitor.services.price_check import CheckResult
from sale_monitor.services.retailer_search import (RetailerSearch,
                                                   RetailerSearchError, url_key)

anthropic = pytest.importorskip("anthropic")

OURS = "https://www.shop-a.com/toro"
PRODUCT = Product(name="Toro 16", url=OURS, selector="")
IDS = {"gtin": "5061018775583", "brand": "Exposure"}


def reply(matches=(), results=None, stop="end_turn", text=None):
    urls = [m["url"] for m in matches] if results is None else results
    return NS(
        stop_reason=stop,
        usage=NS(input_tokens=1, output_tokens=1, server_tool_use=NS(web_search_requests=2)),
        content=[
            NS(type="text", text="Let me look."),
            NS(type="web_search_tool_result", content=[NS(url=u) for u in urls]),
            NS(type="web_search_tool_result", content=NS(error_code="unavailable")),
            NS(type="text", text=json.dumps({"matches": list(matches)}) if text is None else text),
        ])


def match(url, title="Toro"):
    return {"url": url, "title": title, "reason": "Same model"}


class FakeClient:
    def __init__(self, *replies):
        self.replies, self.requests = list(replies), []
        self.messages = self

    def create(self, **kwargs):
        self.requests.append({**kwargs, "messages": list(kwargs["messages"])})
        r = self.replies.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


class FakeChecks:
    """price_check service whose pages are a dict of url -> (price, identifiers)."""

    def __init__(self, pages=None):
        self.pages, self.recorded = pages or {}, []

    def check(self, product, record_history=True):
        self.recorded.append(record_history)
        page = self.pages.get(product.url)
        if page == "boom":
            raise OSError("no route")
        if page is None:
            return CheckResult(product=product)
        return CheckResult(product=product, price=page[0], price_in_base=page[0],
                           currency="CAD", identifiers=page[1])


def find(client, pages=None, tracked=()):
    search = RetailerSearch(FakeChecks(pages), client=client)
    return search.find(PRODUCT, IDS, list(tracked))


@pytest.mark.parametrize("ours, theirs, level", [
    ({"gtin": "0012345678905"}, {"gtin12": "012345678905"}, "barcode"),
    ({"gtin": "5061018775583"}, {"gtin": "5061018775590", "mpn": "X100"}, "different"),
    ({"mpn": "BAIC8US1SB"}, {"sku": "baic8-us1-sb"}, "part_number"),
    ({"sku": "210000105602"}, {"sku": "210000105602"}, "possible"),
    ({"gtin": "00000000"}, {"gtin": "00000000"}, "possible"),
    (None, {}, "possible"),
])
def test_match_level(ours, theirs, level):
    assert match_level(ours, theirs) == level


def test_only_real_new_public_pages_at_other_stores_are_checked():
    good = "https://shop-b.com/toro?utm_source=x#reviews"
    invented = "https://made-up.com/toro"
    links = [good, "https://shop-b.com/toro", OURS + "-blue", "https://tracked.com/t/",
             "http://192.168.1.5/admin", "ftp://shop-c.com/t"]
    client = FakeClient(reply([match(u) for u in links + [invented]], results=links))
    got = find(client, {"https://shop-b.com/toro": (99.0, IDS)}, ["https://www.tracked.com/t"])
    (only,) = got["candidates"]
    assert only["url"] == "https://shop-b.com/toro"
    assert (only["price"], only["match"], only["retailer"]) == (99.0, "barcode", "shop-b.com")
    assert got["searches"] == 2


def test_best_matches_come_first_and_unreadable_pages_last():
    pages = {
        "https://a.ca/1": "boom",
        "https://b.ca/1": (50.0, {"gtin": "5061018775590"}),
        "https://c.ca/1": (70.0, {}),
        "https://d.ca/1": (90.0, IDS),
        "https://e.ca/1": (80.0, IDS),
    }
    got = find(FakeClient(reply([match(u) for u in pages])), pages)
    assert [(c["retailer"], c["match"]) for c in got["candidates"]] == [
        ("e.ca", "barcode"), ("d.ca", "barcode"), ("c.ca", "possible"),
        ("b.ca", "different"), ("a.ca", "possible")]


def test_candidate_checks_leave_no_price_history():
    checks = FakeChecks()
    RetailerSearch(checks, client=FakeClient(reply([match("https://b.ca/1")]))).find(PRODUCT, IDS, [])
    assert checks.recorded == [False]


def test_a_paused_search_is_resumed_and_remembers_its_results():
    first = reply(results=["https://b.ca/1"], stop="pause_turn")
    client = FakeClient(first, reply([match("https://b.ca/1")], results=[]))
    got = find(client, {"https://b.ca/1": (5.0, {})})
    assert [c["url"] for c in got["candidates"]] == ["https://b.ca/1"]
    assert got["searches"] == 4
    assert client.requests[1]["messages"][1] == {"role": "assistant", "content": first.content}


def test_request_caps_searches_and_sends_product_details():
    client = FakeClient(reply())
    find(client)
    (req,) = client.requests
    assert req["model"] == "claude-haiku-5-5"
    assert req["tools"][0]["max_uses"] == 5
    assert req["tools"][0]["user_location"]["country"] == "CA"
    assert "5061018775583" in req["messages"][0]["content"]


def api_error(cls, status, message):
    import httpx2
    response = httpx2.Response(status, request=httpx2.Request("POST", "https://api.anthropic.com"))
    return cls(message, response=response, body=None)


@pytest.mark.parametrize("answer, message", [
    (lambda: reply(stop="max_tokens"), "did not finish"),
    (lambda: reply(stop="refusal"), "did not finish"),
    (lambda: reply(text="Sorry, nothing"), "could not be read"),
    (lambda: api_error(anthropic.AuthenticationError, 401, "bad key sk-ant-SECRET"), "rejected the API key"),
    (lambda: api_error(anthropic.BadRequestError, 400, "Your credit balance is too low"), "no API credits"),
    (lambda: api_error(anthropic.BadRequestError, 400, "web search is not enabled"), "turned off"),
    (lambda: api_error(anthropic.RateLimitError, 429, "slow down"), "rate limit"),
    (lambda: api_error(anthropic.InternalServerError, 500, "oops"), "error 500"),
])
def test_failures_are_explained(answer, message):
    with pytest.raises(RetailerSearchError, match=message) as e:
        find(FakeClient(answer()))
    assert "SECRET" not in str(e.value)


def test_works_with_the_real_sdk_types():
    """The fakes above mimic SDK objects; this parses a real wire response."""
    import httpx2
    sent = []

    def handler(request):
        sent.append(json.loads(request.content))
        return httpx2.Response(200, json={
            "id": "msg_1", "type": "message", "role": "assistant",
            "model": "claude-haiku-5-5", "stop_reason": "end_turn", "stop_sequence": None,
            "usage": {"input_tokens": 9, "output_tokens": 9,
                      "server_tool_use": {"web_search_requests": 3, "web_fetch_requests": 0}},
            "content": [
                {"type": "thinking", "thinking": "", "signature": "s"},
                {"type": "server_tool_use", "id": "srvtoolu_1", "name": "web_search",
                 "input": {"query": "toro"}},
                {"type": "web_search_tool_result", "tool_use_id": "srvtoolu_1", "content": [
                    {"type": "web_search_result", "url": "https://b.ca/1", "title": "T",
                     "encrypted_content": "e", "page_age": None}]},
                {"type": "web_search_tool_result", "tool_use_id": "srvtoolu_2", "content": {
                    "type": "web_search_tool_result_error", "error_code": "max_uses_exceeded"}},
                {"type": "text", "text": json.dumps({"matches": [match("https://b.ca/1")]})},
            ]})

    client = anthropic.Anthropic(api_key="test", http_client=anthropic.DefaultHttpxClient(
        transport=httpx2.MockTransport(handler)))
    got = find(client, {"https://b.ca/1": (5.0, IDS)})
    assert [c["match"] for c in got["candidates"]] == ["barcode"]
    assert got["searches"] == 3
    assert sent[0]["tools"][0]["type"] == "web_search_20260318"


def test_endless_pausing_gives_up():
    with pytest.raises(RetailerSearchError, match="did not finish"):
        find(FakeClient(*[reply(stop="pause_turn") for _ in range(4)]))


def test_url_key():
    assert url_key("http://WWW.a.com/x/?utm_source=1&v=2") == url_key("https://a.com/x?v=2")
    assert url_key("https://a.com/x?v=2") != url_key("https://a.com/x?v=3")


# ── routes ──────────────────────────────────────────────────────────────

@pytest.fixture
def web(tmp_path, monkeypatch):
    for key, name in {"HISTORY_DB": "h.db", "STATE_FILE": "s.json",
                      "CONFIG_FILE": "c.json", "PRODUCTS_CSV": "p.csv"}.items():
        monkeypatch.setenv(key, str(tmp_path / name))
    for key in ("ANTHROPIC_API_KEY", "API_KEY", "API_KEY_READ_REQUIRED"):
        monkeypatch.delenv(key, raising=False)
    (tmp_path / "s.json").write_text(json.dumps({OURS: {"identifiers": IDS}}))
    from sale_monitor.web.app import create_app
    app = create_app()
    app.config["PRODUCT_STORE"].add(PRODUCT)
    return app, app.test_client()


API = "/api/product/find-retailers"


def finish(client):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        body = client.get(API, query_string={"url": OURS}).get_json()
        if body["status"] != "running":
            return body
        time.sleep(0.02)
    raise AssertionError("search did not finish")


def test_without_a_key_nothing_starts(web):
    _app, client = web
    body = client.get(API, query_string={"url": OURS}).get_json()
    assert (body["status"], body["configured"]) == ("idle", False)
    r = client.post(API, json={"url": OURS})
    assert r.status_code == 400 and "ANTHROPIC_API_KEY" in r.get_json()["error"]
    assert client.get(API, query_string={"url": OURS}).get_json()["status"] == "idle"


@pytest.mark.parametrize("body", [{}, [], {"url": 5}, {"url": "https://nope.com"}])
def test_unknown_products_are_refused(web, body):
    assert web[1].post(API, json=body).status_code == 404


def test_search_runs_in_background_and_its_result_is_kept(web):
    app, client = web
    fake = FakeClient(reply([match("https://b.ca/1")]))
    app.config["_RETAILER_SEARCH"] = RetailerSearch(
        FakeChecks({"https://b.ca/1": (5.0, IDS)}), client=fake)
    assert client.post(API, json={"url": OURS}).status_code == 202
    (found,) = finish(client)["candidates"]
    assert (found["match"], found["tracked"]) == ("barcode", False)
    assert "5061018775583" in fake.requests[0]["messages"][0]["content"]

    # Tracking it afterwards shows up without another (paid) search.
    app.config["PRODUCT_STORE"].add(Product(name="T", url="https://b.ca/1", selector=""))
    assert finish(client)["candidates"][0]["tracked"] is True
    assert len(fake.requests) == 1


def test_a_second_click_joins_the_running_search(web):
    app, client = web
    import threading
    release, calls = threading.Event(), []

    class Slow:
        configured = True

        def find(self, *a):
            calls.append(a)
            release.wait(5)
            return {"candidates": [], "searches": 1}

    app.config["_RETAILER_SEARCH"] = Slow()
    try:
        for _ in range(2):
            assert client.post(API, json={"url": OURS}).get_json()["status"] == "running"
    finally:
        release.set()
    assert finish(client)["status"] == "done"
    assert len(calls) == 1


def test_failure_is_reported_and_can_be_retried(web):
    app, client = web
    app.config["_RETAILER_SEARCH"] = RetailerSearch(FakeChecks(), client=FakeClient(
        reply(stop="refusal"), RuntimeError("secret detail"), reply()))
    client.post(API, json={"url": OURS})
    assert "did not finish" in finish(client)["error"]
    client.post(API, json={"url": OURS})
    body = finish(client)
    assert body["status"] == "error" and "secret" not in body["error"]
    client.post(API, json={"url": OURS})
    assert finish(client)["candidates"] == []


def test_api_key_guards_both_calls(web, monkeypatch):
    monkeypatch.setenv("API_KEY", "k")
    monkeypatch.setenv("API_KEY_READ_REQUIRED", "1")
    _app, client = web
    assert client.post(API, json={"url": OURS}).status_code == 401
    assert client.get(API, query_string={"url": OURS}).status_code == 401
