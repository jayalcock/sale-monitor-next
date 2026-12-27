"""Shared state for long-running background jobs.

Lives in SQLite rather than process memory because gunicorn runs two
workers: the request that *starts* a job and the request that *polls* it
routinely land on different ones, so an in-process registry would answer
"unknown job" about half the time.  It also means a job survives long
enough to be reported after the worker running it is recycled.
"""
import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from sale_monitor.storage import sqlite_util

logger = logging.getLogger(__name__)

#: A job whose heartbeat is older than this is treated as dead — the worker
#: running it was killed (gunicorn timeout, container restart).
STALE_AFTER_SECONDS = 300


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


class JobStore:
    """Create, update and query background job records."""

    def __init__(self, db_path: str):
        self.db_path = db_path
        self._ensure_table()

    def _ensure_table(self) -> None:
        with sqlite_util.connection(self.db_path) as conn:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    status TEXT NOT NULL,
                    total INTEGER DEFAULT 0,
                    completed INTEGER DEFAULT 0,
                    updated INTEGER DEFAULT 0,
                    failed INTEGER DEFAULT 0,
                    detail TEXT,
                    error TEXT,
                    started_at TEXT NOT NULL,
                    heartbeat_at TEXT NOT NULL,
                    finished_at TEXT
                )
            """)
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_jobs_kind_status "
                "ON jobs(kind, status, heartbeat_at DESC)"
            )

    # ── lifecycle ────────────────────────────────────────────────────────

    def create(self, job_id: str, kind: str, total: int = 0) -> Dict[str, Any]:
        now = _utcnow()
        with sqlite_util.connection(self.db_path) as conn:
            conn.execute(
                "INSERT INTO jobs (id, kind, status, total, started_at, heartbeat_at) "
                "VALUES (?, ?, 'running', ?, ?, ?)",
                (job_id, kind, total, now, now),
            )
        return self.get(job_id) or {}

    def create_if_idle(self, job_id: str, kind: str, total: int = 0,
                       failed: int = 0) -> Tuple[Dict[str, Any], bool]:
        """Start a job unless one of *kind* is already alive.

        Returns ``(job, created)``.  The check and the insert share one write
        transaction, so two simultaneous requests (any thread, any worker)
        can't both start a job.  *failed* counts items rejected up front.
        """
        now = _utcnow()
        with sqlite_util.connection(self.db_path) as conn:
            conn.row_factory = _dict_factory
            conn.execute("BEGIN IMMEDIATE")
            rows = conn.execute(
                "SELECT * FROM jobs WHERE kind = ? AND status = 'running' "
                "ORDER BY heartbeat_at DESC",
                (kind,),
            ).fetchall()
            for row in rows:
                if _with_liveness(row)["status"] == "running":
                    return row, False
                conn.execute(
                    "UPDATE jobs SET status = 'stalled', error = ?, finished_at = ? "
                    "WHERE id = ?",
                    ("worker stopped reporting progress", now, row["id"]),
                )
            conn.execute(
                "INSERT INTO jobs (id, kind, status, total, completed, failed, "
                "started_at, heartbeat_at) VALUES (?, ?, 'running', ?, ?, ?, ?, ?)",
                (job_id, kind, total, failed, failed, now, now),
            )
            job = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        return job, True

    def heartbeat(self, job_id: str, **fields) -> None:
        """Record progress. Any of completed/updated/failed/detail may be set."""
        allowed = {"completed", "updated", "failed", "detail", "total"}
        sets = ["heartbeat_at = ?"]
        params: List[Any] = [_utcnow()]
        for key, value in fields.items():
            if key not in allowed:
                continue
            sets.append(f"{key} = ?")
            params.append(json.dumps(value) if key == "detail" and not isinstance(value, str) else value)
        params.append(job_id)
        with sqlite_util.connection(self.db_path) as conn:
            conn.execute(f"UPDATE jobs SET {', '.join(sets)} WHERE id = ?", params)

    def finish(self, job_id: str, *, status: str = "done",
               error: Optional[str] = None, **fields) -> None:
        now = _utcnow()
        self.heartbeat(job_id, **fields)
        with sqlite_util.connection(self.db_path) as conn:
            conn.execute(
                "UPDATE jobs SET status = ?, error = ?, finished_at = ?, heartbeat_at = ? "
                "WHERE id = ?",
                (status, error, now, now, job_id),
            )

    # ── queries ──────────────────────────────────────────────────────────

    def get(self, job_id: str) -> Optional[Dict[str, Any]]:
        with sqlite_util.connection(self.db_path, row_factory=None) as conn:
            conn.row_factory = _dict_factory
            row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        if row is None:
            return None
        return _with_liveness(row)

    def latest(self, kind: str) -> Optional[Dict[str, Any]]:
        """The most recently started job of *kind*, whatever its status."""
        with sqlite_util.connection(self.db_path) as conn:
            conn.row_factory = _dict_factory
            row = conn.execute(
                "SELECT * FROM jobs WHERE kind = ? ORDER BY started_at DESC LIMIT 1",
                (kind,),
            ).fetchone()
        return _with_liveness(row) if row else None

    def active(self, kind: str) -> Optional[Dict[str, Any]]:
        """The currently-running job of *kind*, if one is genuinely alive.

        A record left 'running' by a killed worker is reaped rather than
        blocking every future run.
        """
        with sqlite_util.connection(self.db_path) as conn:
            conn.row_factory = _dict_factory
            rows = conn.execute(
                "SELECT * FROM jobs WHERE kind = ? AND status = 'running' "
                "ORDER BY heartbeat_at DESC",
                (kind,),
            ).fetchall()
        for row in rows:
            job = _with_liveness(row)
            if job["status"] == "running":
                return job
            self.finish(job["id"], status="stalled",
                        error="worker stopped reporting progress")
        return None

    def cleanup(self, keep_hours: int = 24) -> int:
        cutoff = (datetime.now(timezone.utc) - timedelta(hours=keep_hours)).isoformat()
        with sqlite_util.connection(self.db_path) as conn:
            cur = conn.execute(
                "DELETE FROM jobs WHERE status != 'running' AND heartbeat_at < ?",
                (cutoff,),
            )
            return cur.rowcount or 0


def _dict_factory(cursor, row):
    return {col[0]: row[i] for i, col in enumerate(cursor.description)}


def _with_liveness(job: Dict[str, Any]) -> Dict[str, Any]:
    """Downgrade a 'running' job whose worker has gone silent to 'stalled'."""
    if job.get("status") != "running":
        return job
    try:
        beat = datetime.fromisoformat(job["heartbeat_at"])
    except (TypeError, ValueError):
        return job
    if beat.tzinfo is None:
        beat = beat.replace(tzinfo=timezone.utc)
    age = (datetime.now(timezone.utc) - beat).total_seconds()
    if age > STALE_AFTER_SECONDS:
        job = dict(job)
        job["status"] = "stalled"
        job["error"] = job.get("error") or "worker stopped reporting progress"
    return job
