let refreshInterval;
let trendsChart = null;
let hiddenTrendLabels = new Set();  // persist legend selection across reloads
let allProducts = [];
let productAlerts = {}; // Map of URL -> alert object
let sparklineHistory = {}; // Map of URL -> array of prices for sparklines
let CURRENT_BASE_CURRENCY = 'CAD';
let sortBy = 'name';
let sortDesc = false;
let currentView = localStorage.getItem('productView') || (window.innerWidth <= 640 ? 'cards' : 'table');
// Groups lookup for table rendering
let GROUPS = [];
let URL_TO_GROUP = {}; // url -> group_key
let GROUP_PRIMARY_URL = {}; // group_key -> primary url (lowest priced)
let SUGGESTED_PAIRS = {}; // url -> [{url, name}] — suggested link partners
let displayLimit = 50; // pagination: how many products to show

// --- Utility helpers ---

function debounce(fn, delay) {
    let timer;
    return function(...args) {
        clearTimeout(timer);
        timer = setTimeout(() => fn.apply(this, args), delay);
    };
}

function fetchWithTimeout(url, opts = {}, ms = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    return fetch(url, { ...opts, signal: controller.signal }).finally(() => clearTimeout(timer));
}

function saveFilterState() {
    try {
        const state = {
            search: document.getElementById('search-input').value,
            status: document.getElementById('status-filter').value,
            tag: (document.getElementById('tags-filter') || {}).value || '',
            sortBy,
            sortDesc
        };
        localStorage.setItem('dashboardFilters', JSON.stringify(state));
    } catch (e) {}
}

function restoreFilterState() {
    try {
        const raw = localStorage.getItem('dashboardFilters');
        if (!raw) return;
        const state = JSON.parse(raw);
        if (state.search) document.getElementById('search-input').value = state.search;
        if (state.status) document.getElementById('status-filter').value = state.status;
        if (state.sortBy) { sortBy = state.sortBy; sortDesc = !!state.sortDesc; }
        // Tag filter is populated later; stash pending value
        if (state.tag) {
            const tf = document.getElementById('tags-filter');
            if (tf) tf.dataset.pendingTag = state.tag;
        }
        // Reflect sort icon
        updateSortIcons();
    } catch (e) {}
}

function updateSortIcons() {
    document.getElementById('sort-name-icon').textContent = '\u2b0d';
    document.getElementById('sort-merchant-icon').textContent = '\u2b0d';
    document.getElementById('sort-price-icon').textContent = '\u2b0d';
    const el = document.getElementById(`sort-${sortBy}-icon`);
    if (el) el.textContent = sortDesc ? '\u25bc' : '\u25b2';
    // Update aria-sort
    document.querySelectorAll('th[aria-sort]').forEach(th => th.setAttribute('aria-sort', 'none'));
    const col = sortBy;
    const headers = document.querySelectorAll('th[aria-sort]');
    headers.forEach(th => {
        if (th.getAttribute('onclick')?.includes(`'${col}'`)) {
            th.setAttribute('aria-sort', sortDesc ? 'descending' : 'ascending');
        }
    });
}

function getDiscountPercent(product) {
    const prices = sparklineHistory[product.url];
    if (!prices || prices.length < 2) return null;
    const currentBase = product.price_in_base != null ? Number(product.price_in_base) : null;
    if (currentBase == null || currentBase <= 0) return null;
    const maxPrice = Math.max(...prices);
    if (maxPrice <= 0 || currentBase >= maxPrice) return null;
    const pct = Math.round((1 - currentBase / maxPrice) * 100);
    return pct >= 3 ? pct : null; // only show if >= 3% discount
}

function exportCSV() {
    const filtered = filterAndSortProducts();
    if (filtered.length === 0) { showError('No products to export.'); return; }
    const rows = [['Name', 'Merchant', 'URL', 'Currency', 'Price', 'Price (Base)', 'Base Currency', 'Enabled', 'Tags', 'Last Checked']];
    filtered.forEach(p => {
        rows.push([
            p.name,
            getMerchant(p),
            p.url,
            p.currency || '',
            p.current_price != null ? Number(p.current_price).toFixed(2) : '',
            p.price_in_base != null ? Number(p.price_in_base).toFixed(2) : '',
            p.base_currency || CURRENT_BASE_CURRENCY || 'CAD',
            p.enabled ? 'Yes' : 'No',
            (p.tags || []).join('; '),
            p.last_checked || ''
        ]);
    });
    const csv = rows.map(r => r.map(c => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `sale-monitor-export-${new Date().toISOString().slice(0,10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    showSuccess(`Exported ${filtered.length} products to CSV`);
}

function populateTrendTagFilter() {
    const sel = document.getElementById('trend-tag-filter');
    if (!sel) return;
    const current = sel.value;
    const allTags = new Set();
    (allProducts || []).forEach(p => {
        (p.tags || []).forEach(t => { if (t) allTags.add(t); });
    });
    const sorted = Array.from(allTags).sort();
    sel.innerHTML = '<option value="">All Products</option><option value="__changed__">Changed Only</option>' +
        sorted.map(t => `<option value="${escapeHtml(t)}"${t === current ? ' selected' : ''}>${escapeHtml(t)}</option>`).join('');
    if (current) sel.value = current;
}

function buildSearchQuery(product) {
    const id = product.identifiers || {};
    const merchant = getMerchant(product);
    const brand = id.brand || '';

    // The extracted "name" from identifiers is sometimes just the store name
    // (e.g. "Steed Cycles", "Curve Cycling") — detect and ignore those.
    const idName = id.name || '';
    const nameIsStoreName = idName && merchant &&
        merchant.toLowerCase().replace(/[^a-z]/g, '').includes(idName.toLowerCase().replace(/[^a-z]/g, ''));
    const usableIdName = idName && !nameIsStoreName ? idName : '';

    // Pick the best product name: structured data name > user-entered name
    const productName = usableIdName || product.name;

    // If we have a brand and the product name doesn't already start with it, prepend it
    if (brand && !productName.toLowerCase().startsWith(brand.toLowerCase())) {
        return brand + ' ' + productName;
    }
    return productName;
}

function googleShoppingUrl(product) {
    return 'https://www.google.com/search?tbm=shop&q=' + encodeURIComponent(buildSearchQuery(product));
}

function formatPriceCell(product) {
    const price = product.current_price;
    const currency = product.currency || 'CAD';
    const baseCur = product.base_currency || CURRENT_BASE_CURRENCY || 'CAD';
    const priceInBase = product.price_in_base;
    const currencySource = (product.currency_source || '').toLowerCase();
    if (price === null || price === undefined) {
        return '<span class="text-gray-500">N/A</span>';
    }
    const native = `$${parseFloat(price).toFixed(2)} ${escapeHtml(currency)}`;
    const approx = (priceInBase != null && baseCur && baseCur !== currency)
        ? ` <span class="text-gray-500">(~$${parseFloat(priceInBase).toFixed(2)} ${baseCur})</span>`
        : '';
    const badge = (currencySource && currencySource !== 'detected')
        ? ` <span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-800" title="Currency not detected from page; ${currencySource} value used">⚠︎</span>`
        : '';
    return `${native}${approx}${badge}`;
}

function getPriceStatus(product) {
    // Check if this product has an active alert from the API
    const alert = productAlerts[product.url];
    if (alert) {
        return alert.alert_type;
    }

    return product.current_price ? 'normal' : 'unknown';
}

function getStatusBadge(status) {
    const badges = {
        'target_met': '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800">🎯 Target Met</span>',
        'discount_met': '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-yellow-100 text-yellow-800">📉 Big Discount</span>',
        'high_failure': '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800">⚠️ Failing</span>',
        'normal': '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800">Watching</span>',
        'unknown': '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-600">No Data</span>'
    };
    return badges[status] || badges.unknown;
}

function getEnabledBadge(enabled) {
    return enabled 
        ? '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800">Enabled</span>' 
        : '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800">Disabled</span>';
}

function renderProductCard(product) {
    const status = getPriceStatus(product);
    const statusBadge = getStatusBadge(status);
    const enabledBadge = getEnabledBadge(product.enabled);
    const historyUrl = `/product/detail?url=${encodeURIComponent(product.url)}`;
    const merchant = getMerchant(product);

    return `
        <div class="col" data-product-name="${escapeAttr(product.name.toLowerCase())}" 
             data-product-url="${encodeURIComponent(product.url)}"
             data-status="${product.enabled ? 'enabled' : 'disabled'}" 
             data-alert="${status}"
             data-price="${product.current_price || 0}"
             data-merchant="${merchant.toLowerCase()}">
            <div class="bg-gray-800 rounded-lg shadow-sm overflow-hidden transition-transform hover:-translate-y-1 h-full flex flex-col border border-gray-700">
                <div class="product-card-image-wrapper">
                    <div class="placeholder-image">
                        <div class="inline-block h-4 w-4 animate-spin rounded-full border-2 border-solid border-current border-r-transparent align-[-0.125em] text-gray-400" role="status">
                            <span class="sr-only">Loading...</span>
                        </div>
                    </div>
                </div>
                <div class="p-4 flex flex-col flex-grow">
                    <h5 class="text-lg font-semibold mb-2">
                        <a href="${historyUrl}" class="text-white hover:text-primary-400">${escapeHtml(product.name)}</a>
                    </h5>
                    <a href="${escapeAttr(product.url)}" target="_blank" class="text-primary-400 hover:text-primary-300 text-sm mb-1" style="text-decoration: underline;">${merchant}</a>
                    ${(() => {
                        const sug = SUGGESTED_PAIRS[product.url];
                        if (sug && sug.length > 0 && !URL_TO_GROUP[product.url]) {
                            const p2 = sug[0];
                            const m2 = getMerchant(p2);
                            const lbl = p2.group_key ? `Add to ${m2} group` : `Link with ${m2}`;
                            return `<button class="inline-flex items-center gap-1 text-xs px-2 py-0.5 mb-2 rounded-full bg-yellow-900/40 border border-yellow-700/50 text-yellow-300 hover:bg-yellow-800/60" onclick="event.preventDefault(); linkFromDashboard(${jsArg(product.url)}, ${jsArg(p2.url)})"><svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-1.102-4.899a4 4 0 015.656 0l4 4a4 4 0 01-5.656 5.656l-1.1-1.1"></path></svg> ${lbl}</button>`;
                        }
                        return '';
                    })()}
                    <div class="text-2xl font-bold text-white mb-3">${formatPriceCell(product)}${(() => { const d = getDiscountPercent(product); return d ? ` <span class="discount-badge">${d}% off</span>` : ''; })()}</div>
                    <div class="mb-2"><canvas class="sparkline" data-url="${encodeURIComponent(product.url)}" width="160" height="32"></canvas></div>
                    <div class="mb-3 flex gap-2 flex-wrap">
                        ${statusBadge}
                        ${enabledBadge}
                        ${renderTagPills(product.tags)}
                    </div>
                    <div class="mt-auto flex flex-col gap-2">
                        <button class="w-full inline-flex justify-center items-center px-4 py-2 border border-primary-600 text-sm font-medium rounded-md text-primary-400 bg-gray-900 hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-800 focus:ring-primary-500" onclick="checkPrice(${jsArg(product.url)}, this)">🔄 Check Price</button>
                        <a href="${googleShoppingUrl(product)}" target="_blank" rel="noopener" class="w-full inline-flex justify-center items-center px-4 py-2 border border-gray-600 text-sm font-medium rounded-md text-gray-300 bg-gray-900 hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-800 focus:ring-gray-500">🔍 Find Elsewhere</a>
                        <button class="w-full inline-flex justify-center items-center px-4 py-2 border border-green-600 text-sm font-medium rounded-md text-green-400 bg-gray-900 hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-800 focus:ring-green-500" onclick="markPurchased(${jsArg(product.url)}, ${jsArg(product.name)}, ${product.current_price || 'null'}, ${jsArg(product.currency || 'CAD')})">💰 Purchased</button>
                        <button class="w-full inline-flex justify-center items-center px-4 py-2 border border-red-600 text-sm font-medium rounded-md text-red-400 bg-gray-900 hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-800 focus:ring-red-500" onclick="deleteProduct(${jsArg(product.url)}, ${jsArg(product.name)})">🗑️ Delete</button>
                    </div>
                </div>
            </div>
        </div>
    `;
}

function renderGroupCard(group) {
    const m = computeGroupMetrics(group);
    const groupName = (group.items && group.items[0] && group.items[0].name) ? group.items[0].name : group.group_key;
    const bestItem = m.lowest || (group.items && group.items[0]) || {};
    const primaryUrl = bestItem.url || '';
    const historyUrl = `/product/detail?group_key=${encodeURIComponent(group.group_key)}&url=${encodeURIComponent(primaryUrl)}`;
    const lowestStr = m.lowest ? formatBasePrice(m.lowest._pb) : '<span class="text-gray-500">N/A</span>';
    const vendorBadge = `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800">${(group.items||[]).length} vendors</span>`;
    const savingsBadge = m.spread > 0 ? ` <span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-green-900 text-green-200">Save $${m.spread.toFixed(2)}</span>` : '';
    const keyArg = jsArg(group.group_key);
    const groupNameArg = jsArg(groupName);
    const buyNameArg = jsArg(bestItem.name || groupName);
    const buyPrice = bestItem.current_price || bestItem._pb || 'null';
    const buyCurrency = bestItem.currency || 'CAD';
    const googleQuery = encodeURIComponent(groupName);
    const merchantList = (group.items || []).map(it => `<a href="${escapeAttr(it.url)}" target="_blank" class="text-primary-400 hover:text-primary-300 underline">${getMerchant(it)}</a>`).join(', ');

    return `
        <div class="col" data-product-name="${escapeAttr(String(groupName).toLowerCase())}"
             data-product-url="${encodeURIComponent(primaryUrl)}"
             data-status="enabled"
             data-alert="normal"
             data-price="${m.lowest ? m.lowest._pb : 0}"
             data-merchant="group">
            <div class="bg-gray-800 rounded-lg shadow-sm overflow-hidden transition-transform hover:-translate-y-1 h-full flex flex-col border border-gray-700">
                <div class="product-card-image-wrapper">
                    <div class="placeholder-image">
                        <div class="inline-block h-4 w-4 animate-spin rounded-full border-2 border-solid border-current border-r-transparent align-[-0.125em] text-gray-400" role="status">
                            <span class="sr-only">Loading...</span>
                        </div>
                    </div>
                </div>
                <div class="p-4 flex flex-col flex-grow">
                    <h5 class="text-lg font-semibold mb-2">
                        <a href="${historyUrl}" class="text-white hover:text-primary-400">${escapeHtml(String(groupName))}</a>
                    </h5>
                    <div class="text-sm text-gray-400 mb-1">${merchantList}</div>
                    <div class="text-2xl font-bold text-white mb-3">${lowestStr}</div>
                    <div class="mb-2"><canvas class="sparkline" data-url="${encodeURIComponent(primaryUrl)}" width="160" height="32"></canvas></div>
                    <div class="mb-3 flex gap-2 flex-wrap">
                        ${vendorBadge}${savingsBadge}
                    </div>
                    <div class="mt-auto flex flex-col gap-2">
                        <button class="w-full inline-flex justify-center items-center px-4 py-2 border border-primary-600 text-sm font-medium rounded-md text-primary-400 bg-gray-900 hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-800 focus:ring-primary-500" onclick="checkGroupPrices(this, ${keyArg})">🔄 Check All</button>
                        <a href="https://www.google.com/search?tbm=shop&q=${googleQuery}" target="_blank" rel="noopener" class="w-full inline-flex justify-center items-center px-4 py-2 border border-gray-600 text-sm font-medium rounded-md text-gray-300 bg-gray-900 hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-800 focus:ring-gray-500">🔍 Find Elsewhere</a>
                        <button class="w-full inline-flex justify-center items-center px-4 py-2 border border-green-600 text-sm font-medium rounded-md text-green-400 bg-gray-900 hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-800 focus:ring-green-500" onclick="markPurchased(${jsArg(primaryUrl)}, ${buyNameArg}, ${buyPrice}, ${jsArg(buyCurrency)})">💰 Purchased</button>
                        <button class="w-full inline-flex justify-center items-center px-4 py-2 border border-red-600 text-sm font-medium rounded-md text-red-400 bg-gray-900 hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-gray-800 focus:ring-red-500" onclick="deleteGroup(${keyArg}, ${groupNameArg})">🗑️ Delete</button>
                    </div>
                </div>
            </div>
        </div>
    `;
}

