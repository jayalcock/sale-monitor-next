let chart = null;
let refreshInterval;
let CURRENT_BASE_CURRENCY = 'CAD';
let allProducts = [];
let currentProductIndex = -1;
let RESOLVED_URL = null; // canonical URL found in products.csv
let NAV_ITEMS = []; // deduplicated navigation list (groups collapsed to one entry)

// Simple currency formatter for stats values
function getUrlParameter(name) {
    const params = new URLSearchParams(window.location.search);
    return params.get(name);
}

// Normalize URLs for robust matching: lowercase host, drop www, strip trailing slash,
// and remove common tracking params (keep functional params like 'variant').
function normalizeUrl(u) {
    if (!u || typeof u !== 'string') return '';
    try {
        // Decode once if needed (avoid double-decoding exceptions)
        try { u = decodeURIComponent(u); } catch (_) {}
        const url = new URL(u);
        // Lowercase protocol/host, drop www.
        url.protocol = url.protocol.toLowerCase();
        url.hostname = url.hostname.replace(/^www\./i, '').toLowerCase();
        // Strip trailing slash from path (except root)
        if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
            url.pathname = url.pathname.replace(/\/+$/, '');
        }
        // Remove known tracking params only. Sourced from
        // domain/tracking_params.py so this and manage.html cannot drift apart.
        for (const key of Array.from(url.searchParams.keys())) {
            if (SM_IS_TRACKING_PARAM(key)) {
                url.searchParams.delete(key);
            }
        }
        // Sort remaining params for stability
        const entries = Array.from(url.searchParams.entries()).sort((a,b)=> a[0].localeCompare(b[0]) || String(a[1]).localeCompare(String(b[1])));
        url.search = '';
        for (const [k,v] of entries) url.searchParams.append(k,v);
        // Reconstruct normalized string (omit default ports)
        const port = url.port ? `:${url.port}` : '';
        const search = url.search ? `?${url.searchParams.toString()}` : '';
        return `${url.protocol}//${url.hostname}${port}${url.pathname}${search}`;
    } catch (_) {
        // Fallback: lightweight normalization
        return String(u).replace(/^https?:\/\//i,'').replace(/^www\./i,'').replace(/\/+$/,'').toLowerCase();
    }
}

// Resolve the provided URL against /api/products by normalized comparison.
function resolveProductUrl(rawUrl) {
    return fetch(`/api/products`)
        .then(r => r.ok ? r.json() : Promise.reject(new Error('Failed to fetch product list')))
        .then(resp => {
            const products = Array.isArray(resp) ? resp : (resp.items || []);
            // Save for navigation if not already loaded
            allProducts = Array.isArray(allProducts) && allProducts.length ? allProducts : products;
            const rawNorm = normalizeUrl(rawUrl);
            // 1) Exact match
            let found = products.find(p => p.url === rawUrl);
            if (found) return found.url;
            // 2) Normalized match (host/path/tracking-insensitive)
            found = products.find(p => normalizeUrl(p.url) === rawNorm);
            if (found) return found.url;
            // 3) Ignore query string entirely as last resort
            try {
                const ru = new URL(rawUrl);
                const noQuery = `${ru.origin}${ru.pathname}`;
                found = products.find(p => {
                    try { return new URL(p.url).origin + new URL(p.url).pathname === noQuery; } catch { return false; }
                });
                if (found) return found.url;
            } catch {}
            // Not found; return raw (caller will show error)
            return rawUrl;
        });
}

function navItemHref(item) {
    let href = `/product/detail?url=${encodeURIComponent(item.url)}`;
    if (item.group_key) href += `&group_key=${encodeURIComponent(item.group_key)}`;
    return href;
}

function setupNavigation() {
    const navButtons = document.getElementById('nav-buttons');
    const prevBtn = document.getElementById('prev-btn');
    const nextBtn = document.getElementById('next-btn');
    const positionSpan = document.getElementById('product-position');

    if (NAV_ITEMS.length <= 1) {
        navButtons.style.display = 'none';
        return;
    }

    navButtons.style.display = 'inline-block';
    positionSpan.textContent = `${currentProductIndex + 1} / ${NAV_ITEMS.length}`;

    prevBtn.disabled = currentProductIndex <= 0;
    nextBtn.disabled = currentProductIndex >= NAV_ITEMS.length - 1;

    prevBtn.onclick = () => {
        if (currentProductIndex > 0) {
            window.location.href = navItemHref(NAV_ITEMS[currentProductIndex - 1]);
        }
    };

    nextBtn.onclick = () => {
        if (currentProductIndex < NAV_ITEMS.length - 1) {
            window.location.href = navItemHref(NAV_ITEMS[currentProductIndex + 1]);
        }
    };
}

