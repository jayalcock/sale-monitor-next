function renderAlert(alert) {
    const isTarget = alert.alert_type === 'target_met';
    const isDiscount = alert.alert_type === 'discount_met';
    const isFailure = alert.alert_type === 'high_failure';

    let cardClass, badgeClass, icon, title;

    if (isFailure) {
        cardClass = 'border-red-700';
        badgeClass = 'bg-red-600 text-red-50';
        icon = '⚠️';
        title = 'Extraction Failing';
    } else if (isTarget) {
        cardClass = 'border-green-700';
        badgeClass = 'bg-green-600 text-green-50';
        icon = '🎯';
        title = 'Target Price Met';
    } else {
        cardClass = 'border-yellow-700';
        badgeClass = 'bg-yellow-500 text-gray-900';
        icon = '📉';
        title = 'Big Discount';
    }

    // Build action buttons
    let actionButtons = '';
    if (isFailure) {
        actionButtons = `
            <a href="/product/detail?url=${encodeURIComponent(alert.url)}" class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium bg-primary-600 hover:bg-primary-700 text-white">View Details</a>
            <a href="/manage" class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium bg-yellow-500 hover:bg-yellow-400 text-gray-900">Fix Selector</a>
        `;
        // Add failure details if available
        if (alert.failure_stats) {
            const stats = alert.failure_stats;
            const lastSuccess = stats.last_success ? timeAgo(stats.last_success) : 'Never';
            const lastFailure = stats.last_failure ? timeAgo(stats.last_failure) : 'Never';
            actionButtons = `
                <small class="text-gray-400 block mb-2">
                    Last success: ${lastSuccess}<br>
                    Last failure: ${lastFailure}
                </small>
            ` + actionButtons;
        }
    } else {
        actionButtons = `
            <a href="/product/detail?url=${encodeURIComponent(alert.url)}" class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium bg-primary-600 hover:bg-primary-700 text-white">View History</a>
            <a href="${escapeAttr(alert.url)}" target="_blank" class="inline-flex items-center px-2.5 py-1.5 rounded-md text-xs font-medium bg-green-600 hover:bg-green-700 text-white">Buy Now</a>
        `;
    }

    return `
        <div class="h-full">
            <div class="h-full bg-gray-800 border ${cardClass} rounded-lg shadow">
                <div class="p-4">
                    <div class="flex items-start justify-between mb-2">
                        <h3 class="text-base font-semibold text-white">${escapeHtml(alert.name)}</h3>
                        <span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${badgeClass}">${icon} ${title}</span>
                    </div>
                    <div class="text-sm text-gray-300 space-y-1">
                        ${alert.current_price !== null && alert.current_price !== undefined && !isFailure ? `<div><strong class="text-gray-200">Current Price:</strong> ${formatPrice(alert.current_price)}</div>` : ''}
                        <div><strong class="text-gray-200">${isFailure ? 'Issue:' : 'Alert:'}</strong> ${escapeHtml(alert.message)}</div>
                        <div><strong class="text-gray-200">Last Checked:</strong> <span title="${formatDate(alert.last_checked)}">${timeAgo(alert.last_checked)}</span></div>
                    </div>
                    <div class="mt-3 flex items-center gap-2">
                        ${actionButtons}
                    </div>
                </div>
            </div>
        </div>
    `;
}

function loadAlerts() {
    document.getElementById('loading').style.display = 'block';
    document.getElementById('alerts-container').style.display = 'none';

    fetch('/api/alerts')
        .then(response => {
            if (!response.ok) throw new Error('Failed to fetch alerts');
            return response.json();
        })
        .then(alerts => {
            document.getElementById('loading').style.display = 'none';
            document.getElementById('alerts-container').style.display = 'block';

            if (alerts.length === 0) {
                document.getElementById('no-alerts').style.display = 'block';
                document.getElementById('alerts-list').innerHTML = '';
            } else {
                document.getElementById('no-alerts').style.display = 'none';
                document.getElementById('alerts-list').innerHTML = alerts.map(renderAlert).join('');
            }
        })
        .catch(error => {
            document.getElementById('loading').style.display = 'none';
            document.getElementById('error-message').textContent = error.message;
            document.getElementById('error-alert').style.display = 'block';
        });
}

// Initial load
loadAlerts();

// Auto-refresh every 60 seconds, skip when tab hidden
var _alertsInterval = setInterval(function() { if (!document.hidden) loadAlerts(); }, 300000);