function loadCardImages() {
    // Lazy-load images using IntersectionObserver
    const cols = document.querySelectorAll('#products-cards [data-product-url]');
    if (!cols.length) return;

    const loadImage = (col) => {
        const wrapper = col.querySelector('.product-card-image-wrapper');
        if (!wrapper || wrapper.dataset.loaded === 'true') return;
        wrapper.dataset.loaded = 'true';
        const productUrl = decodeURIComponent(col.dataset.productUrl);
        const imageUrl = `/api/product/image/file?url=${encodeURIComponent(productUrl)}&w=400&h=200`;
        fetchWithTimeout(imageUrl, {}, 10000)
            .then(r => {
                if (r.ok && r.headers.get('Content-Type')?.startsWith('image/')) return r.blob();
                throw new Error('Not an image');
            })
            .then(blob => {
                const objUrl = URL.createObjectURL(blob);
                const img = document.createElement('img');
                img.className = 'product-card-image';
                img.alt = col.dataset.productName || 'Product image';
                img.onload = () => { wrapper.innerHTML = ''; wrapper.appendChild(img); URL.revokeObjectURL(objUrl); };
                img.onerror = () => { wrapper.innerHTML = '<div class="placeholder-image no-image">No image</div>'; URL.revokeObjectURL(objUrl); };
                img.src = objUrl;
            })
            .catch(() => { wrapper.innerHTML = '<div class="placeholder-image no-image">No image</div>'; });
    };

    if ('IntersectionObserver' in window) {
        const observer = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    loadImage(entry.target);
                    observer.unobserve(entry.target);
                }
            });
        }, { rootMargin: '200px' });
        cols.forEach(col => {
            if (col.querySelector('.product-card-image-wrapper')?.dataset.loaded !== 'true') {
                observer.observe(col);
            }
        });
    } else {
        cols.forEach(loadImage);
    }
}

function renderTagPills(tags) {
    if (!Array.isArray(tags) || tags.length === 0) return '';
    return tags.map(t => `<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-primary-900 text-primary-300">${escapeHtml(t)}</span>`).join('');
}

function destroyAllSparklines() {
    document.querySelectorAll('canvas.sparkline').forEach(canvas => {
        const existing = Chart.getChart(canvas);
        if (existing) existing.destroy();
    });
}

function renderSparklines() {
    document.querySelectorAll('canvas.sparkline').forEach(canvas => {
        const url = decodeURIComponent(canvas.dataset.url);
        const prices = sparklineHistory[url];
        if (!prices || prices.length < 2) {
            canvas.style.display = 'none';
            return;
        }
        canvas.style.display = '';
        // Destroy any existing chart on this canvas before creating a new one
        const existing = Chart.getChart(canvas);
        if (existing) existing.destroy();
        const first = prices[0], last = prices[prices.length - 1];
        const color = last < first ? '#10b981' : last > first ? '#ef4444' : '#6b7280';
        const ctx = canvas.getContext('2d');
        new Chart(ctx, {
            type: 'line',
            data: {
                labels: prices.map((_, i) => i),
                datasets: [{
                    data: prices,
                    borderColor: color,
                    backgroundColor: color + '22',
                    fill: true,
                    borderWidth: 1.5,
                    pointRadius: 0,
                    tension: 0.3
                }]
            },
            options: {
                responsive: false,
                animation: false,
                plugins: { legend: { display: false }, tooltip: { enabled: false } },
                scales: { x: { display: false }, y: { display: false } }
            }
        });
    });
}

