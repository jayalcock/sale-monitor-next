// "Find other retailers" dialog on the product page. A search spends API
// credits, so reopening the dialog shows the last result instead of rerunning.
const RETAILER_POLL_MS = 3000;
const RETAILER_MATCH_LABELS = {
    barcode: ['Same barcode', 'text-green-400'],
    part_number: ['Same part number', 'text-green-400'],
    possible: ['Possible match, check it yourself', 'text-yellow-400'],
    different: ['Different barcode: may be another size, colour or bundle', 'text-red-400'],
};
let retailerDialog = null; // {url, overlay, body, data}

async function retailerRequest(url, options) {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
}

function retailerPost(url, body) {
    return retailerRequest(url, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
    });
}

function closeRetailerDialog() {
    if (!retailerDialog) return;
    retailerDialog.overlay.remove();
    document.removeEventListener('keydown', retailerEscape);
    retailerDialog = null;
}

function retailerEscape(e) {
    if (e.key === 'Escape') closeRetailerDialog();
}

function openRetailerDialog(url) {
    closeRetailerDialog();
    const overlay = document.createElement('div');
    overlay.className = 'sm-confirm-overlay';
    overlay.innerHTML = `
        <div class="sm-confirm-box sm-retailers-box" role="dialog" aria-modal="true" aria-label="Other retailers">
            <div class="sm-confirm-title">Other retailers</div>
            <div id="retailers-body" class="text-sm text-gray-200" aria-live="polite"></div>
            <div class="sm-confirm-actions mt-4">
                <button id="retailers-search" class="sm-confirm-ok primary" style="display:none" onclick="startRetailerSearch()">Search again</button>
                <button class="sm-confirm-cancel" onclick="closeRetailerDialog()">Close</button>
            </div>
        </div>`;
    overlay.addEventListener('click', e => { if (e.target === overlay) closeRetailerDialog(); });
    document.addEventListener('keydown', retailerEscape);
    document.body.appendChild(overlay);
    retailerDialog = {url, overlay, data: null};
    showRetailerMessage('Loading...');
    return loadRetailers(true);
}

function showRetailerMessage(text, className = 'text-gray-400') {
    document.getElementById('retailers-body').innerHTML =
        `<p class="${className}">${escapeHtml(text)}</p>`;
}

function showRetailerSearchButton(show) {
    document.getElementById('retailers-search').style.display = show ? '' : 'none';
}

// Handles one status reply. `dialog` guards against replies that arrive after
// the dialog was closed or opened for another product.
async function loadRetailers(startIfIdle) {
    const dialog = retailerDialog;
    try {
        const data = await retailerRequest(
            `/api/product/find-retailers?url=${encodeURIComponent(dialog.url)}`);
        if (retailerDialog !== dialog) return;
        if (data.status === 'idle' && startIfIdle) return startRetailerSearch();
        renderRetailers(data);
    } catch (e) {
        if (retailerDialog !== dialog) return;
        showRetailerMessage(e.message, 'text-red-400');
        showRetailerSearchButton(true);
    }
}

async function startRetailerSearch() {
    const dialog = retailerDialog;
    showRetailerSearchButton(false);
    showRetailerMessage('Starting the search...');
    try {
        const data = await retailerPost('/api/product/find-retailers', {url: dialog.url});
        if (retailerDialog === dialog) renderRetailers(data);
    } catch (e) {
        if (retailerDialog !== dialog) return;
        showRetailerMessage(e.message, 'text-red-400');
        showRetailerSearchButton(true);
    }
}

function renderRetailers(data) {
    retailerDialog.data = data;
    if (data.status === 'running') {
        const dialog = retailerDialog;
        showRetailerSearchButton(false);
        showRetailerMessage(`${data.progress || 'Searching the web'}... This can take a minute or two. You can close this and come back.`);
        setTimeout(() => { if (retailerDialog === dialog) loadRetailers(false); }, RETAILER_POLL_MS);
        return;
    }
    showRetailerSearchButton(true);
    if (data.status !== 'done') {
        showRetailerMessage(data.status === 'error' && data.error
            ? data.error : 'The search stopped before it finished. Try again.', 'text-red-400');
        return;
    }
    const when = `Searched ${timeAgo(data.finished_at)}.`;
    if (!data.candidates.length) {
        showRetailerMessage(`No other retailers found. ${when}`);
        return;
    }
    document.getElementById('retailers-body').innerHTML =
        `<p class="text-gray-400 mb-2">${escapeHtml(when)} Open a page to check it before tracking it.</p>`
        + data.candidates.map(renderRetailer).join('');
}

function renderRetailer(c, index) {
    const [label, colour] = RETAILER_MATCH_LABELS[c.match] || RETAILER_MATCH_LABELS.possible;
    let price = 'Price could not be read, so it can\'t be tracked';
    if (c.price != null) {
        price = `${formatPrice(c.price)} ${c.currency}`;
        if (c.price_in_base != null && c.currency !== c.base_currency) {
            price += ` (~${formatPrice(c.price_in_base)} ${c.base_currency})`;
        }
    }
    let action = '';
    if (c.tracked) action = '<span class="text-green-400 text-xs whitespace-nowrap">Tracked</span>';
    else if (c.price != null) action = `<button id="retailer-track-${index}" class="text-xs px-3 py-1.5 rounded bg-primary-600 hover:bg-primary-500 text-white whitespace-nowrap" onclick="trackRetailer(${index})">Track</button>`;
    return `
        <div class="flex items-center justify-between border-b border-gray-700 py-3 gap-3">
            <div class="flex-1 min-w-0">
                <div class="text-gray-400 text-xs">${escapeHtml(c.retailer)}</div>
                <a class="text-primary-300 hover:text-primary-200" href="${escapeAttr(c.url)}" target="_blank" rel="noopener">${escapeHtml(c.name)}</a>
                <div class="text-gray-200">${escapeHtml(price)}</div>
                ${c.price != null ? `<div class="text-xs ${colour}">${label}</div>` : ''}
                <div class="text-xs text-gray-400">${escapeHtml(c.reason)}</div>
            </div>
            ${action}
        </div>`;
}

async function trackRetailer(index) {
    const dialog = retailerDialog;
    const c = dialog.data.candidates[index];
    const button = document.getElementById(`retailer-track-${index}`);
    button.disabled = true;
    button.textContent = 'Adding...';
    try {
        // A product in a named group is grouped by that name, not by a link.
        await retailerPost('/api/product/add', {
            name: c.name, url: c.url, currency: c.currency, group: dialog.data.group,
        });
    } catch (e) {
        button.disabled = false;
        button.textContent = 'Track';
        showError(`Could not add it: ${e.message}`);
        return;
    }
    c.tracked = true;
    if (retailerDialog === dialog) renderRetailers(dialog.data);
    try {
        if (!dialog.data.group) {
            await retailerPost('/api/compare/link', {urlA: dialog.url, urlB: c.url});
        }
        showSuccess(`Now tracking ${c.retailer}`);
    } catch (e) {
        showError(`${c.retailer} was added, but not grouped with this product: ${e.message}`);
    }
}

document.getElementById('find-retailers-btn').addEventListener('click', () => {
    const url = RESOLVED_URL || getUrlParameter('url');
    if (url) openRetailerDialog(url);
});
