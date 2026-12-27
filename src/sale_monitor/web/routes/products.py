"""Product CRUD and price-check endpoints."""
import csv
import logging
import re
import sqlite3
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from io import StringIO
from urllib.parse import urlparse

import requests
from flask import Blueprint, Response, current_app, jsonify, request

from sale_monitor.domain.models import Product
from sale_monitor.domain.validation import (ProductValidationError,
                                            validate_product_payload)
from sale_monitor.services.http_safety import (is_obviously_non_public_url,
                                               safe_get)
from sale_monitor.services.price_extractor import PriceExtractor
from sale_monitor.storage.config_store import get_base_currency
from sale_monitor.storage.json_state import delete_state_entry, mutate_state
from sale_monitor.utils import utcnow_iso
from sale_monitor.web.auth import require_api_key, require_api_key_for_reads
from sale_monitor.web.extensions import rate_limit
from sale_monitor.web.helpers import (config_file, get_check_service,
                                      get_ex_service, get_history,
                                      get_job_store, get_product_store,
                                      get_state_cache, invalidate_alerts_cache,
                                      paginate, safe_error, state_file)

logger = logging.getLogger(__name__)

bp = Blueprint('products', __name__)


def _validate_payload(data, current=None):
    """Shared payload validation plus the web-only public-host screen.

    Products added through the web API are untrusted input, so URLs that
    plainly target internal hosts are refused up front (fetch-time
    ``safe_get`` still re-checks what each hostname resolves to).
    """
    fields = validate_product_payload(data or {}, current=current)
    for field_name in ('url', 'scrape_url'):
        url = fields.get(field_name)
        if url and is_obviously_non_public_url(url):
            raise ProductValidationError(f'{field_name} must point to a public host')
    return fields


@bp.route('/api/products')
@require_api_key_for_reads
def api_products():
    """Get all products with current state."""
    try:
        product_store = get_product_store()
        products = product_store.get_all()
        state = get_state_cache().get()
        base_currency = get_base_currency(config_file())

        # Reuse shared exchange rate service
        ex_service = get_ex_service()

        # Pre-fetch all needed exchange rates in one batch so individual
        # convert() calls below are served from memory cache.
        product_currencies = set()
        for p in products:
            sd = state.get(p.url, {})
            cur = (sd.get('currency') or getattr(p, 'currency', None) or 'CAD').upper()
            if cur != base_currency:
                product_currencies.add(cur)
        if product_currencies:
            ex_service.prefetch(product_currencies, base_currency)

        result = []
        for p in products:
            state_data = state.get(p.url, {})
            selector_source = state_data.get('selector_source', getattr(p, 'selector_source', '') or '')
            current_price = state_data.get('current_price')
            # Prefer currency from state; fallback to product default; finally CAD
            currency = (state_data.get('currency') or getattr(p, 'currency', None) or 'CAD').upper()

            # Compute price in base currency when possible
            price_in_base = None
            if current_price is not None:
                try:
                    if currency == base_currency:
                        price_in_base = current_price
                    else:
                        converted = ex_service.convert(float(current_price), currency, base_currency)
                        price_in_base = converted if converted is not None else None
                except (ValueError, TypeError):
                    price_in_base = None

            result.append({
                'name': p.name,
                'url': p.url,
                'current_price': current_price,
                'price_in_base': price_in_base,
                'currency': currency,
                'configured_currency': getattr(p, 'currency', None) or 'CAD',
                'base_currency': base_currency,
                'currency_source': state_data.get('currency_source', 'configured' if getattr(p, 'currency', None) else 'default'),
                'target_price': p.target_price,
                'discount_threshold': p.discount_threshold,
                'notification_cooldown_hours': p.notification_cooldown_hours,
                'last_checked': state_data.get('last_checked'),
                # The *previous* price, as recorded by the check pipeline —
                # this used to echo current_price, making it useless for
                # "was $X" rendering.
                'last_price': state_data.get('last_price'),
                'enabled': p.enabled,
                'selector': p.selector,
                'selector_source': selector_source,
                'scrape_url': getattr(p, 'scrape_url', None),
                'identifiers': state_data.get('identifiers', {}),
                'group': getattr(p, 'group', None),
                'tags': getattr(p, 'tags', []),
                'alert_rules': getattr(p, 'alert_rules', []),
                'notification_channels': getattr(p, 'notification_channels', []),
            })

        return jsonify(paginate(result))
    except (OSError, ValueError, sqlite3.Error) as e:
        return safe_error(e)