function renderProductRow(product) {
    const status = getPriceStatus(product);
    const statusBadge = getStatusBadge(status);
    const enabledBadge = getEnabledBadge(product.enabled);
    const historyUrl = `/product/detail?url=${encodeURIComponent(product.url)}`;
    const merchant = getMerchant(product);

    // Suggested link indicator
    const suggestions = SUGGESTED_PAIRS[product.url];
    let suggestHtml = '';
    if (suggestions && suggestions.length > 0 && !URL_TO_GROUP[product.url]) {
        const partner = suggestions[0];
        const partnerMerchant = getMerchant(partner);
        const urlArgA = jsArg(product.url);
        const urlArgB = jsArg(partner.url);
        const label = partner.group_key ? `Add to ${partnerMerchant} group` : `Link with ${partnerMerchant}`;
        const title = partner.group_key
            ? `Same product already tracked at ${partnerMerchant} — click to add to existing group`
            : `Same product found at ${partnerMerchant} — click to group`;
        suggestHtml = `
            <div class="mt-1">
                <button class="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-yellow-900/40 border border-yellow-700/50 text-yellow-300 hover:bg-yellow-800/60"
                        onclick="event.preventDefault(); linkFromDashboard(${urlArgA}, ${urlArgB})"
                        title="${title}">
                    <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-1.102-4.899a4 4 0 015.656 0l4 4a4 4 0 01-5.656 5.656l-1.1-1.1"></path></svg>
                    ${label}
                </button>
            </div>`;
    }

    return `
        <tr data-product-name="${escapeAttr(product.name.toLowerCase())}"
            data-status="${product.enabled ? 'enabled' : 'disabled'}"
            data-alert="${status}"
            data-price="${product.current_price || 0}"
            data-merchant="${merchant.toLowerCase()}"
            class="hover:bg-gray-700">
            <td class="px-6 py-4 whitespace-normal break-words align-top min-w-[160px]"><a href="${historyUrl}" class="text-primary-400 hover:text-primary-300 font-medium">${escapeHtml(product.name)}</a>${suggestHtml}</td>
            <td class="px-6 py-4 whitespace-normal break-all align-top"><a href="${escapeAttr(product.url)}" target="_blank" class="text-gray-400 hover:text-gray-300 underline">${merchant}</a></td>
            <td class="px-6 py-4 whitespace-nowrap text-sm text-white align-top">${formatPriceCell(product)}${(() => { const d = getDiscountPercent(product); return d ? ` <span class="discount-badge">${d}% off</span>` : ''; })()}</td>
            <td class="px-6 py-4 whitespace-nowrap align-top"><canvas class="sparkline" data-url="${encodeURIComponent(product.url)}" width="80" height="30"></canvas></td>
            <td class="px-6 py-4 whitespace-normal align-top text-sm">
                <div class="flex gap-2 flex-wrap">${statusBadge} ${enabledBadge} ${renderTagPills(product.tags)}</div>
            </td>
            <td class="px-6 py-4 whitespace-nowrap text-right text-sm font-medium align-top">
                <div class="inline-flex rounded-md shadow-sm" role="group">
                    <button class="inline-flex items-center px-3 py-2 border border-primary-600 text-sm font-medium rounded-l-md text-primary-400 bg-gray-900 hover:bg-gray-700 focus:z-10 focus:outline-none focus:ring-1 focus:ring-primary-500" onclick="checkPrice(${jsArg(product.url)}, this)">🔄 Check</button>
                    <a href="${googleShoppingUrl(product)}" target="_blank" rel="noopener" class="inline-flex items-center px-3 py-2 border border-gray-600 border-l-0 text-sm font-medium text-gray-300 bg-gray-900 hover:bg-gray-700 focus:z-10 focus:outline-none focus:ring-1 focus:ring-gray-500">🔍 Find</a>
                    <button class="inline-flex items-center px-3 py-2 border border-green-600 border-l-0 text-sm font-medium text-green-400 bg-gray-900 hover:bg-gray-700 focus:z-10 focus:outline-none focus:ring-1 focus:ring-green-500" onclick="markPurchased(${jsArg(product.url)}, ${jsArg(product.name)}, ${product.current_price || 'null'}, ${jsArg(product.currency || 'CAD')})">💰 Buy</button>
                    <button class="inline-flex items-center px-3 py-2 border border-red-600 border-l-0 text-sm font-medium rounded-r-md text-red-400 bg-gray-900 hover:bg-gray-700 focus:z-10 focus:outline-none focus:ring-1 focus:ring-red-500" onclick="deleteProduct(${jsArg(product.url)}, ${jsArg(product.name)})">🗑️ Delete</button>
                </div>
            </td>
        </tr>
    `;
}

function sortTable(column) {
    if (sortBy === column) {
        sortDesc = !sortDesc;
    } else {
        sortBy = column;
        sortDesc = false;
    }

    updateSortIcons();
    saveFilterState();
    renderProducts();
}

function filterAndSortProducts() {
    const searchTerm = document.getElementById('search-input').value.toLowerCase();
    const statusFilter = document.getElementById('status-filter').value;
    const tagFilter = (document.getElementById('tags-filter') || {}).value || '';

    let filtered = allProducts.filter(product => {
        const status = getPriceStatus(product);
        const matchesSearch = product.name.toLowerCase().includes(searchTerm);
        const matchesStatus = statusFilter === 'all' || 
                            (statusFilter === 'enabled' && product.enabled) ||
                            (statusFilter === 'disabled' && !product.enabled) ||
                            (statusFilter === 'alerts' && (status === 'target_met' || status === 'discount_met' || status === 'high_failure'));
        const matchesTags = !tagFilter || (Array.isArray(product.tags) && product.tags.includes(tagFilter));
        return matchesSearch && matchesStatus && matchesTags;
    });

    // Sort
    filtered.sort((a, b) => {
        let compareA, compareB;

        if (sortBy === 'name') {
            compareA = a.name.toLowerCase();
            compareB = b.name.toLowerCase();
        } else if (sortBy === 'merchant') {
            compareA = getMerchant(a).toLowerCase();
            compareB = getMerchant(b).toLowerCase();
        } else if (sortBy === 'price') {
            compareA = parseFloat(a.current_price || 0);
            compareB = parseFloat(b.current_price || 0);
        }

        if (compareA < compareB) return sortDesc ? 1 : -1;
        if (compareA > compareB) return sortDesc ? -1 : 1;
        return 0;
    });

    return filtered;
}

function renderProducts() {
    // Destroy sparkline Chart instances before replacing DOM
    destroyAllSparklines();
    const filtered = filterAndSortProducts();
    const tbody = document.getElementById('products-tbody');
    const cardsContainer = document.getElementById('products-cards');
    const tableContainer = document.getElementById('products-table-container');
    const cardsContainerWrapper = document.getElementById('products-cards-container');

    if (filtered.length === 0) {
        tableContainer.style.display = 'none';
        cardsContainerWrapper.style.display = 'none';
        document.getElementById('empty-state').style.display = allProducts.length === 0 ? 'block' : 'none';
        if (allProducts.length > 0) {
            if (currentView === 'table') {
                tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted">No products match your filters.</td></tr>';
                tableContainer.style.display = 'block';
            } else {
                cardsContainer.innerHTML = '<div class="col-span-full text-center text-gray-400 py-8">No products match your filters.</div>';
                cardsContainerWrapper.style.display = 'block';
            }
        }
    } else {
        document.getElementById('empty-state').style.display = 'none';
        const visible = filtered.slice(0, displayLimit);
        const hasMore = filtered.length > displayLimit;
        if (currentView === 'table') {
            tableContainer.style.display = 'block';
            cardsContainerWrapper.style.display = 'none';
            // Build table rows with group collapsing
            const rows = [];
            const renderedGroups = new Set();
            visible.forEach(p => {
                const gKey = URL_TO_GROUP[p.url];
                if (gKey) {
                    const primaryUrl = GROUP_PRIMARY_URL[gKey];
                    if (p.url === primaryUrl && !renderedGroups.has(gKey)) {
                        const group = findGroupByKey(gKey);
                        if (group) {
                            rows.push(renderGroupParentRow(group));
                            renderedGroups.add(gKey);
                        } else {
                            rows.push(renderProductRow(p));
                        }
                    }
                } else {
                    rows.push(renderProductRow(p));
                }
            });
            tbody.innerHTML = rows.join('');
            // Show More button for table
            let showMoreEl = document.getElementById('table-show-more');
            if (hasMore) {
                if (!showMoreEl) {
                    showMoreEl = document.createElement('button');
                    showMoreEl.id = 'table-show-more';
                    showMoreEl.className = 'show-more-btn';
                    tableContainer.querySelector('.bg-gray-800').appendChild(showMoreEl);
                }
                showMoreEl.textContent = `Show more (${displayLimit} of ${filtered.length})`;
                showMoreEl.style.display = '';
                showMoreEl.onclick = () => { displayLimit += 50; renderProducts(); };
            } else if (showMoreEl) {
                showMoreEl.style.display = 'none';
            }
        } else {
            tableContainer.style.display = 'none';
            cardsContainerWrapper.style.display = 'block';
            // Build cards with group collapsing
            const cards = [];
            const renderedCardGroups = new Set();
            visible.forEach(p => {
                const gKey = URL_TO_GROUP[p.url];
                if (gKey) {
                    const primaryUrl = GROUP_PRIMARY_URL[gKey];
                    if (p.url === primaryUrl && !renderedCardGroups.has(gKey)) {
                        const group = findGroupByKey(gKey);
                        if (group) {
                            cards.push(renderGroupCard(group));
                            renderedCardGroups.add(gKey);
                        } else {
                            cards.push(renderProductCard(p));
                        }
                    }
                } else {
                    cards.push(renderProductCard(p));
                }
            });
            cardsContainer.innerHTML = cards.join('');
            // Show More button for cards
            let showMoreEl = document.getElementById('cards-show-more');
            if (hasMore) {
                if (!showMoreEl) {
                    showMoreEl = document.createElement('button');
                    showMoreEl.id = 'cards-show-more';
                    showMoreEl.className = 'show-more-btn mt-4';
                    cardsContainerWrapper.appendChild(showMoreEl);
                }
                showMoreEl.textContent = `Show more (${displayLimit} of ${filtered.length})`;
                showMoreEl.style.display = '';
                showMoreEl.onclick = () => { displayLimit += 50; renderProducts(); };
            } else if (showMoreEl) {
                showMoreEl.style.display = 'none';
            }
            // Lazy-load images after cards are rendered
            setTimeout(() => loadCardImages(), 100);
        }
        // Re-render sparklines for newly created canvases
        renderSparklines();
    }
}

function setView(view) {
    currentView = view;
    localStorage.setItem('productView', view);

    const tableBtn = document.getElementById('view-table-btn');
    const cardsBtn = document.getElementById('view-cards-btn');

    if (view === 'table') {
        tableBtn.classList.add('active');
        cardsBtn.classList.remove('active');
    } else {
        cardsBtn.classList.add('active');
        tableBtn.classList.remove('active');
    }

    renderProducts();
}

