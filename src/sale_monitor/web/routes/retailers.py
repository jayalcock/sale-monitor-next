"""Find a product at other retailers (background job + polling)."""
import hashlib
import json
import logging
import sqlite3
import threading
import uuid

from flask import Blueprint, current_app, jsonify, request

from sale_monitor.services.retailer_search import RetailerSearchError, url_key
from sale_monitor.web.auth import require_api_key, require_api_key_for_reads
from sale_monitor.web.extensions import rate_limit
from sale_monitor.web.helpers import (finish_job, get_job_store,
                                      get_product_store, get_state_cache,
                                      safe_error)

logger = logging.getLogger(__name__)

bp = Blueprint('retailers', __name__)

#: Finished searches are kept this long, so reopening one costs nothing.
KEEP_RESULTS_HOURS = 24 * 7


def _kind(url):
    """One job kind per product: a product is only searched once at a time."""
    return 'find_retailers:' + hashlib.sha1(url.encode('utf-8')).hexdigest()[:16]


def _run_search(app, job_id, product, identifiers, tracked_urls):
    with app.app_context():
        jobs = get_job_store()

        def progress(text):
            try:
                jobs.heartbeat(job_id, detail=text)
            except sqlite3.Error as e:
                # Progress is cosmetic; the next one catches up.
                logger.warning("find-retailers: progress update failed: %s", e)

        try:
            result = app.config['_RETAILER_SEARCH'].find(
                product, identifiers, tracked_urls, progress)
        except RetailerSearchError as e:
            finish_job(jobs, job_id, status='error', error=str(e))
        except Exception as e:  # noqa: BLE001 - a job must always terminate
            logger.error("find-retailers job %s failed: %s", job_id, e, exc_info=True)
            finish_job(jobs, job_id, status='error',
                       error='The search failed. See the server log.')
        else:
            finish_job(jobs, job_id, detail=result)


def _payload(job, product):
    """What the dialog needs; tracked matches are flagged at read time."""
    body = {
        'success': True,
        'configured': current_app.config['_RETAILER_SEARCH'].configured,
        'status': job['status'] if job else 'idle',
        'group': product.group,
    }
    if job is None:
        return body
    body.update(error=job.get('error'), finished_at=job.get('finished_at'))
    if job['status'] == 'done':
        result = json.loads(job['detail'])
        tracked = {url_key(u) for u in get_product_store().urls()}
        body['searches'] = result['searches']
        body['candidates'] = [{**c, 'tracked': url_key(c['url']) in tracked}
                              for c in result['candidates']]
    else:
        body['progress'] = job.get('detail') or ''
    return body


@bp.route('/api/product/find-retailers')
@require_api_key_for_reads
def api_find_retailers_status():
    """The latest search for ``?url=``: idle, running, done, error or stalled."""
    try:
        product = get_product_store().get_by_url(request.args.get('url') or '')
        if not product:
            return jsonify({'error': 'Product not found'}), 404
        return jsonify(_payload(get_job_store().latest(_kind(product.url)), product))
    except (OSError, ValueError, KeyError, sqlite3.Error) as e:
        return safe_error(e)


@bp.route('/api/product/find-retailers', methods=['POST'])
@require_api_key
@rate_limit("5 per minute")
def api_find_retailers():
    """Start a search (this spends API credits). Returns 202; poll the GET."""
    try:
        data = request.get_json(silent=True)
        url = data.get('url') if isinstance(data, dict) else None
        store = get_product_store()
        product = store.get_by_url(url) if isinstance(url, str) else None
        if not product:
            return jsonify({'error': 'Product not found'}), 404
        if not current_app.config['_RETAILER_SEARCH'].configured:
            return jsonify({'error': 'Set ANTHROPIC_API_KEY on the server to use this.'}), 400

        jobs = get_job_store()
        jobs.cleanup(keep_hours=KEEP_RESULTS_HOURS)
        job, created = jobs.create_if_idle(uuid.uuid4().hex, _kind(product.url))
        if created:
            record = get_state_cache().get().get(product.url)
            identifiers = record.get('identifiers') if isinstance(record, dict) else None
            threading.Thread(
                target=_run_search,
                args=(current_app._get_current_object(), job['id'], product,
                      dict(identifiers or {}), list(store.urls())),
                name=f"find-retailers-{job['id'][:8]}",
                daemon=True,
            ).start()
        return jsonify(_payload(job, product)), 202
    except (OSError, ValueError, sqlite3.Error) as e:
        return safe_error(e)
