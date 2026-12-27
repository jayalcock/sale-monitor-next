// Canonical tracking-parameter test, shared by every page that cleans or
// normalizes a product URL.  The values come from domain/tracking_params.py
// via the inject_tracking_params context processor, handed over in the
// #sm-tracking-params JSON island — two templates previously kept their own
// hardcoded lists and had drifted apart, so neither stripped Google's
// gbraid/gad_*.
//
// Params that select a product or its price (dwvar_*, variant, country,
// currency, pid) are deliberately absent and must stay so: stripping them
// changes which item, or which price, the page shows.
const SM_TRACKING_DATA = (function () {
    const el = document.getElementById('sm-tracking-params');
    try {
        return el ? JSON.parse(el.textContent) : { params: [], prefixes: [] };
    } catch (e) {
        console.error('Bad tracking-param data', e);
        return { params: [], prefixes: [] };
    }
})();
const SM_TRACKING_PARAMS = new Set(SM_TRACKING_DATA.params || []);
const SM_TRACKING_PREFIXES = SM_TRACKING_DATA.prefixes || [];
function SM_IS_TRACKING_PARAM(name) {
    const key = String(name || '').toLowerCase();
    return SM_TRACKING_PARAMS.has(key)
        || SM_TRACKING_PREFIXES.some(p => key.startsWith(p));
}
