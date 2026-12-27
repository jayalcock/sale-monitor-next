# Sale Monitor Next — Improvement Areas

## 20. 2026-09 Remaining Hardening Batch  ✅ Resolved
- Image warmup no longer holds its flock across the fetches. It wrapped the
  whole sweep — a page fetch plus an image fetch per product — so a second
  process blocked for the full duration instead of seeing a fresh stamp and
  skipping, the opposite of what the throttle is for. The lock now guards only
  the stamp read/claim, and the stamp is written *before* the work so a crash
  costs one interval rather than releasing a thundering herd
- Cached images are pruned: files are keyed by image URL, so every time a
  retailer changed a product's image the old file was orphaned forever (21
  files for 8 products). `prune_cache` drops anything unreferenced and older
  than `IMAGE_CACHE_MAX_AGE_DAYS` (7), so a product whose page failed during a
  sweep doesn't lose its image
- SSRF: `100.64.0.0/10` was reachable — carrier-grade NAT, and the range
  Tailscale assigns, so a tailnet peer was a valid fetch target. Address
  classification now combines `not is_global` with the explicit flags, because
  neither is a subset of the other (a NAT64 address like `64:ff9b::7f00:1`,
  which embeds 127.0.0.1, counts as global)
- SSRF: `safe_get` now checks the address the connection *actually used*
  (`primary_ip`) and discards the response if it is internal. The hostname is
  resolved once for the check and again by the transport, so a short-TTL record
  could answer the check publicly and the fetch internally; curl_cffi exposes
  no way to pin the resolved address, so the response is refused after the fact
  instead — nothing parses, stores or returns it
- Notifications dispatch on a thread pool after the check loop instead of
  inline. SMTP is 3 retries at a 30s timeout, so one unreachable mail server
  added ~90s *per alerting product* while every later product waited. Delivery
  bookkeeping still runs before the state merge, so only delivered alerts
  advance the cooldown
- A page that fetches fine but yields no price is no longer re-fetched. Retries
  are for transport failures; re-GETting an identical URL parses identically
  and only burns ~3s and two more requests against a retailer that may already
  be rate-limiting. The Amazon bot-detection branch still re-fetches
  deliberately, because that response *is* different
- `/compare` is reachable: the template and its script existed with no route,
  while every `/api/compare/*` endpoint it calls was already live. Also fixed
  the `$$801.00` double currency symbol it rendered. A test now walks every nav
  link and asserts it resolves
- CI syntax-checks `static/js/*.js` with node — a broken page script is now a
  separate file that nothing else in CI would catch

## 19. 2026-09 Background Sweeps, Shared Connections, Shared JS  ✅ Resolved
- `/api/products/check-all` runs as a **background job** and returns 202 with a
  job id; `/api/products/check-all/status` reports progress. A full sweep is
  `MAX_RETRIES x TIMEOUT` per product in the worst case — minutes — while
  gunicorn kills a worker at 30s, so the request was being killed mid-sweep and
  the state write at the end never happened even though the history rows had
  landed. (The dashboard was already waiting 120s for a response the server was
  configured to abort.) The POST now returns in ~3ms; the button shows live
  `Updating 7/8...` progress and survives a page reload
- Job state lives in SQLite (`storage/job_store.py`), not process memory:
  gunicorn runs two workers, so the request that starts a sweep and the one
  that polls it routinely land on different ones. A job whose worker was killed
  is reaped after 5 minutes instead of blocking every future sweep, and
  finished records are dropped by the daily maintenance pass
- Only one sweep runs at a time — concurrent sweeps would double the load on
  every retailer and tie up both workers
- **Correction to §18:** the pragma that actually mattered was `journal_mode`,
  not `busy_timeout`. Python's `sqlite3.connect` already defaults to a 5s busy
  timeout, so those connections were never failing instantly; what they *were*
  doing is writing in `delete` journal mode instead of the TRUNCATE this
  deployment deliberately chose for the FUSE share. All connections now come
  from `storage/sqlite_util.py`, including the migration runner (missed in
  §18), `ProductStore` and `PurchaseStore`
- Consolidated the JS helpers that the template extraction exposed as
  duplicated: `formatPrice`, `escapeHtml`, `timeAgo`, `getMerchant`,
  `parseUtcIso`, `isMobile`, `fontSizeForDevice` now live only in `app.js`.
  Four had *different* bodies in `app.js` and a page script that loads
  alongside it, so whichever loaded last silently won — `formatPrice` lost its
  NaN guard everywhere except the product-detail page, and `getMerchant` had
  two incompatible signatures. A test fails if any page script redefines a
  shared global

