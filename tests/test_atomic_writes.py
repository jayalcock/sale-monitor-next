"""state.json/config.json writes must be crash-safe, not just atomic-ish."""
import json
import os
from unittest.mock import patch

import pytest

from sale_monitor.storage import json_state
from sale_monitor.storage.config_store import save_config
from sale_monitor.storage.json_state import (load_state, mutate_state,
                                             prune_stale_entries, save_state)


def test_state_write_is_fsynced(tmp_path):
    path = str(tmp_path / "state.json")
    with patch.object(json_state.os, "fsync", wraps=os.fsync) as fsync:
        save_state(path, {"https://x/p": {"current_price": 1.0}})
    fsync.assert_called()
    assert load_state(path) == {"https://x/p": {"current_price": 1.0}}


def test_config_write_is_fsynced(tmp_path):
    path = str(tmp_path / "config.json")
    with patch("sale_monitor.storage.config_store.os.fsync", wraps=os.fsync) as fsync:
        save_config(path, {"base_currency": "USD"})
    fsync.assert_called()


def test_failed_serialization_leaves_no_temp_file_and_no_damage(tmp_path):
    path = tmp_path / "state.json"
    save_state(str(path), {"a": {"current_price": 1.0}})
    before = path.read_text()

    class Unserializable:
        pass

    with pytest.raises(TypeError):
        save_state(str(path), {"b": Unserializable()})

    assert path.read_text() == before
    strays = [p for p in tmp_path.iterdir() if p.name.startswith("tmp")]
    assert strays == [], strays


def test_state_file_stays_readable(tmp_path):
    path = tmp_path / "state.json"
    save_state(str(path), {"a": {"current_price": 1.0}})
    assert path.stat().st_mode & 0o044, oct(path.stat().st_mode)


def test_prune_survives_a_non_dict_record(tmp_path):
    path = tmp_path / "state.json"
    path.write_text(json.dumps({"https://x/keep": {"identifiers": {}},
                                "https://x/junk": "not a dict"}))
    removed = prune_stale_entries(str(path), {"https://x/keep", "https://x/junk"})
    assert removed == 0
    assert set(load_state(str(path))) == {"https://x/keep", "https://x/junk"}


def test_mutate_state_merges_against_current_contents(tmp_path):
    path = str(tmp_path / "state.json")
    save_state(path, {"a": {"current_price": 1.0}})

    def add_b(state):
        state["b"] = {"current_price": 2.0}

    mutate_state(path, add_b)
    assert set(load_state(path)) == {"a", "b"}