@bp.route('/api/product/toggle', methods=['POST'])
@require_api_key
def api_toggle_product():
    """Toggle product enabled status."""
    try:
        data = request.get_json()
        url = data.get('url')
        if not url:
            return jsonify({'error': 'URL required'}), 400

        product_store = get_product_store()
        product = product_store.get_by_url(url)
        if not product:
            return jsonify({'error': 'Product not found'}), 404

        new_enabled = not product.enabled
        product_store.update(url, enabled=new_enabled)
        invalidate_alerts_cache()

        return jsonify({'success': True, 'enabled': new_enabled})
    except (OSError, ValueError) as e:
        return safe_error(e)


@bp.route('/api/product/check', methods=['POST'])
@require_api_key
def api_check_product():
    """Manually trigger price check for a product."""
    try:
        data = request.get_json()
        url = data.get('url')
        if not url:
            return jsonify({'error': 'URL required'}), 400

        product_store = get_product_store()
        product = product_store.get_by_url(url)
        if not product:
            return jsonify({'error': 'Product not found'}), 404

        service = get_check_service()
        result = service.check(product)
        if not result.success:
            return jsonify({'error': 'Failed to extract price'}), 500

        recs = []
        mutate_state(state_file(), lambda s: recs.append(service.apply_to_state(s, result)))
        rec = recs[0]

        return jsonify({
            'success': True,
            'price': result.price,
            'price_in_base': result.price_in_base,
            'currency': result.currency,
            'base_currency': result.base_currency,
            'timestamp': rec['last_checked'],
            'selector_source': result.selector_source,
            'currency_source': result.currency_source,
        })
    except (OSError, ValueError, sqlite3.Error, requests.exceptions.RequestException) as e:
        return safe_error(e)


CHECK_ALL_KIND = 'check_all'


def _finish_job(jobs, job_id, **fields):
    """Close the job record, retrying: a row left 'running' would block
    further sweeps until it goes stale."""
    for attempt in range(3):
        try:
            jobs.finish(job_id, **fields)
            return
        except sqlite3.Error as e:
            logger.error("check-all job %s: could not record the result "
                         "(attempt %d): %s", job_id, attempt + 1, e)
            time.sleep(1)


def _run_check_all(app, job_id, products, invalid=0):
    """Check every product, reporting progress into the job store.

    Runs on a background thread: a full sweep is
    ``MAX_RETRIES x TIMEOUT`` per product in the worst case, which for even
    a handful of products far exceeds the gunicorn worker timeout.  Doing
    it in-request meant the worker was killed mid-sweep and the state write
    at the end never happened, even though the history rows had landed.

    *invalid* is the number of products already rejected for a bad URL; they
    count as completed and failed.
    """
    with app.app_context():
        jobs = get_job_store()
        history = get_history()
        service = get_check_service()
        results = []
        updated = 0
        failed = invalid
        error = None
        try:
            max_workers = min(4, len(products))
            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                futures = {pool.submit(service.check, p): p for p in products}
                for future in as_completed(futures):
                    p = futures[future]
                    try:
                        result = future.result()
                        results.append(result)
                        if result.success:
                            updated += 1
                        else:
                            failed += 1
                    except Exception as e:  # noqa: BLE001 - worker isolation
                        logger.error("check-all: %s failed: %s", p.name, e)
                        try:
                            history.record_price(
                                p.url, p.name, None, status='failed',
                                currency=getattr(p, 'currency', None) or 'CAD')
                        except sqlite3.Error:
                            pass
                        failed += 1
                    try:
                        jobs.heartbeat(job_id, completed=updated + failed,
                                       updated=updated, failed=failed,
                                       detail=p.name)
                    except sqlite3.Error as e:
                        # Progress is cosmetic; the next one catches up.
                        logger.warning("check-all: progress update failed: %s", e)
        except Exception as e:  # noqa: BLE001 - a job must always terminate
            logger.error("check-all job %s failed: %s", job_id, e, exc_info=True)
            error = e

        # Save what was fetched even if the sweep itself broke off early.
        try:
            successes = [r for r in results if r.success]
            if successes:
                def _apply_all(state):
                    for r in successes:
                        service.apply_to_state(state, r)
                mutate_state(state_file(), _apply_all)
            invalidate_alerts_cache()
        except Exception as e:  # noqa: BLE001 - a job must always terminate
            logger.error("check-all job %s: saving results failed: %s",
                         job_id, e, exc_info=True)
            error = error or e

        counts = dict(completed=updated + failed, updated=updated, failed=failed)
        if error is None:
            _finish_job(jobs, job_id, detail='', **counts)
        else:
            _finish_job(jobs, job_id, status='error', error=str(error), **counts)


