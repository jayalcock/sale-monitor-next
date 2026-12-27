// Simple modal controls (replaces Bootstrap Modals)
function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('hidden');
}
function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
}

function testBookmarkletPicker() {
    const style = document.createElement('style');
    style.textContent = '.sm-picker-highlight{outline:3px solid #00ff00 !important;background:rgba(0,255,0,0.1) !important;cursor:crosshair !important;}';
    document.head.appendChild(style);
    const onClick = e => {
        e.preventDefault();
        e.stopPropagation();
        const el = e.target;
        const path = [];
        let current = el;
        while (current && current !== document.body) {
            let selector = '';
            if (current.id) {
                selector = '#' + current.id;
                path.unshift(selector);
                break;
            } else {
                let sibling = current;
                let nth = 1;
                while (sibling.previousElementSibling) { sibling = sibling.previousElementSibling; nth++; }
                const tag = current.tagName.toLowerCase();
                const classes = Array.from(current.classList).filter(c => c !== 'sm-picker-highlight').map(c => '.' + c).join('');
                selector = tag + classes + (nth > 1 ? ':nth-child(' + nth + ')' : '');
                path.unshift(selector);
            }
            current = current.parentElement;
        }
        const cssSelector = path.join(' > ');
        navigator.clipboard.writeText(cssSelector).then(() => {
            pushToast('CSS Selector copied: ' + cssSelector, 'success');
        }).catch(() => {
            prompt('Copy this CSS selector:', cssSelector);
        });
        cleanup();
    };
    const onMouseOver = e => { e.target.classList.add('sm-picker-highlight'); };
    const onMouseOut = e => { e.target.classList.remove('sm-picker-highlight'); };
    const cleanup = () => {
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('mouseover', onMouseOver, true);
        document.removeEventListener('mouseout', onMouseOut, true);
        style.remove();
    };
    document.addEventListener('click', onClick, true);
    document.addEventListener('mouseover', onMouseOver, true);
    document.addEventListener('mouseout', onMouseOut, true);
    closeModal('bookmarkletModal');
    pushToast('Selector Picker Activated! Click on any element to copy its CSS selector.', 'info', 8000);
}

let productsData = [];

// escapeHtml - provided by base.html

function loadProducts() {
    fetch('/api/products')
        .then(response => response.json())
        .then(data => {
            const products = Array.isArray(data) ? data : (data.items || []);
            productsData = products;
            document.getElementById('loading').style.display = 'none';
            document.getElementById('products-table').style.display = 'block';

            const tbody = document.getElementById('products-tbody');
            tbody.innerHTML = products.map((product, index) => renderProductRow(product, index)).join('');
        })
        .catch(error => {
            document.getElementById('loading').style.display = 'none';
            showError(error.message);
        });
}

function loadConfig() {
    fetch('/api/config')
        .then(r => r.json())
        .then(cfg => {
            const cur = (cfg.base_currency || 'CAD').toUpperCase();
            document.getElementById('baseCurrencySelect').value = cur;
            document.getElementById('baseCurrencyStatus').textContent = `Current base: ${cur}`;
        })
        .catch(() => {
            document.getElementById('baseCurrencyStatus').textContent = 'Failed to load config';
        });
}

function saveBaseCurrency() {
    const sel = document.getElementById('baseCurrencySelect');
    const newCur = sel.value;
    const statusEl = document.getElementById('baseCurrencyStatus');
    statusEl.textContent = 'Saving...';
    fetch('/api/config/base-currency', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({base_currency: newCur})
    })
    .then(r => r.json().then(body => ({ok: r.ok, body})))
    .then(({ok, body}) => {
        if (!ok || body.error) {
            statusEl.textContent = body.error || 'Error saving';
            return;
        }
        statusEl.textContent = `Updated to ${body.base_currency}`;
        // Reload products to reflect new conversion base
        loadProducts();
    })
    .catch(err => {
        statusEl.textContent = 'Save failed';
        showError(err.message);
    });
}

