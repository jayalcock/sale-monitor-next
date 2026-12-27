"""End-to-end regressions for missed and false price alerts.

Each test drives the real monitor cycle (and real SQLite/state files) through
a sequence of prices; only page extraction and message delivery are faked.
"""
import json
from types import SimpleNamespace

import pytest

from sale_monitor.cli import main as cli
from sale_monitor.domain.models import Product
from sale_monitor.services.price_check import PriceCheckService
from sale_monitor.services.price_extractor import ExtractionResult, PriceExtractor
from sale_monitor.storage.json_state import load_state, mutate_state
from sale_monitor.storage.price_history import PriceHistory
from sale_monitor.storage.product_store import ProductStore

URL = "https://shop.com/p"


class FakeRates:
    """1 USD = 1.40 CAD; anything else has no rate."""

    def convert(self, amount, src, dst):
        rates = {("USD", "CAD"): 1.4, ("CAD", "USD"): 1 / 1.4}
        rate = rates.get((src, dst))
        return None if rate is None else amount * rate


class Recorder:
    """Stands in for NotificationManager and webhook notifiers alike."""

    def __init__(self, channel="smtp"):
        self.name = self.channel = channel
        self.sent = []

    def send_sale_notification(self, **kw):
        self.sent.append(kw)

    def send_failure_notification(self, *a):
        pass

    def send(self, **kw):
        self.sent.append(kw)
        return True

    @property
    def prices(self):
        return [kw["current_price"] for kw in self.sent]


class Monitor:
    def __init__(self, tmp_path, **product):
        self.config = tmp_path / "config.json"
        self.state = str(tmp_path / "state.json")
        db = str(tmp_path / "history.db")
        self.history = PriceHistory(db)
        self.store = ProductStore(db)
        self.product = Product(name="P", url=URL, selector="", **product)
        self.store.add(self.product)
        self.args = SimpleNamespace(state_file=self.state, history_db=db,
                                    default_cooldown_hours=24)
        self.smtp = SimpleNamespace(enable=True)
        self.email = Recorder()

    def _service(self, price, currency):
        extraction = ExtractionResult(price=price, selector_source="auto",
                                      currency=currency, currency_source="html")
        return PriceCheckService(
            user_agent="t", history=self.history, ex_service=FakeRates(),
            config_file=str(self.config),
            extractor_factory=lambda: SimpleNamespace(extract=lambda *a, **k: extraction),
        )

    def check(self, *prices, currency="CAD"):
        for price in prices:
            cli.check_prices(self.args, self.smtp, self.email,
                             self._service(price, currency), self.history, self.store)

    def dashboard_check(self, price):
        service = self._service(price, "CAD")
        result = service.check(self.product)
        mutate_state(self.state, lambda s: service.apply_to_state(s, result))

    def expire_cooldown(self):
        def _age(state):
            state[URL]["last_notification_sent"] = "2020-01-01T00:00:00+00:00"
        mutate_state(self.state, _age)


@pytest.fixture
def monitor(tmp_path, monkeypatch):
    monkeypatch.setenv("CONFIG_FILE", str(tmp_path / "config.json"))
    return lambda **product: Monitor(tmp_path, **product)


# ── second sale ──────────────────────────────────────────────────────────

def test_second_sale_alerts_after_recovery(monitor):
    m = monitor(target_price=90)
    m.check(100, 80, 100)
    m.expire_cooldown()
    m.check(85, 85)
    assert m.email.prices == [80, 85]


def test_second_sale_waits_for_cooldown(monitor):
    m = monitor(target_price=90)
    m.check(100, 80, 100, 85)
    assert m.email.prices == [80]
    m.expire_cooldown()
    m.check(85)
    assert m.email.prices == [80, 85]


def test_small_wobble_around_target_does_not_realert(monitor):
    m = monitor(target_price=90)
    m.check(89.5)
    m.expire_cooldown()
    m.check(90.5, 89.6, 90.5, 89.6)
    assert m.email.prices == [89.5]


# ── discount baseline ────────────────────────────────────────────────────

def test_gradual_drop_triggers_discount(monitor):
    m = monitor(discount_threshold=20)
    m.check(100, 90, 85)
    assert m.email.prices == []
    m.check(80, 80)
    assert m.email.prices == [80]


def test_discount_baseline_ignores_other_currencies(monitor):
    m = monitor(discount_threshold=20)
    m.history.record_price(URL, "P", 140.0, currency="CAD")
    m.check(100, 100, currency="USD")
    assert m.email.prices == []


# ── dashboard checks ─────────────────────────────────────────────────────

@pytest.mark.parametrize("rule", [
    {"discount_threshold": 20}, {"alert_rules": ["price_drop"]}, {"alert_rules": ["any_change"]},
])
def test_dashboard_check_does_not_swallow_alert(monitor, rule):
    m = monitor(**rule)
    m.check(100)
    m.dashboard_check(70)
    assert load_state(m.state)[URL]["current_price"] == 70
    m.check(70, 70)
    assert m.email.prices == [70]


def test_dashboard_check_on_state_from_older_version(monitor):
    """State written before last_evaluated_price existed keeps its baseline."""
    m = monitor(alert_rules=["price_drop"])
    mutate_state(m.state, lambda s: s.update({URL: {"current_price": 100}}))
    m.dashboard_check(70)
    m.check(70)
    assert m.email.prices == [70]


# ── currency ─────────────────────────────────────────────────────────────

def test_target_is_compared_in_the_price_currency(monitor):
    m = monitor(target_price=100, currency="CAD")
    m.check(80, currency="USD")  # C$112
    assert m.email.prices == []
    m.check(70, currency="USD")  # C$98
    assert m.email.prices == [70]
    assert m.email.sent[0]["target_price"] == pytest.approx(100 / 1.4)