## 18. 2026-09 Durability, Maintenance & Asset Split  ✅ Resolved
- `record_price` no longer quarantines a *locked* database — only a positively
  `corrupt` one. A transient "database is locked" during a concurrent write
  used to rename `history.db` away, taking the products and purchases tables
  with it (the same bug `_init_db` had already been fixed for)
- Every connection to `history.db` now goes through
  `storage/sqlite_util.connect()` — `PriceHistory`, `ProductStore`,
  `PurchaseStore`, the migration runner, and the raw queries that lived in the
  health/history/purchases routes and `db_cleanup`. The pragma that actually
  mattered is `journal_mode`: a bare `sqlite3.connect` writes in **delete**
  mode, and TRUNCATE was chosen deliberately because the FUSE share handles
  journal removal unreliably — 17 of 20 `PriceHistory` connections had been
  silently writing in the rejected mode. (`busy_timeout` and
  `synchronous=FULL` are now explicit too, but Python and SQLite already
  defaulted to those values; stating them just puts the contract in one
  place.) Connections are also closed now rather than left to GC. An
  AST-based test fails if any module calls `sqlite3.connect` directly
- Retention cleanup, state pruning, backup and vacuum moved into
  `run_maintenance()`, run at startup **and** every
  `MAINTENANCE_INTERVAL_HOURS` (default 24). They previously ran only at
  startup: with `restart: unless-stopped` the monitor stays up for months, so
  a 90-day retention policy had let 192 days of history accumulate
- Dated `VACUUM INTO` backups (`DB_BACKUP_KEEP`, default 7 days) — this DB has
  been corrupted by the FUSE share four times and had no backups at all
- `vacuum_if_bloated()` reclaims freelist pages left by retention deletes
  (the file was 33 MB for 5.5k rows, 90% of it free pages)
- `state.json` and `config.json` writes are `fsync`ed before the rename, so a
  crash can't leave a durable rename pointing at unwritten bytes; a failed
  serialization no longer leaves a stray temp file
- `/api/health/detailed` uses `PRAGMA quick_check` instead of a full
  `integrity_check` (which re-reads every index); `?full=1` forces the slow one
- Docker healthcheck probes `/api/health` instead of rendering the dashboard
- Parsed config is cached by (mtime, size): `get_base_currency` was taking an
  flock and re-parsing JSON on every request *and* once per product per check
- `/api/products` `last_price` returned `current_price`; it now returns the
  previous price the check pipeline recorded
- ~4,500 lines of inline JS and ~300 of CSS moved out of the templates into
  `static/js/` and `static/css/`, referenced through an `asset()` helper that
  appends an mtime cache-buster (`index.html` went from 2,351 lines to 290).
  The tracking-param set, the only server-side value inside that JS, is handed
  over as a `#sm-tracking-params` JSON island
- Removed ~640 lines of dead tracked code: `storage/sqlite_store.py`,
  `services/product_discovery.py`, `services/discovery_scheduler.py`,
  `_test_queries.py` and `archived/`

## 15. 2026-09 Review Fixes  ✅ Resolved
- `below_avg` alert rule no longer averages in failed checks (stored as price 0)
- All history cutoffs and state timestamps are UTC ISO strings (were naive local, shifting every "last N days" window by the UTC offset)
- `state.json` writes go through `mutate_state` (read-merge-write under the lock) so CLI cycles and web endpoints can't clobber each other's entries
- `/api/alerts` cache invalidated on product add/update/toggle/delete (was keyed on state.json mtime only)
- `data/config.json` untracked from git (it stores SMTP/webhook secrets once notifications are configured); stray `history.db.old`/`history.db.from-server` untracked too
- SSRF guard now validates every redirect hop (`services/http_safety.safe_get`) for image and fetch-info requests
- API key: constant-time compare, header-only (query param leaked into access logs)
- Duplicated check pipeline extracted into `services/price_check.PriceCheckService` (was copy-pasted across CLI + 3 web endpoints)
- `PriceExtractor.extract()` returns an `ExtractionResult` instead of passing results via instance attributes
- `web/app.py` split into blueprints under `web/routes/`; image warmup moved from a Flask background thread into the CLI monitor loop
- `/api/products/check-all` runs checks in a thread pool (sequential version could exceed the 30s gunicorn timeout)
- `get_recent_success_batch` is a single window-function query (was one query per URL)