@bp.route('/api/products/check-all', methods=['POST'])
@require_api_key
@rate_limit("2 per minute")
def api_check_all_products():
    """Start a background price check of every enabled product.

    Returns 202 with a job id; poll ``/api/products/check-all/status``.
    """
    try:
        product_store = get_product_store()
        jobs = get_job_store()
        enabled = product_store.get_enabled()

        history = get_history()
        valid = []
        invalid = 0
        for p in enabled:
            product_url = (p.url or '').strip()
            if not product_url or not product_url.lower().startswith(('http://', 'https://')):
                # Invalid URL format; count as failed and skip
                history.record_price(p.url or 'invalid', p.name, None,
                                     status='failed', currency=p.currency or 'CAD')
                invalid += 1
                continue
            valid.append(p)

        if not valid:
            return jsonify({
                'success': True, 'status': 'done', 'updated': 0,
                'failed': invalid,
                'message': 'No enabled products' if not enabled else 'No valid product URLs',
            }), 200

        # One sweep at a time: concurrent sweeps would double the load on
        # every retailer and tie up both gunicorn workers.
        job_id = uuid.uuid4().hex
        total = len(valid) + invalid
        job, created = jobs.create_if_idle(
            job_id, CHECK_ALL_KIND, total=total, failed=invalid)
        if not created:
            return jsonify({'success': True, 'already_running': True,
                            **_job_payload(job)}), 202

        thread = threading.Thread(
            target=_run_check_all,
            args=(current_app._get_current_object(), job_id, valid, invalid),
            name=f"check-all-{job_id[:8]}",
            daemon=True,
        )
        thread.start()

        return jsonify({
            'success': True,
            'job_id': job_id,
            'status': 'running',
            'total': total,
            'completed': invalid,
            'updated': 0,
            'failed': invalid,
            'started_at': utcnow_iso(),
        }), 202
    except (OSError, ValueError, sqlite3.Error) as e:
        return safe_error(e)


def _job_payload(job):
    """Trim a job record to the fields the dashboard needs."""
    return {
        'job_id': job['id'],
        'status': job['status'],
        'total': job.get('total') or 0,
        'completed': job.get('completed') or 0,
        'updated': job.get('updated') or 0,
        'failed': job.get('failed') or 0,
        'current': job.get('detail') or '',
        'started_at': job.get('started_at'),
        'finished_at': job.get('finished_at'),
        'error': job.get('error'),
    }


@bp.route('/api/products/check-all/status')
@require_api_key_for_reads
def api_check_all_status():
    """Progress of a check-all job (``?job=<id>``, else the active one)."""
    try:
        jobs = get_job_store()
        job_id = request.args.get('job')
        job = jobs.get(job_id) if job_id else jobs.active(CHECK_ALL_KIND)
        if job is None:
            return jsonify({'success': True, 'status': 'idle'}), 200
        return jsonify({'success': True, **_job_payload(job)}), 200
    except (OSError, ValueError, sqlite3.Error) as e:
        return safe_error(e)


@bp.route('/api/product/delete', methods=['POST'])
@require_api_key
@rate_limit("10 per minute")
def api_delete_product():
    """Delete a product."""
    try:
        data = request.get_json()
        url = data.get('url')
        if not url:
            return jsonify({'error': 'URL required'}), 400

        product_store = get_product_store()
        if not product_store.delete(url):
            return jsonify({'error': 'Product not found'}), 404

        # Remove from state.json and invalidate alerts cache
        try:
            delete_state_entry(state_file(), url)
            invalidate_alerts_cache()
        except OSError:
            pass

        return jsonify({'success': True})
    except (OSError, ValueError) as e:
        return safe_error(e)