def test_target_skipped_without_exchange_rate(monitor):
    m = monitor(target_price=100, currency="CAD")
    m.check(80, currency="EUR")
    assert m.email.prices == []


@pytest.mark.parametrize("text,expected", [
    ("<p>Smooth cadence sensor</p>", None),
    ("<p>Academy plus$5 bus$5</p>", None),
    ("<p>$45.00 CAD</p>", "CAD"),
    ("<p>CA$45.00</p>", "CAD"),
    ("<p>cadence sensor, $45 USD</p>", "USD"),
    ("<p>US$45.00</p>", "USD"),
    ("<p>$45 USD or $60 CAD</p>", None),
])
def test_currency_tokens_match_whole_words(text, expected):
    detected = PriceExtractor("t")._detect_currency_from_html(text, "https://www.jensonusa.com/x")
    assert detected == expected


# ── channels and email settings ──────────────────────────────────────────

@pytest.mark.parametrize("wanted,active,expected", [
    (["discord"], ["discord", "slack"], ["discord"]),
    (["smtp"], ["discord"], ["smtp"]),
    (["smtp", "slack"], ["discord", "slack"], ["smtp", "slack"]),
    ([], ["discord"], ["smtp", "discord"]),
    (["slack"], ["discord"], ["smtp", "discord"]),  # chosen channel is off
])
def test_product_channels_are_honoured(monitor, monkeypatch, wanted, active, expected):
    hooks = [Recorder(c) for c in active]
    monkeypatch.setattr(cli, "build_notifiers_from_config", lambda cfg: hooks)
    m = monitor(target_price=90, notification_channels=wanted)
    m.check(80)
    assert [r.channel for r in [m.email, *hooks] if r.sent] == expected


@pytest.mark.parametrize("defaults,own,email_on,expected", [
    (["Deals"], [], True, ["Deals"]),
    (["smtp"], [], True, ["smtp"]),
    (["smtp", "Other"], [], True, ["smtp", "Other"]),
    (["Deals"], ["smtp"], True, ["smtp"]),       # the product's own choice wins
    (["Deals"], ["discord"], True, ["Deals", "Other"]),  # own channels are types
    ([], [], True, ["smtp", "Deals", "Other"]),
    (["smtp"], [], False, ["Deals", "Other"]),   # chosen default is off
    (["Gone"], [], True, ["smtp", "Deals", "Other"]),
    (None, [], True, ["smtp", "Deals", "Other"]),  # never saved
])
def test_default_channels_apply_without_own_channels(
        monitor, monkeypatch, defaults, own, email_on, expected):
    hooks = [Recorder("discord"), Recorder("discord")]
    hooks[0].name, hooks[1].name = "Deals", "Other"
    monkeypatch.setattr(cli, "build_notifiers_from_config", lambda cfg: hooks)
    m = monitor(target_price=90, notification_channels=own)
    m.smtp = SimpleNamespace(enable=email_on)
    notif = {} if defaults is None else {"default_channels": defaults}
    m.config.write_text(json.dumps({"notifications": notif}))
    m.check(80)
    assert [r.name for r in [m.email, *hooks] if r.sent] == expected


def test_unnamed_webhook_goes_by_its_type():
    """The Settings page lists it that way, so a tick must match."""
    hook, = cli.build_notifiers_from_config(
        [{"name": "", "type": "discord", "url": "https://h", "enabled": True}])
    assert hook.name == "discord"


def _save_smtp(m, **smtp):
    m.config.write_text(json.dumps({"notifications": {"smtp": smtp}}))


def test_settings_page_email_is_used_by_monitor(monitor, monkeypatch):
    configs, settings_email = [], Recorder()
    monkeypatch.setattr(cli, "NotificationManager",
                        lambda cfg: configs.append(cfg) or settings_email)
    m = monitor(target_price=90)
    m.smtp = SimpleNamespace(enable=False)  # nothing in the environment
    _save_smtp(m, enabled=True, server="smtp.x", to_email="me@x", username="u@x")
    m.check(80)
    assert settings_email.prices == [80]
    assert m.email.prices == []
    assert (configs[0].server, configs[0].from_email) == ("smtp.x", "u@x")


def test_settings_page_can_disable_email(monitor):
    m = monitor(target_price=90)
    _save_smtp(m, enabled=False, server="smtp.x", to_email="me@x")
    m.check(80)
    assert m.email.prices == []


def test_blank_settings_page_keeps_environment_email(monitor):
    m = monitor(target_price=90)
    _save_smtp(m, enabled=False, server="", to_email="")
    m.check(80)
    assert m.email.prices == [80]


# ── alerts page ──────────────────────────────────────────────────────────

def test_alerts_page_converts_target(monitor, monkeypatch, tmp_path):
    m = monitor(target_price=100, currency="CAD")
    m.check(80, currency="USD")
    monkeypatch.setenv("HISTORY_DB", m.args.history_db)
    monkeypatch.setenv("STATE_FILE", m.state)
    monkeypatch.setenv("PRODUCTS_CSV", str(tmp_path / "none.csv"))
    from sale_monitor.web.app import create_app
    app = create_app()
    app.config["_EX_SERVICE"] = FakeRates()
    assert app.test_client().get("/api/alerts").get_json() == []

    m.check(70, currency="USD")
    app.config["_ALERTS_CACHE"] = {"mtime": None, "data": []}
    alerts = app.test_client().get("/api/alerts").get_json()
    assert [a["alert_type"] for a in alerts] == ["target_met"]
    assert "$71.43" in alerts[0]["message"]
