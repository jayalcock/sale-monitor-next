function hideGroupsLoader() {
  const loader = document.getElementById('groups-loading');
  if (loader) loader.remove();
}

function groupDisplayName(g) {
  // Use the first item's name as the group label instead of the hash
  if (g.items && g.items.length > 0) return g.items[0].name;
  return g.group_key;
}

async function fetchGroups() {
  try {
    const res = await fetch('/api/compare/groups');
    if (!res.ok) {
      hideGroupsLoader();
      showError('Server error: ' + (await res.text()).slice(0,200));
      return;
    }
    const data = await res.json();
    const groups = Array.isArray(data) ? data : (data.items || []);
    renderGroups(groups);
    fetchSuggestions();
  } catch (e) {
    hideGroupsLoader();
    showError('Fetch failed: ' + e);
  }
}

function renderGroups(groups) {
  const container = document.getElementById('groupsContainer');
  hideGroupsLoader();
  if (!Array.isArray(groups) || groups.length === 0) {
    container.innerHTML = `
      <div class="text-center py-12">
        <svg class="mx-auto h-16 w-16 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2a1 1 0 01-1 1H4a1 1 0 01-1-1V4zm0 7a1 1 0 011-1h10a1 1 0 011 1v2a1 1 0 01-1 1H4a1 1 0 01-1-1v-2zm0 7a1 1 0 011-1h7a1 1 0 011 1v2a1 1 0 01-1 1H4a1 1 0 01-1-1v-2z"></path>
        </svg>
        <h3 class="mt-3 text-lg font-medium text-gray-300">No Competitor Groups Yet</h3>
        <p class="mt-2 text-sm text-gray-400 max-w-md mx-auto">Groups are formed from product identifiers (MPN/SKU/GTIN) or manual links. Add products with matching identifiers to see competitive comparisons.</p>
        <div class="mt-5">
          <a href="/manage" class="inline-flex items-center px-4 py-2 rounded-md text-sm font-medium bg-primary-600 hover:bg-primary-700 text-white">Add Products</a>
        </div>
      </div>`;
    return;
  }

  container.innerHTML = groups.map(g => {
    const lowestBase = g.items[0]?.price_in_base;
    const hasBasePrices = g.items.filter(it => it.price_in_base != null).length >= 2;

    const items = g.items.map((it, idx) => {
      const merchant = getMerchant(it.url);
      const isLowest = idx === 0 && hasBasePrices;

      // Price difference vs lowest
      let diffHtml = '';
      if (hasBasePrices && idx > 0 && it.price_in_base != null && lowestBase != null) {
        const diff = it.price_in_base - lowestBase;
        if (diff > 0) {
          diffHtml = `<span class="text-red-400 text-xs ml-2">+$${diff.toFixed(2)} more</span>`;
        }
      } else if (isLowest && hasBasePrices) {
        diffHtml = `<span class="text-green-400 text-xs ml-2">Best price</span>`;
      }

      const checkedAgo = it.last_checked ? timeAgo(it.last_checked) : '';

      return `
        <div class="flex items-center justify-between px-4 py-3 border-b border-gray-700 ${isLowest ? 'bg-green-900/20 border-l-2 border-l-green-500' : 'bg-gray-800'}">
          <div class="flex-1 min-w-0">
            <div class="flex items-center gap-2">
              <span class="text-gray-400 text-xs font-mono">${escapeHtml(merchant)}</span>
              ${diffHtml}
            </div>
            <div class="mt-1">
              <a class="text-primary-300 hover:text-primary-200 font-medium text-sm" href="${escapeAttr(it.url)}" target="_blank" rel="noopener">${escapeHtml(it.name)}</a>
            </div>
            <div class="text-xs text-gray-400 mt-1">
              ${escapeHtml(it.currency)} ${formatPrice(it.current_price)}
              ${it.price_in_base != null ? ` <span class="text-gray-500">|</span> Base: ${formatPrice(it.price_in_base)}` : ''}
              ${checkedAgo ? ` <span class="text-gray-500">|</span> ${checkedAgo}` : ''}
            </div>
          </div>
          ${it.removable ? `<button class="text-gray-500 hover:text-red-400 ml-3 p-1" title="Remove from group" onclick="unlinkProduct(${jsArg(it.url)})">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>
          </button>` : ''}
        </div>`;
    }).join('');

    // Savings summary
    let savingsHtml = '';
    if (hasBasePrices && g.items.length >= 2) {
      const highest = g.items[g.items.length - 1].price_in_base;
      if (highest != null && lowestBase != null && highest > lowestBase) {
        const pct = ((highest - lowestBase) / highest * 100).toFixed(0);
        savingsHtml = `<span class="text-green-400 text-xs ml-3">Save up to $${(highest - lowestBase).toFixed(2)} (${pct}%)</span>`;
      }
    }

    const id = g.identifiers || {};
    const idParts = ['brand','sku','mpn','gtin']
      .filter(k => id[k])
      .map(k => `<span class="text-gray-500">${k.toUpperCase()}:</span> ${escapeHtml(String(id[k]))}`)
      .join(' <span class="text-gray-600 mx-1">|</span> ');

    return `
      <div class="mb-5 rounded-lg border border-gray-700 overflow-hidden">
        <div class="px-4 py-3 bg-gray-900 border-b border-gray-700">
          <div class="flex items-center justify-between">
            <div class="flex items-center gap-2">
              <span class="font-semibold text-white">${escapeHtml(String(groupDisplayName(g)))}</span>
              <span class="text-xs text-gray-500">${g.items.length} vendors</span>
              ${savingsHtml}
            </div>
          </div>
          ${idParts ? `<div class="text-xs text-gray-400 mt-1">${idParts}</div>` : ''}
        </div>
        ${items}
      </div>`;
  }).join('');
}