function renderProductRow(product, index) {
    const statusBadge = product.enabled 
        ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-green-700 text-green-100">Enabled</span>' 
        : '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-gray-600 text-gray-100">Disabled</span>';

    // Determine selector display
    let selectorDisplay = '';
    if (product.selector) {
        const selectorSource = product.selector_source || 'manual';
        const sourceBadge = selectorSource === 'auto' 
            ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-blue-700 text-blue-100">Auto</span>' 
            : selectorSource === 'manual'
            ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-primary-600 text-primary-50">Manual</span>'
            : '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-yellow-500 text-gray-900">Bookmarklet</span>';

        // Truncate long selectors
        const truncated = product.selector.length > 50 
            ? product.selector.substring(0, 50) + '...'
            : product.selector;

        selectorDisplay = `<code class="text-xs break-all inline-block align-middle max-w-[200px]" title="${escapeHtml(product.selector)}">${escapeHtml(truncated)}</code><br>${sourceBadge}`;
    } else {
        selectorDisplay = '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-blue-700 text-blue-100">Auto-detect</span>';
    }

    // Escape values for HTML attributes
    const escapedUrl = escapeHtml(product.url);
    const escapedName = escapeHtml(product.name);

    return `
        <tr>
            <td class="px-4 py-2 align-top max-w-[300px]"><strong class="text-white">${escapedName}</strong><br><a href="${escapedUrl}" target="_blank" rel="noopener" class="text-gray-400 text-xs block truncate hover:text-primary-300" title="${escapedUrl}">${escapedUrl}</a></td>
            <td class="px-4 py-2 align-top">${statusBadge}</td>
            <td class="px-4 py-2 align-top">${selectorDisplay}</td>
            <td class="px-4 py-2 align-top">${product.target_price ? '$' + parseFloat(product.target_price).toFixed(2) : '-'}</td>
            <td class="px-4 py-2 align-top">${product.discount_threshold ? product.discount_threshold + '%' : '-'}</td>
            <td class="px-4 py-2 align-top">${product.notification_cooldown_hours}</td>
            <td class="px-4 py-2 align-top space-x-2 whitespace-nowrap">
                <button class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium border border-gray-600 text-gray-200 hover:bg-gray-700" data-product-index="${index}" onclick="editProductByIndex(this.dataset.productIndex)">Edit</button>
                <button class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium border ${product.enabled ? 'border-yellow-600 text-yellow-200 hover:bg-yellow-900/30' : 'border-green-600 text-green-200 hover:bg-green-900/30'}" data-url="${escapedUrl}" onclick="toggleProduct(this.dataset.url)">${product.enabled ? '⏸ Disable' : '▶️ Enable'}</button>
                <button class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium border border-red-600 text-red-200 hover:bg-red-900/30" data-url="${escapedUrl}" data-name="${escapedName}" onclick="deleteProduct(this.dataset.url, this.dataset.name)">Delete</button>
            </td>
        </tr>
    `;
}

function fetchProductName() {
    const urlInput = document.getElementById('add-url');
    const nameInput = document.getElementById('add-name');
    const btn = document.getElementById('add-fetch-name-btn');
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
        if (data.name) {
            nameInput.value = data.name;
        } else if (data.error) {
            showError('Could not fetch name: ' + data.error);
        } else {
            showError('No product name found on page');
        }
    })
    .catch(err => showError('Fetch failed: ' + err.message))
    .finally(() => { btn.disabled = false; btn.textContent = '↓'; });
}

// Auto-fetch name when URL is pasted/entered and name is empty
document.addEventListener('DOMContentLoaded', () => {
    const urlInput = document.getElementById('add-url');
    if (urlInput) {
        urlInput.addEventListener('blur', () => {
            const nameInput = document.getElementById('add-name');
            if (urlInput.value.trim() && !nameInput.value.trim()) {
                fetchProductName();
            }
        });
    }
});

