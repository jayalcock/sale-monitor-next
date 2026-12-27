// Mobile menu toggle with slide animation
const menuButton = document.getElementById('mobile-menu-button');
const mobileMenu = document.getElementById('mobile-menu');
if (menuButton && mobileMenu) {
    let menuOpen = false;
    menuButton.addEventListener('click', () => {
        if (menuOpen) {
            mobileMenu.style.maxHeight = '0';
        } else {
            mobileMenu.style.maxHeight = mobileMenu.scrollHeight + 'px';
        }
        menuOpen = !menuOpen;
    });
}

// Alerts badge updater
function updateAlertsBadge() {
    fetch('/api/alerts', {signal: AbortSignal.timeout(5000)})
        .then(r => r.ok ? r.json() : Promise.reject())
        .then(alerts => {
            const count = Array.isArray(alerts) ? alerts.length : 0;
            const badge = document.getElementById('alerts-badge');
            const badgeMobile = document.getElementById('alerts-badge-mobile');

            if (count > 0) {
                if (badge) {
                    badge.textContent = count;
                    badge.classList.remove('hidden');
                    badge.classList.add('inline-flex');
                }
                if (badgeMobile) {
                    badgeMobile.textContent = count;
                    badgeMobile.classList.remove('hidden');
                    badgeMobile.classList.add('inline-flex');
                }
            } else {
                if (badge) {
                    badge.classList.add('hidden');
                    badge.classList.remove('inline-flex');
                }
                if (badgeMobile) {
                    badgeMobile.classList.add('hidden');
                    badgeMobile.classList.remove('inline-flex');
                }
            }
            updateFaviconBadge(count);
        })
        .catch(() => {
            // Silently fail - badge stays hidden
        });
}

// Update on page load
updateAlertsBadge();

// Auto-refresh every 5 minutes, pausing when tab hidden
var _badgeInterval = setInterval(updateAlertsBadge, 300000);
document.addEventListener('visibilitychange', function() {
    if (document.hidden) {
        clearInterval(_badgeInterval);
    } else {
        updateAlertsBadge();
        _badgeInterval = setInterval(updateAlertsBadge, 300000);
    }
});

// Shared utility functions
var _escapeDiv = document.createElement('div');
function escapeHtml(str) {
    _escapeDiv.textContent = str;
    return _escapeDiv.innerHTML;
}