@bp.route('/api/products/auto-detect-all', methods=['POST'])
@require_api_key
@rate_limit("2 per minute")
def api_auto_detect_all():
    """Attempt to auto-detect price selectors for all products."""
    try:
        product_store = get_product_store()
        products = product_store.get_all()

        extractor = PriceExtractor(
            user_agent=current_app.config['USER_AGENT'],
            timeout=current_app.config['TIMEOUT'],
            max_retries=current_app.config['MAX_RETRIES'],
            require_public_urls=True,
        )

        successful = 0
        failed = 0

        for product in products:
            try:
                # Try to extract price with empty selector to force auto-detection
                price, selector_source = extractor.extract_price(product.url, "")

                if price is not None and selector_source == 'auto':
                    # Auto-detection succeeded - clear selector and mark as auto
                    product_store.update(product.url, selector='', selector_source='auto')
                    successful += 1
                else:
                    failed += 1
            except (OSError, ValueError, sqlite3.Error, requests.exceptions.RequestException) as e:
                logger.error("Auto-detect failed for %s: %s", product.url, e)
                failed += 1

        return jsonify({
            'success': True,
            'successful': successful,
            'failed': failed
        })
    except (OSError, ValueError, sqlite3.Error, requests.exceptions.RequestException) as e:
        logger.error("Bulk auto-detect error: %s", e)
        return safe_error(e)


@bp.route('/api/product/fetch-info', methods=['POST'])
@require_api_key
@rate_limit("10 per minute")
def api_fetch_product_info():
    """Fetch product name from a URL by inspecting JSON-LD, og:title, or <title>."""
    import json as _json
    try:
        data = request.get_json()
        url = (data or {}).get('url', '').strip()
        if not url:
            return jsonify({'error': 'url is required'}), 400
        parsed = urlparse(url)
        if parsed.scheme not in ('http', 'https'):
            return jsonify({'error': 'URL must use http or https'}), 400

        resp = safe_get(url, headers={
            'User-Agent': current_app.config['USER_AGENT'],
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
        }, timeout=current_app.config['TIMEOUT'])
        if resp is None:
            return jsonify({'error': 'URL is not reachable from this server'}), 400
        if resp.status_code >= 400:
            return jsonify({'error': f'HTTP {resp.status_code}'}), 502
        html = resp.text

        name = None
        # 1) JSON-LD Product name
        for m in re.finditer(r'<script[^>]*type=["\']application/ld\+json["\'][^>]*>(.*?)</script>', html, re.DOTALL):
            try:
                ld = _json.loads(m.group(1))
                items = ld if isinstance(ld, list) else [ld]
                for item in items:
                    if isinstance(item, dict):
                        if item.get('@type') in ('Product', 'IndividualProduct') and item.get('name'):
                            name = item['name'].strip()
                            break
                        # Check @graph
                        for node in item.get('@graph', []):
                            if isinstance(node, dict) and node.get('@type') in ('Product', 'IndividualProduct') and node.get('name'):
                                name = node['name'].strip()
                                break
                    if name:
                        break
            except (_json.JSONDecodeError, ValueError, TypeError):
                continue
            if name:
                break

        # 2) og:title
        if not name:
            m = re.search(r'<meta[^>]+property=["\']og:title["\'][^>]*content=["\']([^"\']+)["\']', html)
            if m:
                name = m.group(1).strip()

        # 3) <title> tag
        if not name:
            m = re.search(r'<title[^>]*>([^<]+)</title>', html, re.IGNORECASE)
            if m:
                name = m.group(1).strip()
                # Strip common suffixes like " | Store Name" or " - Store Name"
                name = re.split(r'\s*[\|–—\-]\s*(?=[^|–—\-]*$)', name)[0].strip()

        return jsonify({'name': name or ''})
    except requests.exceptions.RequestException as e:
        return jsonify({'error': str(e)}), 502
    except (OSError, ValueError) as e:
        return safe_error(e)


@bp.route('/api/product/add', methods=['POST'])
@require_api_key
def api_add_product():
    """Add a new product."""
    try:
        try:
            fields = _validate_payload(request.get_json())
        except ProductValidationError as ve:
            return jsonify({'error': str(ve)}), 400

        new_product = Product(**fields)

        # The UNIQUE(url) constraint is the duplicate check: a get-then-add
        # pre-check would race with concurrent adds.
        product_store = get_product_store()
        try:
            product_store.add(new_product)
        except sqlite3.IntegrityError:
            return jsonify({'error': 'Product with this URL already exists'}), 400
        invalidate_alerts_cache()

        # Auto-check price synchronously so the UI shows it immediately
        price_result = None
        try:
            service = get_check_service()
            result = service.check(new_product)
            if result.success:
                mutate_state(state_file(), lambda s: service.apply_to_state(s, result))
                logger.info("Auto-checked new product '%s': $%s %s",
                            new_product.name, result.price, result.currency)
                price_result = {'price': float(result.price), 'currency': result.currency}
            else:
                logger.warning("Failed to auto-check price for new product '%s'", new_product.name)
        except Exception as e:  # noqa: BLE001 - auto-check must not fail the add
            logger.error("Error auto-checking price for new product '%s': %s", new_product.name, e)

        resp = {'success': True, 'product': {
            'name': new_product.name,
            'url': new_product.url,
            'enabled': new_product.enabled,
            'currency': new_product.currency,
            'notification_cooldown_hours': new_product.notification_cooldown_hours
        }}
        if price_result:
            resp['price_check'] = price_result
        return jsonify(resp)
    except (OSError, ValueError) as e:
        return safe_error(e)


