"""The monitor loop must keep doing maintenance, not just at startup."""
import argparse
from unittest.mock import MagicMock, patch

from sale_monitor.cli import main as cli_main


def _args(tmp_path, retention=90):
    return argparse.Namespace(
        history_db=str(tmp_path / "h.db"),
        state_file=str(tmp_path / "s.json"),
        history_retention_days=retention,
    )


class TestRunMaintenance:
    def test_runs_cleanup_prune_backup_and_vacuum(self, tmp_path, monkeypatch):
        monkeypatch.delenv("DB_BACKUP_DIR", raising=False)
        history = MagicMock()
        history.cleanup_old_records.return_value = 5
        history.backup_rotating.return_value = str(tmp_path / "backups" / "h-1.db")
        store = MagicMock()
        store.urls.return_value = {"https://x/p"}

        with patch.object(cli_main, "prune_stale_entries", return_value=2) as prune:
            cli_main.run_maintenance(_args(tmp_path), history, store)

        history.cleanup_old_records.assert_called_once_with(90)
        prune.assert_called_once()
        history.backup_rotating.assert_called_once()
        history.vacuum_if_bloated.assert_called_once()

    def test_retention_zero_keeps_everything(self, tmp_path):
        history = MagicMock()
        store = MagicMock()
        store.urls.return_value = set()
        with patch.object(cli_main, "prune_stale_entries", return_value=0):
            cli_main.run_maintenance(_args(tmp_path, retention=0), history, store)
        history.cleanup_old_records.assert_not_called()

    def test_backup_disabled_by_env(self, tmp_path, monkeypatch):
        monkeypatch.setenv("DB_BACKUP_KEEP", "0")
        history = MagicMock()
        store = MagicMock()
        store.urls.return_value = set()
        with patch.object(cli_main, "prune_stale_entries", return_value=0):
            cli_main.run_maintenance(_args(tmp_path), history, store)
        history.backup_rotating.assert_not_called()

    def test_one_failing_step_does_not_skip_the_rest(self, tmp_path):
        history = MagicMock()
        history.cleanup_old_records.side_effect = OSError("disk full")
        store = MagicMock()
        store.urls.return_value = set()
        with patch.object(cli_main, "prune_stale_entries", return_value=0):
            cli_main.run_maintenance(_args(tmp_path), history, store)
        # Later steps still ran
        history.backup_rotating.assert_called_once()
        history.vacuum_if_bloated.assert_called_once()

    def test_backup_is_taken_before_anything_mutates_the_file(self, tmp_path):
        """The copy must predate this cycle's deletes and vacuum."""
        history = MagicMock()
        order = []
        history.backup_rotating.side_effect = lambda *a, **k: order.append("backup")
        history.cleanup_old_records.side_effect = lambda *a: order.append("cleanup")
        history.vacuum_if_bloated.side_effect = lambda *a, **k: order.append("vacuum")
        store = MagicMock()
        store.urls.return_value = set()
        with patch.object(cli_main, "prune_stale_entries", return_value=0):
            cli_main.run_maintenance(_args(tmp_path), history, store)
        assert order == ["backup", "cleanup", "vacuum"], order


class TestMaintenanceIsScheduled:
    def test_loop_schedules_maintenance_not_just_startup(self, tmp_path, monkeypatch):
        """A container runs for months; startup-only cleanup never fires again."""
        monkeypatch.setenv("HISTORY_DB", str(tmp_path / "h.db"))
        monkeypatch.setenv("STATE_FILE", str(tmp_path / "s.json"))
        monkeypatch.setenv("CONFIG_FILE", str(tmp_path / "c.json"))
        monkeypatch.setenv("PRODUCTS_CSV", str(tmp_path / "nope.csv"))
        monkeypatch.setenv("CHECK_INTERVAL", "15m")
        monkeypatch.setenv("MAINTENANCE_INTERVAL_HOURS", "24")
        monkeypatch.setenv("ENABLE_IMAGE_WARMUP", "0")
        monkeypatch.setattr("sys.argv", ["sale-monitor"])

        scheduled = []

        class FakeJob:
            def __init__(self, unit=None):
                self.unit = unit

            def __getattr__(self, name):
                return FakeJob(name)

            def do(self, fn):
                scheduled.append((self.unit, fn))
                return self

        fake_schedule = MagicMock()
        fake_schedule.every.side_effect = lambda n=1: FakeJob()
        fake_schedule.run_pending.side_effect = KeyboardInterrupt

        with patch.object(cli_main, "schedule", fake_schedule), \
             patch.object(cli_main, "PriceHistory"), \
             patch.object(cli_main, "ProductStore"), \
             patch.object(cli_main, "check_prices"), \
             patch.object(cli_main, "run_maintenance") as maintenance, \
             patch.object(cli_main, "prune_stale_entries", return_value=0):
            cli_main.main()

            units = [unit for unit, _ in scheduled]
            assert "hours" in units, units

            # Startup ran it once...
            assert maintenance.call_count == 1
            # ...and firing the scheduled job runs it again, which is the
            # whole point: a months-long container never restarts.
            for unit, fn in scheduled:
                if unit == "hours":
                    fn()
            assert maintenance.call_count == 2