## 16. 2026-09 Follow-up Batch  ✅ Resolved
- Selector-rot alerting: email sent when a product crosses `FAILURE_ALERT_CONSECUTIVE` (default 3) failed checks in a row — fires once per outage
- Dashboard works with `API_KEY` set: key stored in browser localStorage (Settings page), attached as `X-API-Key` by a fetch wrapper in `base.html`
- Migration 6: `price` column nullable; failed checks store NULL instead of 0
- `requirements-dev.txt` split from runtime deps (Docker image no longer installs pytest/pylint); `mypy src` passes clean and stubs are installed
- Dead auto-discovery env vars removed from `.env` (the discovery modules under `services/` are an archival capture from the live server, not wired into the app); `data/products.csv` + `data/discovery_cache.json` untracked per `.gitignore` intent
- GitHub Actions workflow runs pytest + mypy on Python 3.11 and 3.13

## 17. Reconciled with live-deployment sync (2026-09)
- Ported into the refactored pipeline: Discord/Slack webhook dispatch in the
  check loop, the better-price cooldown gate, and the WAL-aware product cache
- Implemented the features whose tests were captured from the live server but
  whose code never was: `scrape_url` fetch override (model, store migration,
  CSV, checker) and the numeric-token gate for compare suggestions

## 1. Concurrency & File Locking  ✅ Resolved
- ~~`state.json` uses a basic spinlock (0.1s polling)~~
- Now uses OS-level `fcntl.flock()` via `FileLock` class in `storage/file_lock.py`

## 2. Scalability
- ~~No pagination on API history endpoints~~ ✅ Pagination added
- Charts render all data points client-side — will lag with many products
- Product discovery searches 6+ retailers sequentially (blocking)

## 3. Price Extraction Brittleness
- 60+ hardcoded CSS selectors in `auto_detector.py` — break when sites redesign
- Amazon detection relies on response size heuristics and captcha string matching
- No retry after selector detection failure

## 4. Observability  ✅ Resolved
- ~~No structured logging~~ Now supports JSON + text auto-detection via `logging_config.py` + `python-json-logger`
- ~~No metrics~~ Health endpoint added at `/api/health` and `/api/health/detailed`
- No monitoring/alerting guide

## 5. Security  ✅ Resolved
- ~~No authentication~~ Optional API key auth via `API_KEY` env var
- ~~No rate limiting~~ Flask-Limiter with 60/min default + custom per-route limits
- ~~No CSRF protection~~ JSON Content-Type enforcement on state-changing `/api/*` endpoints

## 6. Notification Reliability  ✅ Resolved
- ~~No retry logic~~ 3 attempts with exponential backoff in `NotificationManager`
- ~~Plain text emails~~ HTML + plain text multipart emails with product details

## 7. Testing Gaps
- Tests are mostly mock-heavy unit tests
- Missing edge cases: malformed CSV, corrupted DB, network timeouts
- No performance or load tests

## 8. State Management  ✅ Partially Resolved
- ~~Unbounded identifiers~~ `prune_stale_entries()` caps identifiers to 50 per product
- ~~No schema migration path~~ `storage/migrations.py` provides versioned SQLite migrations
- ~~No cleanup of stale data~~ Stale state entries pruned on CLI startup

## 9. Dashboard UX  ✅ Resolved
- Sparkline trend charts in product table/cards (7-day history via Chart.js)
- System health widget showing status, product counts, alerts, exchange rate freshness
- Tag-based filtering dropdown alongside status/sort filters
- Tag pills rendered on product rows and cards

## 10. Notification Center  ✅ Resolved
- Full settings page (`/settings`) for SMTP config, Discord/Slack webhooks
- Per-product notification channels (smtp, discord, slack) in add/edit modals
- `WebhookNotifier` service with Discord embed + Slack text formatting
- Config-based notification storage in `config.json`
- Test button for each notification channel

## 11. Alert Rules  ✅ Resolved
- Per-product alert rules: target, discount, any_change, price_drop, below_avg
- Configurable via checkboxes in add/edit product modals
- CLI evaluates product-specific rules (defaults to target+discount for backward compat)

## 12. Product Tags  ✅ Resolved
- Tags stored per-product in CSV (comma-separated)
- Tags filter on dashboard, tag pills in table/cards
- Editable in add/edit product modals

## 13. Bulk Import  ✅ Resolved
- Bulk Import modal on manage page with paste and CSV upload tabs
- Preview table before import, per-row validation
- `/api/products/bulk-import` endpoint (max 100 per batch, duplicate detection)

## 14. Bookmarklet  ✅ Resolved
- Rewritten with 3-step install/use/test flow
- Browser-specific notes in collapsible details
- "Test on This Page" button for in-app verification
