# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Sale Monitor is a Python price monitoring application with a Flask web dashboard. It continuously checks product prices from online retailers, tracks history in SQLite, and sends notifications (email/Discord/Slack) when prices drop or meet alert thresholds.

## Commands

```bash
# Install runtime dependencies (what the Docker image uses)
pip install -r requirements.txt

# Install dev/test tooling as well (pytest, mypy, pylint, stubs)
pip install -r requirements-dev.txt

# Run one-time price check
PYTHONPATH=src python -m sale_monitor.cli.main --products-csv data/products.csv --state-file data/state.json

# Run continuous monitoring (every 15 minutes)
PYTHONPATH=src python -m sale_monitor.cli.main --products-csv data/products.csv --state-file data/state.json --every 15m

# Run web dashboard (http://localhost:5000)
PYTHONPATH=src python -m sale_monitor.web.app

# Docker (http://localhost:5050)
docker compose up --build

# Run all tests
pytest

# Run a single test file
pytest tests/test_price_extractor.py

# Formatting and linting
black src tests
isort src tests
mypy src
```

## Architecture

**Entry points:**
- `src/sale_monitor/cli/main.py` — CLI orchestrator: runs checks via `PriceCheckService` in parallel (ThreadPoolExecutor, 4 workers), evaluates alert rules, sends notifications, schedules image warmup and `run_maintenance` (retention, state pruning, backup, vacuum)
- `src/sale_monitor/web/app.py` — Flask app factory: creates shared stores/services in `app.config` and registers the blueprints in `web/routes/`

**Layer structure:**
- `domain/models.py` — Product dataclass
- `services/` — Business logic: `price_check.py` (the shared extract→currency→convert→record pipeline used by CLI and web), `price_extractor.py` (fetch + CSS selector extraction, returns `ExtractionResult`), `auto_detector.py` (60+ hardcoded selectors for major retailers), `notifications.py` (SMTP with retry), `exchange_rates.py` (currency conversion), `webhooks.py` (Discord/Slack), `product_images.py` (image discovery/resize/cache + warmup), `http_safety.py` (SSRF-safe fetching for user-supplied URLs), `retailer_search.py` (finds a product at other stores with Claude's web search)
- `storage/` — Persistence: `product_store.py` and `price_history.py` (SQLite in TRUNCATE journal mode; all timestamps and cutoffs are UTC ISO strings; open connections only via `storage/sqlite_util.py` — a bare `sqlite3.connect` writes in `delete` journal mode, which this deployment rejects), `json_state.py` (transient cooldown state; use `mutate_state` for read-modify-write so concurrent writers don't clobber each other), `csv_products.py` (import/export), `config_store.py` (settings JSON — git-ignored because it can hold SMTP/webhook secrets; parsed result cached by mtime, `save_config` busts it), `migrations.py` (schema versioning), `file_lock.py` (fcntl-based)
- `web/routes/` — Blueprints: pages, products, history, alerts, compare, settings, health, images, purchases, retailers. Anything that can outlast the 30s gunicorn worker timeout (a full price sweep) must run as a background job via `storage/job_store.py` and be polled, not awaited in-request
- `web/static/js|css/` — Page scripts and styles (one file per template, plus shared `app.js`/`app.css`). Templates reference them via the `asset()` Jinja global, which appends an mtime cache-buster; never inline a page's JS back into a template. Server-side values reach that JS through a JSON island (see `#sm-tracking-params` in `base.html`), because static files are not rendered by Jinja
- `web/helpers.py` — mtime-cached state/product readers, pagination, alerts-cache invalidation
- `web/auth.py` — Optional API key authentication (X-API-Key header only)

**Data flow:** Products live in SQLite (source of truth). CSV is import/export only. Price checks write to `price_history` table. Transient notification cooldown state stored in `data/state.json`. Exchange rates cached in SQLite.

**Deployment:** Docker container runs supervisord managing two processes: gunicorn (web) and the CLI monitor loop. Data persisted via volume mount at `./data`.

## Key Design Decisions

- SQLite uses TRUNCATE journal mode, not WAL: the production data dir is an
  Unraid FUSE share where WAL's `-shm` cross-process locking is unreliable and
  repeatedly corrupted `history.db` (see the `data/*.corrupt-*` files).
  `synchronous=FULL` + `busy_timeout=5000` cover the concurrency this gives up.
- A failed `PRAGMA integrity_check` is classified before acting on it: only a
  positively *corrupt* DB is quarantined, never a merely *locked* one — the
  products and purchases tables share that file, so misreading a transient
  startup lock as corruption used to wipe them. This applies on *every* path
  that can quarantine (`_init_db` and `record_price`), and
  `tests/test_db_maintenance.py` locks it down.
- Anything scheduled must be registered with `schedule`, not just run at
  startup: the container runs for months under `restart: unless-stopped`.
  Retention cleanup was startup-only and so never actually applied.
- Health probes use `PRAGMA quick_check`; the full `integrity_check` re-reads
  every index and is only reachable via `/api/health/detailed?full=1`.
- Background-job state goes in SQLite, never process memory: gunicorn runs two
  workers, so the request that starts a job and the one that polls it usually
  land on different ones.
- "Find other retailers" spends API credits, so it runs only on a button press,
  once at a time per product, and its result is stored in the job record for a
  week. Claude only proposes links: a link must have been in its search results,
  and the app fetches the page itself for the price and identifiers. Nothing is
  tracked without the user's click
- Compare groups join products that share *any* identifier (`domain/identifiers.py`
  normalizes barcodes); a digits-only SKU counts only when there is no MPN or barcode
- Shared front-end helpers belong in `static/js/app.js` (loaded on every page).
  A page script must not define a function `app.js` already defines — both run
  in the same global scope and the last one loaded silently wins.
- Never hold a `FileLock` across network I/O. `warmup_once` did, which turned a
  throttle into a queue for any second caller.
- SSRF checks live in `services/http_safety.py`: `_is_blocked_ip` classifies
  addresses (combining `not is_global` with the explicit flags — neither
  subsumes the other) and `safe_get` re-validates every redirect hop *and* the
  address the connection actually used.
- Web app uses file mtime checks to avoid re-parsing state.json on every request
- Price extraction tries user CSS selector first, then falls back to auto-detection
- Currency detected from page (JSON-LD, meta tags, Shopify data), falls back to CSV value, then base currency config (default CAD)
- Per-product alert rules: target, discount, any_change, price_drop, below_avg
- Per-product notification channel overrides and cooldown settings. Products
  without their own channels use `default_channels` from the Settings page;
  products store channel *types*, the defaults store "smtp" or webhook *names*.
  If nothing is chosen, or nothing chosen is active, every active channel is used
- Notifications are gated on beating the last alerted price, which is checked
  *before* cooldown. Once a product has alerted once, `notification_cooldown_hours`
  only applies as a fallback when state holds no `last_notification_price`:
  an unchanged price never re-alerts, however long the window has elapsed.
  The exception is a recovery: once no sale rule matches and the price is 5%+
  above the last alert (`notification_rearmed` in state), the next sale alerts
  without beating the old low, after the cooldown.
- The `discount` rule measures from the 30-day high in the same currency (as
  the Alerts page does), not from the previous check
- Alert rules compare with `last_evaluated_price` in state, which only the
  monitor advances, so dashboard checks can't swallow a price change
- `target_price` is in the product's configured currency and is converted to
  the detected currency before comparing; with no rate, the rule is skipped
- Email settings saved on the Settings page (server + recipient) override the
  `SMTP_*` environment variables