function formatPriceDetailed(product) {
    const price = product.current_price;
    const currency = product.currency || 'CAD';
    const baseCurrency = product.base_currency || 'CAD';
    const priceInBase = product.price_in_base;
    const currencySource = (product.currency_source || '').toLowerCase();

    if (price === null || price === undefined) return 'N/A';

    const base = `$${parseFloat(price).toFixed(2)} ${currency}`;
    if (currency !== baseCurrency && priceInBase != null) {
        const approx = ` (~$${parseFloat(priceInBase).toFixed(2)} ${baseCurrency})`;
        const badge = (currencySource && currencySource !== 'detected')
            ? ` <span class=\"inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-yellow-500 text-gray-900\" title=\"Currency not detected from page; ${currencySource} value used\">⚠︎</span>`
            : '';
        return `${base}${approx}${badge}`;
    }
    const badge = (currencySource && currencySource !== 'detected')
        ? ` <span class=\"inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-yellow-500 text-gray-900\" title=\"Currency not detected from page; ${currencySource} value used\">⚠︎</span>`
        : '';
    return `$${parseFloat(price).toFixed(2)} ${currency}${badge}`;
}

// formatDate - provided by base.html

function loadProductInfo(url) {
    Promise.all([
        fetch('/api/products').then(r => r.ok ? r.json() : Promise.reject('Failed to fetch products')),
        fetch('/api/compare/groups').then(r => r.ok ? r.json() : {items:[]}).catch(() => ({items:[]})),
    ])
        .then(([resp, groupResp]) => {
            const products = Array.isArray(resp) ? resp : (resp.items || []);
            allProducts = products;
            const groups = Array.isArray(groupResp) ? groupResp : (groupResp.items || []);

            // Build URL→group_key lookup
            const urlToGroup = {};
            const groupPrimary = {}; // group_key → primary URL (first item)
            groups.forEach(g => {
                const primary = (g.items && g.items[0]) ? g.items[0].url : null;
                if (primary) groupPrimary[g.group_key] = primary;
                (g.items || []).forEach(it => { urlToGroup[it.url] = g.group_key; });
            });

            // Build deduplicated nav list: ungrouped products as-is,
            // grouped products collapsed to one entry per group
            NAV_ITEMS = [];
            const seenGroups = new Set();
            products.forEach(p => {
                const gk = urlToGroup[p.url];
                if (gk) {
                    if (!seenGroups.has(gk)) {
                        seenGroups.add(gk);
                        const primaryUrl = groupPrimary[gk] || p.url;
                        NAV_ITEMS.push({url: primaryUrl, group_key: gk, name: p.name});
                    }
                } else {
                    NAV_ITEMS.push({url: p.url, group_key: null, name: p.name});
                }
            });

            const product = products.find(p => p.url === url);
            if (!product) throw new Error('Product not found');

            // Find position in deduplicated nav list
            const currentGroupKey = getUrlParameter('group_key') || urlToGroup[url] || null;
            currentProductIndex = NAV_ITEMS.findIndex(n =>
                currentGroupKey ? n.group_key === currentGroupKey : n.url === url
            );
            setupNavigation();

            // Capture base currency
            if (product.base_currency) {
                CURRENT_BASE_CURRENCY = product.base_currency;
                // Update toggle label
                const baseOpt = document.querySelector('#currency-toggle option[value="base"]');
                if (baseOpt) baseOpt.textContent = `Currency: Base (${CURRENT_BASE_CURRENCY})`;
            }

            document.getElementById('product-name').textContent = product.name;
            document.getElementById('breadcrumb-name').textContent = product.name;
            document.title = product.name + ' - Sale Monitor';
            // Try load product image
            // Use proxying file endpoint (resized & cached). Fallback to original URL endpoint if needed.
            const imgEl = document.getElementById('product-image');
            const fallbackEl = document.getElementById('product-image-fallback');
            const proxyUrl = `/api/product/image/file?url=${encodeURIComponent(product.url)}&w=600&h=220`;
            const originalMetaUrl = `/api/product/image?url=${encodeURIComponent(product.url)}`;

            function showFallback() {
                imgEl.style.display = 'none';
                fallbackEl.style.display = 'block';
            }
            fetch(proxyUrl)
                .then(r => {
                    if (r.ok && r.headers.get('Content-Type')?.startsWith('image/')) {
                        return r.blob();
                    }
                    throw new Error('proxy not image');
                })
                .then(blob => {
                    const objUrl = URL.createObjectURL(blob);
                    imgEl.onload = () => {
                        URL.revokeObjectURL(objUrl);
                    };
                    imgEl.onerror = showFallback;
                    imgEl.src = objUrl;
                    imgEl.style.display = 'inline-block';
                    fallbackEl.style.display = 'none';
                })
                .catch(() => {
                    // Fallback: get original image URL (no resize)
                    fetch(originalMetaUrl)
                        .then(r => r.ok ? r.json() : Promise.reject())
                        .then(data => {
                            if (data && data.image_url) {
                                imgEl.onerror = showFallback;
                                imgEl.src = data.image_url;
                                imgEl.style.display = 'inline-block';
                                fallbackEl.style.display = 'none';
                            } else {
                                showFallback();
                            }
                        })
                        .catch(showFallback);
                });

            // Determine selector display
            let selectorInfo = '';
            if (product.selector) {
                const selectorSource = product.selector_source || 'manual';
                const sourceBadge = selectorSource === 'auto' 
                    ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-blue-700 text-blue-100">Auto-detected</span>' 
                    : selectorSource === 'manual'
                    ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-primary-600 text-primary-50">Manual</span>'
                    : '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-500 text-gray-900">Bookmarklet</span>';
                selectorInfo = `<p class="mt-1"><strong>Price Selector:</strong> <code class="text-gray-200">${product.selector}</code> ${sourceBadge}</p>`;
            } else {
                selectorInfo = '<p class="mt-1"><strong>Price Selector:</strong> <span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-blue-700 text-blue-100">Auto-detection</span></p>';
            }

            const statusHtml = `
                <p><strong>Current Price:</strong> ${formatPriceDetailed(product)}</p>
                <p><strong>Target Price:</strong> ${product.target_price != null ? '$' + parseFloat(product.target_price).toFixed(2) + ' ' + (product.configured_currency || 'CAD') : 'N/A'}</p>
                <p><strong>Discount Threshold:</strong> ${product.discount_threshold != null ? product.discount_threshold + '%' : 'N/A'}</p>
                <p><strong>Last Checked:</strong> <span title="${formatDate(product.last_checked)}">${timeAgo(product.last_checked)}</span></p>
                <p><strong>Status:</strong> <span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${product.enabled ? 'bg-green-700 text-green-100' : 'bg-gray-600 text-gray-100'}">${product.enabled ? 'Enabled' : 'Disabled'}</span></p>
                ${selectorInfo}
                <p class="mt-2"><a href="${product.url}" target="_blank" class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium bg-primary-600 hover:bg-primary-700 text-white">View Product Page</a></p>
            `;
            document.getElementById('current-status').innerHTML = statusHtml;
        });
}