function loadProducts() {
    // Fetch products, alerts, and sparkline history in parallel
    Promise.all([
        fetchWithTimeout('/api/products').then(r => r.ok ? r.json() : Promise.reject('Failed to fetch products')),
        fetchWithTimeout('/api/alerts').then(r => r.ok ? r.json() : Promise.reject('Failed to fetch alerts')),
        fetchWithTimeout('/api/history/all?days=7').then(r => r.ok ? r.json() : []).catch(() => [])
    ])
    .then(([productsResp, alerts, historyData]) => {
        allProducts = Array.isArray(productsResp) ? productsResp : (productsResp.items || []);

        // Build alert lookup map
        productAlerts = {};
        if (Array.isArray(alerts)) {
            alerts.forEach(alert => {
                productAlerts[alert.url] = alert;
            });
        }

        // Build sparkline history map (URL -> array of price_in_base values)
        sparklineHistory = {};
        const histList = Array.isArray(historyData) ? historyData : (historyData.items || []);
        histList.forEach(item => {
            if (item.url && Array.isArray(item.series) && item.series.length > 1) {
                sparklineHistory[item.url] = item.series
                    .map(p => p.price_in_base != null ? Number(p.price_in_base) : (p.price != null ? Number(p.price) : null))
                    .filter(v => v != null);
            }
        });

        // Capture base currency from API (same for all products)
        if (allProducts && allProducts.length) {
            CURRENT_BASE_CURRENCY = (allProducts[0].base_currency || 'CAD');
            // Update trend mode labels to reflect current base currency
            const absOpt = document.querySelector('#trend-mode option[value="absolute"]');
            const logOpt = document.querySelector('#trend-mode option[value="log"]');
            if (absOpt) absOpt.textContent = `Scale: Absolute (${CURRENT_BASE_CURRENCY})`;
            if (logOpt) logOpt.textContent = `Scale: Log (${CURRENT_BASE_CURRENCY})`;
            // Update currency toggle base label
            const baseCurOpt = document.querySelector('#trend-currency option[value="base"]');
            if (baseCurOpt) baseCurOpt.textContent = `Currency: Base (${CURRENT_BASE_CURRENCY})`;
        }
        document.getElementById('loading').style.display = 'none';
        renderProducts();
        renderSparklines();
        updateLastUpdate(allProducts);
        populateTagsFilter(allProducts);
        populateTrendTagFilter();
        // Restore pending tag filter from localStorage
        const tf = document.getElementById('tags-filter');
        if (tf && tf.dataset.pendingTag) {
            tf.value = tf.dataset.pendingTag;
            delete tf.dataset.pendingTag;
            renderProducts();
        }
    })
    .catch(error => {
        document.getElementById('loading').style.display = 'none';
        document.getElementById('error-message').textContent = error.message || error;
        document.getElementById('error-alert').style.display = 'block';
    });
}

function uniq(arr) {
    return Array.from(new Set(arr));
}

function colorForIndex(i) {
    const hue = (i * 57) % 360;
    return `hsl(${hue}, 70%, 50%)`;
}

function rescaleY(chart) {
    if (!chart || chart.options.scales.y.type === 'logarithmic') return;
    let lo = Infinity, hi = -Infinity;
    chart.data.datasets.forEach((ds, i) => {
        if (chart.getDatasetMeta(i).hidden) return;
        ds.data.forEach(v => {
            if (v == null) return;
            if (v < lo) lo = v;
            if (v > hi) hi = v;
        });
    });
    if (lo === Infinity) return;
    const r = hi - lo || 1;
    chart.options.scales.y.min = lo - r * 0.08;
    chart.options.scales.y.max = hi + r * 0.08;
}

