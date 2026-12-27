"""Maintenance and connections must not make a damaged or busy DB worse."""
import argparse
import json
import sqlite3
import threading
import time
from pathlib import Path

import pytest

from sale_monitor.cli import main as cli_main
from sale_monitor.domain.models import Product
from sale_monitor.storage import sqlite_util
from sale_monitor.storage.price_history import PriceHistory
from sale_monitor.storage.product_store import ProductStore


def _rows(path):
    with sqlite_util.connection(str(path)) as conn:
        return conn.execute("SELECT COUNT(*) FROM price_history").fetchone()[0]


def _corrupt(path):
    raw = bytearray(Path(path).read_bytes())
    raw[4096:] = b"\x5a" * (len(raw) - 4096)
    Path(path).write_bytes(raw)


@pytest.fixture
def setup(tmp_path, monkeypatch):
    monkeypatch.delenv("DB_BACKUP_DIR", raising=False)
    monkeypatch.delenv("DB_BACKUP_KEEP", raising=False)
    db = str(tmp_path / "history.db")
    history, store = PriceHistory(db), ProductStore(db)
    store.add(Product("P", "https://x/p", ""))
    with sqlite_util.connection(db) as conn:
        conn.executemany(
            "INSERT INTO price_history (product_url, product_name, price, timestamp) "
            "VALUES ('https://x/p', 'P', 1.0, ?)",
            [(f"2999-01-01T00:00:{i:06d}",) for i in range(300)])
    state = tmp_path / "state.json"
    state.write_text(json.dumps({"https://x/p": {"group_key": "manual:1"}}))
    args = argparse.Namespace(history_db=db, state_file=str(state),
                              history_retention_days=90)
    return args, history, store, tmp_path / "backups"


def test_backup_survives_corruption_and_restart(setup):
    args, history, store, backups = setup
    cli_main.run_maintenance(args, history, store)
    backup, = backups.glob("*.db")
    assert _rows(backup) == 300

    _corrupt(args.history_db)
    history = PriceHistory(args.history_db)  # quarantines, starts empty
    cli_main.run_maintenance(args, history, ProductStore(args.history_db))
    assert _rows(backup) == 300


def test_older_backups_are_not_rotated_out_after_data_loss(setup):
    args, history, _store, backups = setup
    backups.mkdir()
    for day in ("20200101", "20200102", "20200103"):
        history.backup_to(str(backups / f"history-{day}.db"))
    with history._conn() as conn:
        conn.execute("DELETE FROM price_history")
    assert history.backup_rotating(str(backups), keep=1) is None
    assert len(list(backups.glob("*.db"))) == 3


def test_ordinary_retention_does_not_block_backups(setup):
    args, history, _store, backups = setup
    assert history.backup_rotating(str(backups))
    with history._conn() as conn:
        conn.execute("DELETE FROM price_history WHERE id > 140")
    dest = history.backup_rotating(str(backups))
    assert dest and _rows(dest) == 140


def test_state_survives_an_empty_products_table(setup):
    args, history, store, _backups = setup
    store.delete("https://x/p")
    cli_main.run_maintenance(args, history, store)
    assert "https://x/p" in json.loads(Path(args.state_file).read_text())


def test_stale_state_is_still_pruned(setup):
    args, history, store, _backups = setup
    state = Path(args.state_file)
    state.write_text(json.dumps({"https://x/p": {}, "https://x/gone": {}}))
    cli_main.run_maintenance(args, history, store)
    assert list(json.loads(state.read_text())) == ["https://x/p"]


def _hold_exclusive(db, release):
    held = threading.Event()

    def run():
        conn = sqlite3.connect(db, isolation_level=None, timeout=5)
        conn.execute("BEGIN EXCLUSIVE")
        held.set()
        release.wait(10)
        conn.execute("COMMIT")
        conn.close()

    thread = threading.Thread(target=run)
    thread.start()
    assert held.wait(5)
    return thread


def test_long_lock_raises_instead_of_dropping_the_journal_mode(setup, monkeypatch):
    monkeypatch.setattr(sqlite_util, "BUSY_TIMEOUT_MS", 100)
    release = threading.Event()
    thread = _hold_exclusive(setup[0].history_db, release)
    try:
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            sqlite_util.connect(setup[0].history_db)
    finally:
        release.set()
        thread.join()


def test_connection_after_a_wait_is_fully_configured(setup, monkeypatch):
    monkeypatch.setattr(sqlite_util, "BUSY_TIMEOUT_MS", 400)
    release = threading.Event()
    thread = _hold_exclusive(setup[0].history_db, release)
    threading.Timer(0.55, release.set).start()  # outlasts the first try
    started = time.monotonic()
    conn = sqlite_util.connect(setup[0].history_db)
    try:
        assert time.monotonic() - started > 0.4
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "truncate"
        assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    finally:
        conn.close()
        thread.join()


def test_deploy_never_sends_local_backups():
    assert "--exclude 'data/backups/'" in Path("deploy.sh").read_text()


def test_stores_close_every_connection(tmp_path, monkeypatch):
    """Handles left to the garbage collector can hold a lock on the shared file."""
    from sale_monitor.storage.purchase_store import PurchaseStore

    opened, real = [], sqlite3.connect
    monkeypatch.setattr(sqlite3, "connect",
                        lambda *a, **k: opened.append(real(*a, **k)) or opened[-1])
    db = str(tmp_path / "h.db")
    PriceHistory(db)
    store = ProductStore(db)
    store.add(Product(name="P", url="https://a.com/p", selector=""))
    assert store.count() == len(store.get_all()) == len(store.get_enabled()) == 1
    assert store.update("https://a.com/p", name="Q")
    assert store.get_by_url("https://a.com/p").name == "Q"
    assert store.delete("https://a.com/p") and store.urls() == set()
    PurchaseStore(db)
    assert opened
    for conn in opened:
        with pytest.raises(sqlite3.ProgrammingError):
            conn.execute("SELECT 1")
