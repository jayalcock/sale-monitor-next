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
- `src/sale_monitor/cli/main.py` — CLI orchestrator: runs checks via `PriceCheckService` in parallel (ThreadPoolExecutor, 4 workers), evaluates alert rules, sends notifications, schedules image warmup
- `src/sale_monitor/web/app.py` — Flask app factory: creates shared stores/services in `app.config` and registers the blueprints in `web/routes/`

**Layer structure:**
- `domain/models.py` — Product dataclass
- `services/` — Business logic: `price_check.py` (the shared extract→currency→convert→record pipeline used by CLI and web), `price_extractor.py` (fetch + CSS selector extraction, returns `ExtractionResult`), `auto_detector.py` (60+ hardcoded selectors for major retailers), `notifications.py` (SMTP with retry), `exchange_rates.py` (currency conversion), `webhooks.py` (Discord/Slack), `product_images.py` (image discovery/resize/cache + warmup), `http_safety.py` (SSRF-safe fetching for user-supplied URLs)
- `storage/` — Persistence: `product_store.py` and `price_history.py` (SQLite in TRUNCATE journal mode; all timestamps and cutoffs are UTC ISO strings), `json_state.py` (transient cooldown state; use `mutate_state` for read-modify-write so concurrent writers don't clobber each other), `csv_products.py` (import/export), `config_store.py` (settings JSON — git-ignored because it can hold SMTP/webhook secrets), `migrations.py` (schema versioning), `file_lock.py` (fcntl-based)
- `web/routes/` — Blueprints: pages, products, history, alerts, compare, settings, health, images, purchases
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
  startup lock as corruption used to wipe them.
- Web app uses file mtime checks to avoid re-parsing state.json on every request
- Price extraction tries user CSS selector first, then falls back to auto-detection
- Currency detected from page (JSON-LD, meta tags, Shopify data), falls back to CSV value, then base currency config (default CAD)
- Per-product alert rules: target, discount, any_change, price_drop, below_avg
- Per-product notification channel overrides and cooldown settings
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
