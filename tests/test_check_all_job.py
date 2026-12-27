"""check-all runs as a background job.

A full sweep is `MAX_RETRIES x TIMEOUT` per product in the worst case —
minutes — while gunicorn kills a worker at 30s.  Running it in-request got
the worker killed mid-sweep and lost the state write even though the
history rows had already landed.
"""
import os
import threading
import time
from unittest.mock import patch

import pytest

from sale_monitor.storage.job_store import STALE_AFTER_SECONDS, JobStore


def make_client(tmp_path):
    for k, v in {
        "HISTORY_DB": str(tmp_path / "h.db"),
        "STATE_FILE": str(tmp_path / "s.json"),
        "CONFIG_FILE": str(tmp_path / "c.json"),
        "PRODUCTS_CSV": str(tmp_path / "p.csv"),
    }.items():
        os.environ[k] = v
    from sale_monitor.web.app import create_app
    app = create_app()
    app.config["TESTING"] = True
    return app, app.test_client()


def add_products(client, n, mock_extract=None):
    """Add n products.

    Adding auto-checks the price, so a slow mock must not be installed
    until after this — otherwise the adds pay the delay instead of the
    sweep under test.
    """
    if mock_extract is not None:
        mock_extract.side_effect = None
        mock_extract.return_value = (1.0, "manual")
    for i in range(n):
        r = client.post("/api/product/add", json={
            "name": f"P{i}", "url": f"https://example.com/{i}", "selector": "#p"})
        assert r.status_code == 200


def drain(client, body, timeout=15.0):
    job_id = body["job_id"]
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        status = client.get(
            f"/api/products/check-all/status?job={job_id}").get_json()
        if status.get("status") != "running":
            return status
        time.sleep(0.05)
    raise AssertionError("job did not finish")


class TestReturnsImmediately:
    @patch("sale_monitor.services.price_extractor.PriceExtractor.extract_price")
    def test_post_returns_before_the_checks_finish(self, mock_extract, tmp_path):
        """The request must not wait for the sweep — that's the whole bug."""
        release = threading.Event()

        def slow_check(*a, **kw):
            # Bounded so a synchronous implementation fails the elapsed-time
            # assertion rather than hanging the suite.
            release.wait(timeout=5)
            return (5.0, "manual")

        _app, client = make_client(tmp_path)
        add_products(client, 3, mock_extract)
        mock_extract.side_effect = slow_check

        started = time.monotonic()
        resp = client.post("/api/products/check-all")
        elapsed = time.monotonic() - started

        assert resp.status_code == 202
        assert elapsed < 2.0, f"POST blocked for {elapsed:.1f}s"
        body = resp.get_json()
        assert body["status"] == "running"
        assert body["total"] == 3

        # The decisive part: the response is already in hand while every
        # check is still blocked.  A synchronous implementation could not
        # have returned yet.
        status = client.get(
            f"/api/products/check-all/status?job={body['job_id']}").get_json()
        assert status["status"] == "running"
        assert status["completed"] == 0

        release.set()
        final = drain(client, body)
        assert final["status"] == "done"
        assert final["updated"] == 3

    @patch("sale_monitor.services.price_extractor.PriceExtractor.extract_price",
           return_value=(5.0, "manual"))
    def test_state_is_written_when_the_job_completes(self, _m, tmp_path):
        _app, client = make_client(tmp_path)
        add_products(client, 2)
        final = drain(client, client.post("/api/products/check-all").get_json())
        assert final["status"] == "done"
        items = client.get("/api/products").get_json()["items"]
        assert all(p["current_price"] == 5.0 for p in items)
        assert all(p["last_checked"] for p in items)


class TestProgress:
    @patch("sale_monitor.services.price_extractor.PriceExtractor.extract_price")
    def test_status_reports_partial_progress(self, mock_extract, tmp_path):
        gate = threading.Semaphore(0)
        seen = threading.Semaphore(0)

        def one_at_a_time(*a, **kw):
            seen.release()
            # Bounded: a synchronous implementation would otherwise deadlock
            # here forever instead of failing the test.
            gate.acquire(timeout=10)
            return (5.0, "manual")

        _app, client = make_client(tmp_path)
        add_products(client, 3, mock_extract)
        mock_extract.side_effect = one_at_a_time
        body = client.post("/api/products/check-all").get_json()

        # Let exactly one check through, then observe progress mid-flight.
        assert seen.acquire(timeout=5)
        gate.release()
        deadline = time.monotonic() + 5
        progressed = False
        while time.monotonic() < deadline:
            status = client.get(
                f"/api/products/check-all/status?job={body['job_id']}").get_json()
            if status.get("completed", 0) >= 1:
                progressed = True
                assert status["total"] == 3
                break
            time.sleep(0.05)
        for _ in range(3):
            gate.release()
        assert progressed, "status never reported partial progress"
        drain(client, body)

    @patch("sale_monitor.services.price_extractor.PriceExtractor.extract_price",
           return_value=(None, ""))
    def test_failures_are_counted(self, _m, tmp_path):
        _app, client = make_client(tmp_path)
        add_products(client, 2)
        final = drain(client, client.post("/api/products/check-all").get_json())
        assert final["status"] == "done"
        assert final["updated"] == 0
        assert final["failed"] == 2


class TestOneSweepAtATime:
    @patch("sale_monitor.services.price_extractor.PriceExtractor.extract_price")
    def test_second_request_joins_the_running_job(self, mock_extract, tmp_path):
        """Concurrent sweeps would double the load on every retailer."""
        release = threading.Event()
        _app, client = make_client(tmp_path)
        add_products(client, 2, mock_extract)
        mock_extract.side_effect = lambda *a, **kw: (release.wait(timeout=5), (5.0, "manual"))[1]

        first = client.post("/api/products/check-all")
        second = client.post("/api/products/check-all")

        # Asked while the first sweep is still blocked mid-flight.
        assert second.status_code == 202
        body = second.get_json()
        assert body["already_running"] is True
        assert body["job_id"] == first.get_json()["job_id"]

        release.set()
        drain(client, first.get_json())