function addProduct() {
    const form = document.getElementById('addProductForm');
    const formData = new FormData(form);

    const alertRules = [];
    if (formData.get('alert_target')) alertRules.push('target');
    if (formData.get('alert_discount')) alertRules.push('discount');
    if (formData.get('alert_any_change')) alertRules.push('any_change');
    if (formData.get('alert_price_drop')) alertRules.push('price_drop');
    if (formData.get('alert_below_avg')) alertRules.push('below_avg');

    const channels = [];
    if (formData.get('channel_smtp')) channels.push('smtp');
    if (formData.get('channel_discord')) channels.push('discord');
    if (formData.get('channel_slack')) channels.push('slack');

    const tagsRaw = formData.get('tags') || '';
    const tags = tagsRaw.split(',').map(t => t.trim()).filter(Boolean);

    const data = {
        name: formData.get('name'),
        url: formData.get('url'),
        selector: formData.get('selector') || '',  // Allow empty selector
        target_price: formData.get('target_price') || null,
        discount_threshold: formData.get('discount_threshold') || null,
        currency: (formData.get('currency') || '').trim().toUpperCase() || null,
        notification_cooldown_hours: formData.get('notification_cooldown_hours') || 24,
        enabled: formData.get('enabled') === 'on',
        group: formData.get('group') || '',
        tags: tags,
        alert_rules: alertRules,
        notification_channels: channels
    };

    fetch('/api/product/add', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(data)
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
            closeModal('addProductModal');
            form.reset();
            loadProducts();
        }
    })
    .catch(error => showError(error.message));
}

function editProductByIndex(index) {
    const product = productsData[parseInt(index)];
    if (!product) {
        showError('Product not found');
        return;
    }
    editProduct(product);
}

function editProduct(product) {
    document.getElementById('edit-url-hidden').value = product.url;
    document.getElementById('edit-url-display').value = product.url;
    document.getElementById('edit-name').value = product.name;
    document.getElementById('edit-selector').value = product.selector || '';
    document.getElementById('edit-target-price').value = product.target_price || '';
    document.getElementById('edit-discount').value = product.discount_threshold || '';
    document.getElementById('edit-cooldown').value = product.notification_cooldown_hours;
    // configured_currency is the product's stored setting; `currency` is the
    // page-detected one and must not be written back as configuration.
    document.getElementById('edit-currency').value = product.configured_currency || 'CAD';
    document.getElementById('edit-group').value = product.group || '';
    document.getElementById('edit-tags').value = (product.tags || []).join(', ');

    const rules = product.alert_rules || ['target', 'discount'];
    document.getElementById('edit-alert-target').checked = rules.includes('target');
    document.getElementById('edit-alert-discount').checked = rules.includes('discount');
    document.getElementById('edit-alert-any-change').checked = rules.includes('any_change');
    document.getElementById('edit-alert-price-drop').checked = rules.includes('price_drop');
    document.getElementById('edit-alert-below-avg').checked = rules.includes('below_avg');

    const channels = product.notification_channels || ['smtp'];
    document.getElementById('edit-channel-smtp').checked = channels.includes('smtp');
    document.getElementById('edit-channel-discord').checked = channels.includes('discord');
    document.getElementById('edit-channel-slack').checked = channels.includes('slack');

    document.getElementById('edit-enabled').checked = product.enabled;

    openModal('editProductModal');
}