// For values inside a quoted HTML attribute: escapeHtml leaves quotes alone.
function escapeAttr(str) {
    return escapeHtml(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// A string argument for an inline handler, quotes included:
//   onclick="fn(${jsArg(name)})"
// Escaped for JavaScript first, then for the surrounding attribute.
function jsArg(value) {
    return escapeAttr(JSON.stringify(String(value ?? '')));
}

// Shared by every page. Guards NaN as well as null/undefined: the page-local
// copies of this had drifted, and whichever script loaded last silently won.
function formatPrice(value) {
    if (value === null || value === undefined || isNaN(Number(value))) return 'N/A';
    return `$${Number(value).toFixed(2)}`;
}

function formatDate(dateStr) {
    if (!dateStr) return 'Never';
    const date = new Date(dateStr);
    return date.toLocaleString();
}

// Relative time formatting
function timeAgo(dateStr) {
    if (!dateStr) return 'Never';
    const now = Date.now();
    const then = new Date(dateStr).getTime();
    const diff = Math.max(0, now - then);
    const sec = Math.floor(diff / 1000);
    if (sec < 60) return 'just now';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const days = Math.floor(hr / 24);
    if (days < 30) return `${days}d ago`;
    const months = Math.floor(days / 30);
    if (months < 12) return `${months}mo ago`;
    return `${Math.floor(months / 12)}y ago`;
}

// Toast notification system
let _toastId = 0;
function pushToast(message, type = 'info', duration = 5000) {
    const stack = document.getElementById('sm-toast-stack');
    if (!stack) return;
    const id = ++_toastId;
    const icons = {
        success: '&#10003;', error: '&#10007;', info: '&#8505;', warning: '&#9888;'
    };
    const el = document.createElement('div');
    el.className = `sm-toast sm-toast-${type}`;
    el.id = `sm-toast-${id}`;
    el.innerHTML = `<span>${icons[type] || ''}</span><span>${escapeHtml(message)}</span><button class="toast-close" onclick="dismissToast(${id})">&times;</button>`;
    stack.appendChild(el);
    if (duration > 0) {
        setTimeout(() => dismissToast(id), duration);
    }
    return id;
}
function dismissToast(id) {
    const el = document.getElementById(`sm-toast-${id}`);
    if (!el) return;
    el.classList.add('removing');
    setTimeout(() => el.remove(), 250);
}
function showError(msg) { return pushToast(msg, 'error', 8000); }
function showSuccess(msg) { return pushToast(msg, 'success'); }
function showInfo(msg) { return pushToast(msg, 'info'); }

// Promise-based confirm dialog (replaces browser confirm())
function smConfirm(message, { title = 'Confirm', okText = 'Delete', okClass = '' } = {}) {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'sm-confirm-overlay';
        overlay.innerHTML = `
            <div class="sm-confirm-box">
                <div class="sm-confirm-title">${escapeHtml(title)}</div>
                <div class="sm-confirm-msg">${escapeHtml(message)}</div>
                <div class="sm-confirm-actions">
                    <button class="sm-confirm-cancel" data-action="cancel">Cancel</button>
                    <button class="sm-confirm-ok ${okClass}" data-action="ok">${escapeHtml(okText)}</button>
                </div>
            </div>`;
        function close(val) {
            overlay.style.opacity = '0';
            setTimeout(() => { overlay.remove(); resolve(val); }, 150);
        }
        overlay.querySelector('[data-action="cancel"]').onclick = () => close(false);
        overlay.querySelector('[data-action="ok"]').onclick = () => close(true);
        overlay.addEventListener('click', e => { if (e.target === overlay) close(false); });
        document.addEventListener('keydown', function esc(e) {
            if (e.key === 'Escape') { document.removeEventListener('keydown', esc); close(false); }
        });
        document.body.appendChild(overlay);
    });
}

// Favicon badge for alert count
const _originalFavicon = document.querySelector('link[rel="icon"][type="image/svg+xml"]')?.href;
function updateFaviconBadge(count) {
    const link = document.querySelector('link[rel="icon"][type="image/svg+xml"]');
    if (!link) return;
    if (!count || count <= 0) {
        if (_originalFavicon) link.href = _originalFavicon;
        return;
    }
    const label = count > 99 ? '99+' : String(count);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
        <defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0ea5e9"/><stop offset="100%" stop-color="#0369a1"/></linearGradient></defs>
        <rect width="100" height="100" rx="20" fill="url(#bg)"/>
        <text x="50" y="58" text-anchor="middle" font-family="Inter,sans-serif" font-weight="700" font-size="50" fill="#fff">$</text>
        <circle cx="78" cy="22" r="22" fill="#dc2626"/>
        <text x="78" y="30" text-anchor="middle" font-family="Inter,sans-serif" font-weight="700" font-size="${label.length > 2 ? 16 : 22}" fill="#fff">${label}</text>
    </svg>`;
    link.href = 'data:image/svg+xml,' + encodeURIComponent(svg);
}


// Merchant label for a product or a bare URL — page copies took different
// argument types (a product object on the dashboard, a URL string on the
// compare page), so this accepts either.
function getMerchant(target) {
    const url = (target && typeof target === 'object') ? target.url : target;
    try {
        return new URL(url).hostname.replace(/^www\./, '');
    } catch (e) {
        const m = (url || '').match(/^https?:\/\/([^\/]+)/i);
        return m ? m[1].replace(/^www\./, '') : '';
    }
}

// Timestamps from the API are UTC; older state entries may lack a zone.
function parseUtcIso(dateStr) {
    if (!dateStr) return null;
    const hasTz = /[zZ]|[\+\-]\d{2}:?\d{2}$/.test(dateStr);
    const d = new Date(hasTz ? dateStr : dateStr + 'Z');
    return isNaN(d.getTime()) ? null : d;
}

function isMobile() {
    return window.innerWidth <= 576;
}

function fontSizeForDevice() {
    return { size: isMobile() ? 12 : 14 };
}
