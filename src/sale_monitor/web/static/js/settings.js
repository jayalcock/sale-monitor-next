let currentConfig = {};

// escapeHtml, pushToast - provided by base.html

function saveApiKey() {
    const val = document.getElementById('dashboard-api-key').value.trim();
    if (val) {
        localStorage.setItem('sm_api_key', val);
        pushToast('API key saved in this browser', 'success');
    } else {
        clearApiKey();
    }
}

function clearApiKey() {
    localStorage.removeItem('sm_api_key');
    document.getElementById('dashboard-api-key').value = '';
    pushToast('API key cleared', 'success');
}

document.addEventListener('DOMContentLoaded', () => {
    const stored = localStorage.getItem('sm_api_key');
    if (stored) document.getElementById('dashboard-api-key').value = stored;
});

function loadSettings() {
    fetch('/api/settings/notifications')
        .then(r => r.ok ? r.json() : Promise.reject('Failed to load'))
        .then(data => {
            currentConfig = data;
            populateForm(data);
        })
        .catch(err => showError(String(err)));
}

function populateForm(cfg) {
    const smtp = cfg.smtp || {};
    document.getElementById('smtp-server').value = smtp.server || '';
    document.getElementById('smtp-port').value = smtp.port || 587;
    document.getElementById('smtp-username').value = smtp.username || '';
    document.getElementById('smtp-password').value = smtp.password || '';
    document.getElementById('smtp-from').value = smtp.from_email || '';
    document.getElementById('smtp-to').value = smtp.to_email || '';
    document.getElementById('smtp-enabled').checked = !!smtp.enabled;
    document.getElementById('smtp-starttls').checked = smtp.use_starttls !== false;

    renderWebhooks(cfg.webhooks || []);
    renderDefaultChannels(cfg);
}

function renderWebhooks(webhooks) {
    const list = document.getElementById('webhooks-list');
    const empty = document.getElementById('no-webhooks');
    if (!webhooks.length) {
        list.innerHTML = '';
        empty.style.display = '';
        return;
    }
    empty.style.display = 'none';
    list.innerHTML = webhooks.map((wh, i) => `
        <div class="flex flex-col sm:flex-row gap-3 items-start sm:items-end p-3 rounded-md border border-gray-700 bg-gray-900" data-wh-index="${i}">
            <div class="flex-1 grid grid-cols-1 sm:grid-cols-4 gap-3 w-full">
                <div>
                    <label class="block text-xs text-gray-400">Name</label>
                    <input type="text" class="wh-name mt-1 block w-full rounded-md bg-gray-800 border-gray-600 text-white px-2 py-1.5 border text-sm" value="${escapeHtml(wh.name || '')}">
                </div>
                <div>
                    <label class="block text-xs text-gray-400">Type</label>
                    <select class="wh-type mt-1 block w-full rounded-md bg-gray-800 border-gray-600 text-white px-2 py-1.5 border text-sm">
                        <option value="discord"${wh.type === 'discord' ? ' selected' : ''}>Discord</option>
                        <option value="slack"${wh.type === 'slack' ? ' selected' : ''}>Slack</option>
                    </select>
                </div>
                <div class="sm:col-span-2">
                    <label class="block text-xs text-gray-400">Webhook URL</label>
                    <input type="url" class="wh-url mt-1 block w-full rounded-md bg-gray-800 border-gray-600 text-white px-2 py-1.5 border text-sm" value="${escapeHtml(wh.url || '')}" placeholder="https://discord.com/api/webhooks/...">
                </div>
            </div>
            <div class="flex items-center gap-2 shrink-0">
                <label class="inline-flex items-center gap-1 text-xs text-gray-300">
                    <input type="checkbox" class="wh-enabled rounded bg-gray-800 border-gray-600 text-primary-600" ${wh.enabled ? 'checked' : ''}>
                    On
                </label>
                <button type="button" class="px-2 py-1 text-xs rounded border border-gray-600 text-gray-300 hover:bg-gray-700" onclick="testChannel('${escapeHtml(wh.name || wh.type)}')">Test</button>
                <button type="button" class="px-2 py-1 text-xs rounded border border-red-600 text-red-400 hover:bg-gray-700" onclick="removeWebhook(${i})">Remove</button>
            </div>
        </div>
    `).join('');
}