function updateProduct() {
    const form = document.getElementById('editProductForm');
    const formData = new FormData(form);

    const alertRules = [];
    if (formData.get('alert_target')) alertRules.push('target');
    if (formData.get('alert_discount')) alertRules.push('discount');
    if (formData.get('alert_any_change')) alertRules.push('any_change');
    if (formData.get('alert_price_drop')) alertRules.push('price_drop');
    if (formData.get('alert_below_avg')) alertRules.push('below_avg');

    const channels = [];
    if (formData.get('channel_smtp')) channels.push('smtp');
    if (formData.get('channel_discord')) channels.push('discord');
    if (formData.get('channel_slack')) channels.push('slack');

    const tagsRaw = formData.get('tags') || '';
    const tags = tagsRaw.split(',').map(t => t.trim()).filter(Boolean);

    const data = {
        url: document.getElementById('edit-url-hidden').value,
        name: formData.get('name'),
        selector: formData.get('selector') || '',  // Allow empty selector
        target_price: formData.get('target_price') || null,
        discount_threshold: formData.get('discount_threshold') || null,
        currency: (formData.get('currency') || '').trim().toUpperCase() || null,
        notification_cooldown_hours: formData.get('notification_cooldown_hours'),
        enabled: formData.get('enabled') === 'on',
        group: formData.get('group') || '',
        tags: tags,
        alert_rules: alertRules,
        notification_channels: channels
    };

    fetch('/api/product/update', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(data)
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
            closeModal('editProductModal');
            loadProducts();
        }
    })
    .catch(error => showError(error.message));
}

async function deleteProduct(url, name) {
    const ok = await smConfirm(`Are you sure you want to delete "${name}"?`, { title: 'Delete Product', okText: 'Delete' });
    if (!ok) return;

    fetch('/api/product/delete', {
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
            loadProducts();
        }
    })
    .catch(error => showError(error.message));
}

function toggleProduct(url) {
    fetch('/api/product/toggle', {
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
            loadProducts();
        }
    })
    .catch(error => showError(error.message));
}

// showError - provided by base.html

async function bulkAutoDetect() {
    const ok = await smConfirm('This will attempt to auto-detect price selectors for all products. Continue?', { title: 'Bulk Auto-Detect', okText: 'Continue', okClass: 'primary' });
    if (!ok) return;

    const btn = document.getElementById('bulkAutoDetectBtn');
    const originalText = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<svg class="animate-spin h-4 w-4 mr-2 inline text-gray-300" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"></path></svg> Detecting...';

    fetch('/api/products/auto-detect-all', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'}
    })
    .then(response => {
        if (!response.ok) {
            return response.json().then(err => { throw new Error(err.error || 'Request failed'); });
        }
        return response.json();
    })
    .then(result => {
        btn.disabled = false;
        btn.innerHTML = originalText;

        if (result.error) {
            showError(result.error);
        } else {
            showSuccess(`Auto-detection done: ${result.successful} found, ${result.failed} failed`);
            loadProducts();
        }
    })
    .catch(error => {
        btn.disabled = false;
        btn.innerHTML = originalText;
        showError(error.message);
    });
}

let currentSimplifyInputId = null;

function simplifyUrl(inputId) {
    const inputEl = document.getElementById(inputId);
    const originalUrl = inputEl.value.trim();

    if (!originalUrl) {
        pushToast('Please enter a URL first', 'warning');
        return;
    }

    const simplified = getSimplifiedUrl(originalUrl);

    if (simplified === originalUrl) {
        pushToast('URL is already simplified or simplification not available for this retailer', 'info');
        return;
    }

    // Store the input ID for later use
    currentSimplifyInputId = inputId;

    // Show preview modal
    document.getElementById('simplify-original').textContent = originalUrl;
    document.getElementById('simplify-new').textContent = simplified;

    openModal('urlSimplifyModal');
}

function applySimplifiedUrl() {
    if (!currentSimplifyInputId) return;

    const simplified = document.getElementById('simplify-new').textContent;
    const inputEl = document.getElementById(currentSimplifyInputId);
    inputEl.value = simplified;

    // If editing, also update the hidden field
    if (currentSimplifyInputId === 'edit-url-display') {
        document.getElementById('edit-url-hidden').value = simplified;
    }

    // Close modal
    closeModal('urlSimplifyModal');
    currentSimplifyInputId = null;
}