@bp.route('/api/product/update', methods=['POST'])
@require_api_key
def api_update_product():
    """Update an existing product."""
    try:
        data = request.get_json()
        url = data.get('url')
        if not url:
            return jsonify({'error': 'URL required'}), 400

        product_store = get_product_store()
        p = product_store.get_by_url(url)
        if not p:
            return jsonify({'error': 'Product not found'}), 404

        try:
            fields = _validate_payload(data, current=p)
        except ProductValidationError as ve:
            return jsonify({'error': str(ve)}), 400

        product_store.update(url, **fields)
        invalidate_alerts_cache()

        updated = product_store.get_by_url(url)
        return jsonify({'success': True, 'product': {
            'name': updated.name,
            'url': updated.url,
            'enabled': updated.enabled,
            'notification_cooldown_hours': updated.notification_cooldown_hours,
            'target_price': updated.target_price,
            'discount_threshold': updated.discount_threshold,
            'selector': updated.selector,
            'currency': updated.currency,
            'group': updated.group
        }})
    except (OSError, ValueError) as e:
        return safe_error(e)


@bp.route('/api/products/bulk-import', methods=['POST'])
@require_api_key
def api_bulk_import():
    """Bulk import products from JSON array."""
    try:
        data = request.get_json()
        items = data.get('products', [])
        if not isinstance(items, list) or not items:
            return jsonify({'error': 'products must be a non-empty array'}), 400
        if len(items) > 100:
            return jsonify({'error': 'Maximum 100 products per import'}), 400

        product_store = get_product_store()
        existing_urls = product_store.urls()

        added = []
        skipped = []
        errors = []

        for idx, item in enumerate(items):
            if not isinstance(item, dict):
                errors.append(f'row {idx + 1}: must be an object')
                continue
            row_label = (str(item.get('name') or '').strip()) or f'row {idx + 1}'
            try:
                fields = _validate_payload(item)
            except ProductValidationError as ve:
                errors.append(f'{row_label}: {ve}')
                continue

            if fields['url'] in existing_urls:
                skipped.append(fields['name'])
                continue

            try:
                product_store.add(Product(**fields))
            except sqlite3.IntegrityError:
                skipped.append(fields['name'])
                continue
            existing_urls.add(fields['url'])
            added.append(fields['name'])

        invalidate_alerts_cache()
        return jsonify({
            'success': True,
            'added': len(added),
            'skipped': len(skipped),
            'errors': errors,
            'added_names': added,
            'skipped_names': skipped,
        })
    except (OSError, ValueError) as e:
        return safe_error(e)


@bp.route('/api/export/products')
@require_api_key_for_reads
def api_export_products():
    """Export all products as CSV."""
    try:
        from sale_monitor.storage.csv_products import CSV_COLUMNS
        product_store = get_product_store()
        products = product_store.get_all()
        output = StringIO()
        writer = csv.writer(output)
        writer.writerow(CSV_COLUMNS)
        for p in products:
            writer.writerow([
                p.name, p.url,
                p.target_price if p.target_price is not None else '',
                p.discount_threshold if p.discount_threshold is not None else '',
                p.selector,
                'true' if p.enabled else 'false',
                p.notification_cooldown_hours,
                p.selector_source or '',
                getattr(p, 'currency', 'CAD'),
                getattr(p, 'group', '') or '',
                ','.join(getattr(p, 'tags', []) or []),
                ','.join(getattr(p, 'alert_rules', []) or []),
                ','.join(getattr(p, 'notification_channels', []) or []),
                getattr(p, 'scrape_url', None) or '',
            ])
        output.seek(0)
        return Response(
            output.getvalue(),
            mimetype='text/csv',
            headers={
                'Content-Disposition': f'attachment; filename=products_{datetime.now().strftime("%Y%m%d_%H%M%S")}.csv'
            }
        )
    except (OSError, sqlite3.Error) as e:
        return safe_error(e)
