"""
Flask app factory for the Sale Monitor dashboard.

Routes live in ``web/routes/`` blueprints; shared objects (stores, caches,
services) are created here and stashed in ``app.config``.
"""
import logging
import os
import time

from flask import Flask, jsonify, request, url_for

from sale_monitor.services.exchange_rates import ExchangeRateService
from sale_monitor.services.price_check import PriceCheckService
from sale_monitor.services.price_extractor import PriceExtractor
from sale_monitor.services.product_images import ImageService
from sale_monitor.services.retailer_search import RetailerSearch
from sale_monitor.storage.config_store import get_base_currency
from sale_monitor.storage.price_history import PriceHistory
from sale_monitor.storage.product_store import ProductStore
from sale_monitor.storage.job_store import JobStore
from sale_monitor.storage.purchase_store import PurchaseStore
from sale_monitor.web import extensions
from sale_monitor.web.helpers import CachedProductStore, CachedState

logger = logging.getLogger(__name__)


def create_app():
    """Create and configure Flask application."""
    flask_app = Flask(__name__)

    # Configuration
    flask_app.config['PRODUCTS_CSV'] = os.getenv('PRODUCTS_CSV', 'data/products.csv')
    flask_app.config['STATE_FILE'] = os.getenv('STATE_FILE', 'data/state.json')
    flask_app.config['HISTORY_DB'] = os.getenv('HISTORY_DB', 'data/history.db')
    flask_app.config['USER_AGENT'] = os.getenv('USER_AGENT', 'Mozilla/5.0 (compatible; SaleMonitor/1.0)')
    flask_app.config['TIMEOUT'] = int(os.getenv('TIMEOUT', '30'))
    flask_app.config['MAX_RETRIES'] = int(os.getenv('MAX_RETRIES', '3'))
    flask_app.config['CONFIG_FILE'] = os.getenv('CONFIG_FILE', 'data/config.json')
    # Initial/base currency from env or config file
    initial_base_currency = os.getenv('BASE_CURRENCY') or get_base_currency(flask_app.config['CONFIG_FILE'])
    flask_app.config['BASE_CURRENCY'] = initial_base_currency.upper()

    # Initialize product store (SQLite-backed) with read cache
    _raw_product_store = ProductStore(flask_app.config['HISTORY_DB'])
    product_store = CachedProductStore(_raw_product_store)
    flask_app.config['PRODUCT_STORE'] = product_store

    # Auto-import from CSV on first run (one-time migration)
    csv_path = flask_app.config['PRODUCTS_CSV']
    if os.path.exists(csv_path):
        imported = product_store.auto_import_csv(csv_path)
        if imported:
            logger.info("Imported %d products from %s into database", imported, csv_path)

    # Shared mtime-cached state reader (avoids re-parsing JSON on every request)
    flask_app.config['_STATE_CACHE'] = CachedState(flask_app.config['STATE_FILE'])

    # Shared services
    _shared_history = PriceHistory(flask_app.config['HISTORY_DB'])
    _shared_ex_service = ExchangeRateService(cache_handler=_shared_history)
    flask_app.config['_HISTORY'] = _shared_history
    flask_app.config['_EX_SERVICE'] = _shared_ex_service
    flask_app.config['_PURCHASE_STORE'] = PurchaseStore(flask_app.config['HISTORY_DB'])
    # Background-job progress lives in SQLite so either gunicorn worker
    # can answer a status poll for a job the other one started.
    flask_app.config['_JOB_STORE'] = JobStore(flask_app.config['HISTORY_DB'])
    flask_app.config['_CHECK_SERVICE'] = PriceCheckService(
        user_agent=flask_app.config['USER_AGENT'],
        timeout=flask_app.config['TIMEOUT'],
        max_retries=flask_app.config['MAX_RETRIES'],
        history=_shared_history,
        ex_service=_shared_ex_service,
        config_file=flask_app.config['CONFIG_FILE'],
        # Web-originated products are untrusted input: refuse fetches (and
        # redirect hops) that target non-public hosts. The CLI, which only
        # checks operator-curated products, keeps unrestricted fetching.
        extractor_factory=lambda: PriceExtractor(
            user_agent=flask_app.config['USER_AGENT'],
            timeout=flask_app.config['TIMEOUT'],
            max_retries=flask_app.config['MAX_RETRIES'],
            require_public_urls=True,
        ),
    )
    flask_app.config['_RETAILER_SEARCH'] = RetailerSearch(flask_app.config['_CHECK_SERVICE'])
    flask_app.config['_IMAGE_SERVICE'] = ImageService(
        user_agent=flask_app.config['USER_AGENT'],
        timeout=flask_app.config['TIMEOUT'],
        data_dir=str(os.path.dirname(flask_app.config['HISTORY_DB']) or 'data'),
    )

    # Per-app caches / bookkeeping
    flask_app.config['_ALERTS_CACHE'] = {'mtime': None, 'data': []}
    flask_app.config['_APP_START_TIME'] = time.time()

    # Rate limiting
    extensions.init_app(flask_app)

    # --------------- CSRF Protection ---------------
    @flask_app.before_request
    def _enforce_csrf_protection():
        """Reject non-JSON POST/DELETE requests to /api/* (CSRF mitigation).

        Requests with no body are exempt (no form data to forge).
        """
        if request.method in ('POST', 'PUT', 'DELETE', 'PATCH') and request.path.startswith('/api/'):
            if request.content_length and request.content_length > 0:
                ct = request.content_type or ''
                if not ct.startswith('application/json'):
                    return jsonify({'error': 'Content-Type must be application/json'}), 400

    # --------------- Request Timing ---------------
    @flask_app.before_request
    def _start_timer():
        request._start_time = time.time()

    @flask_app.after_request
    def _log_request_duration(response):
        start = getattr(request, '_start_time', None)
        if start is not None:
            duration_ms = (time.time() - start) * 1000
            logger.info(
                "%s %s %s %.1fms",
                request.method, request.path, response.status_code, duration_ms,
            )
        return response

    # --------------- Static assets ---------------
    @flask_app.template_global()
    def asset(filename: str) -> str:
        """``url_for('static')`` with an mtime cache-buster.

        Page JS/CSS lives in ``static/`` rather than inline in the
        templates; without a version query a browser would keep serving the
        previously cached copy after a deploy.
        """
        url = url_for('static', filename=filename)
        try:
            mtime = int(os.path.getmtime(os.path.join(flask_app.static_folder, filename)))
        except OSError:
            return url
        return f"{url}?v={mtime}"

    # Long cache lifetime is safe now that every asset URL is versioned.
    flask_app.config.setdefault('SEND_FILE_MAX_AGE_DEFAULT', 31536000)

    # --------------- Template globals ---------------
    @flask_app.context_processor
    def inject_tracking_params():
        """Expose the canonical tracking-param set to the URL-cleaning JS.

        Two templates strip tracking parameters and used to carry separate
        hardcoded lists that had drifted apart; sourcing both from
        ``domain.tracking_params`` keeps them from diverging again.
        """
        from sale_monitor.domain.tracking_params import (TRACKING_PARAMS,
                                                         TRACKING_PREFIXES)
        return {
            'tracking_params': sorted(TRACKING_PARAMS),
            'tracking_prefixes': list(TRACKING_PREFIXES),
        }

    # --------------- Blueprints ---------------
    from sale_monitor.web.routes import (alerts, compare, health, history,
                                         images, pages, products, purchases,
                                         retailers, settings)
    for module in (pages, products, history, alerts, compare, settings, health, images, purchases,
                   retailers):
        flask_app.register_blueprint(module.bp)

    return flask_app


if __name__ == '__main__':
    app = create_app()
    # Listen on all interfaces in production (Docker), localhost only in dev
    host = '0.0.0.0' if os.getenv('FLASK_ENV') == 'production' else '127.0.0.1'
    app.run(host=host, port=5000, debug=(os.getenv('FLASK_ENV') != 'production'))
