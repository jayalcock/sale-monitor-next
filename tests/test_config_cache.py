"""The config file is read on every price check and every request."""
import json
from unittest.mock import patch

from sale_monitor.storage import config_store
from sale_monitor.storage.config_store import (get_base_currency, load_config,
                                               save_config)


def test_repeat_reads_do_not_reparse(tmp_path):
    path = str(tmp_path / "config.json")
    save_config(path, {"base_currency": "USD"})
    load_config(path)  # prime

    with patch.object(config_store, "FileLock") as lock:
        for _ in range(50):
            assert get_base_currency(path) == "USD"
    lock.assert_not_called()


def test_save_is_visible_immediately(tmp_path):
    path = str(tmp_path / "config.json")
    save_config(path, {"base_currency": "USD"})
    assert get_base_currency(path) == "USD"
    save_config(path, {"base_currency": "EUR"})
    assert get_base_currency(path) == "EUR"


def test_external_write_is_picked_up(tmp_path):
    """The web app and the CLI are separate processes."""
    path = tmp_path / "config.json"
    save_config(str(path), {"base_currency": "USD"})
    assert get_base_currency(str(path)) == "USD"

    config_store.invalidate_config_cache()
    path.write_text(json.dumps({"base_currency": "GBP"}))
    assert get_base_currency(str(path)) == "GBP"


def test_cached_value_cannot_be_mutated_by_a_caller(tmp_path):
    path = str(tmp_path / "config.json")
    save_config(path, {"base_currency": "USD", "notifications": {"webhooks": []}})
    cfg = load_config(path)
    cfg["base_currency"] = "XXX"
    cfg["notifications"]["webhooks"].append("injected")
    assert load_config(path)["base_currency"] == "USD"
    assert load_config(path)["notifications"]["webhooks"] == []


def test_missing_file_returns_defaults(tmp_path):
    assert get_base_currency(str(tmp_path / "absent.json")) == "CAD"
