function loadPurchases() {
    fetch('/api/purchases')
        .then(r => r.json())
        .then(data => {
            document.getElementById('total-savings').textContent =
                `$${data.total_savings.toFixed(2)} ${data.base_currency}`;
            document.getElementById('purchase-count').textContent = data.purchase_count;

            const tbody = document.getElementById('purchases-body');
            if (!data.purchases || data.purchases.length === 0) {
                tbody.innerHTML = '<tr><td colspan="6" class="px-6 py-8 text-center text-gray-500">No purchases recorded yet. Use the "Purchased" button on the dashboard to track savings.</td></tr>';
                return;
            }

            tbody.innerHTML = data.purchases.map(p => {
                const date = new Date(p.purchased_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
                const paid = `$${Number(p.purchase_price).toFixed(2)} ${p.currency}`;
                const ref = p.reference_price != null ? `$${Number(p.reference_price).toFixed(2)} ${p.currency}` : '—';
                const savings = p.savings_base != null && p.savings_base > 0
                    ? `<span class="text-green-400">$${Number(p.savings_base).toFixed(2)} ${data.base_currency}</span>`
                    : '<span class="text-gray-500">—</span>';
                return `<tr>
                    <td class="px-6 py-4 text-sm text-white">${escapeHtml(p.product_name)}</td>
                    <td class="px-6 py-4 text-sm text-gray-300">${date}</td>
                    <td class="px-6 py-4 text-sm text-white text-right">${paid}</td>
                    <td class="px-6 py-4 text-sm text-gray-400 text-right">${ref}</td>
                    <td class="px-6 py-4 text-sm text-right">${savings}</td>
                    <td class="px-6 py-4 text-sm text-right">
                        <button class="text-red-400 hover:text-red-300 text-xs" onclick="deletePurchase(${p.id}, '${escapeHtml(p.product_name).replace(/'/g, "\\'")}')">Delete</button>
                    </td>
                </tr>`;
            }).join('');
        })
        .catch(err => {
            document.getElementById('purchases-body').innerHTML =
                `<tr><td colspan="6" class="px-6 py-8 text-center text-red-400">Failed to load: ${err.message}</td></tr>`;
        });
}

async function deletePurchase(id, name) {
    const ok = await smConfirm(`Delete purchase record for "${name}"?`, { title: 'Delete Purchase', okText: 'Delete' });
    if (!ok) return;
    try {
        const resp = await fetch('/api/purchase/delete', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ id })
        });
        const data = await resp.json();
        if (data.error) { showError(data.error); return; }
        showSuccess('Purchase record deleted');
        loadPurchases();
    } catch (err) {
        showError('Failed to delete: ' + err.message);
    }
}

document.addEventListener('DOMContentLoaded', loadPurchases);