function loadTrends() {
    const days = document.getElementById('trend-days').value || 30;
    const modeEl = document.getElementById('trend-mode');
    const mode = modeEl ? modeEl.value : 'absolute';
    const curSel = document.getElementById('trend-currency');
    const currencyMode = curSel ? curSel.value : 'base';
    const emptyDiv = document.getElementById('trends-empty');
    const canvas = document.getElementById('trends-chart');
    document.getElementById('trends-chart-loader')?.classList.remove('hidden');

    fetchWithTimeout(`/api/history/all?days=${days}`)
        .then(response => {
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: Failed to fetch trends`);
            }
            return response.json();
        })
        .then(data => {
            const seriesList = Array.isArray(data) ? data : (data.items || []);

            if (trendsChart) { trendsChart.destroy(); trendsChart = null; }

            // Filter series by trend tag filter
            const trendTagFilter = (document.getElementById('trend-tag-filter') || {}).value || '';
            let filteredSeries = seriesList;
            if (trendTagFilter === '__changed__') {
                filteredSeries = seriesList.filter(item => {
                    if (!item.series || item.series.length < 2) return false;
                    const prices = item.series.map(p => p.price_in_base != null ? Number(p.price_in_base) : Number(p.price)).filter(v => !isNaN(v));
                    return prices.length >= 2 && new Set(prices).size > 1;
                });
            } else if (trendTagFilter) {
                const tagProducts = new Set((allProducts || []).filter(p => (p.tags || []).includes(trendTagFilter)).map(p => p.url));
                filteredSeries = seriesList.filter(item => tagProducts.has(item.url));
            }

            // For grouped products, show only the primary (lowest-priced) member
            if (Object.keys(URL_TO_GROUP).length > 0) {
                const primaryUrls = new Set(Object.values(GROUP_PRIMARY_URL));
                filteredSeries = filteredSeries.filter(item => {
                    const gk = URL_TO_GROUP[item.url];
                    return !gk || primaryUrls.has(item.url);
                });
            }

            if (!filteredSeries || filteredSeries.length === 0) {
                emptyDiv.style.display = 'block';
                canvas.style.display = 'none';
                document.getElementById('trends-chart-loader')?.classList.add('hidden');
                return;
            }
            emptyDiv.style.display = 'none';
            canvas.style.display = 'block';

            // Extract and deduplicate timestamps (keeping full precision for intra-day trends)
            const allTimestamps = uniq(filteredSeries.flatMap(item => 
                item.series.map(p => {
                    try {
                        const d = new Date(p.timestamp);
                        if (isNaN(d.getTime())) return null;
                        return d.toISOString(); // Full timestamp with time
                    } catch (e) {
                        return null;
                    }
                }).filter(Boolean)
            )).sort();

            // For display, show hour:minute (or date if spanning multiple days)
            const minTime = allTimestamps.length > 0 ? new Date(allTimestamps[0]) : new Date();
            const maxTime = allTimestamps.length > 0 ? new Date(allTimestamps[allTimestamps.length - 1]) : new Date();
            const spansDays = (maxTime.getTime() - minTime.getTime()) > 24 * 3600 * 1000;

            const displayLabels = allTimestamps.map(ts => {
                const d = new Date(ts);
                if (spansDays) {
                    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
                } else {
                    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                }
            });

            console.log('Trends data:', { seriesCount: filteredSeries.length, timestampCount: allTimestamps.length, spansDays, times: allTimestamps.slice(-5) });

            const datasets = filteredSeries.map((item, idx) => {
                const timeMap = {};
                item.series.forEach(p => {
                    try {
                        const d = new Date(p.timestamp);
                        if (isNaN(d.getTime())) return;
                        const ts = d.toISOString();
                        // Choose value based on currency toggle
                        const v = (currencyMode === 'base')
                            ? (p.price_in_base != null ? Number(p.price_in_base) : null)
                            : (p.price != null ? Number(p.price) : null);
                        // Keep the value for this timestamp
                        if (!(ts in timeMap)) {
                            timeMap[ts] = v;
                        }
                    } catch (e) {
                        return;
                    }
                });
                const color = colorForIndex(idx);
                // Values for each timestamp
                const vals = allTimestamps.map(ts => (ts in timeMap ? Number(timeMap[ts]) : null));
                let data;
                if (mode === 'pct') {
                    // Convert to percent change from first observed value in window
                    const base = vals.find(v => v != null && v > 0);
                    data = vals.map(v => (v != null && base) ? ((v / base - 1) * 100) : null);
                } else {
                    data = vals;
                }
                return {
                    label: item.name,
                    data,
                    borderColor: color,
                    backgroundColor: color.replace('70%', '70%').replace('50%', '80%'),
                    spanGaps: true,
                    tension: 0.15,
                    hidden: hiddenTrendLabels.has(item.name),
                    // Hide points by default; show them only on hover for clarity
                    pointRadius: 0,
                    pointHoverRadius: 6,
                    pointHoverBorderWidth: 2,
                    pointHoverBorderColor: '#fff'
                };
            });

            const ctx = canvas.getContext('2d');

            // Custom plugin to draw dark background
            const darkBackgroundPlugin = {
                id: 'darkBackground',
                beforeDraw: (chart) => {
                    const ctx = chart.ctx;
                    ctx.save();
                    ctx.fillStyle = '#1f2937';
                    ctx.fillRect(0, 0, chart.width, chart.height);
                    ctx.restore();
                }
            };
            // Compute y-axis bounds from visible datasets only
            let yMin = Infinity, yMax = -Infinity;
            datasets.forEach(ds => {
                if (ds.hidden) return;
                ds.data.forEach(v => {
                    if (v == null) return;
                    if (v < yMin) yMin = v;
                    if (v > yMax) yMax = v;
                });
            });
            if (yMin === Infinity) { yMin = 0; yMax = 1; }
            const yRange = yMax - yMin || 1;
            const yPad = yRange * 0.08;
            yMin -= yPad;
            yMax += yPad;

            // Force single-point hover by activating only the nearest point under the cursor
            const singlePointHoverPlugin = {
                id: 'singlePointHover',
                afterEvent(chartInstance, args) {
                    const evt = args.event;
                    if (!evt) return;
                    const nearest = chartInstance.getElementsAtEventForMode(evt, 'nearest', { intersect: false }, true);
                    if (nearest && nearest.length) {
                        chartInstance.setActiveElements([nearest[0]]);
                    } else {
                        chartInstance.setActiveElements([]);
                    }
                    chartInstance.tooltip?.update();
                }
            };

            trendsChart = new Chart(ctx, {
                type: 'line',
                data: {
                    labels: displayLabels,
                    datasets
                },
                plugins: [darkBackgroundPlugin, singlePointHoverPlugin],
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    layout: { padding: { left: 0, right: 0 } },
                    plugins: {
                        legend: { display: false },  // using custom HTML legend
                        tooltip: {
                            enabled: true,
                            bodyFont: fontSizeForDevice(),
                            backgroundColor: 'rgba(31, 41, 55, 0.95)',
                            titleColor: '#fff',
                            bodyColor: '#d1d5db',
                            borderColor: '#374151',
                            borderWidth: 1,
                            // Show only the currently active (nearest) element
                            filter: (item) => item?.parsed?.y != null,
                            callbacks: {
                                label: context => {
                                    const v = context.parsed.y;
                                    if (mode === 'pct') {
                                        const s = (v ?? 0);
                                        const sign = s > 0 ? '+' : '';
                                        return `${context.dataset.label}: ${sign}${s.toFixed(1)}%`;
                                    }
                                    const suffix = (currencyMode === 'base') ? ` ${CURRENT_BASE_CURRENCY}` : '';
                                    return `${context.dataset.label}: $${(v ?? 0).toFixed(2)}${suffix}`;
                                }
                            }
                        }
                    },
                    // Let plugin decide active element; keep nearest without requiring intersection
                    interaction: { mode: 'nearest', intersect: false },
                    onClick: (evt, elements, chart) => {
                        if (!elements || !elements.length) return;
                        const clickedIdx = elements[0].datasetIndex;
                        const total = chart.data.datasets.length;
                        const visibleCount = chart.data.datasets.filter((_, i) => !chart.getDatasetMeta(i).hidden).length;
                        const clickedHidden = chart.getDatasetMeta(clickedIdx).hidden;
                        const container = document.getElementById('trends-legend');

                        if (visibleCount === 1 && !clickedHidden) {
                            // Only this one visible — restore all
                            chart.data.datasets.forEach((d, i) => {
                                d.hidden = false;
                                chart.getDatasetMeta(i).hidden = false;
                                hiddenTrendLabels.delete(d.label);
                            });
                            if (container) container.querySelectorAll('.trends-legend-item').forEach(el => el.classList.remove('hidden-dataset'));
                        } else if (visibleCount === total) {
                            // All visible — solo this one
                            chart.data.datasets.forEach((d, i) => {
                                const hide = i !== clickedIdx;
                                d.hidden = hide;
                                chart.getDatasetMeta(i).hidden = hide;
                                if (hide) { hiddenTrendLabels.add(d.label); } else { hiddenTrendLabels.delete(d.label); }
                            });
                            if (container) container.querySelectorAll('.trends-legend-item').forEach(el => {
                                el.classList.toggle('hidden-dataset', parseInt(el.dataset.index) !== clickedIdx);
                            });
                        } else {
                            // Some visible — toggle the clicked one
                            const meta = chart.getDatasetMeta(clickedIdx);
                            if (!meta.hidden && visibleCount <= 1) { chart.update(); return; }
                            meta.hidden = !meta.hidden;
                            chart.data.datasets[clickedIdx].hidden = meta.hidden;
                            if (meta.hidden) { hiddenTrendLabels.add(chart.data.datasets[clickedIdx].label); } else { hiddenTrendLabels.delete(chart.data.datasets[clickedIdx].label); }
                            if (container) container.querySelectorAll('.trends-legend-item').forEach(el => {
                                const i = parseInt(el.dataset.index);
                                el.classList.toggle('hidden-dataset', chart.getDatasetMeta(i).hidden);
                            });
                        }
                        rescaleY(chart);
                        chart.update();
                    },
                    scales: {
                        x: {
                            offset: false,
                            grid: {
                                color: '#374151',
                                drawBorder: false
                            },
                            ticks: {
                                font: fontSizeForDevice(),
                                maxTicksLimit: isMobile() ? 4 : 10,
                                color: '#9ca3af',
                                align: 'inner'
                            }
                        },
                        y: {
                            type: (mode === 'log') ? 'logarithmic' : 'linear',
                            min: (mode === 'log') ? undefined : yMin,
                            max: (mode === 'log') ? undefined : yMax,
                            grid: {
                                color: '#374151',
                                drawBorder: false
                            },
                            ticks: {
                                font: fontSizeForDevice(),
                                maxTicksLimit: isMobile() ? 4 : 10,
                                color: '#9ca3af',
                                mirror: true,
                                padding: -4,
                                z: 1,
                                callback: value => {
                                    if (mode === 'pct') return `${Number(value).toFixed(0)}%`;
                                    return `$${Number(value).toFixed(0)}`;
                                }
                            }
                        }
                    }
                }
            });

            renderTrendsLegend(trendsChart);
            document.getElementById('trends-chart-loader')?.classList.add('hidden');
        })
        .catch(err => {
            const emptyDiv = document.getElementById('trends-empty');
            emptyDiv.textContent = 'Unable to load trends.';
            emptyDiv.style.display = 'block';
            document.getElementById('trends-legend-wrapper').style.display = 'none';
            document.getElementById('trends-chart-loader')?.classList.add('hidden');
        });
}

function renderTrendsLegend(chart) {
    const wrapper = document.getElementById('trends-legend-wrapper');
    const container = document.getElementById('trends-legend');
    if (!chart || !container) return;

    wrapper.style.display = 'block';
    container.innerHTML = '';

    chart.data.datasets.forEach((ds, idx) => {
        const item = document.createElement('div');
        item.className = 'trends-legend-item';
        item.dataset.index = idx;

        const chip = document.createElement('span');
        chip.className = 'trends-legend-chip';
        chip.style.background = ds.borderColor;

        const label = document.createElement('span');
        label.className = 'trends-legend-label';
        label.textContent = ds.label;
        label.title = ds.label;

        item.appendChild(chip);
        item.appendChild(label);

        // Reflect current hidden state
        const isHidden = chart.getDatasetMeta(idx).hidden;
        if (isHidden) item.classList.add('hidden-dataset');

        item.addEventListener('click', () => {
            const total = chart.data.datasets.length;
            const visibleCount = chart.data.datasets.filter((_, i) => !chart.getDatasetMeta(i).hidden).length;
            const clickedHidden = chart.getDatasetMeta(idx).hidden;

            if (visibleCount === 1 && !clickedHidden) {
                // Only this one visible — restore all
                chart.data.datasets.forEach((d, i) => {
                    d.hidden = false;
                    chart.getDatasetMeta(i).hidden = false;
                    hiddenTrendLabels.delete(d.label);
                });
                container.querySelectorAll('.trends-legend-item').forEach(el => el.classList.remove('hidden-dataset'));
            } else if (visibleCount === total) {
                // All visible — solo this one
                chart.data.datasets.forEach((d, i) => {
                    const hide = i !== idx;
                    d.hidden = hide;
                    chart.getDatasetMeta(i).hidden = hide;
                    if (hide) { hiddenTrendLabels.add(d.label); } else { hiddenTrendLabels.delete(d.label); }
                });
                container.querySelectorAll('.trends-legend-item').forEach(el => {
                    el.classList.toggle('hidden-dataset', parseInt(el.dataset.index) !== idx);
                });
            } else {
                // Some visible — toggle the clicked one
                const meta = chart.getDatasetMeta(idx);
                // Don't hide the last visible one
                if (!meta.hidden && visibleCount <= 1) { chart.update(); return; }
                meta.hidden = !meta.hidden;
                ds.hidden = meta.hidden;
                item.classList.toggle('hidden-dataset', meta.hidden);
                if (meta.hidden) { hiddenTrendLabels.add(ds.label); } else { hiddenTrendLabels.delete(ds.label); }
            }
            rescaleY(chart);
            chart.update();
        });

        container.appendChild(item);
    });

    // All / None buttons
    document.getElementById('legend-all-btn').onclick = () => {
        chart.data.datasets.forEach((ds, i) => {
            ds.hidden = false;
            chart.getDatasetMeta(i).hidden = false;
            hiddenTrendLabels.delete(ds.label);
        });
        container.querySelectorAll('.trends-legend-item').forEach(el => el.classList.remove('hidden-dataset'));
        rescaleY(chart);
        chart.update();
    };
    document.getElementById('legend-none-btn').onclick = () => {
        chart.data.datasets.forEach((ds, i) => {
            ds.hidden = true;
            chart.getDatasetMeta(i).hidden = true;
            hiddenTrendLabels.add(ds.label);
        });
        container.querySelectorAll('.trends-legend-item').forEach(el => el.classList.add('hidden-dataset'));
        rescaleY(chart);
        chart.update();
    };
}

function openAddProductModal() {
    document.getElementById('addProductModal').classList.remove('hidden');
}
function closeAddProductModal() {
    document.getElementById('addProductModal').classList.add('hidden');
}
function dashFetchProductName() {
    const urlInput = document.getElementById('dash-add-url');
    const nameInput = document.getElementById('dash-add-name');
    const btn = document.getElementById('dash-fetch-name-btn');
    const url = (urlInput.value || '').trim();
    if (!url) { showError('Enter a URL first'); return; }
    btn.disabled = true;
    btn.textContent = '...';
    fetch('/api/product/fetch-info', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({url})
    })
    .then(r => r.json())
    .then(data => {
        if (data.name) { nameInput.value = data.name; }
        else if (data.error) { showError('Could not fetch name: ' + data.error); }
        else { showError('No product name found on page'); }
    })
    .catch(err => showError('Fetch failed: ' + err.message))
    .finally(() => { btn.disabled = false; btn.textContent = '\u2193'; });
}
function dashAddProduct() {
    const url = document.getElementById('dash-add-url').value.trim();
    const name = document.getElementById('dash-add-name').value.trim();
    const tagsRaw = document.getElementById('dash-add-tags').value || '';
    const enabled = document.getElementById('dash-add-enabled').checked;
    if (!url || !name) { showError('URL and Name are required'); return; }
    const tags = tagsRaw.split(',').map(t => t.trim()).filter(Boolean);
    const addBtn = document.querySelector('#dashAddProductForm button[onclick="dashAddProduct()"]');
    const origText = addBtn ? addBtn.innerHTML : '';
    if (addBtn) { addBtn.innerHTML = 'Adding &amp; checking price...'; addBtn.disabled = true; }
    fetch('/api/product/add', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ name, url, selector: '', enabled, tags, alert_rules: ['below_avg'], notification_channels: ['discord'] })
    })
    .then(response => {
        if (!response.ok) return response.json().then(err => { throw new Error(err.error || 'Request failed'); });
        return response.json();
    })
    .then(result => {
        if (result.error) { showError(result.error); }
        else {
            closeAddProductModal();
            document.getElementById('dash-add-url').value = '';
            document.getElementById('dash-add-name').value = '';
            document.getElementById('dash-add-tags').value = '';
            document.getElementById('dash-add-enabled').checked = true;
            const msg = result.price_check
                ? `Product added — $${result.price_check.price.toFixed(2)} ${result.price_check.currency}`
                : 'Product added (price check pending)';
            showSuccess(msg);
            doFullRefresh();
        }
    })
    .catch(error => showError(error.message))
    .finally(() => { if (addBtn) { addBtn.innerHTML = origText; addBtn.disabled = false; } });
}
// Auto-fetch name on URL blur in dashboard add modal
document.addEventListener('DOMContentLoaded', () => {
    const urlInput = document.getElementById('dash-add-url');
    if (urlInput) {
        urlInput.addEventListener('blur', () => {
            const nameInput = document.getElementById('dash-add-name');
            if (urlInput.value.trim() && !nameInput.value.trim()) {
                dashFetchProductName();
            }
        });
    }
});

async function markPurchased(url, name, currentPrice, currency) {
    const priceStr = currentPrice != null ? `$${Number(currentPrice).toFixed(2)} ${currency}` : 'unknown';
    const overlay = document.createElement('div');
    overlay.className = 'sm-confirm-overlay';
    overlay.innerHTML = `
        <div class="sm-confirm-box" style="max-width:400px">
            <div class="sm-confirm-title">Mark as Purchased</div>
            <div class="sm-confirm-msg" style="text-align:left">
                <p style="margin-bottom:0.75rem"><strong>${escapeHtml(name)}</strong></p>
                <label style="display:block;margin-bottom:0.25rem;color:#9ca3af;font-size:0.875rem">Purchase price (${escapeHtml(currency)})</label>
                <input type="text" inputmode="decimal" id="purchase-price-input"
                    value="${currentPrice != null ? Number(currentPrice).toFixed(2) : ''}"
                    style="width:100%;padding:0.5rem;background:#374151;border:1px solid #4b5563;border-radius:0.375rem;color:#fff;font-size:1rem;margin-bottom:0.5rem"
                    placeholder="Enter price paid">
                <p style="color:#6b7280;font-size:0.75rem">Pre-filled with current price: ${priceStr}</p>
                <label style="display:flex;align-items:center;gap:0.5rem;margin-top:0.75rem;color:#d1d5db;font-size:0.875rem;cursor:pointer">
                    <input type="checkbox" id="purchase-remove-checkbox"
                        style="width:1rem;height:1rem;accent-color:#059669;cursor:pointer">
                    Remove from monitoring list
                </label>
            </div>
            <div class="sm-confirm-actions">
                <button class="sm-confirm-cancel" data-action="cancel">Cancel</button>
                <button class="sm-confirm-ok" data-action="ok" style="background:#059669;border-color:#059669">Record Purchase</button>
            </div>
        </div>`;

    const result = await new Promise(resolve => {
        function close(val) {
            overlay.style.opacity = '0';
            setTimeout(() => { overlay.remove(); resolve(val); }, 150);
        }
        overlay.querySelector('[data-action="cancel"]').onclick = () => close(null);
        overlay.querySelector('[data-action="ok"]').onclick = () => {
            const input = document.getElementById('purchase-price-input');
            const val = parseFloat(input.value);
            if (isNaN(val) || val < 0) { input.style.borderColor = '#dc2626'; return; }
            const removeAfter = document.getElementById('purchase-remove-checkbox').checked;
            close({ price: val, remove: removeAfter });
        };
        overlay.addEventListener('click', e => { if (e.target === overlay) close(null); });
        document.addEventListener('keydown', function esc(e) {
            if (e.key === 'Escape') { document.removeEventListener('keydown', esc); close(null); }
        });
        document.body.appendChild(overlay);
        setTimeout(() => document.getElementById('purchase-price-input').select(), 50);
    });

    if (result === null) return;

    try {
        const payload = { url, purchase_price: result.price };
        console.log('Purchase payload:', payload);
        const resp = await fetch('/api/product/purchase', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(payload)
        });
        console.log('Purchase response status:', resp.status);
        const text = await resp.text();
        console.log('Purchase response body:', text);
        let data;
        try { data = JSON.parse(text); } catch (e) {
            showError('Server error: ' + text.substring(0, 200));
            return;
        }
        if (data.error) {
            showError(data.error);
        } else {
            const savingsMsg = data.savings_base != null && data.savings_base > 0
                ? ` — saved $${data.savings_base.toFixed(2)} ${data.base_currency}`
                : '';
            showSuccess(`Purchased "${name}"${savingsMsg}`);
            loadSavingsTally();

            if (result.remove) {
                const delResp = await fetch('/api/product/delete', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({url: url})
                });
                if (!delResp.ok) {
                    const delText = await delResp.text();
                    showError('Failed to remove item: ' + delText.substring(0, 200));
                } else {
                    await loadGroups();
                    loadProducts();
                    loadTrends();
                }
            }
        }
    } catch (err) {
        console.error('Purchase error:', err);
        showError('Failed to record purchase: ' + err.message);
    }
}

function loadSavingsTally() {
    fetch('/api/purchases')
        .then(r => r.json())
        .then(data => {
            if (data.purchase_count > 0) {
                const el = document.getElementById('hw-savings');
                const sep = document.getElementById('hw-savings-sep');
                const wrap = document.getElementById('hw-savings-wrap');
                if (el) el.textContent = `$${data.total_savings.toFixed(2)} ${data.base_currency} (${data.purchase_count})`;
                if (sep) sep.style.display = '';
                if (wrap) wrap.style.display = '';
            }
        })
        .catch(() => {});
}

async function deleteProduct(url, name) {
    const ok = await smConfirm(`Delete "${name}"?\n\nThis will permanently remove the product and its history.`, { title: 'Delete Product', okText: 'Delete' });
    if (!ok) return;

    fetchWithTimeout('/api/product/delete', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({url: url})
    })
    .then(response => {
        if (!response.ok) {
            return response.json().then(err => { throw new Error(err.error || 'Request failed'); });
        }
        return response.json();
    })
    .then(result => {
        if (result.error) {
            showError(result.error);
        } else {
            showSuccess(`Deleted "${name}"`);
            loadGroups().then(() => { loadProducts(); loadTrends(); });
        }
    })
    .catch(error => {
        showError(error.message);
    });
}

async function deleteGroup(groupKey, groupName) {
    const group = findGroupByKey(groupKey);
    if (!group || !group.items || group.items.length === 0) return;
    const count = group.items.length;
    const ok = await smConfirm(`Delete all ${count} products in "${groupName}"?\n\nThis will permanently remove every product in this group and their history.`, { title: 'Delete Group', okText: 'Delete All' });
    if (!ok) return;
    try {
        await Promise.all(group.items.map(it =>
            fetchWithTimeout('/api/product/delete', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({url: it.url})
            })
        ));
        showSuccess(`Deleted ${count} products from "${groupName}"`);
        loadGroups().then(() => { loadProducts(); loadTrends(); });
    } catch (err) {
        showError('Failed to delete group: ' + err.message);
    }
}

function checkPrice(url, btn) {
    const originalHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '⏳ Checking...';

    fetchWithTimeout('/api/product/check', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({url: url})
    })
    .then(response => {
        if (!response.ok) {
            return response.json().then(err => { throw new Error(err.error || 'Request failed'); });
        }
        return response.json();
    })
    .then(result => {
        if (result.error) {
            showError(result.error);
        } else {
            const cur = result.currency || 'CAD';
            const base = `$${Number(result.price).toFixed(2)} ${cur}`;
            const baseCur = result.base_currency || CURRENT_BASE_CURRENCY || 'CAD';
            const suffix = (baseCur !== cur && result.price_in_base != null)
                ? ` (~$${Number(result.price_in_base).toFixed(2)} ${baseCur})`
                : '';
            showSuccess(`Price updated: ${base}${suffix}`);
            // Patch the single product in-place instead of full reload
            const idx = allProducts.findIndex(p => p.url === url);
            if (idx !== -1) {
                allProducts[idx].current_price = result.price;
                allProducts[idx].currency = result.currency || allProducts[idx].currency;
                if (result.price_in_base != null) allProducts[idx].price_in_base = result.price_in_base;
                allProducts[idx].last_checked = result.last_checked || new Date().toISOString();
                // Clear stale failure alert for this product since the check just succeeded
                delete productAlerts[url];
                renderProducts();
                renderSparklines();
                updateLastUpdate(allProducts);
                // Re-fetch alerts in background so badge counts stay current
                updateAlertsBadge();
            } else {
                loadProducts();
            }
        }
        btn.disabled = false;
        btn.innerHTML = originalHtml;
    })
    .catch(error => {
        showError(error.message);
        btn.disabled = false;
        btn.innerHTML = originalHtml;
    });
}

function linkFromDashboard(urlA, urlB) {
    fetchWithTimeout('/api/compare/link', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({urlA, urlB})
    })
    .then(r => {
        if (!r.ok) return r.json().then(e => { throw new Error(e.error || 'Link failed'); });
        return r.json();
    })
    .then(() => {
        showSuccess('Products linked');
        // Reload groups and suggestions, then re-render
        loadGroups().then(() => { renderProducts(); renderSparklines(); });
    })
    .catch(e => showError(e.message));
}

function checkGroupPrices(btn, groupKey) {
    const group = GROUPS.find(g => g.group_key === groupKey);
    if (!group || !group.items) return;
    const urls = group.items.map(it => it.url);
    const originalHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '⏳ Checking...';
    let completed = 0;
    let errors = 0;

    Promise.allSettled(urls.map(url =>
        fetchWithTimeout('/api/product/check', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({url: url})
        }).then(r => r.ok ? r.json() : r.json().then(e => { throw new Error(e.error || 'Failed'); }))
          .then(result => { if (result.error) throw new Error(result.error); completed++; })
          .catch(() => { errors++; })
    )).then(() => {
        if (errors > 0) {
            showError(`Group check: ${errors} of ${urls.length} failed`);
        } else {
            showSuccess(`All ${completed} prices updated`);
        }
        btn.disabled = false;
        btn.innerHTML = originalHtml;
        loadProducts();
    });
}

// showError, showSuccess, pushToast, dismissToast, escapeHtml - provided by base.html

function updateLastUpdate(products) {
    try {
        const el = document.getElementById('last-update');
        if (!el) return;
        const timestamps = (products || []).map(p => p.last_checked).filter(Boolean).map(parseUtcIso).filter(Boolean);
        if (!timestamps.length) {
            el.textContent = 'Last update: no data';
            return;
        }
        const latest = timestamps.reduce((a, b) => (b > a ? b : a));
        const formatted = latest.toLocaleString(undefined, {hour12: false});
        const ago = timeAgo(latest.toISOString());
        el.textContent = `Last update: ${ago}`;
        el.title = formatted;
    } catch (e) {
        // Fail silently
    }
}

function populateTagsFilter(products) {
    const sel = document.getElementById('tags-filter');
    if (!sel) return;
    const current = sel.value;
    const allTags = new Set();
    (products || []).forEach(p => {
        (p.tags || []).forEach(t => { if (t) allTags.add(t); });
    });
    const sorted = Array.from(allTags).sort();
    sel.innerHTML = '<option value="">All Tags</option>' + sorted.map(t =>
        `<option value="${escapeHtml(t)}"${t === current ? ' selected' : ''}>${escapeHtml(t)}</option>`
    ).join('');
}

function loadHealthWidget() {
    fetchWithTimeout('/api/health/detailed')
        .then(r => r.ok ? r.json() : null)
        .then(data => {
            if (!data) return;
            const w = document.getElementById('health-widget');
            if (!w) return;
            w.style.display = '';
            const dot = document.getElementById('hw-dot');
            const statusText = document.getElementById('hw-status-text');
            if (data.status === 'ok') {
                dot.className = 'inline-block w-2 h-2 rounded-full bg-green-400';
                statusText.textContent = 'Healthy';
            } else {
                dot.className = 'inline-block w-2 h-2 rounded-full bg-red-400';
                statusText.textContent = 'Degraded';
            }
            const pe = document.getElementById('hw-products');
            if (pe) pe.textContent = `${data.enabled_count || 0} enabled / ${data.product_count || 0} total`;
            const lc = document.getElementById('hw-last-check');
            if (lc) {
                const lcd = data.last_check ? parseUtcIso(data.last_check) : null;
                if (lcd) {
                    const ago = Math.round((Date.now() - lcd.getTime()) / 60000);
                    lc.textContent = ago < 1 ? 'just now' : `${ago} min ago`;
                } else {
                    lc.textContent = 'never';
                }
            }
            const al = document.getElementById('hw-alerts');
            if (al) {
                const cnt = Object.keys(productAlerts).length;
                al.textContent = cnt > 0 ? `${cnt} active` : 'none';
            }
            const rt = document.getElementById('hw-rates');
            const rb = document.getElementById('hw-rates-refresh');
            if (rt) {
                const age = data.exchange_rate_cache_age_seconds;
                const inUse = (data.exchange_rates_in_use || []).length > 0;
                // Server-side flag; fall back to 26h (cache TTL 24h + slack) for older backends
                const stale = data.exchange_rates_stale != null
                    ? data.exchange_rates_stale
                    : (age != null && age > 26 * 3600);
                if (!inUse && age == null) {
                    rt.textContent = 'N/A';
                    rt.className = 'text-white font-medium';
                    if (rb) rb.classList.add('hidden');
                } else if (stale) {
                    let label = 'never fetched';
                    if (age != null) {
                        const hours = Math.round(age / 3600);
                        label = hours < 48 ? `${hours}h old` : `${Math.round(hours / 24)}d old`;
                    }
                    rt.textContent = `Stale (${label})`;
                    rt.className = 'text-yellow-400 font-medium';
                    if (rb) rb.classList.remove('hidden');
                } else {
                    rt.textContent = 'Fresh';
                    rt.className = 'text-white font-medium';
                    if (rb) rb.classList.add('hidden');
                }
            }
        })
        .catch(() => {});
}

function refreshRates() {
    const rt = document.getElementById('hw-rates');
    const rb = document.getElementById('hw-rates-refresh');
    if (rt) rt.textContent = 'Refreshing...';
    if (rb) rb.disabled = true;
    fetch('/api/rates/refresh', { method: 'POST' })
        .then(r => r.json())
        .then(data => {
            if (data.success) {
                if (rt) { rt.textContent = 'Fresh'; rt.className = 'text-white font-medium'; }
                if (rb) rb.classList.add('hidden');
            } else {
                if (rt) rt.textContent = 'Refresh failed';
                showError(data.error || 'Failed to refresh rates');
            }
        })
        .catch(err => { if (rt) rt.textContent = 'Refresh failed'; showError('Rate refresh failed: ' + err.message); })
        .finally(() => { if (rb) rb.disabled = false; });
}

// Competitive groups rendering
function formatBasePrice(v) {
    if (v == null || isNaN(Number(v))) return null;
    return `$${Number(v).toFixed(2)} ${CURRENT_BASE_CURRENCY || 'CAD'}`;
}

function computeGroupMetrics(group) {
    const items = Array.isArray(group.items) ? group.items : [];
    const priced = items
        .map(it => ({...it, _pb: (it.price_in_base != null ? Number(it.price_in_base) : NaN)}))
        .filter(it => !isNaN(it._pb));
    const count = items.length;
    if (priced.length === 0) {
        return { count, lowest: null, highest: null, spread: null, pricedCount: 0 };
    }
    priced.sort((a,b) => a._pb - b._pb);
    const lowest = priced[0];
    const highest = priced[priced.length - 1];
    const spread = Math.max(0, Number(highest._pb) - Number(lowest._pb));
    return { count, lowest, highest, spread, pricedCount: priced.length };
}

function buildGroupLookups(groups) {
    if (!Array.isArray(groups) || groups.length === 0) {
        GROUPS = [];
        URL_TO_GROUP = {};
        GROUP_PRIMARY_URL = {};
        return;
    }
    GROUPS = groups;
    URL_TO_GROUP = {};
    GROUP_PRIMARY_URL = {};
    groups.forEach(g => {
        const m = computeGroupMetrics(g);
        const primaryUrl = (m.lowest && m.lowest.url) || (g.items && g.items[0] && g.items[0].url) || null;
        if (primaryUrl) GROUP_PRIMARY_URL[g.group_key] = primaryUrl;
        (g.items || []).forEach(it => {
            URL_TO_GROUP[it.url] = g.group_key;
        });
    });
}

function loadGroups() {
    return Promise.all([
        fetchWithTimeout('/api/compare/groups').then(r => r.ok ? r.json() : {items:[]}).catch(() => ({items:[]})),
        fetchWithTimeout('/api/compare/suggest').then(r => r.ok ? r.json() : {items:[]}).catch(() => ({items:[]})),
    ]).then(([groupData, suggestData]) => {
        const groups = Array.isArray(groupData) ? groupData : (groupData.items || []);
        buildGroupLookups(groups);
        // Build suggested-pairs lookup
        SUGGESTED_PAIRS = {};
        const sugg = Array.isArray(suggestData) ? suggestData : (suggestData.items || []);
        sugg.forEach(s => {
            // Only add suggestion for the ungrouped side (urlA is always ungrouped)
            if (!SUGGESTED_PAIRS[s.urlA]) SUGGESTED_PAIRS[s.urlA] = [];
            SUGGESTED_PAIRS[s.urlA].push({url: s.urlB, name: s.nameB, group_key: s.group_key || null});
            // Reverse mapping only for ungrouped↔ungrouped pairs
            if (!s.group_key) {
                if (!SUGGESTED_PAIRS[s.urlB]) SUGGESTED_PAIRS[s.urlB] = [];
                SUGGESTED_PAIRS[s.urlB].push({url: s.urlA, name: s.nameA, group_key: null});
            }
        });
    }).catch(err => {
        console.error('Failed to load groups:', err);
        buildGroupLookups([]);
        SUGGESTED_PAIRS = {};
    });
}

function findGroupByKey(key) {
    return GROUPS.find(g => g.group_key === key);
}

function renderGroupParentRow(group) {
    const m = computeGroupMetrics(group);
    const groupName = (group.items && group.items[0] && group.items[0].name) ? group.items[0].name : group.group_key;
    const groupId = `grp-${group.group_key.replace(/[^a-zA-Z0-9_-]/g,'')}`;
    const toggleBtn = `<button id="${groupId}-toggle" class="inline-flex items-center mr-2 px-2 py-1 text-sm font-medium rounded-md text-primary-400 bg-gray-900 border border-primary-600 hover:bg-gray-700" onclick="toggleGroupRows('${groupId}')" aria-label="Toggle group"><span class="chev">▶</span></button>`;
    const vendorBadge = `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-800">${(group.items||[]).length} vendors</span>`;
    const savingsBadge = m.spread > 0 ? ` <span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-green-900 text-green-200">Save $${m.spread.toFixed(2)}</span>` : '';
    const statusBadge = vendorBadge + savingsBadge;
    const lowestStr = m.lowest ? formatBasePrice(m.lowest._pb) : '<span class="text-gray-500">N/A</span>';
    const primaryUrl = (m.lowest && m.lowest.url) || (group.items && group.items[0] && group.items[0].url) || null;
    const nameLink = primaryUrl 
        ? `<a href="/product/detail?group_key=${encodeURIComponent(group.group_key)}&url=${encodeURIComponent(primaryUrl)}" class="text-primary-300 font-medium hover:text-primary-200">${escapeHtml(String(groupName))}</a>`
        : `<span class="text-primary-300 font-medium">${escapeHtml(String(groupName))}</span>`;
    const keyArg = jsArg(group.group_key);
    const googleQuery = encodeURIComponent(groupName);
    const bestItem = m.lowest || (group.items && group.items[0]) || {};
    const buyNameArg = jsArg(bestItem.name || groupName);
    const buyPrice = bestItem.current_price || bestItem._pb || 'null';
    const buyCurrency = bestItem.currency || 'CAD';
    const buyUrl = bestItem.url || '';
    const groupNameArg = jsArg(groupName);
    return `
        <tr data-product-name="${escapeAttr(String(groupName).toLowerCase())}"
            data-status="enabled" data-alert="normal" data-price="${m.lowest ? m.lowest._pb : 0}" data-merchant="group" class="hover:bg-gray-700">
            <td class="px-6 py-4 whitespace-normal break-words align-top min-w-[160px]">${toggleBtn}${nameLink}</td>
            <td class="px-6 py-4 whitespace-normal break-all align-top"><span class="text-gray-400">Competitive Group</span></td>
            <td class="px-6 py-4 whitespace-nowrap text-sm text-white align-top">${lowestStr}</td>
            <td class="px-6 py-4 whitespace-nowrap align-top">${primaryUrl ? `<canvas class="sparkline" data-url="${encodeURIComponent(primaryUrl)}" width="80" height="30"></canvas>` : ''}</td>
            <td class="px-6 py-4 whitespace-normal align-top text-sm"><div class="flex gap-2 flex-wrap">${statusBadge}</div></td>
            <td class="px-6 py-4 whitespace-nowrap text-right text-sm font-medium align-top">
                <div class="inline-flex rounded-md shadow-sm" role="group">
                    <button class="inline-flex items-center px-3 py-2 border border-primary-600 text-sm font-medium rounded-l-md text-primary-400 bg-gray-900 hover:bg-gray-700 focus:z-10 focus:outline-none focus:ring-1 focus:ring-primary-500" onclick="checkGroupPrices(this, ${keyArg})">🔄 Check All</button>
                    <a href="https://www.google.com/search?tbm=shop&q=${googleQuery}" target="_blank" rel="noopener" class="inline-flex items-center px-3 py-2 border border-gray-600 border-l-0 text-sm font-medium text-gray-300 bg-gray-900 hover:bg-gray-700 focus:z-10 focus:outline-none focus:ring-1 focus:ring-gray-500">🔍 Find</a>
                    <button class="inline-flex items-center px-3 py-2 border border-green-600 border-l-0 text-sm font-medium text-green-400 bg-gray-900 hover:bg-gray-700 focus:z-10 focus:outline-none focus:ring-1 focus:ring-green-500" onclick="markPurchased(${jsArg(buyUrl)}, ${buyNameArg}, ${buyPrice}, ${jsArg(buyCurrency)})">💰 Buy</button>
                    <button class="inline-flex items-center px-3 py-2 border border-red-600 border-l-0 text-sm font-medium rounded-r-md text-red-400 bg-gray-900 hover:bg-gray-700 focus:z-10 focus:outline-none focus:ring-1 focus:ring-red-500" onclick="deleteGroup(${keyArg}, ${groupNameArg})">🗑️ Delete</button>
                </div>
            </td>
        </tr>
        <tr id="${groupId}" class="group-child-row">
            <td colspan="6" class="p-0">
                <div class="group-child-wrapper" style="max-height:0; overflow:hidden; transition:max-height 0.3s ease-in-out;">
                    <div class="px-6 py-2">
                        <div class="rounded-md border border-gray-700 bg-gray-900">
                    <table class="min-w-full">
                        <thead class="bg-gray-900">
                            <tr>
                                <th class="px-4 py-2 text-left text-xs font-medium text-gray-400">Merchant</th>
                                <th class="px-4 py-2 text-left text-xs font-medium text-gray-400">Price</th>
                                <th class="px-4 py-2 text-right text-xs font-medium text-gray-400">Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${(group.items||[]).map(renderGroupChildRow).join('')}
                        </tbody>
                    </table>
                </div>
                    </div>
                </div>
            </td>
        </tr>
    `;
}

function renderGroupChildRow(it, idx, arr) {
    const merchant = getMerchant(it);
    const priceHtml = formatPriceCell(it);
    // Price diff vs lowest (first item is lowest after sort)
    let diffHtml = '';
    if (idx === 0 && arr.length > 1) {
        diffHtml = '<span class="ml-2 text-xs text-green-400">Best</span>';
    } else if (arr.length > 1 && arr[0].price_in_base != null && it.price_in_base != null) {
        const diff = Number(it.price_in_base) - Number(arr[0].price_in_base);
        if (diff > 0) diffHtml = `<span class="ml-2 text-xs text-red-400">+$${diff.toFixed(2)}</span>`;
    }
    return `
        <tr class="hover:bg-gray-800">
            <td class="px-4 py-2"><a href="${escapeAttr(it.url)}" target="_blank" class="text-primary-400 underline">${merchant}</a></td>
            <td class="px-4 py-2 text-white">${priceHtml}${diffHtml}</td>
            <td class="px-4 py-2 text-right">
                <div class="inline-flex rounded-md shadow-sm" role="group">
                    <button class="inline-flex items-center px-3 py-1 border border-primary-600 text-sm font-medium rounded-l-md text-primary-400 bg-gray-900 hover:bg-gray-700" onclick="checkPrice(${jsArg(it.url)}, this)">🔄 Check</button>
                    <button class="inline-flex items-center px-3 py-1 border border-green-600 border-l-0 text-sm font-medium text-green-400 bg-gray-900 hover:bg-gray-700" onclick="markPurchased(${jsArg(it.url)}, ${jsArg(it.name || 'Product')}, ${it.current_price || 'null'}, ${jsArg(it.currency || 'CAD')})">💰 Buy</button>
                    <button class="inline-flex items-center px-3 py-1 border border-red-600 border-l-0 text-sm font-medium rounded-r-md text-red-400 bg-gray-900 hover:bg-gray-700" onclick="deleteProduct(${jsArg(it.url)}, ${jsArg(it.name || 'Product')})">🗑️ Delete</button>
                </div>
            </td>
        </tr>
    `;
}

function toggleGroupRows(id) {
    const row = document.getElementById(id);
    if (!row) return;
    const wrapper = row.querySelector('.group-child-wrapper');
    if (!wrapper) return;
    const isOpen = wrapper.style.maxHeight && wrapper.style.maxHeight !== '0px';
    if (isOpen) {
        wrapper.style.maxHeight = '0';
    } else {
        wrapper.style.maxHeight = wrapper.scrollHeight + 'px';
    }
    const btn = document.getElementById(`${id}-toggle`);
    if (btn) {
        const chev = btn.querySelector('.chev');
        if (chev) chev.textContent = isOpen ? '▶' : '▼';
    }
}

// Event listeners
document.addEventListener('DOMContentLoaded', function() {
    // Restore saved filter/sort state
    restoreFilterState();

    // Initialize view buttons
    setView(currentView);

    document.getElementById('view-table-btn').addEventListener('click', () => setView('table'));
    document.getElementById('view-cards-btn').addEventListener('click', () => setView('cards'));

    // Debounced search
    const debouncedRender = debounce(() => { saveFilterState(); renderProducts(); }, 300);
    document.getElementById('search-input').addEventListener('input', debouncedRender);
    document.getElementById('status-filter').addEventListener('change', () => { saveFilterState(); renderProducts(); });
    const tagsFilter = document.getElementById('tags-filter');
    if (tagsFilter) tagsFilter.addEventListener('change', () => { saveFilterState(); renderProducts(); });
    document.getElementById('trend-days').addEventListener('change', loadTrends);
    const modeSel = document.getElementById('trend-mode');
    if (modeSel) modeSel.addEventListener('change', loadTrends);
    const curSel = document.getElementById('trend-currency');
    if (curSel) curSel.addEventListener('change', loadTrends);
    const trendTagSel = document.getElementById('trend-tag-filter');
    if (trendTagSel) trendTagSel.addEventListener('change', loadTrends);
    // Export CSV button
    const exportBtn = document.getElementById('export-csv-btn');
    if (exportBtn) exportBtn.addEventListener('click', exportCSV);
    const updateAllBtn = document.getElementById('update-all-btn');
    if (updateAllBtn) {
        updateAllBtn.addEventListener('click', () => startCheckAll(updateAllBtn));
        // A sweep started elsewhere (another tab, the other gunicorn worker)
        // should still show progress here.
        resumeCheckAllIfRunning(updateAllBtn);
    }
});

function doFullRefresh() {
    return loadGroups().then(() => {
        // loadTrends fetches history/all; once done, build sparklines from its data
        loadTrends();
        loadProducts();
        loadHealthWidget();
        loadSavingsTally();
    }).catch(err => console.error('Refresh error:', err));
}

// Initial page load
window.addEventListener('DOMContentLoaded', () => {
    try { doFullRefresh(); } catch (e) { console.error('Initial load exception:', e); }

    // Auto-refresh every 5 minutes, pausing when tab is hidden
    refreshInterval = setInterval(() => {
        if (document.hidden) return;
        try { doFullRefresh(); } catch (e) { console.error('Refresh exception:', e); }
    }, 300000);

    // When tab becomes visible again after being hidden, refresh immediately
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            try { doFullRefresh(); } catch (e) { console.error('Visibility refresh error:', e); }
        }
    });
});

