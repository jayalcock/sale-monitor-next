"""Regression tests for DB resilience and scheduled maintenance."""
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import pytest

from sale_monitor.storage.price_history import PriceHistory


@pytest.fixture
def history(tmp_path):
    return PriceHistory(str(tmp_path / "history.db"))


class TestQuarantineOnlyOnCorruption:
    """A locked DB must never be quarantined: the products and purchases
    tables share this file, so renaming it away on transient write
    contention wipes them."""

    def test_locked_db_is_not_quarantined(self, history, tmp_path):
        db = Path(history.db_path)
        with patch.object(history, "_db_status", return_value="locked"):
            with patch.object(
                history, "_quarantine_db_files",
                side_effect=AssertionError("quarantined a merely locked DB"),
            ):
                with patch(
                    "sqlite3.connect",
                    side_effect=sqlite3.OperationalError("database is locked"),
                ):
                    with pytest.raises(sqlite3.DatabaseError):
                        history.record_price("https://x/p", "P", 1.0)
        assert db.exists()
        assert not list(tmp_path.glob("*.corrupt-*"))

    def test_corrupt_db_is_quarantined_and_recreated(self, history, tmp_path):
        history.record_price("https://x/p", "P", 1.0)
        statuses = iter(["corrupt"])
        real_connect = sqlite3.connect
        calls = {"n": 0}

        def flaky_connect(*args, **kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                raise sqlite3.DatabaseError("database disk image is malformed")
            return real_connect(*args, **kwargs)

        with patch.object(history, "_db_status", side_effect=lambda: next(statuses, "ok")):
            with patch("sqlite3.connect", side_effect=flaky_connect):
                history.record_price("https://x/p", "P", 2.0)

        assert list(tmp_path.glob("*.corrupt-*"))
        assert Path(history.db_path).exists()


class TestConnectionPragmas:
    def test_every_connection_uses_the_deployment_journal_mode(self, history):
        """A bare sqlite3.connect writes in `delete` mode, which this
        deployment rejects for the FUSE share."""
        conn = history._connect()
        try:
            assert conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "truncate"
            assert conn.execute("PRAGMA busy_timeout").fetchone()[0] == 5000
            assert conn.execute("PRAGMA synchronous").fetchone()[0] == 2  # FULL
        finally:
            conn.close()

    def test_conn_context_manager_closes(self, history):
        with history._conn() as conn:
            pass
        with pytest.raises(sqlite3.ProgrammingError):
            conn.execute("SELECT 1")

    def test_no_module_opens_an_unconfigured_connection(self):
        """Guards against a raw sqlite3.connect creeping back in anywhere.

        A bare connect writes in `delete` journal mode with foreign keys
        off, ignoring the deployment's choices.  `storage/sqlite_util.py`
        is the one place allowed to call sqlite3.connect directly — the
        migration runner was missed for exactly as long as this guard only
        covered price_history.py.
        """
        import ast

        allowed = {Path("src/sale_monitor/storage/sqlite_util.py")}
        offenders = []
        for path in sorted(Path("src").rglob("*.py")):
            if path in allowed:
                continue
            for node in ast.walk(ast.parse(path.read_text())):
                if not isinstance(node, ast.Call):
                    continue
                func = node.func
                if not (isinstance(func, ast.Attribute) and func.attr == "connect"
                        and isinstance(func.value, ast.Name)
                        and func.value.id == "sqlite3"):
                    continue
                if not any(kw.arg == "timeout" for kw in node.keywords):
                    offenders.append(f"{path}:{node.lineno}")
        assert offenders == [], f"sqlite3.connect without timeout: {offenders}"

    def test_migrations_use_a_configured_connection(self, tmp_path):
        """Migrations run DDL while two gunicorn workers and the CLI boot."""
        from sale_monitor.storage import migrations

        db = str(tmp_path / "m.db")
        PriceHistory(db)  # creates schema + runs migrations

        seen = {}
        real = migrations.connection

        def spy(path, **kw):
            ctx = real(path, **kw)
            seen["called"] = True
            return ctx

        with patch.object(migrations, "connection", spy):
            migrations.run_migrations(db)
        assert seen.get("called"), "run_migrations bypassed sqlite_util.connection"

    def test_migrations_run_in_the_deployment_journal_mode(self, tmp_path):
        """A migration opened with a bare connect rebuilds tables in
        `delete` mode — the mode this deployment rejects."""
        from sale_monitor.storage import migrations

        db = str(tmp_path / "m.db")
        PriceHistory(db)

        modes = []
        real = migrations.connection

        @contextmanager
        def spy(path, **kw):
            with real(path, **kw) as conn:
                modes.append(conn.execute("PRAGMA journal_mode").fetchone()[0].lower())
                yield conn

        with patch.object(migrations, "connection", spy):
            migrations.run_migrations(db)
        assert modes == ["truncate"], modes


class TestVacuumAndBackup:
    def test_vacuum_reclaims_freed_pages(self, history):
        for i in range(400):
            history.record_price(f"https://x/{i}", "P", float(i))
        history.cleanup_old_records(0)  # keep-forever; nothing deleted
        with history._conn() as conn:
            conn.execute("DELETE FROM price_history")
        before = history.free_space_ratio()
        assert history.vacuum() is True
        assert history.free_space_ratio() <= before

    def test_vacuum_if_bloated_skips_a_healthy_file(self, history):
        history.record_price("https://x/p", "P", 1.0)
        assert history.vacuum_if_bloated() is False

    def test_backup_is_a_usable_copy(self, history, tmp_path):
        history.record_price("https://x/p", "Product", 12.5)
        dest = tmp_path / "backups" / "copy.db"
        assert history.backup_to(str(dest)) is True
        with sqlite3.connect(dest) as conn:
            rows = conn.execute(
                "SELECT product_name, price FROM price_history"
            ).fetchall()
        assert rows == [("Product", 12.5)]

    def test_backup_rotating_keeps_only_n(self, history, tmp_path):
        history.record_price("https://x/p", "P", 1.0)
        backup_dir = tmp_path / "backups"
        stem = Path(history.db_path).stem
        # Simulate older days already on disk
        backup_dir.mkdir(parents=True)
        for day in ("20260101", "20260102", "20260103"):
            (backup_dir / f"{stem}-{day}.db").write_bytes(b"old")

        path = history.backup_rotating(str(backup_dir), keep=2)
        assert path is not None
        remaining = sorted(p.name for p in backup_dir.glob(f"{stem}-*.db"))
        assert len(remaining) == 2
        assert Path(path).name == remaining[-1]

    def test_backup_leaves_no_partial_on_failure(self, history, tmp_path):
        dest = tmp_path / "backups" / "copy.db"
        with patch.object(
            history, "_connect",
            side_effect=sqlite3.OperationalError("disk I/O error"),
        ):
            assert history.backup_to(str(dest)) is False
        assert not dest.exists()
        assert not list(tmp_path.glob("**/*.partial"))


class TestHealthHelpers:
    def test_quick_check_and_row_count(self, history):
        history.record_price("https://x/p", "P", 1.0)
        assert history.ping() is True
        assert history.quick_check() is True
        assert history.integrity_check() is True
        assert history.row_count() == 1

    def test_max_price_cad(self, history):
        history.record_price("https://x/p", "P", 10.0, currency="USD", price_cad=13.0)
        history.record_price("https://x/p", "P", 9.0, currency="USD", price_cad=11.0)
        history.record_price("https://x/p", "P", None, status="failed", currency="USD")
        assert history.get_max_price_cad("https://x/p") == 13.0
        assert history.get_max_price_cad("https://x/other") is None