document.getElementById('refreshBtn').addEventListener('click', fetchGroups);
fetchGroups();

async function fetchSuggestions() {
  try {
    const res = await fetch('/api/compare/suggest');
    if (!res.ok) return;
    const data = await res.json();
    const sugg = Array.isArray(data) ? data : (data.items || []);
    const section = document.getElementById('suggestionsSection');
    const box = document.getElementById('suggestionsContainer');
    if (!Array.isArray(sugg) || sugg.length === 0) {
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');
    box.innerHTML = sugg.slice(0, 10).map(s => {
      const merchantA = getMerchant(s.urlA);
      const merchantB = getMerchant(s.urlB);
      return `
      <div class="flex items-center justify-between border-b border-gray-700 py-3">
        <div class="flex-1 min-w-0 mr-3">
          <div class="flex items-center gap-2">
            <a class="text-primary-300 hover:text-primary-200 text-sm truncate" href="${escapeAttr(s.urlA)}" target="_blank" rel="noopener">${escapeHtml(s.nameA)}</a>
            <span class="text-gray-500 text-xs">${escapeHtml(merchantA)}</span>
          </div>
          <div class="flex items-center gap-2 mt-1">
            <a class="text-primary-300 hover:text-primary-200 text-sm truncate" href="${escapeAttr(s.urlB)}" target="_blank" rel="noopener">${escapeHtml(s.nameB)}</a>
            <span class="text-gray-500 text-xs">${escapeHtml(merchantB)}</span>
          </div>
        </div>
        <button class="text-xs px-3 py-1.5 rounded bg-primary-600 hover:bg-primary-500 text-white whitespace-nowrap" onclick="linkPair(${jsArg(s.urlA)}, ${jsArg(s.urlB)})">Link</button>
      </div>`;
    }).join('');
  } catch {}
}

async function linkPair(urlA, urlB) {
  try {
    const res = await fetch('/api/compare/link', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({urlA, urlB})
    });
    if (!res.ok) throw new Error(await res.text());
    fetchGroups();
  } catch (e) {
    showError('Link failed: ' + e);
  }
}

async function unlinkProduct(url) {
  try {
    const res = await fetch('/api/compare/unlink', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({url})
    });
    if (!res.ok) throw new Error(await res.text());
    fetchGroups();
  } catch (e) {
    showError('Unlink failed: ' + e);
  }
}