function getSimplifiedUrl(url) {
    try {
        const urlObj = new URL(url);
        const hostname = urlObj.hostname.toLowerCase();

        // Amazon - extract /dp/ or /gp/product/ product ID
        if (hostname.includes('amazon.')) {
            const dpMatch = url.match(/\/dp\/([A-Z0-9]{10})/);
            const gpMatch = url.match(/\/gp\/product\/([A-Z0-9]{10})/);
            const productId = dpMatch ? dpMatch[1] : (gpMatch ? gpMatch[1] : null);

            if (productId) {
                return `${urlObj.protocol}//${urlObj.hostname}/dp/${productId}`;
            }
        }

        // eBay - remove tracking parameters, keep item ID
        if (hostname.includes('ebay.')) {
            const itemMatch = url.match(/\/itm\/([\w-]+)\/(\d+)/);
            if (itemMatch) {
                return `${urlObj.protocol}//${urlObj.hostname}/itm/${itemMatch[1]}/${itemMatch[2]}`;
            }
        }

        // General cleanup - remove common tracking parameters. The set lives in
        // domain/tracking_params.py so this and product_detail.html stay in step.
        //
        // Applied to every host, not just recognised storefronts or long URLs:
        // the old gate missed tracking on any short URL from a site whose
        // hostname doesn't name its platform (patagonia.ca, ui.com, steedcycles),
        // which is most of them.
        const params = new URLSearchParams(urlObj.search);
        let modified = false;

        Array.from(params.keys()).forEach(param => {
            if (SM_IS_TRACKING_PARAM(param)) {
                params.delete(param);
                modified = true;
            }
        });

        if (modified) {
            const newSearch = params.toString();
            return urlObj.origin + urlObj.pathname + (newSearch ? '?' + newSearch : '');
        }

        return url;
    } catch (e) {
        return url;
    }
}

// ── Bulk Import ─────────────────────────────────────────────

let parsedImportProducts = [];

function switchImportTab(tab) {
    document.getElementById('import-paste').classList.toggle('hidden', tab !== 'paste');
    document.getElementById('import-upload').classList.toggle('hidden', tab !== 'upload');
    document.getElementById('tab-paste').classList.toggle('text-primary-400', tab === 'paste');
    document.getElementById('tab-paste').classList.toggle('border-primary-400', tab === 'paste');
    document.getElementById('tab-paste').classList.toggle('text-gray-400', tab !== 'paste');
    document.getElementById('tab-paste').classList.toggle('border-transparent', tab !== 'paste');
    document.getElementById('tab-upload').classList.toggle('text-primary-400', tab === 'upload');
    document.getElementById('tab-upload').classList.toggle('border-primary-400', tab === 'upload');
    document.getElementById('tab-upload').classList.toggle('text-gray-400', tab !== 'upload');
    document.getElementById('tab-upload').classList.toggle('border-transparent', tab !== 'upload');
    // Reset preview
    document.getElementById('import-preview').classList.add('hidden');
    document.getElementById('import-results').classList.add('hidden');
    document.getElementById('import-submit').disabled = true;
    parsedImportProducts = [];
}

function parsePastedText(text) {
    const lines = text.trim().split('\n').filter(l => l.trim());
    return lines.map(line => {
        const parts = line.split(',').map(s => s.trim());
        return {
            name: parts[0] || '',
            url: parts[1] || '',
            target_price: parts[2] || null,
            discount_threshold: parts[3] || null,
            tags: parts[4] ? parts[4].split('|').map(t => t.trim()).filter(Boolean) : []
        };
    }).filter(p => p.name && p.url);
}

