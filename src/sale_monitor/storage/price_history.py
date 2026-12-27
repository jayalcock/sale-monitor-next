"""
SQLite-based storage for historical price data.
"""
import csv
import logging
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import List, Optional, Tuple

from sale_monitor.storage import sqlite_util


def _cutoff_iso(days: int) -> str:
    """UTC cutoff timestamp for "last N days" windows.

    Stored timestamps are UTC ISO strings with offset, so cutoffs must be
    produced the same way for lexicographic comparison to be correct.
    """
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()


logger = logging.getLogger(__name__)


class PriceHistory:
    """Manages historical price data in SQLite."""

    #: Milliseconds a connection waits for a competing writer.
    BUSY_TIMEOUT_MS = sqlite_util.BUSY_TIMEOUT_MS

    def __init__(self, db_path: str):
        self.db_path = db_path
        self._init_db()

    # --- connections ---
    def _connect(self) -> sqlite3.Connection:
        """Open a configured connection (see ``storage.sqlite_util``)."""
        return sqlite_util.connect(self.db_path)

    def _conn(self):
        """Connection context manager that commits *and* closes."""
        return sqlite_util.connection(self.db_path)

    # --- integrity helpers ---
    def _db_status(self) -> str:
        """Classify the DB file before any destructive quarantine decision.

        Returns "ok", "locked" (another process holds the file — transient,
        must NOT be treated as corruption), "corrupt" (genuinely malformed),
        or "error" (couldn't tell, e.g. an I/O error on the share). Only
        "corrupt" justifies quarantining the file.
        The busy timeout lets brief startup contention resolve instead of being
        misread as corruption and quarantining the shared products table.
        """
        try:
            with closing(sqlite3.connect(self.db_path, timeout=5.0)) as conn:
                row = conn.execute("PRAGMA integrity_check").fetchone()
                return "ok" if (row and row[0] == "ok") else "corrupt"
        except sqlite3.DatabaseError as e:
            msg = str(e).lower()
            if "lock" in msg or "busy" in msg:
                return "locked"
            if "malformed" in msg or "not a database" in msg:
                return "corrupt"
            return "error"

    def _integrity_ok(self) -> bool:
        """Back-compat shim: True only when the DB is positively healthy."""
        return self._db_status() == "ok"

    def ping(self) -> bool:
        """Cheapest possible "is the DB usable" probe."""
        try:
            with self._conn() as conn:
                conn.execute("SELECT 1 FROM price_history LIMIT 1")
            return True
        except sqlite3.Error:
            return False

    def quick_check(self) -> bool:
        """``PRAGMA quick_check`` — page-level sanity, no index cross-check.

        A full ``integrity_check`` reads and re-verifies every index in the
        file; on a growing history DB that is slow and holds a read lock for
        its duration, which is too expensive for a polled health endpoint.
        """
        try:
            with self._conn() as conn:
                row = conn.execute("PRAGMA quick_check(1)").fetchone()
            return bool(row and row[0] == "ok")
        except sqlite3.Error:
            return False

    def integrity_check(self) -> bool:
        """Full ``PRAGMA integrity_check`` (slow; on-demand only)."""
        return self._db_status() == "ok"

    def row_count(self) -> int:
        try:
            with self._conn() as conn:
                row = conn.execute("SELECT COUNT(*) FROM price_history").fetchone()
            return int(row[0]) if row else 0
        except sqlite3.Error:
            return 0

    def rate_cache_timestamps(self, base_currencies) -> dict:
        """Newest cached-rate timestamp per base currency."""
        bases = list(base_currencies)
        if not bases:
            return {}
        placeholders = ",".join("?" for _ in bases)
        with self._conn() as conn:
            rows = conn.execute(
                f"SELECT base_currency, MAX(timestamp) FROM exchange_rates "
                f"WHERE base_currency IN ({placeholders}) GROUP BY base_currency",
                tuple(bases),
            ).fetchall()
        return {r[0]: r[1] for r in rows}

    def get_max_price_cad(self, product_url: str) -> Optional[float]:
        """Highest successful base-currency price ever seen for a product."""
        with self._conn() as conn:
            row = conn.execute(
                "SELECT MAX(price_cad) FROM price_history "
                "WHERE product_url = ? AND check_status = 'success' "
                "AND price_cad IS NOT NULL",
                (product_url,),
            ).fetchone()
        return row[0] if row and row[0] else None

    def _quarantine_db_files(self):
        """Rename DB and its -wal/-shm to a timestamped .corrupt-* name."""
        p = Path(self.db_path)
        if not p.exists():
            return
        ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        quarantine = p.parent / f"{p.name}.corrupt-{ts}"
        try:
            p.rename(quarantine)
        except (OSError, IOError):
            return
        for suffix in ("-wal", "-shm"):
            side = Path(self.db_path + suffix)
            if side.exists():
                try:
                    side.rename(Path(str(quarantine) + suffix))
                except (OSError, IOError):
                    pass

    def _init_db(self):
        """Initialize database schema."""
        Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
        
        # Attempt to recover from transient WAL issues before quarantine
        if not self._integrity_ok():
            try:
                with self._conn() as conn:
                    try:
                        # Try passive checkpoint first (doesn't block writers)
                        conn.execute("PRAGMA wal_checkpoint(PASSIVE)")
                    except sqlite3.Error:
                        pass
            except sqlite3.Error:
                pass
            # Re-check after checkpoint attempt. Only a positively
            # "corrupt" result quarantines — a "locked"/busy DB is left
            # untouched so a transient lock during concurrent startup cannot
            # wipe the products/purchases tables sharing this same file.
            if self._db_status() == "corrupt":
                self._quarantine_db_files()

        # TRUNCATE journalling, synchronous=FULL and busy_timeout are applied
        # by _connect(): the data dir lives on an Unraid FUSE share, where
        # WAL's shared-memory (-shm) locking is unreliable across processes
        # and repeatedly corrupted this file.
        with self._conn() as conn:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS price_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    product_url TEXT NOT NULL,
                    product_name TEXT NOT NULL,
                    price REAL,
                    timestamp TEXT NOT NULL,
                    check_status TEXT DEFAULT 'success',
                    currency TEXT DEFAULT 'CAD',
                    price_cad REAL
                )
            """)
            # Index for faster queries
            conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_product_url 
                                ON price_history(product_url)
            """)
            conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_timestamp 
                ON price_history(timestamp)
            """)
            # Composite index for the most common query pattern
            conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_product_url_timestamp
                ON price_history(product_url, timestamp DESC)
            """)
            # Composite index for failure stats queries
            conn.execute("""
                CREATE INDEX IF NOT EXISTS idx_product_url_status
                ON price_history(product_url, check_status, timestamp DESC)
            """)
            
            # Exchange rates cache table
            conn.execute("""
                CREATE TABLE IF NOT EXISTS exchange_rates (
                    base_currency TEXT NOT NULL,
                    target_currency TEXT NOT NULL,
                    rate REAL NOT NULL,
                    timestamp TEXT NOT NULL,
                    PRIMARY KEY (base_currency, target_currency)
                )
            """)
            
            # Migration: add currency and price_cad columns if they don't exist
            cursor = conn.execute("PRAGMA table_info(price_history)")
            columns = [row[1] for row in cursor.fetchall()]
            
            if 'currency' not in columns:
                conn.execute("ALTER TABLE price_history ADD COLUMN currency TEXT DEFAULT 'CAD'")
            if 'price_cad' not in columns:
                conn.execute("ALTER TABLE price_history ADD COLUMN price_cad REAL")
            
            # Data hygiene: normalize currency to uppercase
            try:
                conn.execute("""
                    UPDATE price_history
                    SET currency = UPPER(currency)
                    WHERE currency IS NOT NULL AND currency <> UPPER(currency)
                """)
            except sqlite3.Error:
                pass

            # Drop old redundant single-column indexes (covered by composites above)
            conn.execute("DROP INDEX IF EXISTS idx_product_url")
            conn.execute("DROP INDEX IF EXISTS idx_timestamp")
            # Drop unused covering index from prior version
            conn.execute("DROP INDEX IF EXISTS idx_status_ts_url_price")

            conn.commit()

            # Keep query planner statistics fresh
            try:
                conn.execute("ANALYZE")
            except sqlite3.Error:
                pass

        # Run schema migrations (versioned, idempotent)
        from sale_monitor.storage.migrations import run_migrations
        run_migrations(self.db_path)

    def record_price(
        self,
        product_url: str,
        product_name: str,
        price: Optional[float],
        timestamp: Optional[str] = None,
        status: str = "success",
        currency: str = "CAD",
        price_cad: Optional[float] = None
    ):
        """Record a price check with currency information."""
        if timestamp is None:
            # Store UTC with offset so clients can render correctly in local time
            timestamp = datetime.now(timezone.utc).isoformat()

        # Normalize currency code
        cur = (currency or "CAD").strip().upper()
        if len(cur) != 3 or not cur.isalpha():
            cur = "CAD"

        # Auto-store price_cad for CAD entries; for non-CAD keep the
        # provided value (which captures the exchange rate at check time).
        if cur == "CAD" and price_cad is None:
            price_cad = price

        def _do_insert():
            with self._conn() as conn:
                conn.execute(
                    """
                    INSERT INTO price_history
                    (product_url, product_name, price, timestamp, check_status, currency, price_cad)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (product_url, product_name, price, timestamp, status, cur, price_cad)
                )
                conn.commit()

        try:
            _do_insert()
        except sqlite3.DatabaseError:
            # Only a positively *corrupt* DB may be quarantined.  A "locked"
            # result means another process is mid-write: the products and
            # purchases tables live in this same file, so renaming it away
            # on transient contention wipes them (see _init_db).
            if self._db_status() == "corrupt":
                self._quarantine_db_files()
                self._init_db()
                _do_insert()
            else:
                raise

    def get_history_extended(
        self,
        product_url: str,
        days: Optional[int] = None,
        limit: Optional[int] = None
    ) -> List[Tuple[str, float, str, str, Optional[float]]]:
        """
        Get price history for a product with currency information.

        Returns list of (timestamp, price, status, currency, price_cad) tuples.
        """
        with self._conn() as conn:
            query = """
                SELECT timestamp, price, check_status, currency, price_cad
                FROM price_history 
                WHERE product_url = ?
            """
            params: list = [product_url]

            if days is not None:
                query += " AND timestamp >= ?"
                params.append(_cutoff_iso(days))

            query += " ORDER BY timestamp DESC"
            
            if limit is not None:
                query += " LIMIT ?"
                params.append(limit)
            
            cursor = conn.execute(query, params)
            return cursor.fetchall()

    def get_history(
        self,
        product_url: str,
        days: Optional[int] = None,
        limit: Optional[int] = None
    ) -> List[Tuple[str, float, str]]:
        """
        Get price history for a product (backward-compatible format).

        Returns list of (timestamp, price, status) tuples.
        """
        extended = self.get_history_extended(product_url, days=days, limit=limit)
        return [(ts, price, status) for (ts, price, status, _cur, _cad) in extended]

    def get_all_products(self) -> List[Tuple[str, str]]:
        """Get list of all products with history. Returns (url, name) tuples."""
        with self._conn() as conn:
            cursor = conn.execute("""
                SELECT DISTINCT product_url, product_name 
                FROM price_history 
                ORDER BY product_name
            """)
            return cursor.fetchall()

    def get_all_history_extended(
        self,
        days: Optional[int] = None,
        url_filter: Optional[set] = None,
    ) -> dict:
        """Fetch history for all products in a single query.

        Args:
            days: Restrict to records within the last N days.
            url_filter: If provided, only include these URLs.

        Returns:
            dict mapping product_url -> list of (timestamp, price, status, currency, price_cad) tuples,
            ordered newest-first per product.
        """
        with self._conn() as conn:
            query = """
                SELECT product_url, timestamp, price, check_status, currency, price_cad
                FROM price_history
            """
            params: list = []

            if days is not None:
                query += " WHERE timestamp >= ?"
                params.append(_cutoff_iso(days))

            query += " ORDER BY product_url, timestamp DESC"

            cursor = conn.execute(query, params)

            result: dict = {}
            for row in cursor:
                url = row[0]
                if url_filter is not None and url not in url_filter:
                    continue
                result.setdefault(url, []).append((row[1], row[2], row[3], row[4], row[5]))

            return result

    def get_daily_history(
        self,
        days: Optional[int] = None,
        url_filter: Optional[set] = None,
    ) -> dict:
        """Fetch one record per product per day (latest successful check).

        Performs downsampling in SQL so Python never sees the full row set.
        Returns dict mapping product_url -> list of (timestamp, price, currency, price_cad).
        """
        with self._conn() as conn:
            conditions = ["check_status = 'success'"]
            params: list = []

            if days is not None:
                conditions.append("timestamp >= ?")
                params.append(_cutoff_iso(days))

            where = "WHERE " + " AND ".join(conditions)

            query = f"""
                SELECT product_url, timestamp, price, currency, price_cad
                FROM price_history
                {where}
                  AND rowid IN (
                    SELECT rowid FROM (
                      SELECT rowid, ROW_NUMBER() OVER (
                        PARTITION BY product_url, SUBSTR(timestamp, 1, 10)
                        ORDER BY timestamp DESC
                      ) AS rn
                      FROM price_history
                      {where}
                    ) WHERE rn = 1
                  )
                ORDER BY product_url, timestamp
            """
            # params used twice (outer + subquery)
            cursor = conn.execute(query, params + params)

            result: dict = {}
            for row in cursor:
                url = row[0]
                if url_filter is not None and url not in url_filter:
                    continue
                result.setdefault(url, []).append((row[1], row[2], row[3], row[4]))

            return result

    def get_price_changes(
        self, 
        product_url: str, 
        days: Optional[int] = None
    ) -> List[Tuple[str, float, float]]:
        """
        Get only records where price changed.
        
        Returns list of (timestamp, old_price, new_price) tuples.
        """
        history = self.get_history_extended(product_url, days=days)
        if not history:
            return []
        
        changes = []
        prev_price = None
        
        for timestamp, price, status, _currency, _price_cad in reversed(history):  # oldest to newest
            if status != "success":
                continue
            if prev_price is not None and price != prev_price:
                changes.append((timestamp, prev_price, price))
            prev_price = price
        
        return list(reversed(changes))  # newest to oldest

    def cleanup_old_records(self, retention_days: int) -> int:
        """Delete records older than retention_days. Returns rows deleted."""
        if retention_days <= 0:
            return 0  # 0 means keep forever

        with self._conn() as conn:
            result = conn.execute(
                "DELETE FROM price_history WHERE timestamp < ?",
                (_cutoff_iso(retention_days),)
            )
            deleted = result.rowcount
            conn.commit()
            return deleted or 0

    # --- maintenance ---
    def free_space_ratio(self) -> float:
        """Fraction of the DB file that is unused (freelist) pages."""
        try:
            with self._conn() as conn:
                free = conn.execute("PRAGMA freelist_count").fetchone()[0]
                total = conn.execute("PRAGMA page_count").fetchone()[0]
        except sqlite3.Error:
            return 0.0
        return (free / total) if total else 0.0

    def vacuum(self) -> bool:
        """Rewrite the DB file, reclaiming freed pages. True on success.

        Deletes (retention cleanup) only move pages onto the freelist; the
        file itself never shrinks.  On the FUSE share a needlessly large
        file is slower to copy and a bigger corruption surface.
        """
        conn = None
        try:
            conn = self._connect()
            # VACUUM cannot run inside a transaction.
            conn.isolation_level = None
            conn.execute("VACUUM")
            return True
        except sqlite3.Error as e:
            logger.error("VACUUM failed: %s", e)
            return False
        finally:
            if conn is not None:
                conn.close()

    def vacuum_if_bloated(self, min_ratio: float = 0.25, min_pages: int = 256) -> bool:
        """VACUUM only when enough of the file is actually reclaimable.

        VACUUM rewrites the whole file and holds an exclusive lock, so it is
        not something to do on every cycle.
        """
        try:
            with self._conn() as conn:
                free = conn.execute("PRAGMA freelist_count").fetchone()[0]
                total = conn.execute("PRAGMA page_count").fetchone()[0]
        except sqlite3.Error:
            return False
        if not total or free < min_pages or (free / total) < min_ratio:
            return False
        logger.info("Vacuuming %s (%d of %d pages free)", self.db_path, free, total)
        return self.vacuum()

    def backup_to(self, dest_path: str) -> bool:
        """Write a consistent copy of the DB to *dest_path*.

        Uses ``VACUUM INTO`` (compact, and safe while other processes are
        writing), falling back to the online-backup API on older SQLite.
        Returns True if the copy was written.
        """
        dest = Path(dest_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".partial")
        if tmp.exists():
            tmp.unlink()

        conn = None
        try:
            conn = self._connect()
            conn.isolation_level = None
            try:
                conn.execute("VACUUM INTO ?", (str(tmp),))
            except sqlite3.OperationalError:
                # SQLite < 3.27 has no VACUUM INTO
                dest_conn = sqlite3.connect(
                    str(tmp), timeout=self.BUSY_TIMEOUT_MS / 1000
                )
                try:
                    conn.backup(dest_conn)
                finally:
                    dest_conn.close()
            tmp.replace(dest)
            return True
        except (sqlite3.Error, OSError) as e:
            logger.error("Backup of %s failed: %s", self.db_path, e)
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass
            return False
        finally:
            if conn is not None:
                conn.close()

    #: A DB holding less than this share of the last backup's history rows
    #: is treated as damaged rather than merely trimmed by retention.
    BACKUP_MIN_ROW_RATIO = 0.2

    @staticmethod
    def _content_counts(db_path: str) -> Optional[Tuple[int, int]]:
        """(history rows, products) in *db_path*, or None if unreadable."""
        try:
            with sqlite_util.connection(db_path) as conn:
                rows = conn.execute("SELECT COUNT(*) FROM price_history").fetchone()[0]
                has_products = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='products'"
                ).fetchone()
                products = (conn.execute("SELECT COUNT(*) FROM products").fetchone()[0]
                            if has_products else 0)
            return int(rows), int(products)
        except sqlite3.Error:
            return None

    def _lost_data_since(self, backups: List[Path]) -> bool:
        """True if this DB looks wiped compared with the newest usable backup.

        A corrupt DB is quarantined and replaced by an empty one before
        maintenance runs.  Backing that up would overwrite the day's good
        copy, and rotation would then drop the older ones.
        """
        for backup in reversed(backups):
            previous = self._content_counts(str(backup))
            if previous is None:
                continue
            current = self._content_counts(self.db_path)
            if current is None:
                logger.error("Backup skipped: %s could not be read", self.db_path)
                return True
            if (current[0] < previous[0] * self.BACKUP_MIN_ROW_RATIO
                    or (previous[1] > 0 and current[1] == 0)):
                logger.error(
                    "Backup skipped: %s has %d history rows and %d products, but "
                    "backup %s has %d and %d. Existing backups were kept. If the "
                    "drop is intentional, move the old backups away.",
                    self.db_path, *current, backup, *previous)
                return True
            return False
        return False

    def backup_rotating(self, backup_dir: str, keep: int = 7) -> Optional[str]:
        """Take a dated backup and prune all but the *keep* most recent.

        One file per UTC day, so calling this every cycle is cheap: the
        day's copy is simply rewritten. Returns the backup path, or None.

        Existing backups are left alone when the DB appears to have lost
        its data (see ``_lost_data_since``).
        """
        if keep <= 0:
            return None
        directory = Path(backup_dir)
        stem = Path(self.db_path).stem
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d")
        dest = directory / f"{stem}-{stamp}.db"
        if self._lost_data_since(sorted(directory.glob(f"{stem}-*.db"))):
            return None
        if not self.backup_to(str(dest)):
            return None

        existing = sorted(directory.glob(f"{stem}-*.db"))
        for old in existing[:-keep]:
            try:
                old.unlink()
            except OSError:
                pass
        return str(dest)

    def get_failure_stats(self, product_url: str, days: int = 7) -> dict:
        """Get failure statistics for a product over the last N days.
        
        Returns:
            dict with keys: total_checks, failed_checks, failure_rate, last_success, last_failure
        """
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        cutoff_iso = cutoff.isoformat()
        
        with self._conn() as conn:
            # Single query for all failure stats
            # Counts are scoped to cutoff window; last_success/last_failure span all time
            cursor = conn.execute(
                """
                SELECT
                    SUM(CASE WHEN timestamp >= ? THEN 1 ELSE 0 END) AS total,
                    SUM(CASE WHEN timestamp >= ? AND check_status != 'success' THEN 1 ELSE 0 END) AS failed,
                    MAX(CASE WHEN check_status = 'success' THEN timestamp END) AS last_success,
                    MAX(CASE WHEN check_status != 'success' THEN timestamp END) AS last_failure
                FROM price_history
                WHERE product_url = ?
                """,
                (cutoff_iso, cutoff_iso, product_url)
            )
            row = cursor.fetchone()
            total = row[0] if row and row[0] else 0
            failed = row[1] if row and row[1] else 0
            last_success = row[2] if row else None
            last_failure = row[3] if row else None
            
        failure_rate = (failed / total * 100) if total > 0 else 0
        
        return {
            'total_checks': total,
            'failed_checks': failed,
            'failure_rate': round(failure_rate, 1),
            'last_success': last_success,
            'last_failure': last_failure
        }

    def get_failure_stats_batch(self, product_urls: list, days: int = 7) -> dict:
        """Get failure statistics for multiple products in a single query.

        Returns dict mapping product_url -> failure stats dict (same shape as
        ``get_failure_stats``).  Products with no history are omitted.
        """
        if not product_urls:
            return {}

        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()

        with self._conn() as conn:
            placeholders = ",".join("?" for _ in product_urls)
            cursor = conn.execute(
                f"""
                SELECT
                    product_url,
                    COUNT(*),
                    SUM(CASE WHEN check_status != 'success' THEN 1 ELSE 0 END),
                    MAX(CASE WHEN check_status = 'success' THEN timestamp END),
                    MAX(CASE WHEN check_status != 'success' THEN timestamp END)
                FROM price_history
                WHERE product_url IN ({placeholders})
                  AND timestamp >= ?
                GROUP BY product_url
                """,
                list(product_urls) + [cutoff],
            )

            result = {}
            for row in cursor:
                url, total, failed, last_success, last_failure = row
                total = total or 0
                failed = failed or 0
                failure_rate = (failed / total * 100) if total > 0 else 0
                result[url] = {
                    "total_checks": total,
                    "failed_checks": failed,
                    "failure_rate": round(failure_rate, 1),
                    "last_success": last_success,
                    "last_failure": last_failure,
                }
            return result

    def get_recent_success_batch(self, product_urls: list, n: int = 3) -> dict:
        """Check if the last N checks for each product were all successes.

        Returns dict mapping product_url -> True if last N checks are all
        'success', False otherwise.  Products with fewer than N checks are
        considered not-all-success.
        """
        if not product_urls:
            return {}

        with self._conn() as conn:
            placeholders = ",".join("?" for _ in product_urls)
            rows = conn.execute(
                f"""
                SELECT product_url, check_status FROM (
                    SELECT product_url, check_status,
                           ROW_NUMBER() OVER (
                               PARTITION BY product_url ORDER BY timestamp DESC
                           ) AS rn
                    FROM price_history
                    WHERE product_url IN ({placeholders})
                ) WHERE rn <= ?
                """,
                list(product_urls) + [n],
            ).fetchall()

        counts: dict = {}
        successes: dict = {}
        for url, status in rows:
            counts[url] = counts.get(url, 0) + 1
            successes[url] = successes.get(url, 0) + (1 if status == "success" else 0)
        return {
            url: counts.get(url, 0) >= n and successes.get(url, 0) == counts.get(url, 0)
            for url in product_urls
        }

    def get_consecutive_failures(self, product_url: str, lookback: int = 50) -> int:
        """Number of most-recent consecutive non-success checks for a product.

        Returns 0 if the latest check succeeded (or there is no history).
        """
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT check_status FROM price_history "
                "WHERE product_url = ? ORDER BY timestamp DESC LIMIT ?",
                (product_url, lookback),
            ).fetchall()
        streak = 0
        for (status,) in rows:
            if status == "success":
                break
            streak += 1
        return streak

    def get_max_prices_batch(self, product_urls: list, days: Optional[int] = None) -> dict:
        """Get max successful price per product in a single query.

        Returns dict mapping product_url -> max_price (float).
        Products with no successful history are omitted.
        """
        if not product_urls:
            return {}

        with self._conn() as conn:
            placeholders = ",".join("?" for _ in product_urls)
            query = f"""
                SELECT product_url, MAX(price)
                FROM price_history
                WHERE product_url IN ({placeholders})
                  AND check_status = 'success'
            """
            params: list = list(product_urls)

            if days is not None:
                query += " AND timestamp >= ?"
                params.append(_cutoff_iso(days))

            query += " GROUP BY product_url"
            return {row[0]: row[1] for row in conn.execute(query, params) if row[1] is not None}

    def get_max_prices_by_currency(self, product_urls: list, days: Optional[int] = None) -> dict:
        """Max successful price keyed by ``(product_url, currency)``.

        Used as the discount baseline: prices recorded in another currency
        aren't comparable with the current one.
        """
        if not product_urls:
            return {}

        with self._conn() as conn:
            placeholders = ",".join("?" for _ in product_urls)
            query = f"""
                SELECT product_url, currency, MAX(price)
                FROM price_history
                WHERE product_url IN ({placeholders})
                  AND check_status = 'success' AND price IS NOT NULL
            """
            params: list = list(product_urls)
            if days is not None:
                query += " AND timestamp >= ?"
                params.append(_cutoff_iso(days))
            query += " GROUP BY product_url, currency"
            return {(row[0], row[1]): row[2] for row in conn.execute(query, params)}

    def get_stats(self, product_url: str, days: Optional[int] = None) -> dict:
        """Get statistics for a product, using frontend-expected key names.

        Uses SQL aggregates so we never load the full history into Python.
        """
        with self._conn() as conn:
            query = """
                SELECT MIN(price), MAX(price), AVG(price), COUNT(*),
                       MIN(timestamp), MAX(timestamp)
                FROM price_history
                WHERE product_url = ? AND check_status = 'success'
            """
            params: list = [product_url]

            cutoff = _cutoff_iso(days) if days is not None else None
            if cutoff is not None:
                query += " AND timestamp >= ?"
                params.append(cutoff)

            row = conn.execute(query, params).fetchone()
            if not row or not row[3]:
                return {}

            min_price, max_price, avg_price, total, first_check, latest_check = row

            # Current price = most recent successful price
            cur_query = """
                SELECT price FROM price_history
                WHERE product_url = ? AND check_status = 'success'
            """
            cur_params: list = [product_url]
            if cutoff is not None:
                cur_query += " AND timestamp >= ?"
                cur_params.append(cutoff)
            cur_query += " ORDER BY timestamp DESC LIMIT 1"

            cur_row = conn.execute(cur_query, cur_params).fetchone()
            current_price = cur_row[0] if cur_row else min_price

        stats = {
            "min_price": min_price,
            "max_price": max_price,
            "avg_price": avg_price,
            "current_price": current_price,
            "total_checks": total,
            "first_check": first_check,
            "latest_check": latest_check,
        }
        # Back-compat for existing callers/tests
        stats["checks_count"] = total
        stats["last_check"] = stats["latest_check"]
        return stats

    def export_to_csv(self, output_path: str, product_url: Optional[str] = None):
        """Export history to CSV file."""
        with open(output_path, 'w', newline='', encoding='utf-8') as f:
            self.export_to_csv_stream(f, product_url=product_url)

    def export_to_csv_stream(self, output_stream, product_url: Optional[str] = None):
        """Export history to a CSV stream (file-like object)."""
        with self._conn() as conn:
            if product_url:
                cursor = conn.execute(
                    """
                    SELECT product_name, product_url, price, currency, price_cad, timestamp, check_status 
                    FROM price_history 
                    WHERE product_url = ?
                    ORDER BY timestamp DESC
                    """,
                    (product_url,)
                )
            else:
                cursor = conn.execute(
                    """
                    SELECT product_name, product_url, price, currency, price_cad, timestamp, check_status 
                    FROM price_history 
                    ORDER BY timestamp DESC
                    """
                )
            
            writer = csv.writer(output_stream)
            writer.writerow(['product_name', 'product_url', 'price', 'currency', 'price_cad', 'timestamp', 'status'])
            writer.writerows(cursor)

    def export_legacy_csv_stream(self, output_stream):
        """Export in the pre-currency 5-column format (kept for the web UI)."""
        writer = csv.writer(output_stream)
        writer.writerow(['product_name', 'product_url', 'price', 'timestamp', 'status'])
        with self._conn() as conn:
            cursor = conn.execute(
                """
                SELECT product_name, product_url, price, timestamp, check_status
                FROM price_history
                ORDER BY timestamp DESC
                """
            )
            writer.writerows(cursor)

    def normalize_names(self, name_by_url: dict) -> int:
        """Normalize product_name values in DB to match provided mapping.

        Args:
            name_by_url: mapping of product_url -> correct display name (from CSV)

        Returns:
            The number of rows updated.
        """
        if not name_by_url:
            return 0

        total_updated = 0
        with self._conn() as conn:
            for url, correct_name in name_by_url.items():
                if not correct_name:
                    continue
                cur = conn.execute(
                    """
                    UPDATE price_history
                    SET product_name = ?
                    WHERE product_url = ? AND product_name <> ?
                    """,
                    (correct_name, url, correct_name),
                )
                total_updated += cur.rowcount or 0
            conn.commit()

        return total_updated

    def cache_exchange_rate(self, base_currency: str, target_currency: str, rate: float):
        """Cache an exchange rate with current timestamp."""
        timestamp = datetime.now(timezone.utc).isoformat()

        with self._conn() as conn:
            conn.execute("PRAGMA busy_timeout=5000")
            conn.execute(
                """
                INSERT OR REPLACE INTO exchange_rates
                (base_currency, target_currency, rate, timestamp)
                VALUES (?, ?, ?, ?)
                """,
                (base_currency, target_currency, rate, timestamp)
            )
            conn.commit()

    def cache_exchange_rates(self, base_currency: str, rates: dict):
        """Cache a full set of rates for one base in a single transaction.

        A refresh writes 150+ pairs; one connection/commit instead of one
        per pair keeps it fast and avoids repeated lock contention with the
        CLI writer.
        """
        timestamp = datetime.now(timezone.utc).isoformat()
        rows = [
            (base_currency, target, float(rate), timestamp)
            for target, rate in rates.items()
        ]
        with self._conn() as conn:
            conn.execute("PRAGMA busy_timeout=5000")
            conn.executemany(
                """
                INSERT OR REPLACE INTO exchange_rates
                (base_currency, target_currency, rate, timestamp)
                VALUES (?, ?, ?, ?)
                """,
                rows,
            )
            conn.commit()

    def get_cached_rate(self, base_currency: str, target_currency: str, max_age_hours: int = 24) -> Optional[float]:
        """Get cached exchange rate if it's fresh enough."""
        cutoff = (datetime.now(timezone.utc) - timedelta(hours=max_age_hours)).isoformat()

        with self._conn() as conn:
            conn.execute("PRAGMA busy_timeout=5000")
            cursor = conn.execute(
                """
                SELECT rate FROM exchange_rates
                WHERE base_currency = ? AND target_currency = ?
                AND timestamp >= ?
                """,
                (base_currency, target_currency, cutoff)
            )
            result = cursor.fetchone()
            return result[0] if result else None