function loadStats(url, groupKey) {
    const days = getSelectedDays();
    const daysParam = days ? `days=${days}` : 'days=3650';
    const qs = groupKey
        ? `group_key=${encodeURIComponent(groupKey)}&${daysParam}`
        : `url=${encodeURIComponent(url)}&${daysParam}`;
    // Update stats heading to reflect selected range
    const heading = document.getElementById('stats-heading');
    if (heading) {
        const labels = {'7':'7 Days','30':'30 Days','90':'90 Days','365':'1 Year'};
        heading.textContent = `Statistics (${days ? 'Last ' + (labels[days] || days + ' Days') : 'All Time'})`;
    }
    fetch(`/api/product/stats?${qs}`)
        .then(response => {
            if (!response.ok) throw new Error('Failed to fetch stats');
            return response.json();
        })
        .then(stats => {
            // Handle empty stats object (no history for this product)
            if (!stats || Object.keys(stats).length === 0 || (!stats.total_checks && !stats.checks_count)) {
                document.getElementById('stats-content').innerHTML = '<p class="text-muted">No statistics available</p>';
                return;
            }
            const checks = stats.total_checks || stats.checks_count || 0;
            let latest = stats.latest_check || stats.last_check || stats.latest || null;
            let first = stats.first_check || stats.first || null;
            // For grouped view, if first/latest missing, derive from combined history
            const maybeFixGroupedDates = () => {
                return fetch(`/api/product/history?group_key=${encodeURIComponent(groupKey)}&days=30`)
                    .then(r => r.ok ? r.json() : [])
                    .then(history => {
                        if (Array.isArray(history) && history.length) {
                            // Sort by timestamp
                            const valid = history.filter(h => parseUtcIso(h.timestamp));
                            if (valid.length) {
                                valid.sort((a,b)=> new Date(a.timestamp) - new Date(b.timestamp));
                                first = valid[0].timestamp;
                                latest = valid[valid.length-1].timestamp;
                            }
                        }
                    })
                    .catch(()=>{});
            };
            const renderStats = () => {
                const statsHtml = `
                    <p><strong>Checks:</strong> ${checks}</p>
                    <p><strong>Lowest:</strong> ${formatPrice(stats.min_price)}</p>
                    <p><strong>Highest:</strong> ${formatPrice(stats.max_price)}</p>
                    <p><strong>Average:</strong> ${formatPrice(stats.avg_price)}</p>
                    <p><strong>First Check:</strong> ${formatDate(first)}</p>
                    <p><strong>Latest Check:</strong> ${formatDate(latest)}</p>
                `;
                document.getElementById('stats-content').innerHTML = statsHtml;
            };
            if (groupKey && (!first || !latest)) {
                maybeFixGroupedDates().then(renderStats);
            } else {
                renderStats();
            }
        })
        .catch(error => {
            console.error('Stats error:', error);
            document.getElementById('stats-content').innerHTML = '<p class="text-muted">No statistics available</p>';
        });
}