function parseCSVFile(text) {
    const lines = text.trim().split('\n').filter(l => l.trim());
    if (lines.length < 2) return [];
    const headers = lines[0].split(',').map(h => h.trim().toLowerCase());
    const nameIdx = headers.indexOf('name');
    const urlIdx = headers.indexOf('url');
    if (nameIdx === -1 || urlIdx === -1) return [];

    return lines.slice(1).map(line => {
        const parts = line.split(',').map(s => s.trim());
        return {
            name: parts[nameIdx] || '',
            url: parts[urlIdx] || '',
            target_price: parts[headers.indexOf('target_price')] || null,
            discount_threshold: parts[headers.indexOf('discount_threshold')] || null,
            tags: (parts[headers.indexOf('tags')] || '').split('|').map(t => t.trim()).filter(Boolean),
            selector: parts[headers.indexOf('selector')] || '',
            group: parts[headers.indexOf('group')] || ''
        };
    }).filter(p => p.name && p.url);
}

function previewImport() {
    const pasteTab = !document.getElementById('import-paste').classList.contains('hidden');

    if (pasteTab) {
        const text = document.getElementById('import-text').value;
        if (!text.trim()) { showError('Paste some product data first'); return; }
        parsedImportProducts = parsePastedText(text);
    } else {
        const file = document.getElementById('import-file').files[0];
        if (!file) { showError('Select a CSV file first'); return; }
        const reader = new FileReader();
        reader.onload = function(e) {
            parsedImportProducts = parseCSVFile(e.target.result);
            renderImportPreview();
        };
        reader.readAsText(file);
        return;
    }
    renderImportPreview();
}

function renderImportPreview() {
    const tbody = document.getElementById('import-preview-body');
    const preview = document.getElementById('import-preview');
    const results = document.getElementById('import-results');
    results.classList.add('hidden');

    if (!parsedImportProducts.length) {
        showError('No valid products found. Check your format.');
        preview.classList.add('hidden');
        document.getElementById('import-submit').disabled = true;
        return;
    }

    document.getElementById('import-count').textContent = parsedImportProducts.length;
    tbody.innerHTML = parsedImportProducts.map(p => `
        <tr class="border-t border-gray-700">
            <td class="px-2 py-1">${escapeHtml(p.name)}</td>
            <td class="px-2 py-1 truncate max-w-[200px]">${escapeHtml(p.url)}</td>
            <td class="px-2 py-1">${p.target_price || '-'}</td>
            <td class="px-2 py-1">${p.discount_threshold || '-'}</td>
            <td class="px-2 py-1">${(p.tags || []).join(', ') || '-'}</td>
        </tr>
    `).join('');
    preview.classList.remove('hidden');
    document.getElementById('import-submit').disabled = false;
}

function submitBulkImport() {
    if (!parsedImportProducts.length) return;

    const btn = document.getElementById('import-submit');
    btn.disabled = true;
    btn.textContent = 'Importing...';

    fetch('/api/products/bulk-import', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ products: parsedImportProducts })
    })
    .then(r => r.json())
    .then(result => {
        const el = document.getElementById('import-results');
        if (result.error) {
            el.className = 'rounded-md border border-red-700 bg-red-900/40 text-red-200 px-4 py-3 text-sm';
            el.textContent = result.error;
        } else {
            const parts = [`Added ${result.added} product(s).`];
            if (result.skipped) parts.push(`Skipped ${result.skipped} duplicate(s).`);
            if (result.errors && result.errors.length) parts.push(`${result.errors.length} error(s): ${result.errors.join('; ')}`);
            el.className = 'rounded-md border border-green-700 bg-green-900/40 text-green-200 px-4 py-3 text-sm';
            el.innerHTML = parts.join('<br>');
            if (result.added > 0) loadProducts();
        }
        el.classList.remove('hidden');
        btn.textContent = 'Import';
        btn.disabled = false;
    })
    .catch(err => {
        showError(err.message);
        btn.textContent = 'Import';
        btn.disabled = false;
    });
}

// Load on page load
loadProducts();
loadConfig();