// Cleanup on page unload
window.addEventListener('beforeunload', () => {
    if (refreshInterval) clearInterval(refreshInterval);
    destroyAllSparklines();
    if (trendsChart) trendsChart.destroy();
});


// ── check-all background job ──────────────────────────────────────────────
// The sweep runs server-side as a job (a full pass can take minutes, far
// past the gunicorn worker timeout), so the button starts it and then polls.

const CHECK_ALL_POLL_MS = 2000;
const CHECK_ALL_MAX_POLL_FAILURES = 30;  // about a minute
let checkAllPoller = null;

function setUpdateAllProgress(btn, job) {
    const total = job.total || 0;
    const done = job.completed || 0;
    btn.innerHTML = total
        ? `⏳ Updating ${done}/${total}...`
        : '⏳ Updating...';
}

function finishCheckAll(btn, original) {
    if (checkAllPoller) { clearInterval(checkAllPoller); checkAllPoller = null; }
    btn.disabled = false;
    btn.innerHTML = original;
}

function pollCheckAll(btn, jobId, original) {
    if (checkAllPoller) clearInterval(checkAllPoller);
    let failures = 0;  // in a row
    checkAllPoller = setInterval(() => {
        fetch(`/api/products/check-all/status?job=${encodeURIComponent(jobId)}`)
            .then(r => {
                if (!r.ok) throw new Error(`HTTP ${r.status}`);
                return r.json();
            })
            .then(job => {
                if (!job || !job.status) throw new Error('no job status in the response');
                failures = 0;
                if (job.status === 'running') {
                    setUpdateAllProgress(btn, job);
                    return;
                }
                finishCheckAll(btn, original);
                if (job.status === 'done') {
                    showSuccess(`Updated ${job.updated} product(s); ${job.failed} failed.`);
                    doFullRefresh();
                } else if (job.status === 'stalled') {
                    showError('Update stopped responding; some products may not have been checked.');
                    doFullRefresh();
                } else if (job.status === 'error') {
                    showError(job.error || 'Failed to update all');
                    doFullRefresh();
                } else {  // 'idle': the server no longer has this job
                    showInfo('The update is no longer running.');
                    doFullRefresh();
                }
            })
            .catch(err => {
                // A transient poll failure shouldn't abandon a running job.
                console.error('check-all poll failed:', err);
                if (++failures === CHECK_ALL_MAX_POLL_FAILURES) {
                    finishCheckAll(btn, original);
                    showError('Lost contact with the server; the update may still be running.');
                }
            });
    }, CHECK_ALL_POLL_MS);
}