function addWebhook() {
    const webhooks = collectWebhooks();
    webhooks.push({name: '', type: 'discord', url: '', enabled: false});
    renderWebhooks(webhooks);
    renderDefaultChannels(null);
}

function removeWebhook(index) {
    const webhooks = collectWebhooks();
    webhooks.splice(index, 1);
    renderWebhooks(webhooks);
    renderDefaultChannels(null);
}

function collectWebhooks() {
    const entries = document.querySelectorAll('#webhooks-list [data-wh-index]');
    return Array.from(entries).map(el => ({
        name: el.querySelector('.wh-name').value.trim(),
        type: el.querySelector('.wh-type').value,
        url: el.querySelector('.wh-url').value.trim(),
        enabled: el.querySelector('.wh-enabled').checked,
    }));
}

function collectFormData() {
    const webhooks = collectWebhooks();
    const defaultChannels = [];
    document.querySelectorAll('#default-channels input[type="checkbox"]:checked').forEach(cb => {
        defaultChannels.push(cb.value);
    });
    return {
        smtp: {
            server: document.getElementById('smtp-server').value.trim(),
            port: parseInt(document.getElementById('smtp-port').value) || 587,
            username: document.getElementById('smtp-username').value.trim(),
            password: document.getElementById('smtp-password').value,
            from_email: document.getElementById('smtp-from').value.trim(),
            to_email: document.getElementById('smtp-to').value.trim(),
            enabled: document.getElementById('smtp-enabled').checked,
            use_starttls: document.getElementById('smtp-starttls').checked,
        },
        webhooks: webhooks,
        default_channels: defaultChannels,
    };
}

function renderDefaultChannels(cfg) {
    const container = document.getElementById('default-channels');
    const webhooks = cfg ? (cfg.webhooks || []) : collectWebhooks();
    const defaults = cfg ? (cfg.default_channels || []) : [];

    const channels = [{id: 'smtp', label: 'Email (SMTP)'}];
    webhooks.forEach(wh => {
        if (wh.name) channels.push({id: wh.name, label: wh.name + ' (' + wh.type + ')'});
    });

    container.innerHTML = channels.map(ch => `
        <label class="inline-flex items-center gap-2 text-sm text-gray-300">
            <input type="checkbox" value="${escapeHtml(ch.id)}" class="rounded bg-gray-900 border-gray-600 text-primary-600 focus:ring-primary-500" ${defaults.includes(ch.id) ? 'checked' : ''}>
            ${escapeHtml(ch.label)}
        </label>
    `).join('');
}

function saveSettings() {
    const data = collectFormData();
    const btn = document.getElementById('save-settings-btn');
    btn.disabled = true;
    btn.textContent = 'Saving...';
    fetch('/api/settings/notifications', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(data),
    })
    .then(r => r.json().then(j => ({ok: r.ok, data: j})))
    .then(({ok, data}) => {
        if (!ok || data.error) {
            showError(data.error || 'Save failed');
        } else {
            showSuccess('Settings saved');
            loadSettings();
        }
    })
    .catch(err => showError(String(err)))
    .finally(() => {
        btn.disabled = false;
        btn.textContent = 'Save Settings';
    });
}

function testChannel(channel) {
    pushToast('Sending test to ' + channel + '...', 'info');
    fetch('/api/settings/notifications/test', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({channel: channel}),
    })
    .then(r => r.json().then(j => ({ok: r.ok, data: j})))
    .then(({ok, data}) => {
        if (!ok || data.error) {
            showError(data.error || 'Test failed');
        } else {
            showSuccess('Test sent to ' + channel);
        }
    })
    .catch(err => showError(String(err)));
}

document.addEventListener('DOMContentLoaded', loadSettings);
