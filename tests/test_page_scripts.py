"""Run the page scripts under node with a minimal fake DOM."""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")

PRELUDE = r"""
const fs = require('fs'), vm = require('vm');
const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const unesc = s => s.replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
const els = {}, ticks = [], timers = {};
function mk() {
  let text = '', html = '';
  return { style:{}, dataset:{}, classList:{add(){},remove(){}}, addEventListener(){}, remove(){}, appendChild(){},
    set textContent(v){ text = String(v); html = esc(v); }, get textContent(){ return text; },
    set innerHTML(v){ html = v; }, get innerHTML(){ return html; } };
}
let reply = async () => ({ok:true, status:200, json: async()=>[], text: async()=>''});
const ctx = { console:{log(){},error(){}}, URL, URLSearchParams, AbortSignal, Promise,
  document:{ getElementById:id=>els[id]||(els[id]=mk()), createElement:mk, addEventListener(){}, querySelector:()=>null, querySelectorAll:()=>[], hidden:false, body:mk() },
  window:{ innerWidth:900, addEventListener(){}, location:{search:''} },
  localStorage:{getItem:()=>null,setItem(){}}, setTimeout(){}, clearTimeout(){},
  setInterval:f=>{ticks.push(f); return ticks.length;}, clearInterval:i=>{timers[i]=true;},
  fetch:(...a)=>reply(...a) };
vm.createContext(ctx);
const load = n => vm.runInContext(fs.readFileSync('src/sale_monitor/web/static/js/'+n,'utf8'), ctx);
const settle = () => new Promise(r => setTimeout(r, 20));
const out = v => process.stdout.write(JSON.stringify(v));
"""

EVIL = "Fox 27.5\" 'x' \\ <img src=x onerror=alert(1)>"


def run(script):
    r = subprocess.run(["node", "-e", PRELUDE + script], capture_output=True,
                       text=True, timeout=30)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


HANDLERS = r"""
load('app.js'); load('index.js');
const calls = [];
for (const f of ['markPurchased','deleteProduct','checkPrice','deleteGroup','checkGroupPrices'])
  ctx[f] = (...a) => calls.push([f, ...a.filter(x => x === null || typeof x !== 'object')]);
const press = html => { for (const m of html.matchAll(/onclick="([^"]*)"/g)) { const c = unesc(m[1]); if (!/toggleGroupRows/.test(c)) vm.runInContext(c, ctx); } };
"""


@pytest.mark.parametrize("fn", ["renderProductCard", "renderProductRow"])
def test_product_buttons_survive_any_name(fn):
    p = json.dumps({"name": EVIL, "url": "https://a.com/o'b", "current_price": 5,
                    "currency": "CAD", "enabled": True, "tags": []})
    got = run(HANDLERS + f"const h = ctx.{fn}({p}); press(h); out({{h, calls}});")
    assert ["markPurchased", "https://a.com/o'b", EVIL, 5, "CAD"] in got["calls"]
    assert ["deleteProduct", "https://a.com/o'b", EVIL] in got["calls"]
    assert "<img src=x" not in got["h"]


@pytest.mark.parametrize("fn", ["renderGroupCard", "renderGroupParentRow"])
def test_group_buttons_survive_any_name(fn):
    item = {"name": EVIL, "url": "https://a.com/1", "current_price": 5,
            "price_in_base": 5, "currency": "CAD"}
    g = json.dumps({"group_key": "K\"'1", "items": [item, dict(item, url="https://b.com/1")]})
    got = run(HANDLERS + f"const h = ctx.{fn}({g}); press(h); out({{h, calls}});")
    names = [c[2] for c in got["calls"] if c[0] in ("markPurchased", "deleteProduct", "deleteGroup")]
    assert names and set(names) == {EVIL}
    assert ["checkGroupPrices", "K\"'1"] in got["calls"]
    assert "<img src=x" not in got["h"]


