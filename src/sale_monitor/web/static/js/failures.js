function getFailureRateBadge(rate) {
    if (rate >= 75) {
        return `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-600 text-red-50">${rate.toFixed(1)}%</span>`;
    } else if (rate >= 50) {
        return `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-orange-500 text-gray-900">${rate.toFixed(1)}%</span>`;
    } else if (rate >= 25) {
        return `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-yellow-500 text-gray-900">${rate.toFixed(1)}%</span>`;
    } else {
        return `<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-600 text-blue-50">${rate.toFixed(1)}%</span>`;
    }
}

function renderFailureRow(failure) {
    const statusBadge = failure.enabled
        ? '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-green-600 text-green-50">Enabled</span>'
        : '<span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-gray-600 text-gray-100">Disabled</span>';

    const currentPrice = failure.current_price !== null && failure.current_price !== undefined
        ? `<div class="text-xs text-gray-400">Current: ${formatPrice(failure.current_price)} ${failure.currency}</div>`
        : '';

    return `
        <tr>
            <td class="px-6 py-4 whitespace-nowrap">
                <div class="text-sm font-medium text-white">
                    <a href="/product/detail?url=${encodeURIComponent(failure.url)}" class="hover:text-primary-400">${escapeHtml(failure.name)}</a>
                </div>
                ${currentPrice}
            </td>
            <td class="px-6 py-4 whitespace-nowrap">
                ${statusBadge}
            </td>
            <td class="px-6 py-4 whitespace-nowrap">
                ${getFailureRateBadge(failure.failure_rate)}
            </td>
            <td class="px-6 py-4 whitespace-nowrap text-sm text-gray-300">
                <div>${failure.failed_checks} failed</div>
                <div class="text-xs text-gray-500">${failure.total_checks} total</div>
            </td>
            <td class="px-6 py-4 whitespace-nowrap text-sm text-gray-300" title="${formatDate(failure.last_success)}">
                ${timeAgo(failure.last_success)}
            </td>
            <td class="px-6 py-4 whitespace-nowrap text-sm text-gray-300" title="${formatDate(failure.last_failure)}">
                ${timeAgo(failure.last_failure)}
            </td>
            <td class="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                <button onclick="retryProduct(${jsArg(failure.url)}, this)" class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium bg-primary-600 hover:bg-primary-700 text-white mr-2">
                    🔄 Retry
                </button>
                <a href="/manage" class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium bg-yellow-500 hover:bg-yellow-400 text-gray-900">
                    Fix
                </a>
            </td>
        </tr>
    `;
}

function retryProduct(url, button) {
    const originalHtml = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '⏳ Checking...';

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
            showError('Error: ' + result.error);
        } else {
            showSuccess(`✓ Success! Price: ${formatPrice(result.price)} ${result.currency}`);
            loadFailures();
        }
    })
    .catch(error => {
        showError('Error: ' + error.message);
    })
    .finally(() => {
        button.disabled = false;
        button.innerHTML = originalHtml;
    });
}

function loadFailures() {
    const days = document.getElementById('days-filter').value;
    document.getElementById('loading').style.display = 'block';
    document.getElementById('failures-container').style.display = 'none';

    fetch(`/api/failures?days=${days}`)
        .then(response => {
            if (!response.ok) throw new Error('Failed to fetch failures');
            return response.json();
        })
        .then(data => {
            const failures = Array.isArray(data) ? data : (data.items || []);
            document.getElementById('loading').style.display = 'none';
            document.getElementById('failures-container').style.display = 'block';

            if (failures.length === 0) {
                document.getElementById('no-failures').style.display = 'block';
                document.getElementById('summary').style.display = 'none';
                document.getElementById('failures-tbody').innerHTML = '';
            } else {
                document.getElementById('no-failures').style.display = 'none';
                document.getElementById('summary').style.display = 'grid';

                // Calculate summary stats
                const totalFailures = failures.length;
                const avgFailureRate = failures.reduce((sum, f) => sum + f.failure_rate, 0) / totalFailures;
                const criticalFailures = failures.filter(f => f.failure_rate >= 75).length;

                document.getElementById('total-failures').textContent = totalFailures;
                document.getElementById('avg-failure-rate').textContent = avgFailureRate.toFixed(1) + '%';
                document.getElementById('critical-failures').textContent = criticalFailures;

                // Render table rows
                document.getElementById('failures-tbody').innerHTML = failures.map(renderFailureRow).join('');
            }
        })
        .catch(error => {
            document.getElementById('loading').style.display = 'none';
            document.getElementById('error-message').textContent = error.message;
            document.getElementById('error-alert').style.display = 'block';
        });
}

// Initial load
loadFailures();

// Auto-refresh every 60 seconds, skip when tab hidden
var _failuresInterval = setInterval(function() { if (!document.hidden) loadFailures(); }, 300000);