function getSelectedDays() {
    const v = parseInt(document.getElementById('time-range')?.value || '30', 10);
    return v || null;  // 0 means "all time" → pass null (no days param)
}

function loadHistory(url, groupKey) {
    console.log('loadHistory called with:', {url, groupKey});
    document.getElementById('price-chart-loader')?.classList.remove('hidden');
    const days = getSelectedDays();
    const daysParam = days ? `days=${days}` : 'days=3650';
    const currencyMode = document.getElementById('currency-toggle')?.value || 'base';
    const qs = groupKey
        ? `group_key=${encodeURIComponent(groupKey)}&${daysParam}`
        : `url=${encodeURIComponent(url)}&${daysParam}`;
    fetch(`/api/product/history?${qs}`)
        .then(response => {
            console.log('API response status:', response.status);
            if (!response.ok) throw new Error('Failed to fetch history');
            return response.json();
        })
        .then(history => {
            console.log('History received:', {count: history.length, sampleDates: history.slice(0, 3).map(h => h.timestamp.substring(0, 10))});
            if (history.length === 0) {
                document.getElementById('price-chart').insertAdjacentHTML('beforebegin', 
                    '<p class="text-muted">No price history available yet.</p>');
                document.getElementById('price-chart-loader')?.classList.add('hidden');
                return;
            }

            // Group by UTC day (from timestamp string) and keep the LOWEST price per day
            const dayMap = {};
            const allDates = [];
            history.forEach(h => {
                // Extract YYYY-MM-DD directly from ISO timestamp (first 10 chars)
                const key = h.timestamp.substring(0, 10);

                // Use price_in_base for Base mode, native price for Native mode
                const v = (currencyMode === 'base')
                    ? h.price_in_base
                    : h.price;

                if (v != null) {
                    // Keep the lowest price for each day
                    if (!(key in dayMap) || Number(v) < dayMap[key]) {
                        dayMap[key] = Number(v);
                    }
                    allDates.push(key);
                }
            });

            // Build date range from actual data (not fixed 30 days)
            const daysArr = [];
            const dayKeys = [];
            if (allDates.length > 0) {
                const uniqueDates = [...new Set(allDates)].sort();
                const minDateStr = uniqueDates[0];
                const maxDateStr = uniqueDates[uniqueDates.length - 1];

                // Parse dates as UTC (YYYY-MM-DD format)
                const [minY, minM, minD] = minDateStr.split('-').map(Number);
                const [maxY, maxM, maxD] = maxDateStr.split('-').map(Number);

                // Create UTC dates
                const minDate = new Date(Date.UTC(minY, minM - 1, minD));
                const maxDate = new Date(Date.UTC(maxY, maxM - 1, maxD));

                const current = new Date(minDate);
                while (current.toISOString().substring(0, 10) <= maxDateStr) {
                    const dateStr = current.toISOString().substring(0, 10);
                    dayKeys.push(dateStr);
                    // Store as local date for display
                    daysArr.push(new Date(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate()));
                    current.setUTCDate(current.getUTCDate() + 1);
                }

                // DEBUG: Log what we're building
                console.log('Chart debug:', {
                    historyLength: history.length,
                    uniqueDatesCount: [...new Set(allDates)].length,
                    minDate: minDateStr,
                    maxDate: maxDateStr,
                    daysArrLength: daysArr.length,
                    dayKeysLength: dayKeys.length,
                    dayKeysSample: dayKeys.slice(-5)
                });
            }

            // Map day keys to prices (null if no data for that day)
            const prices = dayKeys.map(k => (k in dayMap ? dayMap[k] : null));

            // Linear interpolate between known points for missing days
            let lastIdx = null;
            for (let i = 0; i < prices.length; i++) {
                if (prices[i] != null) {
                    if (lastIdx != null && i - lastIdx > 1) {
                        const startVal = prices[lastIdx];
                        const endVal = prices[i];
                        const span = i - lastIdx;
                        for (let j = lastIdx + 1; j < i; j++) {
                            const t = (j - lastIdx) / span;
                            prices[j] = startVal + (endVal - startVal) * t;
                        }
                    }
                    lastIdx = i;
                }
            }

            // Carry forward last known value to fill trailing gaps
            if (lastIdx != null) {
                for (let j = lastIdx + 1; j < prices.length; j++) {
                    prices[j] = prices[lastIdx];
                }
            }

            if (prices.every(p => p === null)) {
                document.getElementById('price-chart').insertAdjacentHTML('beforebegin', 
                    '<p class="text-muted">No valid price data available.</p>');
                return;
            }

            const labels = daysArr.map(d => d.toLocaleDateString());

            // Determine currency suffix for labels
            const currencySuffix = (currencyMode === 'base') ? ` ${CURRENT_BASE_CURRENCY}` : '';

            const canvas = document.getElementById('price-chart');
            const ctx = canvas.getContext('2d');

            if (chart) chart.destroy();

            const darkBgPlugin = {
                id: 'darkBackground',
                beforeDraw: (chartInstance) => {
                    const {ctx, chartArea} = chartInstance;
                    if (!chartArea) return;
                    ctx.save();
                    ctx.fillStyle = '#1f2937';
                    ctx.fillRect(chartArea.left, chartArea.top, chartArea.right - chartArea.left, chartArea.bottom - chartArea.top);
                    ctx.restore();
                }
            };

            chart = new Chart(ctx, {
                type: 'line',
                data: {
                    labels: labels,
                    datasets: [{
                        label: `Price${currencySuffix}`,
                        data: prices,
                        borderColor: 'rgb(56, 189, 248)',
                        backgroundColor: 'rgba(56, 189, 248, 0.12)',
                        tension: 0.15,
                        fill: true,
                        pointRadius: 0,              // Hide points by default
                        pointHoverRadius: 6,         // Show point only on hover
                        pointHoverBackgroundColor: 'rgb(56, 189, 248)',
                        pointHoverBorderColor: '#fff',
                        pointHoverBorderWidth: 2
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: {
                        legend: {
                            display: false,
                            labels: { font: fontSizeForDevice(), color: '#d1d5db' }
                        },
                        tooltip: {
                            enabled: true,
                            mode: 'index',
                            intersect: false,
                            bodyFont: fontSizeForDevice(),
                            backgroundColor: 'rgba(31,41,55,0.95)',
                            titleColor: '#e5e7eb',
                            bodyColor: '#e5e7eb',
                            borderColor: '#111827',
                            borderWidth: 1,
                            itemSort: () => 0,
                            filter: (tooltipItem, data) => {
                                // Only show the first item (single dataset, so always one point per index)
                                return tooltipItem.datasetIndex === 0;
                            },
                            callbacks: {
                                title: items => items.length ? items[0].label : '',
                                label: context => {
                                    const v = context.parsed.y;
                                    return `Price: $${v.toFixed(2)}${currencySuffix}`;
                                }
                            }
                        }
                    },
                    interaction: { 
                        mode: 'index',
                        intersect: false
                    },
                    scales: {
                        x: {
                            offset: false,
                            grid: { color: '#374151' },
                            ticks: {
                                font: fontSizeForDevice(),
                                color: '#9ca3af',
                                maxTicksLimit: isMobile() ? 4 : 10,
                                align: 'inner'
                            }
                        },
                        y: {
                            beginAtZero: false,
                            grid: { color: '#374151' },
                            ticks: {
                                font: fontSizeForDevice(),
                                color: '#9ca3af',
                                maxTicksLimit: isMobile() ? 4 : 10,
                                mirror: true,
                                padding: -4,
                                z: 1,
                                callback: function(value) {
                                    return '$' + Number(value).toFixed(0);
                                }
                            }
                        }
                    }
                },
                plugins: [darkBgPlugin]
            });

            document.getElementById('price-chart-loader')?.classList.add('hidden');

        });
}

function loadData() {
    const rawUrl = getUrlParameter('url');
    const groupKey = getUrlParameter('group_key');
    if (!rawUrl) {
        document.getElementById('loading').style.display = 'none';
        document.getElementById('error-message').textContent = 'No product URL specified';
        document.getElementById('error-alert').style.display = 'block';
        return;
    }

    resolveProductUrl(rawUrl)
        .then(resolved => {
            RESOLVED_URL = resolved;
            // If resolved differs from raw, update the address bar to canonicalize
            try {
                if (resolved && resolved !== rawUrl) {
                    const u = new URL(window.location.href);
                    u.searchParams.set('url', resolved);
                    window.history.replaceState({}, '', u.toString());
                }
            } catch {}
            return Promise.all([
                loadProductInfo(resolved),
                loadStats(resolved, groupKey)
            ]).then(() => {
                console.log('loadProductInfo and loadStats complete, now rendering chart');
                // Render chart based on current mode
                const modeSel = document.getElementById('group-mode-toggle');
                const mode = (groupKey && modeSel) ? modeSel.value : null;
                if (groupKey && mode === 'individual') {
                    // Individual series for group members
                    const mk = getUrlParameter('group_key');
                    if (mk) {
                        // Use existing handler logic by calling the renderer
                        fetch('/api/compare/groups')
                            .then(r => r.ok ? r.json() : {items:[]})
                            .then(data => {
                                const groups = Array.isArray(data) ? data : (data.items || []);
                                const g = (groups || []).find(x => x.group_key === mk);
                                if (!g || !Array.isArray(g.items) || !g.items.length) { loadHistory(resolved, mk); return; }
                                const days = 30;
                                const currencyMode = document.getElementById('currency-toggle')?.value || 'base';
                                const items = g.items.slice();
                                const promises = items.map(it => fetch(`/api/product/history?url=${encodeURIComponent(it.url)}&days=${days}`).then(r=> r.ok ? r.json() : []));
                                Promise.all(promises).then(list => {
                                    const allDatesSet = new Set();
                                    const series = list.map((hist) => {
                                        const dayMap = {};
                                        hist.forEach(h => {
                                            // Extract YYYY-MM-DD directly from ISO timestamp (first 10 chars)
                                            const key = h.timestamp.substring(0, 10);
                                            const v = (currencyMode === 'base') ? h.price_in_base : h.price;
                                            if (v != null) {
                                                if (!(key in dayMap) || Number(v) < dayMap[key]) {
                                                    dayMap[key] = Number(v);
                                                }
                                                allDatesSet.add(key);
                                            }
                                        });
                                        return { dayMap };
                                    });
                                    const allDates = Array.from(allDatesSet).sort();
                                    if (chart) { chart.destroy(); chart = null; }
                                    const ctx = document.getElementById('price-chart').getContext('2d');
                                    const darkBgPlugin = { id: 'darkBackground', beforeDraw: (c)=>{ const x=c.ctx; x.save(); x.fillStyle='#1f2937'; x.fillRect(0,0,c.width,c.height); x.restore(); } };
                                    const datasets = series.map((s, idx) => {
                                        const color = `hsl(${(idx*57)%360}, 70%, 50%)`;
                                        const data = allDates.map(d => (d in s.dayMap ? Number(s.dayMap[d]) : null));
                                        const merchant = (function(u){ try{ return new URL(u).hostname.replace(/^www\./,''); }catch(e){ return `Vendor ${idx+1}`; } })(items[idx].url);
                                        return { label: merchant, data, borderColor: color, backgroundColor: color.replace('50%','80%'), spanGaps: true, tension: 0.15, pointRadius: 0, pointHoverRadius: 6, pointHoverBorderWidth: 2, pointHoverBorderColor: '#fff' };
                                    });
                                    chart = new Chart(ctx, { type: 'line', data: { labels: allDates.map(d => new Date(d).toLocaleDateString()), datasets }, plugins: [darkBgPlugin], options: { responsive: true, maintainAspectRatio: false, layout: { padding: { left: 0, right: 0 } }, plugins: { legend: { position: 'bottom', labels: { color: '#d1d5db' } }, tooltip: { enabled: true, backgroundColor:'rgba(31,41,55,0.95)', titleColor:'#fff', bodyColor:'#d1d5db' } }, interaction: { mode: 'nearest', intersect: false }, scales: { x: { offset: false, grid: { color:'#374151', drawBorder:false }, ticks: { color:'#9ca3af', align:'inner' } }, y: { grid: { color:'#374151', drawBorder:false }, ticks: { color:'#9ca3af', mirror:true, padding:-4, z:1, callback: v => `$${Number(v).toFixed(0)}` } } } } });
                                    document.getElementById('price-chart-loader')?.classList.add('hidden');
                                }).catch(e => { document.getElementById('price-chart-loader')?.classList.add('hidden'); console.error('Error rendering group chart:', e); });
                            }).catch(e => { document.getElementById('price-chart-loader')?.classList.add('hidden'); console.error('Error fetching compare groups:', e); });
                    } else {
                        loadHistory(resolved, groupKey);
                    }
                } else {
                    loadHistory(resolved, groupKey);
                }
            }).catch(e => console.error('Error in chart rendering:', e));
        })
        .then(() => {
            document.getElementById('loading').style.display = 'none';
            document.getElementById('product-detail').style.display = 'block';
            // If group mode, show badges and members list
            const groupModeWrap = document.getElementById('group-mode');
            const groupBadge = document.getElementById('group-badge');
            const membersEl = document.getElementById('group-members');
            if (groupKey && groupModeWrap && groupBadge && membersEl) {
                groupModeWrap.classList.remove('hidden');
                groupBadge.classList.remove('hidden');
                // Fetch members
                fetch('/api/compare/groups')
                    .then(r => r.ok ? r.json() : {items:[]})
                    .then(data => {
                        const groups = Array.isArray(data) ? data : (data.items || []);
                        const g = (groups || []).find(x => x.group_key === groupKey);
                        if (g && Array.isArray(g.items) && g.items.length) {
                            const html = g.items.map(it => {
                                const merchant = (function(u){ try{ return new URL(u).hostname.replace(/^www\./,''); }catch(e){ return 'merchant'; } })(it.url);
                                return `<div class="flex items-center justify-between py-1 border-b border-gray-700">
                                    <div class="flex flex-col">
                                        <a href="${it.url}" target="_blank" class="text-primary-300 hover:text-primary-200" style="text-decoration: underline;">${escapeHtml(String(it.name || 'Product'))}</a>
                                        <span class="text-gray-400 text-xs">${merchant}</span>
                                    </div>
                                    <span class="text-gray-200 text-sm">${formatPrice(it.price_in_base != null ? it.price_in_base : it.current_price)}</span>
                                </div>`;
                            }).join('');
                            membersEl.innerHTML = html;
                            membersEl.classList.remove('hidden');
                        }
                    })
                    .catch(()=>{});
            }
        })
        .catch(error => {
            document.getElementById('loading').style.display = 'none';
            document.getElementById('error-message').textContent = error.message;
            document.getElementById('error-alert').style.display = 'block';
        });
}

// Initial load
loadData();

// Auto-refresh every 60 seconds, skip when tab hidden
refreshInterval = setInterval(function() { if (!document.hidden) loadData(); }, 300000);

// Currency toggle handler
document.addEventListener('DOMContentLoaded', () => {
    // Ensure grouped UI controls visible as soon as possible
    const initialGroupKey = getUrlParameter('group_key');
    if (initialGroupKey) {
        const groupModeWrap = document.getElementById('group-mode');
        const groupBadge = document.getElementById('group-badge');
        const membersEl = document.getElementById('group-members');
        if (groupModeWrap) groupModeWrap.classList.remove('hidden');
        if (groupBadge) groupBadge.classList.remove('hidden');
        if (membersEl) membersEl.classList.remove('hidden');
    }
    const toggle = document.getElementById('currency-toggle');
    if (toggle) {
        const savedCurrency = localStorage.getItem('productDetailCurrency');
        if (savedCurrency && toggle.querySelector(`option[value="${savedCurrency}"]`)) {
            toggle.value = savedCurrency;
        }
        toggle.addEventListener('change', () => {
            localStorage.setItem('productDetailCurrency', toggle.value);
            const url = RESOLVED_URL || getUrlParameter('url');
            const groupKey = getUrlParameter('group_key');
            const modeSel = document.getElementById('group-mode-toggle');
            const mode = (groupKey && modeSel) ? modeSel.value : null;
            if (url) {
                if (groupKey && mode === 'individual') {
                    // Re-render individual mode to apply currency change
                    const event = new Event('change');
                    modeSel.dispatchEvent(event);
                } else {
                    loadHistory(url, groupKey);
                }
            }
        });
    }
    const timeRange = document.getElementById('time-range');
    if (timeRange) {
        const savedRange = localStorage.getItem('productDetailTimeRange');
        if (savedRange && timeRange.querySelector(`option[value="${savedRange}"]`)) {
            timeRange.value = savedRange;
        }
        timeRange.addEventListener('change', () => {
            localStorage.setItem('productDetailTimeRange', timeRange.value);
            const url = RESOLVED_URL || getUrlParameter('url');
            const groupKey = getUrlParameter('group_key');
            if (url) {
                loadStats(url, groupKey);
                loadHistory(url, groupKey);
            }
        });
    }
    const groupModeToggle = document.getElementById('group-mode-toggle');
    if (groupModeToggle) {
        groupModeToggle.addEventListener('change', () => {
            const mode = groupModeToggle.value;
            const url = RESOLVED_URL || getUrlParameter('url');
            const groupKey = getUrlParameter('group_key');
            if (mode === 'combined') {
                loadHistory(url, groupKey);
            } else if (mode === 'individual' && groupKey) {
                // Render individual series for group members
                fetch('/api/compare/groups')
                    .then(r => r.ok ? r.json() : {items:[]})
                    .then(data => {
                        const groups = Array.isArray(data) ? data : (data.items || []);
                        const g = (groups || []).find(x => x.group_key === groupKey);
                        if (!g || !Array.isArray(g.items) || !g.items.length) return;
                        const days = 30;
                        const currencyMode = document.getElementById('currency-toggle')?.value || 'base';
                        const items = g.items.slice();
                        const promises = items.map(it => fetch(`/api/product/history?url=${encodeURIComponent(it.url)}&days=${days}`).then(r=> r.ok ? r.json() : []));
                        Promise.all(promises).then(list => {
                            // Build datasets per member
                            const allDatesSet = new Set();
                            const series = list.map((hist, idx) => {
                                const dayMap = {};
                                hist.forEach(h => {
                                    // Extract YYYY-MM-DD directly from ISO timestamp (first 10 chars)
                                    const key = h.timestamp.substring(0, 10);
                                    const v = (currencyMode === 'base') ? h.price_in_base : h.price;
                                    if (v != null) {
                                        if (!(key in dayMap) || Number(v) < dayMap[key]) {
                                            dayMap[key] = Number(v);
                                        }
                                        allDatesSet.add(key);
                                    }
                                });
                                return { dayMap };
                            });
                            const allDates = Array.from(allDatesSet).sort();
                            // Destroy existing chart
                            if (chart) { chart.destroy(); chart = null; }
                            const ctx = document.getElementById('price-chart').getContext('2d');
                            const darkBgPlugin = { id: 'darkBackground', beforeDraw: (c)=>{ const x=c.ctx; x.save(); x.fillStyle='#1f2937'; x.fillRect(0,0,c.width,c.height); x.restore(); } };
                            const datasets = series.map((s, idx) => {
                                const color = `hsl(${(idx*57)%360}, 70%, 50%)`;
                                const data = allDates.map(d => (d in s.dayMap ? Number(s.dayMap[d]) : null));
                                // Label with merchant hostname
                                const merchant = (function(u){ try{ return new URL(u).hostname.replace(/^www\./,''); }catch(e){ return `Vendor ${idx+1}`; } })(items[idx].url);
                                return {
                                    label: merchant,
                                    data,
                                    borderColor: color,
                                    backgroundColor: color.replace('50%','80%'),
                                    spanGaps: true,
                                    tension: 0.15,
                                    pointRadius: 0,
                                    pointHoverRadius: 6,
                                    pointHoverBorderWidth: 2,
                                    pointHoverBorderColor: '#fff'
                                };
                            });
                            chart = new Chart(ctx, {
                                type: 'line',
                                data: { labels: allDates.map(d => new Date(d).toLocaleDateString()), datasets },
                                plugins: [darkBgPlugin],
                                options: {
                                    responsive: true,
                                    maintainAspectRatio: false,
                                    plugins: { legend: { position: 'bottom', labels: { color: '#d1d5db' } }, tooltip: { enabled: true, backgroundColor:'rgba(31,41,55,0.95)', titleColor:'#fff', bodyColor:'#d1d5db' } },
                                    interaction: { mode: 'nearest', intersect: false },
                                    scales: { x: { offset: false, grid: { color:'#374151', drawBorder:false }, ticks: { color:'#9ca3af', align:'inner' } }, y: { grid: { color:'#374151', drawBorder:false }, ticks: { color:'#9ca3af', mirror:true, padding:-4, z:1, callback: v => `$${Number(v).toFixed(0)}` } } }
                                }
                            });

                            // Update group members list with color chips
                            const membersEl = document.getElementById('group-members');
                            if (membersEl) {
                                const html = items.map((it, idx) => {
                                    const merchant = (function(u){ try{ return new URL(u).hostname.replace(/^www\./,''); }catch(e){ return 'merchant'; } })(it.url);
                                    const color = `hsl(${(idx*57)%360}, 70%, 50%)`;
                                    return `<div class="flex items-center justify-between py-1 border-b border-gray-700">
                                        <div class="flex items-center gap-2">
                                            <span class="inline-block w-3 h-3 rounded" style="background:${color}"></span>
                                            <div class="flex flex-col">
                                                <a href="${it.url}" target="_blank" class="text-primary-300 hover:text-primary-200" style="text-decoration: underline;">${escapeHtml(String(it.name || 'Product'))}</a>
                                                <span class="text-gray-400 text-xs">${merchant}</span>
                                            </div>
                                        </div>
                                        <span class="text-gray-200 text-sm">${formatPrice(it.price_in_base != null ? it.price_in_base : it.current_price)}</span>
                                    </div>`;
                                }).join('');
                                membersEl.innerHTML = html;
                            }
                        });
                    });
            }
        });
    }

    // Update price button handler
    const updateBtn = document.getElementById('update-price-btn');
    if (updateBtn) {
        updateBtn.addEventListener('click', () => {
            const url = RESOLVED_URL || getUrlParameter('url');
            if (!url) return;

            const originalHtml = updateBtn.innerHTML;
            updateBtn.disabled = true;
            updateBtn.innerHTML = '⏳ Updating...';

            fetch('/api/product/check', {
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
                    alert('Error: ' + result.error);
                } else {
                    // Reload all data to show updated price
                    loadData();
                }
            })
            .catch(error => {
                alert('Error: ' + error.message);
            })
            .finally(() => {
                updateBtn.disabled = false;
                updateBtn.innerHTML = originalHtml;
            });
        });
    }
});

// Cleanup
window.addEventListener('beforeunload', () => {
    if (refreshInterval) clearInterval(refreshInterval);
    if (chart) chart.destroy();
});