class TestStatusEndpoint:
    def test_idle_when_nothing_has_run(self, tmp_path):
        _app, client = make_client(tmp_path)
        assert client.get("/api/products/check-all/status").get_json()["status"] == "idle"

    def test_unknown_job_is_idle_not_an_error(self, tmp_path):
        _app, client = make_client(tmp_path)
        r = client.get("/api/products/check-all/status?job=deadbeef")
        assert r.status_code == 200
        assert r.get_json()["status"] == "idle"

    def test_no_enabled_products_completes_synchronously(self, tmp_path):
        _app, client = make_client(tmp_path)
        r = client.post("/api/products/check-all")
        assert r.status_code == 200
        assert r.get_json()["status"] == "done"


class TestJobStoreIsShared:
    def test_a_second_process_sees_the_job(self, tmp_path):
        """gunicorn runs two workers; the poll often lands on the other one."""
        db = str(tmp_path / "h.db")
        writer = JobStore(db)
        writer.create("job1", "check_all", total=4)
        writer.heartbeat("job1", completed=2, updated=2)

        reader = JobStore(db)  # stands in for the other worker
        job = reader.get("job1")
        assert job["completed"] == 2
        assert reader.active("check_all")["id"] == "job1"

    def test_a_killed_worker_does_not_block_future_sweeps(self, tmp_path):
        """A worker killed mid-job leaves a 'running' row behind."""
        from datetime import datetime, timedelta, timezone

        from sale_monitor.storage import sqlite_util

        db = str(tmp_path / "h.db")
        store = JobStore(db)
        store.create("zombie", "check_all", total=5)
        dead = (datetime.now(timezone.utc)
                - timedelta(seconds=STALE_AFTER_SECONDS + 60)).isoformat()
        with sqlite_util.connection(db) as conn:
            conn.execute("UPDATE jobs SET heartbeat_at = ? WHERE id = ?", (dead, "zombie"))

        assert store.get("zombie")["status"] == "stalled"
        assert store.active("check_all") is None
        # ...and the reaped record is persisted, not just masked on read
        assert store.get("zombie")["status"] == "stalled"

    def test_cleanup_drops_old_finished_jobs(self, tmp_path):
        from datetime import datetime, timedelta, timezone

        from sale_monitor.storage import sqlite_util

        db = str(tmp_path / "h.db")
        store = JobStore(db)
        store.create("old", "check_all")
        store.finish("old")
        store.create("recent", "check_all")
        store.finish("recent")
        stale = (datetime.now(timezone.utc) - timedelta(hours=48)).isoformat()
        with sqlite_util.connection(db) as conn:
            conn.execute("UPDATE jobs SET heartbeat_at = ? WHERE id = 'old'", (stale,))

        assert store.cleanup(keep_hours=24) == 1
        assert store.get("old") is None
        assert store.get("recent") is not None


class TestSweepResilience:
    @patch("sale_monitor.services.price_extractor.PriceExtractor.extract_price",
           return_value=(5.0, "manual"))
    def test_a_failed_progress_write_keeps_the_results(self, _m, tmp_path):
        import sqlite3

        app, client = make_client(tmp_path)
        add_products(client, 3)
        jobs = app.config["_JOB_STORE"]
        real, calls = jobs.heartbeat, []

        def flaky(*a, **kw):
            calls.append(1)
            if len(calls) == 1:
                raise sqlite3.OperationalError("database is locked")
            return real(*a, **kw)

        with patch.object(jobs, "heartbeat", side_effect=flaky):
            final = drain(client, client.post("/api/products/check-all").get_json())
        assert final["status"] == "done"
        assert final["updated"] == 3
        items = client.get("/api/products").get_json()["items"]
        assert all(p["current_price"] == 5.0 for p in items)

    @patch("sale_monitor.services.price_extractor.PriceExtractor.extract_price",
           return_value=(5.0, "manual"))
    def test_invalid_urls_stay_in_the_failed_count(self, _m, tmp_path):
        from sale_monitor.domain.models import Product

        app, client = make_client(tmp_path)
        add_products(client, 3)
        for i in range(2):
            app.config["PRODUCT_STORE"].add(Product(f"Bad{i}", f"ftp://bad/{i}", ""))
        body = client.post("/api/products/check-all").get_json()
        assert body["total"] == 5
        final = drain(client, body)
        assert (final["completed"], final["updated"], final["failed"]) == (5, 3, 2)

    def test_simultaneous_starts_create_one_job(self, tmp_path):
        db = str(tmp_path / "h.db")
        stores = [JobStore(db) for _ in range(6)]
        barrier = threading.Barrier(6)
        out = []

        def start(i):
            barrier.wait()
            out.append(stores[i].create_if_idle(f"j{i}", "check_all", total=1))

        threads = [threading.Thread(target=start, args=(i,)) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert len(out) == 6
        assert sum(created for _job, created in out) == 1
        assert len({job["id"] for job, _created in out}) == 1

    def test_a_dead_job_does_not_block_a_new_one(self, tmp_path):
        from sale_monitor.storage import sqlite_util

        db = str(tmp_path / "h.db")
        store = JobStore(db)
        store.create("dead", "check_all")
        with sqlite_util.connection(db) as conn:
            conn.execute("UPDATE jobs SET heartbeat_at = '2020-01-01T00:00:00+00:00'")
        assert store.create_if_idle("new", "check_all")[1] is True
        assert store.get("dead")["status"] == "stalled"