def test_compare_page_escapes_scraped_values():
    items = [{"name": EVIL, "url": f"https://{h}.com/'\"", "currency": "CAD",
              "current_price": 1, "price_in_base": 1, "removable": h == "a"} for h in "ab"]
    groups = json.dumps([{"group_key": "k", "identifiers": {"sku": EVIL, "mpn": 7}, "items": items}])
    pair = json.dumps([{"nameA": EVIL, "urlA": "https://a.com/'\"", "nameB": EVIL, "urlB": "https://b.com/"}])
    got = run(f"""
      load('app.js');
      reply = async u => ({{ok:true, json: async()=> u.includes('groups') ? {groups} : u.includes('suggest') ? {pair} : []}});
      load('compare.js');
      settle().then(() => {{
        const calls = []; ctx.unlinkProduct = u => calls.push(u); ctx.linkPair = (...a) => calls.push(a);
        const h = els.groupsContainer.innerHTML + els.suggestionsContainer.innerHTML;
        for (const m of h.matchAll(/onclick="([^"]*)"/g)) vm.runInContext(unesc(m[1]), ctx);
        out({{h, calls}});
      }});""")
    assert "<img src=x" not in got["h"] and "SKU:" in got["h"]
    assert "https://a.com/'\"" in got["calls"]
    assert ["https://a.com/'\"", "https://b.com/"] in got["calls"]
    # Only products that unlinking would really remove get the button
    assert got["h"].count("Remove from group") == 1


def test_webhook_controls_survive_any_name():
    hooks = json.dumps([{"name": EVIL, "type": "discord", "url": 'https://h.com/"x', "enabled": True}])
    got = run(f"""
      load('app.js'); load('settings.js');
      const calls = []; ctx.testChannel = n => calls.push(n);
      ctx.renderWebhooks({hooks}); ctx.renderDefaultChannels({{webhooks: {hooks}, default_channels: []}});
      const h = els['webhooks-list'].innerHTML, d = els['default-channels'].innerHTML;
      for (const m of h.matchAll(/onclick="(testChannel[^"]*)"/g)) vm.runInContext(unesc(m[1]), ctx);
      const values = [...(h + d).matchAll(/value="([^"]*)"/g)].map(m => unesc(m[1]));
      out({{h, calls, values}});""")
    assert got["calls"] == [EVIL]
    assert got["values"].count(EVIL) == 2 and 'https://h.com/"x' in got["values"]


def test_default_channel_ticks_survive_webhook_edits():
    got = run("""
      load('app.js'); load('settings.js');
      let hooks = [{name:'A', type:'discord'}, {name:'B', type:'slack'}];
      const boxes = () => [...els['default-channels'].innerHTML.matchAll(/value="([^"]*)"[^>]*>/g)]
        .map(m => ({value: m[1], checked: / checked/.test(m[0])}));
      const ticked = () => boxes().filter(b => b.checked).map(b => b.value);
      ctx.document.querySelectorAll = s => s.startsWith('#default-channels') ? boxes() : [];
      ctx.collectWebhooks = () => hooks.map(h => ({...h}));
      ctx.renderWebhooks = w => { hooks = w; };
      ctx.document.getElementById = id => els[id] || (els[id] = Object.assign(mk(), {value: ''}));
      ctx.renderDefaultChannels({webhooks: hooks, default_channels: ['B']});
      const r = {start: ticked()};
      ctx.addWebhook(); r.added = ticked(); r.boxes = boxes().length;
      hooks[1].name = 'B2'; r.saved = ctx.collectFormData().default_channels;
      ctx.refreshDefaultChannels(); r.renamed = ticked();
      ctx.removeWebhook(0); r.removedOther = ticked();
      ctx.removeWebhook(0); r.removedTicked = ticked(); out(r);""")
    assert got == {"start": ["B"], "added": ["B"], "boxes": 4, "saved": ["B2"],
                   "renamed": ["B2"], "removedOther": ["B2"], "removedTicked": []}


def test_poll_survives_a_server_error():
    got = run("""
      load('app.js'); load('index.js'); ctx.doFullRefresh = () => {};
      const toasts = []; ctx.showSuccess = m => toasts.push(m); ctx.showError = m => toasts.push(m);
      const btn = mk(); btn.disabled = true; const before = ticks.length;
      ctx.pollCheckAll(btn, 'j', 'Update All'); const tick = ticks[before];
      (async () => {
        reply = async () => ({ok:false, status:500, json: async()=>({error:'x'})});
        tick(); await settle(); const mid = {disabled: btn.disabled, toasts: toasts.length};
        reply = async () => ({ok:true, status:200, json: async()=>({status:'done', updated:3, failed:0})});
        tick(); await settle(); out({mid, disabled: btn.disabled, toasts});
      })();""")
    assert got["mid"] == {"disabled": True, "toasts": 0}
    assert got["disabled"] is False
    assert got["toasts"] == ["Updated 3 product(s); 0 failed."]


