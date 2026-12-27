"""One place that knows how to open this application's SQLite database.

Every store shares a single file (`history.db`) across several processes:
two gunicorn workers and the CLI monitor, all on an Unraid FUSE share.

What a bare ``sqlite3.connect(path)`` gets you and what this deployment
actually needs differ in one place that matters:

* ``journal_mode`` defaults to **delete**, not TRUNCATE.  TRUNCATE is a
  deliberate choice here — the FUSE share handles journal *removal*
  unreliably, and zeroing the journal in place avoids that.  Opening a
  connection without setting it means writing that file in a mode the
  deployment specifically rejected.
* Connections must be closed.  ``with sqlite3.connect(...)`` commits but
  leaves the handle open until garbage collection, holding a lock on a
  shared file for an unbounded time.

``busy_timeout`` and ``synchronous=FULL`` are set explicitly too, but for
legibility rather than correction: Python already derives busy_timeout
from its ``timeout`` argument (5s by default) and SQLite's synchronous
default is already FULL.  Stating them keeps the contract in one visible
place instead of resting on two libraries' defaults.

Import this rather than calling ``sqlite3.connect`` directly.
"""
import sqlite3
from contextlib import contextmanager
from typing import Iterator

#: How long a connection waits for a competing writer before giving up.
BUSY_TIMEOUT_MS = 5000


def _set_journal_mode(conn: sqlite3.Connection) -> None:
    """Switch to TRUNCATE journalling, or raise if that didn't happen.

    The PRAGMA has to read the schema, so it fails with "database is locked"
    while another process holds an exclusive lock (a VACUUM, say).  Each try
    already waits BUSY_TIMEOUT_MS; one retry rides out a slightly longer lock.
    """
    try:
        row = conn.execute("PRAGMA journal_mode=TRUNCATE").fetchone()
    except sqlite3.OperationalError:
        row = conn.execute("PRAGMA journal_mode=TRUNCATE").fetchone()
    mode = str(row[0]).lower() if row else "unknown"
    if mode not in ("truncate", "memory"):  # "memory" is an in-memory DB
        raise sqlite3.OperationalError(
            f"could not switch journal mode to TRUNCATE (still {mode})")


def connect(db_path: str, *, row_factory=None) -> sqlite3.Connection:
    """Open a connection configured for this deployment.

    TRUNCATE, not WAL: the data dir lives on an Unraid FUSE share, where
    WAL's shared-memory (-shm) locking is unreliable across processes and
    repeatedly corrupted this file.  ``synchronous=FULL`` and
    ``busy_timeout`` cover the concurrency that gives up.

    Raises ``sqlite3.Error`` if the connection can't be configured.
    """
    conn = sqlite3.connect(db_path, timeout=BUSY_TIMEOUT_MS / 1000)
    try:
        _set_journal_mode(conn)
        conn.execute("PRAGMA synchronous=FULL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
    except sqlite3.Error:
        # Never hand back a half-configured connection: it would write in
        # the `delete` journal mode this deployment rejects.
        conn.close()
        raise
    if row_factory is not None:
        conn.row_factory = row_factory
    return conn


@contextmanager
def connection(db_path: str, *, row_factory=None) -> Iterator[sqlite3.Connection]:
    """Connection context manager that commits *and* closes.

    ``with sqlite3.connect(...)`` only commits — it leaves the handle open
    until garbage collection, holding a lock on a shared file for an
    unbounded time.
    """
    conn = connect(db_path, row_factory=row_factory)
    try:
        with conn:
            yield conn
    finally:
        conn.close()