function startCheckAll(btn) {
    const original = btn.dataset.originalLabel || btn.innerHTML;
    btn.dataset.originalLabel = original;
    btn.disabled = true;
    btn.innerHTML = '⏳ Updating...';
    fetch('/api/products/check-all', { method: 'POST' })
        .then(r => r.json().then(data => ({ok: r.ok, data})))
        .then(({ok, data}) => {
            if (!ok || data.error) {
                finishCheckAll(btn, original);
                showError(data.error || 'Failed to update all');
                return;
            }
            if (data.status === 'done') {  // nothing to check
                finishCheckAll(btn, original);
                showSuccess(data.message || 'Nothing to update.');
                return;
            }
            if (data.already_running) showInfo('An update is already running.');
            setUpdateAllProgress(btn, data);
            pollCheckAll(btn, data.job_id, original);
        })
        .catch(err => {
            finishCheckAll(btn, original);
            showError(err.message);
        });
}

function resumeCheckAllIfRunning(btn) {
    fetch('/api/products/check-all/status')
        .then(r => r.json())
        .then(job => {
            if (!job || job.status !== 'running') return;
            const original = btn.dataset.originalLabel || btn.innerHTML;
            btn.dataset.originalLabel = original;
            btn.disabled = true;
            setUpdateAllProgress(btn, job);
            pollCheckAll(btn, job.job_id, original);
        })
        .catch(() => {});
}