def test_page_scripts_load_after_the_shared_one():
    """Page scripts use app.js helpers as soon as they run."""
    for tpl in Path("src/sale_monitor/web/templates").glob("*.html"):
        if tpl.name == "base.html":
            continue
        html = tpl.read_text()
        extra = html.partition("{% block extra_scripts %}")[2]
        for tag in re.findall(r"asset\('js/[^']+'\)", html):
            assert tag in extra, f"{tpl.name}: {tag} is outside extra_scripts"


@pytest.mark.parametrize("threshold,shown", [(None, "N/A"), (15, "15%")])
def test_product_page_discount_threshold(threshold, shown):
    p = json.dumps({"name": "P", "url": "https://a.com/p", "current_price": 5,
                    "currency": "CAD", "discount_threshold": threshold, "enabled": True})
    got = run(f"""
      load('app.js'); load('product-detail.js'); ctx.setupNavigation = () => {{}};
      reply = async u => ({{ok: true, json: async () => u.includes('/api/products') ? [{p}] : [],
                           headers: {{get: () => ''}}}});
      ctx.loadProductInfo('https://a.com/p');
      settle().then(() => out(els['current-status']?.innerHTML || ''));""")
    assert f"Discount Threshold:</strong> {shown}</p>" in got


RETAILERS = r"""
ctx.RESOLVED_URL = 'https://a.com/1'; ctx.getUrlParameter = () => null;
load('app.js'); load('retailers.js');
const sent = [], toasts = [];
ctx.showError = m => toasts.push(m); ctx.showSuccess = m => toasts.push(m);
let status = {}, fail = {};
reply = async (url, o) => {
  if (o) sent.push([url, JSON.parse(o.body)]);
  const bad = o && fail[url];
  return {ok: !bad, status: bad ? 500 : 200, json: async () => bad ? {error: bad} : (o ? {status: 'running', success: true} : status)};
};
const body = () => els['retailers-body'].innerHTML;
"""


def _candidate(**kw):
    return {"url": "https://b.com/o'b", "name": EVIL, "reason": EVIL, "retailer": "b.com",
            "price": 5, "currency": "USD", "price_in_base": 7, "base_currency": "CAD",
            "match": "barcode", "tracked": False, **kw}


def _done(*candidates, group=None):
    return json.dumps({"status": "done", "finished_at": "2026-01-01T00:00:00+00:00",
                       "group": group, "candidates": list(candidates)})


def test_retailer_results_are_escaped_and_only_priced_ones_can_be_tracked():
    data = _done(_candidate(), _candidate(price=None), _candidate(tracked=True))
    got = run(RETAILERS + f"(async () => {{ status = {data}; await ctx.openRetailerDialog('https://a.com/1'); out({{h: body(), sent}}); }})();")
    assert got["sent"] == []  # a stored result must not start a paid search
    assert "<img src=x" not in got["h"]
    assert got["h"].count("trackRetailer(") == 1
    assert "$5.00 USD (~$7.00 CAD)" in got["h"] and "could not be read" in got["h"]


def test_first_open_starts_one_search():
    got = run(RETAILERS + "(async () => { status = {status:'idle'}; await ctx.openRetailerDialog('https://a.com/1'); out({h: body(), sent}); })();")
    assert got["sent"] == [["/api/product/find-retailers", {"url": "https://a.com/1"}]]
    assert "Searching the web" in got["h"]


@pytest.mark.parametrize("group, fail, calls, toast", [
    (None, {}, ["/api/product/add", "/api/compare/link"], "Now tracking"),
    ("lights", {}, ["/api/product/add"], "Now tracking"),
    (None, {"/api/product/add": "exists"}, ["/api/product/add"], "Could not add it: exists"),
    (None, {"/api/compare/link": "x"}, ["/api/product/add", "/api/compare/link"], "but not grouped"),
])
def test_tracking_a_retailer(group, fail, calls, toast):
    got = run(RETAILERS + f"""(async () => {{ status = {_done(_candidate(), group=group)};
      await ctx.openRetailerDialog('https://a.com/1'); fail = {json.dumps(fail)};
      await ctx.trackRetailer(0); out({{sent, toasts}}); }})();""")
    assert [c[0] for c in got["sent"]] == calls
    assert got["sent"][0][1]["group"] == group
    assert got["sent"][0][1]["currency"] == "USD"
    assert toast in got["toasts"][0]
