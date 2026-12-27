"""Notifications must not stall the check cycle.

SMTP is 3 retries at a 30s timeout, so one unreachable mail server used to
add ~90s *per alerting product* while every later product waited.
"""
import threading
import time
from types import SimpleNamespace
from unittest.mock import MagicMock

from sale_monitor.cli.main import _dispatch_notifications
from sale_monitor.services.notifications import SmtpConfig


def _item(name, price=10.0):
    product = SimpleNamespace(name=name, url=f"https://x/{name}", target_price=None,
                              notification_channels=[])
    result = SimpleNamespace(product=product, price=price, currency="CAD",
                             price_in_base=price, base_currency="CAD")
    return (result, {}, 20.0, None, "target_price")


def _smtp(enable=True):
    return SmtpConfig(server="s", port=587, username="u", password="p",
                      from_email="f@x", to_email="t@x", enable=enable)


class TestConcurrency:
    def test_slow_channel_does_not_serialize_the_batch(self):
        barrier = threading.Barrier(4, timeout=5)
        notifier = MagicMock()

        def slow_send(**kw):
            # Fails unless at least 4 sends are in flight together.
            barrier.wait()
            return True

        notifier.send_sale_notification.side_effect = slow_send
        items = [_item(f"P{i}") for i in range(4)]

        started = time.monotonic()
        _dispatch_notifications(items, _smtp(), notifier, [])
        assert time.monotonic() - started < 5, "sends ran sequentially"
        assert notifier.send_sale_notification.call_count == 4


class TestBookkeeping:
    def test_successful_send_records_cooldown_fields(self):
        notifier = MagicMock()
        items = [_item("P1", price=9.5)]
        _dispatch_notifications(items, _smtp(), notifier, [])
        extra = items[0][1]
        assert extra["last_notification_price"] == 9.5
        assert extra["last_notification_sent"]

    def test_failed_send_leaves_state_untouched(self):
        """A broken channel must not mark an alert delivered."""
        notifier = MagicMock()
        notifier.send_sale_notification.side_effect = OSError("smtp down")
        items = [_item("P1")]
        _dispatch_notifications(items, _smtp(), notifier, [])
        assert items[0][1] == {}

    def test_webhook_success_counts_even_when_email_fails(self):
        notifier = MagicMock()
        notifier.send_sale_notification.side_effect = OSError("smtp down")
        hook = MagicMock()
        hook.name = "discord"
        hook.send.return_value = True
        items = [_item("P1")]
        _dispatch_notifications(items, _smtp(), notifier, [hook])
        assert items[0][1]["last_notification_price"] is not None

    def test_a_failing_webhook_does_not_stop_the_others(self):
        notifier = MagicMock()
        bad = MagicMock(); bad.name = "slack"; bad.send.side_effect = OSError("boom")
        good = MagicMock(); good.name = "discord"; good.send.return_value = True
        items = [_item("P1")]
        _dispatch_notifications(items, _smtp(enable=False), notifier, [bad, good])
        good.send.assert_called_once()
        assert items[0][1]["last_notification_sent"]

    def test_each_product_gets_its_own_bookkeeping(self):
        notifier = MagicMock()
        calls = {"n": 0}

        def flaky(**kw):
            calls["n"] += 1
            if kw["product_name"] == "P1":
                raise OSError("smtp down")
            return True

        notifier.send_sale_notification.side_effect = flaky
        items = [_item("P0"), _item("P1"), _item("P2")]
        _dispatch_notifications(items, _smtp(), notifier, [])
        by_name = {i[0].product.name: i[1] for i in items}
        assert by_name["P0"].get("last_notification_sent")
        assert by_name["P1"] == {}, "failed send recorded a delivery"
        assert by_name["P2"].get("last_notification_sent")


class TestStateOrdering:
    def test_dispatch_runs_before_the_state_write(self, tmp_path, monkeypatch):
        """extra_fields is the same dict the state merge reads, so the
        dispatch must mutate it first."""
        import sale_monitor.cli.main as cli_main

        order = []
        real_dispatch = cli_main._dispatch_notifications

        def spy_dispatch(*a, **kw):
            order.append("dispatch")
            return real_dispatch(*a, **kw)

        def spy_mutate(path, mutator):
            order.append("mutate_state")
            state = {}
            mutator(state)
            return state

        monkeypatch.setattr(cli_main, "_dispatch_notifications", spy_dispatch)
        monkeypatch.setattr(cli_main, "mutate_state", spy_mutate)
        monkeypatch.setattr(cli_main, "load_state", lambda p: {})

        args = SimpleNamespace(
            history_db=str(tmp_path / "h.db"), state_file=str(tmp_path / "s.json"),
            default_cooldown_hours=24)
        product = SimpleNamespace(
            name="P", url="https://x/p", enabled=True, target_price=100.0,
            discount_threshold=None, alert_rules=["target"], currency="CAD",
            notification_channels=[],
            notification_cooldown_hours=24, selector="", scrape_url=None)
        store = MagicMock(); store.get_all.return_value = [product]
        service = MagicMock()
        service.check.return_value = SimpleNamespace(
            product=product, price=50.0, success=True, currency="CAD",
            price_in_base=50.0, base_currency="CAD", selector_source="manual",
            identifiers={})
        service.apply_to_state = MagicMock()

        cli_main.check_prices(args, _smtp(), MagicMock(), service=service,
                              history=None, store=store)
        assert order == ["dispatch", "mutate_state"], order
