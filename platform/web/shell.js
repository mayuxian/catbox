// CatBox 的外壳：左边项目树，中间选中项目的那段对话，右边它的界面、文件、服务。
// 对话页是对话服务那边的（/term/chat），这里只管开框；换 Agent、换模型经 postMessage 和它说（和对话页的约定见 platform/agent/chat.js）：
// 这边给 { catbox: 'tune', models, tunes, image, agent, model, effort } 和 { catbox: 'usage', … }，那边选了回 { catbox: 'pick', agent, model, effort }，
// 生图选了回 { catbox: 'image', agent }。
import { androidBridge, nativeHas, nativeSync } from '/android-bridge.js';
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const reportUiError = (source, error, detail = '') => {
  const message = String(error?.message || error || '界面发生错误').slice(0, 1200);
  const stack = String(error?.stack || detail || '').slice(0, 3000);
  let curId = 'catbox'; try { if (typeof pick === 'string' && pick) curId = pick; } catch { /* 尚未初始化 */ }
  void fetch('/api/dev/logs/report', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Catbox': '1' }, body: JSON.stringify({ id: curId, source, message, detail: stack }) }).catch(() => {});
};
window.addEventListener('error', e => reportUiError('页面脚本', e.error || e.message, `${e.filename || ''}:${e.lineno || 0}:${e.colno || 0}`));
window.addEventListener('unhandledrejection', e => reportUiError('异步脚本', e.reason));
// timeout（毫秒）：到点还没回来就算没连上（网络半断时请求可能一直挂着不回）
const api = async (path, body, { timeout = 0 } = {}) => {
  let r;
  const lost = e => e instanceof TypeError || e?.name === 'TimeoutError';
  try { r = await fetch(path, { ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Catbox': '1' }, body: JSON.stringify(body) } : {}), ...(timeout ? { signal: AbortSignal.timeout(timeout) } : {}) }); }
  // 连不上（主服务在重启、网断了）不算出错：外壳自己会等它回来，不记进错误日志
  catch (e) { if (path !== '/api/dev/logs/report' && !lost(e)) reportUiError('请求失败', e, path); throw lost(e) ? new Error('没连上，稍后再试') : e; }
  const j = await r.json().catch(e => {
    if (lost(e) || e?.name === 'AbortError') throw new Error('没连上，稍后再试');
    return {};
  });
  if (!r.ok) { const e = new Error(j.error || `出错了（${r.status}）`); if (path !== '/api/dev/logs/report') reportUiError('请求失败', e, `${path} · HTTP ${r.status}`); throw e; }
  return j;
};
// 外壳自己整页重载（换语言、有更新）：手机上记下停在哪一栏，重载完回到那一栏，不一律翻回对话
const reloadHere = () => { try { sessionStorage.setItem('catbox.pane', JSON.stringify({ pane: document.body.dataset.pane || '', at: Date.now() })); } catch { /* 存不了就算了 */ } location.reload(); };
const paneBefore = (() => { try { const v = JSON.parse(sessionStorage.getItem('catbox.pane') || 'null'); sessionStorage.removeItem('catbox.pane'); return v && Date.now() - v.at < 30000 && ['left', 'mid', 'right'].includes(v.pane) ? v.pane : ''; } catch { return ''; } })();
const keep = { get: (k, d) => { try { return JSON.parse(localStorage.getItem(`catbox.${k}`)) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(`catbox.${k}`, JSON.stringify(v)); } catch { /* 存不了就算了 */ } } };
// 统一数据事件推送（SSE）：由外壳独占一条 /api/events 长连接，经 BroadcastChannel 分发给所有同源子框，避免占满浏览器 HTTP/1.1 6 条同源连接上限导致发消息卡死
const eventBus = 'BroadcastChannel' in window ? new BroadcastChannel('catbox-events') : null;
if (typeof EventSource !== 'undefined') {
  const es = new EventSource('/api/events');
  // 连接断过又连上：中间漏掉的事件不会补发，左栏马上对一次，每种事件给各页面补一个，让它们重取
  let esOpened = false;
  const TOPICS = ['schedules', 'procs', 'devices', 'skills', 'usage', 'agent-update', 'self-update', 'android-update', 'maintenance', 'tree', 'todos', 'tests', 'commits', 'inventory', 'logs', 'connections', 'context', 'tools', 'theme', 'relaunch'];
  es.addEventListener('open', () => {
    if (esOpened) { if (booted) void loadTree(); void checkTriage(); for (const topic of TOPICS) if (topic !== 'relaunch') eventBus?.postMessage({ topic, data: { again: true } }); }
    esOpened = true;
  });
  for (const topic of TOPICS) {
    es.addEventListener(topic, e => {
      let d = {};
      try { d = JSON.parse(e.data || '{}'); } catch { /* 忽略 */ }
      eventBus?.postMessage({ topic, data: d });
      if (topic === 'usage') {
        if (d.agent === 'models') { if (pick) void loadAgent(pick); return; }
        void tellUsage(); return;
      }
      // 手机、浏览器里点了「重启猫窝」：电脑上的 Mac 外壳退出再打开（别处问过了，这里不再问）
      if (topic === 'relaunch') { if (ownRelaunch()) void window.catbox.relaunch(); return; }
      if (topic === 'tree') void loadTree();
      if (topic === 'todos') void checkTriage();
      // 别的设备改了皮肤、语言：皮肤原地换；语言整个重新载入（地址里带 ?lang= 的照地址）
      if (topic === 'theme') { if (d.lang && d.lang !== window.CATBOX_LANG && !new URLSearchParams(location.search).get('lang')) reloadHere(); else void skin(); }
    });
  }
}
// 确认 / 提示框用页面自己的 <dialog>，不用浏览器原生的 confirm/alert（Mac 外壳里原生弹窗关掉后容易弄丢输入框的键盘焦点）
// 前一个还开着又来一个：前一个当「否」先了结（不然它那边一直等着），再开新的
let noticeEnd = null;
function notice(msg, askYes = false, opt) {
  if (askYes && opt?.skipKey && keep.get(opt.skipKey, false)) return Promise.resolve(true);
  return new Promise(resolve => {
    const d = $('notice'), no = $('notice-no'), yes = $('notice-yes'), box = $('notice-opt'), chk = $('notice-check');
    if (d.open) { noticeEnd?.('no'); if (d.open) d.close(); }
    let settled = false;
    const finish = val => {
      if (settled) return;
      settled = true;
      if (val === 'yes' && opt?.skipKey && chk?.checked) keep.set(opt.skipKey, true);
      if (d.open) d.close(val);
      if (noticeEnd === finish) noticeEnd = null;
      resolve(val === 'yes');
    };
    noticeEnd = finish;
    $('notice-msg').textContent = String(msg || '');
    if (box && chk) {
      const showOpt = !!(askYes && opt?.skipKey);
      box.hidden = !showOpt;
      chk.checked = false;
      if (showOpt) $('notice-opt-text').textContent = opt.skipText || '不再提醒';
    }
    no.hidden = !askYes;
    no.onclick = () => finish('no');
    d.returnValue = '';
    d.querySelector('form').onsubmit = e => { e.preventDefault(); finish(e.submitter?.value || 'yes'); };
    d.oncancel = e => { e.preventDefault(); finish('no'); };
    // close 事件是事后才到的：前一个关掉时的那一下到这里时新的已经开着了，不算这个的
    d.onclose = () => { if (!d.open) finish(d.returnValue); };
    d.showModal();
    yes.focus();
  });
}
const sayAlert = msg => notice(msg, false);
const sayConfirm = (msg, opt) => notice(msg, true, opt);
// 设置里的重启：「重启猫窝」让电脑上的猫窝 App 退出、停掉服务再自动打开——在 Mac 外壳里直接做，手机、浏览器里经服务通知电脑上开着的外壳（relaunch 事件）；
// 「重启服务」只让电脑把服务全部停掉再起来，App 不动。都先问一声
const ownRelaunch = () => typeof window.catbox?.relaunch === 'function';
window.catboxRelaunch = async (what = 'app') => {
  if (what === 'app' && ownRelaunch()) {
    if (!(await sayConfirm('重启猫窝？会先退出、停掉本机服务，再自动打开；正在干活的对话会被打断，打开后接着做。'))) return false;
    await window.catbox.relaunch();
    return true;
  }
  const ask = what === 'app'
    ? '重启电脑上的猫窝？电脑上的 App 会退出、停掉服务再自动打开，要一会儿；正在干活的对话会被打断，打开后接着做。电脑上的 App 没开着就只重启服务。'
    : '重启服务？会把电脑上的猫窝服务全部停掉再起来，要一会儿；正在干活的对话会被打断，起来后接着做。';
  if (!(await sayConfirm(ask))) return false;
  const r = await fetch('/api/system/restart', { method: 'POST', headers: { 'X-Catbox': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ what }) }).catch(() => null);
  if (!r?.ok) { sayAlert('没重启成功：连不上电脑'); return false; }
  return true;
};
// 在 Mac 外壳里（红绿灯嵌进页面）：给红绿灯让位置、顶上当拖动条；有系统标题栏的外壳（Windows）带 CatboxFramed，不用
if (/CatboxApp/.test(navigator.userAgent) && !/CatboxFramed|CatboxOverlay/.test(navigator.userAgent)) document.documentElement.classList.add('app');
// 在 Windows 外壳里（CatboxOverlay：没有系统标题栏，最小化、最大化、关闭浮在右上角）：页面最顶上垫一条拖动条，染顶栏的颜色，那串爪印挪到这条上
if (/CatboxOverlay/.test(navigator.userAgent)) {
  document.documentElement.classList.add('wco');
  const strip = document.createElement('div'); strip.className = 'wtop'; strip.setAttribute('aria-hidden', 'true');
  strip.append(Object.assign(document.createElement('div'), { className: 'wpaws' }));
  document.body.prepend(strip);
}
// 全屏时没有红绿灯：Mac 外壳进出全屏时调它（窗口拉满整块屏幕不算全屏，红绿灯还在）
window.catboxFull = on => document.documentElement.classList.toggle('full', !!on);
let themeMode = 'system';
const dark = matchMedia('(prefers-color-scheme: dark)');
const light = matchMedia('(prefers-color-scheme: light)');
const tone = () => (themeMode === 'dark' ? 'dark' : themeMode === 'light' ? 'light' : (light.matches ? 'light' : 'dark'));
const curLang = () => (window.catboxLang === 'en' ? 'en' : 'zh');
const boundFullEsc = new WeakSet();
function bindFullEsc(frame) {
  if (!frame || frame.tagName !== 'IFRAME') return false;
  try {
    const win = frame.contentWindow;
    if (!win) return false;
    void win.document; // 跨域会在这里抛 SecurityError，返回 false
    if (!boundFullEsc.has(win)) {
      boundFullEsc.add(win);
      win.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
        if (!fullView || popup.open || document.querySelector('dialog[open]') || !$('menu').hidden) return;
        setFull(false);
      });
    }
    return true;
  } catch { return false; }
}
function syncFrameTone(frame) {
  if (!frame) return;
  const t = tone(), lg = curLang();
  try {
    const doc = frame.contentDocument;
    // 浅色也明说 light：页面常写「系统深色且没说 light 就变深」，删掉就落回系统的深色
    if (doc?.documentElement) doc.documentElement.dataset.mode = t;
    frame.contentWindow?.catboxTone?.(t);
  } catch { /* 跨域 iframe 改走 postMessage 同步 */ }
  if (frame.closest?.('#views')) bindFullEsc(frame);
  try {
    frame.contentWindow?.postMessage({ catbox: 'tone', tone: t }, '*');
    frame.contentWindow?.postMessage({ catbox: 'lang', lang: lg }, '*');
  } catch { /* 忽略 */ }
}
function syncAllTones() {
  for (const f of document.querySelectorAll('#talks iframe, #views iframe, #popup-frame')) syncFrameTone(f);
}
// 皮肤（浅色 / 深色）：重新拿一次 /theme.css；在 Mac 应用里把整个窗口（连同项目界面）切过去，并主动同步给所有同源子框。皮肤页改了会广播过来
async function skin() {
  $('theme').href = `/theme.css?t=${Date.now()}`;
  const { mode } = await fetch('/api/theme').then(r => r.json()).catch(() => ({}));
  themeMode = mode || 'system';
  window.catbox?.setTheme?.(themeMode);
  nativeSync('ui.setTheme', { mode: themeMode });
  syncAllTones();
}
dark.addEventListener('change', syncAllTones);
light.addEventListener('change', syncAllTones);
// 换了界面语言：整个重新载入（项目界面、对话页跟着）
new BroadcastChannel('catbox-theme').onmessage = e => (e.data === 'lang' ? reloadHere() : void skin());
void skin();
// 手机：窄的，或者触屏又很矮（手机横过来）——手机横竖都走手机布局，不切到电脑三栏
const narrow = matchMedia('(max-width: 760px), (pointer: coarse) and (max-height: 500px)');
let fullView = null; // 正在全屏的那一页（见 setFull）

let nodes = [], pick = keep.get('pick', 'catbox');
const closed = new Set(keep.get('closed', []));
const seenDone = keep.get('seenDone', {});
const markSeen = (id, at) => {
  if (!id || !at) return;
  const n = byId(id);
  const local = Math.max(seenDone[id] || 0, n?.seenAt || 0);
  if (local >= at) {
    if ((seenDone[id] || 0) < local) { seenDone[id] = local; keep.set('seenDone', seenDone); }
    if (n && (n.seenAt || 0) < at) void api('/api/chat/seen', { id, at }).catch(() => {});
    return;
  }
  seenDone[id] = at;
  keep.set('seenDone', seenDone);
  if (n) n.seenAt = Math.max(n.seenAt || 0, at);
  void api('/api/chat/seen', { id, at }).catch(() => {});
};
// 左栏状态：干活中（run）只扫光不亮黄点；等用户确认（ask）或后台刚干完待看（done 且跨端均未读）才亮黄点
const phaseOf = n => {
  if (!n) return '';
  if (n.phase === 'run') return 'run';
  if (n.phase === 'ask') return 'ask';
  const readAt = Math.max(seenDone[n.id] || 0, n.seenAt || 0);
  if (n.phase === 'done' && n.doneAt > readAt && n.id !== pick) return 'done';
  return '';
};
const byId = id => nodes.find(n => n.id === id);
// 收起的对话下面藏着的子孙在忙：只让个数胶囊动，这一行自己的名字和底色不动（那是留给它自己忙的）。前台在干活 = 胶囊底色流光，只后台忙 = 数字黄色轻轻起伏
const updateKidCount = (cnt, id, count) => {
  if (!cnt.firstElementChild) cnt.append(el('span'));
  cnt.firstElementChild.textContent = String(count);
  const under = nodes.filter(k => k.id.startsWith(`${id}.`));
  const busy = [];
  if (under.some(k => k.phase === 'run')) busy.push('run');
  if (under.some(k => k.bg)) busy.push('bg');
  if (busy.length) cnt.dataset.kids = busy.join(' '); else delete cnt.dataset.kids;
};
const kidsOf = id => nodes.filter(n => n.parent === id);
// 列表滚下去了：伸到「猫窝」那一行里的 8px 裁掉（shell.css），回到顶上再露出第一行的猫耳
$('tree').addEventListener('scroll', e => e.currentTarget.toggleAttribute('data-scrolled', e.currentTarget.scrollTop > 0), { passive: true });

// 左栏搜索列出名字匹配的对话和上级，搜索时展开折叠的分支，不分大小写和全角半角。
let treeQ = '';
let showHidden = keep.get('showHidden', true) !== false;
const foldQ = s => String(s || '').normalize('NFKC').toLowerCase();
function searchHits() {
  const q = foldQ(treeQ).trim();
  if (!q) return null;
  const show = new Set();
  for (const n of nodes) {
    if (n.id === 'catbox' || (!showHidden && n.hidden) || !foldQ(n.name).includes(q)) continue;
    for (let p = n; p && p.id !== 'catbox'; p = byId(p.parent)) show.add(p.id);
  }
  return show;
}
// 名字里对上的那几个字加底色
function markLabel(label, name) {
  const q = foldQ(treeQ).trim();
  if (!q) return;
  const at = foldQ(name).indexOf(q);
  if (at < 0 || foldQ(name).length !== name.length) return;   // 折过以后长度变了（全角、合字）就不标，免得标错位置
  label.textContent = '';
  label.append(name.slice(0, at), el('mark', '', name.slice(at, at + q.length)), name.slice(at + q.length));
}

// —— 左栏：树 ——
// 收起的对话：下面有在等回答、干完没看的，这一行替它亮黄点（data-under）。跟自己的状态分开记：自己在忙、点开自己，都不该把下级的点弄没
const kidsWait = id => nodes.some(k => k.id !== pick && k.id.startsWith(`${id}.`) && ['ask', 'done'].includes(phaseOf(k)));
function drawTree() {
  const box = $('tree'), at = box.scrollTop;
  box.textContent = '';
  const hits = searchHits();
  const hidden = n => { if (!showHidden && n.hidden) return true; if (hits) return !hits.has(n.id); for (let p = byId(n.parent); p; p = byId(p.parent)) if (closed.has(p.id)) return true; return false; };
  // 「平台」不进树：在左栏最顶上，标志加名字
  const home = byId('catbox'), top = $('home');
  top.hidden = !home;
  if (home) {
    top.querySelector('.hname').textContent = home.name;
    const nextPhase = phaseOf(home);
    if ((top.dataset.phase || '') !== nextPhase) {
      if (nextPhase) top.dataset.phase = nextPhase; else top.removeAttribute('data-phase');
    }
    if (pick === 'catbox') top.setAttribute('aria-current', 'true'); else top.removeAttribute('aria-current');
    if (home.bg) top.dataset.bg = '1'; else delete top.dataset.bg;
    markPicked(top, 'catbox');
    // 猫窝下面也能有自己的子项目（个人数据，在 projects/猫窝/ 下）：和别的一级项目一样，点右边小箭头收起/展开，收起时带个数、替下面亮黄点
    const homeKids = kidsOf('catbox').length, homeShut = closed.has('catbox');
    let cnt = top.querySelector('.count');
    if (homeKids && homeShut) { if (!cnt) { cnt = el('span', 'count'); top.querySelector('.hname').after(cnt); } updateKidCount(cnt, 'catbox', homeKids); } else cnt?.remove();
    if (homeKids) top.setAttribute('aria-expanded', String(!homeShut)); else top.removeAttribute('aria-expanded');
    top.onclick = () => {
      // 手机上选中了就直接切到对话（先顺滑切栏，动画落定再加载/唤醒对话，随后错峰预加载右栏）
      if (pick !== 'catbox') {
        if (narrow.matches) { choose('catbox', true, { deferMid: true }); slide('mid', false, () => { if (pick === 'catbox' && !byId('catbox')?.missing) { talkFrame('catbox'); void loadAgent('catbox'); scheduleRight(); } }); }
        else choose('catbox', true);
        return;
      }
      if (narrow.matches) slide('mid');
    };
    // 展开收起只归右边的小箭头（和菜单里的「展开下级 / 收起下级」）：点名字只管打开，不再一个点击两用
    const hc = $('homecaret');
    hc.hidden = !homeKids;
    if (homeKids) { hc.setAttribute('aria-expanded', String(!homeShut)); hc.setAttribute('aria-label', homeShut ? '展开下级' : '收起下级'); }
    hc.onclick = () => foldChat('catbox');
    top.oncontextmenu = e => { e.preventDefault(); menu('catbox', e.clientX, e.clientY); };
  }
  for (const n of nodes) {
    if (hidden(n) || n.id === 'catbox') continue;
    const row = el('div', 'node');
    row.style.setProperty('--d', n.depth); row.dataset.depth = n.depth; row.dataset.id = n.id;
    const p = phaseOf(n);
    if (p) row.dataset.phase = p;
    if (n.bg) row.dataset.bg = '1';
    if (n.missing) row.dataset.missing = '1';
    if (n.id === pick) row.setAttribute('aria-current', 'true');
    markPicked(row, n.id);
    // 点名字只管打开（手机上已选中的再点滑到对话栏）；有下级的在右边放小箭头，点它展开收起
    const kids = kidsOf(n.id).length, shut = !hits && closed.has(n.id);
    const name = el('button', 'name'); name.type = 'button';
    // 每一层都在名字左边显示模板图标（没模板的是空纸箱）；分了组的（草稿、定时、已发布）在图标右下角挂一个角标
    const icon = treeIcon(n, iconOf(n)), badge = n.group && GROUP_BADGES[n.group];
    if (badge) {
      const wrap = el('span', 'iconwrap'), b = el('span', 'gbadge');
      b.dataset.group = badge[0]; b.title = n.group; b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${badge[1]}</svg>`;
      wrap.append(icon, b); name.append(wrap);
    } else name.append(icon);
    const label = el('span', 'label', n.name); label.translate = false; markLabel(label, n.name); name.append(label);
    if (n.hidden) {
      row.classList.add('is-hidden');
      const lk = el('span', 'hlock');
      lk.title = window.catboxT ? window.catboxT('无痕模式：不备份、归档即删') : '无痕模式：不备份、归档即删';
      lk.setAttribute('aria-hidden', 'true');
      lk.innerHTML = '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
      name.append(lk);
    }
    if (n.pinned) { const pin = el('span', 'pin'); pin.setAttribute('aria-hidden', 'true'); pin.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 3h6l-1 6 4 4v2h-5v6l-1 1-1-1v-6H5v-2l4-4z"/></svg>'; name.append(pin); }
    // 别的分组（没有角标的）：靠这一行右边标一个小字，不另画分隔
    if (n.group && !badge) { const t = el('span', 'tag', n.group); t.dataset.group = n.group; name.append(t); }
    name.setAttribute('aria-label', `${n.group ? `${n.group}：` : ''}${n.name}${kids && shut ? `（折叠了 ${kids} 个）` : ''}`);
    if (kids && shut) { const cnt = el('span', 'count'); updateKidCount(cnt, n.id, kids); name.append(cnt); }
    if (kids) name.setAttribute('aria-expanded', String(!shut));
    let hold = 0, held = false, sx = 0, sy = 0;
    row.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
      held = false; sx = e.clientX; sy = e.clientY;
      clearTimeout(hold);
      hold = setTimeout(() => { held = true; nativeSync('haptic.impact'); navigator.vibrate?.(15); menu(n.id, sx, sy); }, 450);
    });
    row.addEventListener('pointermove', e => { if (hold && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) { clearTimeout(hold); hold = 0; } });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) row.addEventListener(ev, () => { clearTimeout(hold); hold = 0; });
    name.onclick = () => {
      if (held) { held = false; return; }
      if (pick !== n.id) {
        if (narrow.matches) { choose(n.id, true, { deferMid: true }); slide('mid', false, () => { if (pick === n.id && !byId(n.id)?.missing) { talkFrame(n.id); void loadAgent(n.id); scheduleRight(); } }); }
        else choose(n.id, true);
        return;
      }
      if (narrow.matches) slide('mid');
    };
    row.oncontextmenu = e => { e.preventDefault(); e.stopPropagation(); menu(n.id, e.clientX, e.clientY); };
    if (!hits) bindTreeDrag(row, n);
    row.append(name);
    if (kids && !hits) {
      const caret = el('button', 'caret'); caret.type = 'button';
      caret.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
      caret.setAttribute('aria-expanded', String(!shut));
      caret.setAttribute('aria-label', shut ? '展开下级' : '收起下级');
      caret.onclick = e => { e.stopPropagation(); foldChat(n.id); };
      row.append(caret);
    }
    row.append(el('span', 'dot'));
    box.append(row);
  }
  // 最底下一行：加一个最上层的对话（搜的时候换成「没有对上的对话」或什么都不放）
  if (hits && !hits.size) box.append(el('div', 'noresult', '没有对上的对话'));
  if (!hits) { const add = el('button', 'addroot', '+ 新对话'); add.type = 'button'; add.onclick = () => addChat(''); bindTreeTailDrop(add); box.append(add); }
  const foot = document.querySelector('.leftfoot');
  if (foot) {
    const anyHidden = nodes.some(n => n.hidden);
    let th = $('toggle-hidden');
    if (anyHidden && !th) {
      th = el('button', 'hidden-btn'); th.id = 'toggle-hidden'; th.type = 'button';
      th.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="3"/></svg><span></span>';
      th.addEventListener('click', toggleHidden);
      foot.append(th);
    } else if (!anyHidden && th) {
      th.remove(); th = null;
    }
    if (th) {
      th.setAttribute('aria-pressed', String(!showHidden));
      const sp = th.querySelector('span');
      if (sp) sp.textContent = showHidden ? '藏起' : '显示无痕';
      th.title = window.catboxT ? window.catboxT(showHidden ? '一键藏起无痕对话（⌘⇧H）' : '显示无痕对话（⌘⇧H）') : (showHidden ? '一键藏起无痕对话（⌘⇧H）' : '显示无痕对话（⌘⇧H）');
    }
  }
  syncDots();
  box.scrollTop = at;
  glowChars();
}
function toggleHidden() {
  showHidden = !showHidden;
  keep.set('showHidden', showHidden);
  if (!showHidden && byId(pick)?.hidden) {
    dropTalk(pick); dropViews(pick);
    choose('catbox', true);
  }
  drawTree();
}
// —— 左栏拖拽排序与跨层级改变从属关系 ——
let dragId = '', dropHint = null;
function clearDropHint() {
  if (!dropHint) return;
  dropHint.el?.classList.remove('drop-before', 'drop-after', 'drop-inside', 'drop-deny');
  dropHint = null;
}
function canDropNode(id, targetParent, beforeId) {
  const n = byId(id);
  if (!n || id === 'catbox') return false;
  const tp = String(targetParent || '');
  if (beforeId === 'catbox') return false;
  if (tp === id || tp.startsWith(`${id}.`)) return false;
  const p = tp ? byId(tp) : null;
  if (tp && !p) return false;
  const sub = nodes.filter(x => x.id === id || x.id.startsWith(`${id}.`));
  const subDepth = sub.reduce((mx, x) => Math.max(mx, x.depth - n.depth), 0);
  if ((p ? p.depth + 1 : 0) + subDepth > 8) return false;
  const cross = tp !== n.parent;
  if (cross) {
    if (Array.isArray(n.tplRequires) && n.tplRequires.length && (!p || !n.tplRequires.includes(p.template))) return false;
    if (n.tplLimit > 0) {
      const count = nodes.filter(x => x.parent === tp && x.template === n.template).length;
      if (count >= n.tplLimit) return false;
    }
  } else {
    const sibs = nodes.filter(x => x.parent === tp && x.id !== 'catbox');
    const curIdx = sibs.findIndex(x => x.id === id);
    const nextSib = sibs[curIdx + 1]?.id || '';
    if (beforeId === id || beforeId === nextSib) return false;
  }
  return true;
}
async function commitDrop(id, targetParent, beforeId) {
  if (!canDropNode(id, targetParent, beforeId)) return;
  const oldPick = pick;
  let j;
  try {
    j = await api('/api/tree/move', { id, parent: targetParent, beforeId });
  } catch (e) {
    if (e?.message) alert(window.catboxT ? window.catboxT(e.message) : e.message);
    return;
  }
  if (targetParent) { closed.delete(targetParent); keep.set('closed', [...closed]); }
  if (j?.moved && j.idMap) {
    for (const oldId of Object.keys(j.idMap)) { dropTalk(oldId); dropViews(oldId); }
    const mappedPick = j.idMap[oldPick];
    await loadTree();
    if (mappedPick && byId(mappedPick)) choose(mappedPick, true);
  } else {
    await loadTree();
  }
}
function setDropHint(targetEl, cls, parent, beforeId) {
  if (dropHint && dropHint.el !== targetEl) clearDropHint();
  if (dropHint) targetEl.classList.remove('drop-before', 'drop-after', 'drop-inside', 'drop-deny');
  targetEl.classList.add(cls);
  dropHint = { el: targetEl, cls, parent, beforeId };
}
function bindTreeDrag(row, n) {
  row.draggable = true;
  row.addEventListener('dragstart', e => {
    dragId = n.id;
    row.classList.add('dragging');
    e.dataTransfer?.setData('application/x-catbox-node', n.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  row.addEventListener('dragend', () => {
    dragId = '';
    row.classList.remove('dragging');
    clearDropHint();
  });
  row.addEventListener('dragover', e => {
    if (!dragId || dragId === n.id) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = row.getBoundingClientRect();
    const rel = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
    let parent = n.parent, beforeId = '', cls = 'drop-inside';
    if (rel < 0.28) {
      cls = 'drop-before'; parent = n.parent; beforeId = n.id;
    } else if (rel > 0.72) {
      cls = 'drop-after'; parent = n.parent;
      const sibs = nodes.filter(x => x.parent === n.parent && x.id !== 'catbox');
      const idx = sibs.findIndex(x => x.id === n.id);
      beforeId = sibs[idx + 1]?.id || '';
    } else {
      cls = 'drop-inside'; parent = n.id; beforeId = '';
    }
    const ok = canDropNode(dragId, parent, beforeId);
    if (e.dataTransfer) e.dataTransfer.dropEffect = ok ? 'move' : 'none';
    setDropHint(row, ok ? cls : 'drop-deny', ok ? parent : '', ok ? beforeId : '');
  });
  row.addEventListener('dragleave', e => {
    if (!dragId) return;
    if (!row.contains(e.relatedTarget) && dropHint?.el === row) clearDropHint();
  });
  row.addEventListener('drop', e => {
    if (!dragId) return;
    e.preventDefault();
    e.stopPropagation();
    const id = dragId, hint = dropHint;
    dragId = '';
    clearDropHint();
    if (hint && hint.cls !== 'drop-deny') void commitDrop(id, hint.parent, hint.beforeId);
  });
}
function bindTreeTailDrop(elTarget) {
  elTarget.addEventListener('dragover', e => {
    if (!dragId) return;
    e.preventDefault();
    e.stopPropagation();
    const ok = canDropNode(dragId, '', '');
    if (e.dataTransfer) e.dataTransfer.dropEffect = ok ? 'move' : 'none';
    setDropHint(elTarget, ok ? 'drop-after' : 'drop-deny', '', '');
  });
  elTarget.addEventListener('dragleave', e => {
    if (!dragId) return;
    if (!elTarget.contains(e.relatedTarget) && dropHint?.el === elTarget) clearDropHint();
  });
  elTarget.addEventListener('drop', e => {
    if (!dragId) return;
    e.preventDefault();
    e.stopPropagation();
    const id = dragId, hint = dropHint;
    dragId = '';
    clearDropHint();
    if (hint && hint.cls !== 'drop-deny') void commitDrop(id, '', '');
  });
}
{
  const homeEl = $('home');
  if (homeEl) {
    homeEl.addEventListener('dragover', e => {
      if (!dragId) return;
      e.preventDefault();
      e.stopPropagation();
      const ok = canDropNode(dragId, 'catbox', '');
      if (e.dataTransfer) e.dataTransfer.dropEffect = ok ? 'move' : 'none';
      setDropHint(homeEl, ok ? 'drop-inside' : 'drop-deny', 'catbox', '');
    });
    homeEl.addEventListener('dragleave', e => {
      if (!dragId) return;
      if (!homeEl.contains(e.relatedTarget) && dropHint?.el === homeEl) clearDropHint();
    });
    homeEl.addEventListener('drop', e => {
      if (!dragId) return;
      e.preventDefault();
      e.stopPropagation();
      const id = dragId, hint = dropHint;
      dragId = '';
      clearDropHint();
      if (hint && hint.cls !== 'drop-deny') void commitDrop(id, 'catbox', '');
    });
  }
}
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'h' && nodes.some(n => n.hidden)) {
    e.preventDefault();
    toggleHidden();
  }
});
// 前台在干活的行跟着同一道光带：光带往右走一个 --glow-w 一圈，按窗口横坐标对齐（几行缩进不同也是同一道）。
// 光带（shell.css 的 runmove）是行里伸出去的一格，--gx 拨成这一行左边距窗口对齐点的余数
const BUSY_ROWS = '.home[data-phase="run"], .tree .node[data-depth][data-phase="run"], .count[data-kids~="run"]';
function glowChars() {
  const frac = (x, w) => x / w - Math.floor(x / w);
  let w = 0;
  const glowW = e => w || (w = parseFloat(getComputedStyle(e).getPropertyValue('--glow-w')) || 116);
  for (const row of document.querySelectorAll(BUSY_ROWS)) {
    const r = row.getBoundingClientRect();
    row.style.setProperty('--gx', `${(frac(r.left, glowW(row)) * w).toFixed(1)}px`);
  }
}
// 平台页面改动或主服务重启后：不强制自动重载，改为在桌面/手机右上角刷新钮亮起更新提示，由用户手动点刷新
let built = 0, chatBuilt = 0, staging = false, updatePending = false;
// 离线（web/sw.js）：用名字连进来的设备（手机、iPad）开过、刷新过的页面存一份，连不上电脑时照样打开；本机桌面不用
// （测试时 localStorage 里 catbox-offline=1 强开）。连不上时顶上挂一朵划掉的云
const offlineOn = 'serviceWorker' in navigator && (!/^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname) || localStorage.getItem('catbox-offline') === '1');
if (offlineOn) {
  navigator.serviceWorker.register('/sw.js').then(() => { nativeSync('host.offlineReady', { url: `${location.origin}/` }); }, () => {});
  // 接管前就打开了的（首页、开着的对话页和页面）补存一份：第一次打开时它们没经过离线那层
  navigator.serviceWorker.ready.then(r => {
    // 首页、左栏数据、皮肤，外壳已经载入的静态文件（接口只带只读的这两个，别的不替它再取一遍），开着的对话页和页面
    const files = performance.getEntriesByType('resource').map(e => e.name).filter(u => u.startsWith(location.origin) && !new URL(u).pathname.startsWith('/api/') && !new URL(u).pathname.startsWith('/term/api/'));
    const frames = [...document.querySelectorAll('#talks iframe, #views iframe')].map(f => f.src).filter(u => u && u.startsWith(location.origin));
    const chatCore = ['/term/chat', '/term/chat.css', '/term/chat.js', '/raw/catbox/lib/agent/model-picker.css', '/raw/catbox/lib/agent/model-picker.js', '/raw/catbox/web/vendor/marked.umd.js'];
    const urls = [...new Set([location.href, '/api/tree', '/api/theme', ...chatCore, ...files, ...frames])];
    r.active?.postMessage({ catbox: 'keep', urls });
  }, () => {});
  // 离线缓存拿了存着的内容顶上：马上问一次心跳（它自己不判定离线）
  navigator.serviceWorker.addEventListener('message', e => { if (e.data?.catbox === 'net-hint') netHint(); });
  // 离线缓存重起过（换了新版、被系统收过）：把现在的判定再告诉它
  navigator.serviceWorker.addEventListener('controllerchange', () => tellSw(offNow));
  window.addEventListener('online', () => pingSoon(0));
  window.addEventListener('offline', () => pingSoon(0));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pingSoon(0); });
  setTimeout(() => pingSoon(0));   // 等这个文件跑完（心跳用到的东西在后面）
}
// 对话页代码更新了：露着的那个等它空下来（没在打字、没有正在发的、没在录音）换成新的，藏着的等露出来再换；不用用户点刷新
// 露着但正忙的：只在还有这样的页时每 2 秒再看一眼，空下来就换（不靠左栏轮询）
let staleTimer = 0;
function reloadStaleChats() {
  for (const f of talks.values()) {
    if (!f.dataset.stale || f.hasAttribute('data-off')) continue;
    let free = true;
    try { free = f.contentWindow?.catboxCanReload?.() !== false; } catch { /* 跨域照换 */ }
    if (!free) { staleTimer ||= setTimeout(() => { staleTimer = 0; reloadStaleChats(); }, 2000); continue; }
    delete f.dataset.stale;
    f.src = verUrl(f.src, Date.now(), '_cb');
  }
}
// 连不上电脑时顶栏下面的横条：只写显示的是几点存下的内容、正在重新连接、还是连不上；重新连接一律点右上角的刷新钮。
// 没有左上角换电脑钮的（浏览器、桌面外壳）点横条能开「换电脑」；连上了变绿「已连上」2 秒后收起
let offNow = false, offOkTimer = 0;
const hhmm = t => { const d = new Date(t), p = n => String(n).padStart(2, '0'); return `${d.toDateString() === new Date().toDateString() ? '' : `${d.getMonth() + 1}/${d.getDate()} `}${p(d.getHours())}:${p(d.getMinutes())}`; };
// 存下的时间：离线缓存里左栏数据那份回应的 Date（电脑最后一次回的时候）
const savedAt = async () => { try { return Date.parse((await caches.match(new URL('/api/tree', location.origin).href))?.headers.get('date') || '') || 0; } catch { return 0; } };
const offNote = t => { $('off-note').textContent = t; };
const offPairable = () => !hostApp() && !!(nativeHas('host.pair') || window.catbox?.hosts?.list);
function showOffMore(open) {
  if (open && !offPairable()) open = false;
  $('offbar-more').hidden = !open;
  $('offbar-main').setAttribute('aria-expanded', String(open));
  if (open) { offNote(''); $('off-pair').hidden = false; }
}
// 安卓 App 里换电脑（多对多：一台电脑配几台手机，一台手机也配几台电脑）。配过哪几台由 App 记（host.list），页面这边列出来：
// 手机顶栏左边是现在连的这台的名字，点开能换过去、移除一台、加一台（回 App 的配对界面）；离线小条里的「换电脑」开同一个菜单
let computerName = '';
const hostApp = () => (nativeHas('host.list') ? androidBridge() : null);
window.addEventListener('catbox-key', () => drawHost());
function hostInfo() {
  if (!hostApp() || !window.__catboxKey) return null;
  const j = nativeSync('host.list');
  return j && Array.isArray(j.list) ? j : null;
}
function drawHost() {
  const b = $('hostbtn'), info = hostInfo();
  if (!b) return;
  b.hidden = !info;
  if (!info) return;
  $('hostname').textContent = computerName || info.list.find(h => h.id === info.current)?.name || '';
}
function hostMenu(open, at = $('hostbtn')) {
  const m = $('hostmenu'), info = open && hostInfo();
  $('hostbtn').setAttribute('aria-expanded', String(!!info));
  if (!info) { m.hidden = true; return; }
  m.replaceChildren();
  for (const h of info.list) {
    const row = el('div', 'hrow'), go = el('button', 'go'), x = el('button', 'x', '✕'), now = h.id === info.current;
    go.type = x.type = 'button';
    go.setAttribute('role', 'menuitemradio');
    go.setAttribute('aria-checked', String(now));
    const nm = el('span', '', now && computerName ? computerName : h.name);
    nm.setAttribute('translate', 'no');
    go.append(nm);
    go.onclick = () => { hostMenu(false); if (!now || offNow) nativeSync('host.use', { id: h.id }); };
    x.setAttribute('aria-label', '移除');
    x.title = '移除';
    x.onclick = async () => { hostMenu(false); if (await sayConfirm(`移除「${nm.textContent}」？手机上不再记它，以后要连得重新配对。`)) nativeSync('host.remove', { id: h.id }); };
    row.append(go, x);
    m.append(row);
  }
  const add = el('button', 'add', '添加电脑');
  add.type = 'button';
  add.onclick = () => { hostMenu(false); nativeSync('host.add'); };
  m.append(add);
  m.hidden = false;
  const r = at.getBoundingClientRect();
  m.style.left = `${Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8))}px`;
  m.style.top = `${Math.min(r.bottom + 6, innerHeight - m.offsetHeight - 8)}px`;
}
if ($('hostbtn')) {
  $('hostbtn').onclick = e => { e.stopPropagation(); hostMenu($('hostmenu').hidden); };
  document.addEventListener('click', e => { if (!$('hostmenu').hidden && !$('hostmenu').contains(e.target)) hostMenu(false); });
  drawHost();
}
async function drawOffbar(on) {
  const bar = $('offbar');
  if (!bar) return;
  clearTimeout(offOkTimer);
  if (on) {
    const at = await savedAt();
    if (!offNow) return;
    $('offbar-text').textContent = at ? `离线 · 显示的是 ${hhmm(at)} 存下的内容` : '离线 · 显示的是存下的内容';
    bar.classList.remove('ok'); bar.hidden = false;
  } else if (!bar.hidden) {
    showOffMore(false);
    $('offbar-text').textContent = '已连上';
    bar.classList.add('ok');
    offOkTimer = setTimeout(() => { bar.hidden = true; bar.classList.remove('ok'); }, 2000);
  }
}
// 重试：绕过离线缓存直接问电脑；通了整页换新。安卓 App 里再让 App 把配对的几个地址悄悄试一遍，能连别的就换过去
// 右上角刷新钮离线时点它就重新连接：钮马上转圈、横条写「正在重新连接…」，没连上横条写「还是连不上」，钮变回离线
let retrying = false;
const offText = t => { if ($('offbar-text')) $('offbar-text').textContent = t; };
async function retryOffline() {
  if (retrying) return;
  retrying = true;
  for (const id of ['mtop-refresh', 'desk-refresh']) $(id)?.classList.add('retrying');
  offText('正在重新连接…');
  const ok = await fetch('/api/tree?probe=1', { cache: 'no-store', signal: AbortSignal.timeout(6000) }).then(r => r.ok || r.status === 403, () => false);
  if (ok) return location.reload();
  const viaApp = nativeHas('host.retry') ? await new Promise(res => { window.catboxRetried = res; nativeSync('host.retry'); setTimeout(() => res(false), 15000); }) : false;
  if (viaApp) return location.reload();
  retrying = false;
  for (const id of ['mtop-refresh', 'desk-refresh']) $(id)?.classList.remove('retrying');
  if (offNow) offText('还是连不上 · 点右上角再试');
}
async function desktopHostMenu(at) {
  const api = window.catbox?.hosts;
  const info = api?.list ? await api.list().catch(() => null) : null;
  const m = $('hostmenu');
  if (!m || !info || !Array.isArray(info.list)) return;
  m.replaceChildren();
  for (const h of info.list) {
    const row = el('div', 'hrow'), go = el('button', 'go'), now = h.id === info.current;
    go.type = 'button';
    go.setAttribute('role', 'menuitemradio');
    go.setAttribute('aria-checked', String(now));
    const nm = el('span', '', h.local ? `${h.name} (${window.catboxT ? window.catboxT('本机') : '本机'})` : h.name);
    nm.setAttribute('translate', 'no');
    go.append(nm);
    go.onclick = () => { m.hidden = true; if (!now || offNow) void api.use(h.id); };
    row.append(go);
    m.append(row);
  }
  m.hidden = false;
  const r = at.getBoundingClientRect();
  m.style.left = `${Math.max(8, Math.min(r.left, innerWidth - m.offsetWidth - 8))}px`;
  m.style.top = `${Math.min(r.bottom + 6, innerHeight - m.offsetHeight - 8)}px`;
}
if ($('offbar')) {
  $('offbar-main').onclick = () => showOffMore($('offbar-more').hidden);
  $('off-pair').onclick = e => { e.stopPropagation(); if (hostApp()) return hostMenu(true, $('off-pair')); if (window.catbox?.hosts?.list) return void desktopHostMenu($('off-pair')); nativeSync('host.pair'); };
}
// 连没连上电脑只看心跳（GET /api/ping?probe=1，绕过离线缓存、最多等 3.5 秒）：连续两次不通才算离线，离线后连续两次通才算连上，
// 慢一点、偶尔掉一个都不来回跳。平时 15 秒问一次，离线或刚不通时 2.5 秒一次；页面藏着不问，切回来、手机说网变了、离线缓存拿了存货时马上问
const net = { fails: 0, oks: 0, timer: 0, busy: false };
const tellSw = off => { try { navigator.serviceWorker?.controller?.postMessage({ catbox: 'net', off }); } catch { /* 没有离线缓存 */ } };
function pingSoon(ms) {
  clearTimeout(net.timer);
  net.timer = setTimeout(() => { if (document.hidden) return; void ping(); }, ms ?? (offNow || net.fails ? 2500 : 15000));
}
let bootNeedsSync = new URLSearchParams(location.search).get('boot') === '1';
async function ping() {
  if (net.busy) return;
  net.busy = true;
  const ok = navigator.onLine !== false && await fetch('/api/ping?probe=1', { cache: 'no-store', signal: AbortSignal.timeout(3500) }).then(r => r.ok || r.status === 403, () => false);
  net.busy = false;
  if (ok) {
    net.oks++; net.fails = 0;
    // 冷启动（?boot=1）0ms 先展示了缓存：一旦心跳确认电脑在线，立刻补拉一次实时左栏
    if (bootNeedsSync) {
      bootNeedsSync = false;
      try { const u = new URL(location.href); u.searchParams.delete('boot'); history.replaceState(null, '', u); } catch { /* 忽略 */ }
      void loadTree();
    }
  } else { net.fails++; net.oks = 0; }
  if (!offNow && net.fails >= 2) setOffline(true);
  else if (offNow && net.oks >= 2) setOffline(false);
  else if (offNow) broadcastNet(true);   // 离线时刚开的页也要知道
  pingSoon();
}
// 在线时离线缓存拿了存货：算一次没通，马上再问（心跳通了就清零，一个慢请求不会就算离线）；已经离线就不管（这时请求都拿存货）
function netHint() { if (offNow) return; net.fails = Math.max(net.fails, 1); if (!net.busy) pingSoon(0); }
function broadcastNet(on) { for (const f of document.querySelectorAll('#talks iframe, #views iframe')) { try { f.contentWindow?.postMessage({ catbox: 'offline', on }, '*'); } catch { /* 跨域忽略 */ } } }
function setOffline(on) {
  if (offNow !== on) {
    tellSw(on);
    offNow = on;
    void drawOffbar(on);
    // 各页（对话页的输入框）也知道：离线时不发
    broadcastNet(on);
  }
  for (const id of ['mtop-refresh', 'desk-refresh']) {
    const btn = $(id);
    if (!btn) continue;
    btn.classList.toggle('offline', on);
    btn.title = on ? '离线' : updatePending ? '服务端已更新，点此刷新' : '刷新';
    btn.setAttribute('aria-label', on ? '离线' : '刷新');
  }
}
function markUpdateReady(on) {
  updatePending = !!on;
  for (const id of ['mtop-refresh', 'desk-refresh']) {
    const btn = $(id);
    if (!btn) continue;
    btn.classList.toggle('dirty', updatePending);
    if (!btn.classList.contains('offline')) btn.title = updatePending ? '服务端已更新，点此刷新' : '刷新';
  }
}
let booted = false, treeJob = null, treeAgain = false;
// 刚新建、要打开的那段：取左栏慢、超时没取到时它还不在树里，打开就落空了；记着，等它出现在左栏里再打开（这期间手点了别的就不管了）
let wantPick = null;
function takeWantPick() {
  if (!wantPick || !byId(wantPick.id)) return false;
  const w = wantPick; wantPick = null;
  // 手点过别的、或过了一分钟才出来：不再拽过去
  if (picked.at > w.at || performance.now() - w.at > 60000) return false;
  choose(w.id, true); revealPick();
  return true;
}
// 等着刷新完再往下做的（藏掉、归档、新建后要换对话）：这一次被后发的刷新顶掉了，就等最新那次画完，拿到的才是新数据
// 一次只取一份左栏：正在取的时候又要取（事件、轮询、改完了要看），记一笔，这份回来后马上再取一次；
// 不能新的顶掉旧的——电脑忙、网慢、树大时一份要一秒半以上，轮询一直顶，就一份都画不上，还越堆越多
function loadTree() {
  if (treeJob) { treeAgain = true; return treeJob; }
  treeJob = (async () => {
    try { do { treeAgain = false; await loadTreeOnce(); } while (treeAgain); }
    finally { treeJob = null; }
  })();
  return treeJob;
}
// 这台设备上按对话存的草稿、发过的话、离线记录、模型选择：对话已经不在了（归档、删掉）就清掉——
// 不然以后在同一个地方建个同名的（编号一样），打开就冒出旧对话没发的话和聊天记录；没取到完整清单时不动
function forgetGone() {
  if (!nodes.some(n => n.id === 'catbox')) return;
  const ids = new Set(nodes.map(n => n.id));
  try {
    for (const k of Object.keys(localStorage)) {
      const m = k.match(/^(?:catbox-draft:|catbox-said:|catbox-items:|catbox\.tune\.)(.+)$/);
      if (m && !ids.has(m[1])) localStorage.removeItem(k);
    }
  } catch { /* 存储用不了就算了 */ }
}
function treeFailed() {
  const box = $('tree');
  if (box.querySelector('.treefail')) return;
  const tip = el('div', 'treefail'), again = el('button', 'treefail-again', '重试');
  again.type = 'button';
  again.onclick = () => { again.disabled = true; void loadTree(); setTimeout(() => { again.disabled = false; }, 1500); };
  tip.append(el('span', '', '没取到对话列表'), again);
  box.replaceChildren(tip);
}
// 左栏最底下固定的「归档」：归档的对话，能恢复；本地还有的才算进个数（跟着左栏取，重画、搜索时不重问）
const countArchived = () => fetch('/api/trash').then(r => (r.ok ? r.json() : null)).then(j => { const k = (j?.items || []).filter(x => !x.gone).length, c = $('recycle-n'); if (j && c) { c.hidden = !k; c.textContent = String(k); } }, () => {});
let treeRetry = 0;
async function loadTreeOnce() {
  // 一次只取一份：这份要是一直挂着不回（手机网络半断），后面的刷新全被挡住、左栏就再也不动了，所以到点不回就放掉，下一轮再取
  const j = await api('/api/tree', undefined, { timeout: 15000 }).catch(() => null);
  // 没取到，或回到一半断了（读出来不是完整的一份）：取到过的留着上一份；一次都没取到的说一声、给个重试，不留一片空白
  // 有过一份的：过 5 秒自己再取（这一份被放掉时它吃掉的那次变动，不用等 30 秒一次的兜底）
  if (!Array.isArray(j?.nodes)) {
    if (!nodes.length) treeFailed();
    else if (!treeRetry) treeRetry = setTimeout(() => { treeRetry = 0; if (!document.hidden) void loadTree(); }, 5000);
    return;
  }
  // 连不上电脑时拿到的是这台设备上存着的旧清单：手上有的更新就不换；头一次打开照画，但不当成「对话没了」去清东西
  if (j.kept && nodes.length) return;
  clearTimeout(treeRetry); treeRetry = 0;
  if (j.stamp && built && j.stamp !== built) markUpdateReady(true);
  if (j.stamp && !built) built = j.stamp;
  if (j.chatStamp) { if (chatBuilt && j.chatStamp !== chatBuilt) for (const f of talks.values()) f.dataset.stale = '1'; chatBuilt = j.chatStamp; }
  reloadStaleChats();
  const prevPick = pick, prevParent = byId(pick)?.parent || '', wasGone = !!byId(pick)?.missing;
  const before = JSON.stringify(nodes), tabsBefore = JSON.stringify(byId(pick)?.tabs || byId(pick)?.ui || []);
  nodes = j.nodes; home = j.home || ''; chatsDir = j.chats || '';
  void countArchived();
  if (!j.kept) forgetGone();
  if (booted && takeWantPick()) { drawTree(); revealPick(); return; }
  // 试用版：「平台」旁边挂上「试用版」、左栏打斜纹，和正式版一眼分得开
  if (j.computer && j.computer !== computerName) { computerName = j.computer; nativeSync('host.rename', { name: computerName }); try { window.catbox?.hosts?.rename?.(computerName); } catch { /* 非桌面壳忽略 */ } drawHost(); }
  if (j.staging && !staging) { staging = true; document.documentElement.classList.add('staging'); $('home').append(el('b', 'stage', '试用版')); }
  if (!byId(pick)) {
    const fallback = (prevParent && byId(prevParent)?.id) || nodes[0]?.id || '';
    if (booted && fallback) {
      if (prevPick) { dropTalk(prevPick); dropViews(prevPick); }
      drawTree();
      choose(fallback);
      return;
    }
    pick = fallback;
  }
  // 开着的这段文件夹没了（移动硬盘拔了）或又回来了：中栏跟着换
  if (booted && byId(pick) && !!byId(pick).missing !== wasGone) { drawTree(); choose(pick); return; }
  const cur = byId(pick);
  if (cur?.phase === 'done' && cur.doneAt && !document.hidden) markSeen(pick, cur.doneAt);
  for (const n of nodes) {
    if (n.phase === 'done' && n.doneAt && (seenDone[n.id] || 0) >= n.doneAt && (n.seenAt || 0) < n.doneAt) {
      n.seenAt = seenDone[n.id];
      void api('/api/chat/seen', { id: n.id, at: seenDone[n.id] }).catch(() => {});
    }
  }
  if (JSON.stringify(nodes) !== before) { drawTree(); drawHead(); syncUiStamps(); }
  // 当前对话的页加了、删了或改了（比如手改 .catbox/chat.json 的 tabs），右栏页签栏跟着重画，不用切走再切回来
  if (JSON.stringify(byId(pick)?.tabs || byId(pick)?.ui || []) !== tabsBefore) {
    if (narrow.matches && document.body.dataset.pane !== 'right') scheduleRight();
    else { clearTimeout(rightTimer); rightTimer = 0; rightPending = false; drawTabs(); }
  }
}
// 加对话的对话框：名字、放在哪、选模板（按 requires 过滤、suggests 置顶、limit 满了显示「打开」）、目录
let home = '', chatsDir = '';
const topOf = id => { let n = byId(id); while (n?.parent) n = byId(n.parent); return n; };
const tidy = p => { const out = []; for (const s of p.split('/')) { if (s === '..') out.pop(); else if (s !== '.') out.push(s); } return out.join('/'); };
// 预览要建的目录名，跟服务端 core/tree.mjs 的 dirStem 同一套：Windows 不收的字符换成 -，去掉头尾的点和空格，按字节截短；分隔符跟着上级目录走
const dirStem = name => {
  let s = String(name || '').trim().replace(/[<>:"\/\\|?*\u0000-\u001f]/g, '-').replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  const bytes = t => new TextEncoder().encode(t).length;
  if (bytes(s) > 120) { const cut = [...s]; while (bytes(cut.join('')) > 120) cut.pop(); s = cut.join('').replace(/[.\s]+$/, ''); }
  return s;
};
const sepOf = dir => (/\\/.test(dir) && !dir.includes('/') ? '\\' : '/');
const baseOf = (parentId, tplId = '', tpls = []) => {
  const p = byId(parentId);
  if (!p) return chatsDir;
  const sub = p.childrenIn || '';
  if (!sub) return p.dir;
  const tpl = tpls.find(t => t.id === tplId);
  // 上级写了 suggests 的，只有那几个模板建进 childrenIn（自媒体的剪辑进 videos/，直播就放在自媒体目录下）
  const useSub = p.suggests?.length ? p.suggests.includes(tplId) : true;
  return useSub ? tidy(`${p.dir}/${sub}`) : p.dir;
};
function ask(want, template) {
  return new Promise(async resolve => {
    const d = $('ask'), name = $('ask-name'), btn = $('ask-dir'), where = $('ask-in'), sk = $('ask-skill'), yes = $('ask-yes');
    let picked = '', touched = false;
    where.textContent = '';
    where.append(new Option('最上层', ''));
    // 猫窝在左栏跟着界面语言叫（英文是 CatBox），这里也一样；别的对话名是用户起的，不翻
    for (const n of nodes) where.append(new Option(`${'\u3000'.repeat(n.depth)}放在「${n.id === 'catbox' ? (window.catboxT?.(n.name) || n.name) : n.name}」下面`, n.id));
    const top = topOf(pick);
    where.value = want ?? (top && (top.id !== 'catbox' || pick !== 'catbox') ? top.id : '');
    // 名字先填好默认的「新对话」（英文界面是 New chat），同一层已经有了就往后编号；用户改过就不再替他换
    const defaultName = () => {
      const base = window.catboxT?.('新对话') || '新对话', taken = new Set(nodes.filter(n => (n.parent || '') === (where.value || '')).map(n => n.name));
      let k = 1, v = base;
      while (taken.has(v)) v = `${base} ${++k}`;
      return v;
    };
    let autoName = true;
    // 先把框打开，模板那块转圈等 /api/templates 回来；等的时候能取消，「好」先不能点
    const tplWait = el('div', 'cb-loading');
    let quit = false;
    const quitEarly = () => { if (quit) return; quit = true; tplWait.remove(); if (d.open) d.close('no'); resolve(null); };
    $('ask-title').textContent = '新对话'; name.value = defaultName(); name.oninput = () => { autoName = false; };
    $('ask-tpl').hidden = true; btn.hidden = true; yes.textContent = '好'; yes.disabled = true; name.hidden = false;
    $('ask-tpl').after(tplWait);
    $('ask-no').onclick = quitEarly;
    where.onchange = () => { if (autoName) name.value = defaultName(); };
    sk.onchange = null;
    d.querySelector('form').onsubmit = e => e.preventDefault();
    d.oncancel = e => { e.preventDefault(); quitEarly(); };
    d.onclose = quitEarly;
    d.returnValue = ''; if (!d.open) d.showModal(); name.focus(); name.select();
    const allTemplates = (await api('/api/templates').catch(() => ({ templates: [] }))).templates || [];
    if (quit) return;
    tplWait.remove();
    const existingFor = (parentId, tplId) => nodes.filter(n => n.parent === (parentId || '') && n.template === tplId);
    // 模板按亲疏排：空白对话最前；再是专门挂在这个上级下的（suggests 的先、其余 requires 是它的）；最后是哪都能放的。各组内按名字
    const tplBox = $('ask-tpl'), tplBtn = $('ask-tpl-btn'), tplList = $('ask-tpl-list');
    const tplRow = (t, full) => {
      const row = el('span', 'tplrow');
      const ic = el('span', 'tplicon');
      if (t?.icon) { const im = el('img'); im.src = t.icon; im.alt = ''; ic.append(im); } else ic.classList.add('blank');
      row.append(ic, el('span', 'tplname', t ? t.name : '空白对话'));
      if (full) row.append(el('span', 'tpltag', '已建'));
      return row;
    };
    const closeTpl = () => { tplList.hidden = true; tplBtn.setAttribute('aria-expanded', 'false'); };
    const fillTemplates = keepPick => {
      const was = sk.value, p = byId(where.value);
      const pTpl = p?.template || '', sug = Array.isArray(p?.suggests) ? p.suggests : [];
      const byName = (a, b) => a.name.localeCompare(b.name, 'zh', { numeric: true });
      const reqOf = t => (Array.isArray(t.requires) ? t.requires : t.requires ? [t.requires] : []);   // 上级模板：一个或几个都行
      const avail = allTemplates.filter(t => !reqOf(t).length || reqOf(t).includes(pTpl));
      const own = avail.filter(t => sug.includes(t.id) || (pTpl && reqOf(t).includes(pTpl)))
        .sort((a, b) => { const ia = sug.indexOf(a.id), ib = sug.indexOf(b.id); return ia >= 0 || ib >= 0 ? (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib) : byName(a, b); });
      const rest = avail.filter(t => !own.includes(t)).sort(byName);
      const fullOf = t => t.limit > 0 && existingFor(where.value, t.id).length >= t.limit;
      sk.textContent = '';
      sk.append(new Option('空白对话', ''));
      const groups = [[{ id: '', t: null }], own.map(t => ({ id: t.id, t })), rest.map(t => ({ id: t.id, t }))].filter(g => g.length);
      tplList.textContent = '';
      groups.forEach((g, gi) => {
        if (gi) tplList.append(el('div', 'tplsep'));
        for (const { id, t } of g) {
          const full = !!t && fullOf(t);
          if (t) { const opt = new Option(full ? `模板：${t.name}（已建）` : `模板：${t.name}`, t.id); if (full) opt.dataset.open = existingFor(where.value, t.id)[0].id; sk.append(opt); }
          const b = el('button', 'tplopt'); b.type = 'button'; b.setAttribute('role', 'option'); b.dataset.id = id;
          b.append(tplRow(t, full));
          b.onclick = () => { sk.value = id; closeTpl(); drawTplBtn(); sk.dispatchEvent(new Event('change')); tplBtn.focus(); };
          tplList.append(b);
        }
      });
      const lastMap = keep.get('lastTpl', {});
      const lastPick = typeof lastMap?.[where.value || ''] === 'string' ? lastMap[where.value || ''] : '';
      const lastOk = lastPick && avail.some(t => t.id === lastPick && !fullOf(t)) ? lastPick : '';
      const wantDef = template === '' || avail.some(t => t.id === template) ? template : lastOk;
      sk.value = keepPick && touched && [...sk.options].some(o => o.value === was) ? was : wantDef;
      tplBox.hidden = !avail.length;
      drawTplBtn();
    };
    const drawTplBtn = () => {
      const t = allTemplates.find(x => x.id === sk.value) || null;
      tplBtn.textContent = '';
      tplBtn.append(tplRow(t, !!sk.selectedOptions[0]?.dataset?.open));
      for (const o of tplList.children) if (o.dataset.id != null) o.setAttribute('aria-selected', String(o.dataset.id === sk.value));
    };
    tplBtn.onclick = () => { const open = tplList.hidden; tplList.hidden = !open; tplBtn.setAttribute('aria-expanded', String(open)); if (open) tplList.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); };
    if (d.tplOutside) d.removeEventListener('click', d.tplOutside);
    d.tplOutside = e => { if (!tplBox.contains(e.target)) closeTpl(); };
    d.addEventListener('click', d.tplOutside);
    closeTpl();
    tplList.onkeydown = e => {
      const opts = [...tplList.querySelectorAll('.tplopt')], i = opts.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); opts[(i + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length]?.focus(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeTpl(); tplBtn.focus(); }
    };
    fillTemplates(false);
    const openTarget = () => sk.selectedOptions[0]?.dataset?.open || '';
    const hidWrap = $('ask-hidden-wrap'), hidBox = $('ask-hidden');
    if (hidBox) { hidBox.checked = false; hidBox.disabled = false; }
    const dirNow = () => { if (picked) return picked; const b = baseOf(where.value, sk.value, allTemplates); return `${b}${sepOf(b)}${dirStem(name.value) || '…'}`; };
    const show = () => {
      const openId = openTarget();
      name.hidden = !!openId;
      btn.hidden = !!openId;
      if (hidWrap && hidBox) {
        hidWrap.hidden = !!openId;
        const pHidden = !!byId(where.value)?.hidden;
        if (pHidden) { hidBox.checked = true; hidBox.disabled = true; }
        else if (hidBox.disabled) { hidBox.disabled = false; hidBox.checked = false; }
      }
      yes.textContent = openId ? '打开' : '好';
      yes.disabled = !openId && !name.value.trim();
      if (!openId) {
        const p = dirNow();
        // 窄屏放不下：省掉前面、露着最后要建的那一层（整段路径包成从左往右的一块，框本身从右往左排，省略号就落在左边）
        const shown = document.createElement('bdi'); shown.translate = false; shown.textContent = home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
        btn.replaceChildren(shown);
        btn.title = p;
      }
    };
    show();
    name.oninput = () => { autoName = false; show(); };
    where.onchange = () => { picked = ''; if (autoName) name.value = defaultName(); fillTemplates(true); show(); };
    sk.onchange = () => { touched = true; picked = ''; show(); };
    btn.onclick = async () => {
      const got = window.catbox?.pickDir ? await window.catbox.pickDir(picked || baseOf(where.value, sk.value, allTemplates)) : prompt(window.catboxT?.('目录') || '目录', dirNow());
      if (got) { picked = got.trim(); show(); }
    };
    let settled = false;
    const finish = val => {
      if (settled) return;
      settled = true;
      if (d.open) d.close(val);
      const openId = openTarget();
      if (val === 'yes' && openId) { resolve({ open: openId }); return; }
      resolve(val === 'yes' && name.value.trim() ? { name: name.value.trim(), dir: picked ? dirNow() : '', parent: where.value, template: sk.value || '', hidden: !!(hidBox && hidBox.checked) } : null);
    };
    $('ask-no').onclick = () => finish('no');
    d.querySelector('form').onsubmit = e => {
      e.preventDefault();
      const v = e.submitter?.value || 'yes';
      if (v === 'yes' && !openTarget() && !name.value.trim()) return;
      finish(v);
    };
    d.oncancel = e => { e.preventDefault(); finish('no'); };
    // close 事件是事后才到的：前一个关掉时的那一下到这里时新的已经开着了，不算这个的
    d.onclose = () => { if (!d.open) finish(d.returnValue); };
    if (openTarget()) yes.focus();
  });
}
async function addChat(want, template) {
  const got = await ask(want, template);
  if (!got) return;
  if (got.open) { choose(got.open, true); revealPick(); return; }
  try {
    // 记住这个位置上次新建选的模板（空白也记），下次新建默认沿用
    const lastMap = { ...(keep.get('lastTpl', {}) || {}), [got.parent || '']: got.template || '' };
    keep.set('lastTpl', lastMap);
    // 最上层没挑目录：服务器放在对话总目录下、照名字起目录名（各系统都放得下）
    const dir = got.dir;
    const { id } = await api('/api/tree/add', { parent: got.parent, name: got.name, ...(dir ? { dir } : {}), ...(got.template ? { template: got.template } : {}), ...(got.hidden ? { hidden: true } : {}) });
    if (got.hidden && !showHidden) { showHidden = true; keep.set('showHidden', true); }
    if (got.parent) { closed.delete(got.parent); keep.set('closed', [...closed]); }
    wantPick = { id, at: performance.now() };
    await loadTree();
    if (takeWantPick()) return;
    // 还没取到它：隔一会儿再取几次，出现了 loadTreeOnce 自己打开
    for (let i = 0; i < 5 && wantPick?.id === id; i++) { await new Promise(r => setTimeout(r, 1500)); await loadTree(); }
  } catch (e) { await sayAlert(e.message); }
}

// —— 中栏：对话 ——
const talks = new Map();
let tuneNow = null, usageAt = 0;
const maxTalks = () => (narrow.matches ? 3 : 6);
const pendingDraft = new Map();
// 这段对话页现在收掉或重载会不会打断人（在录音、传附件、有话正在发）
const talkFree = f => { try { return f.contentWindow?.catboxCanReload?.() !== false; } catch { return true; } };
function talkFrame(id) {
  let f = talks.get(id);
  if (!f) {
    // 先把多出来的旧框收掉，再开新的（同时只留当前可见的那一个连着 SSE，不占满同源连接；手机端上限更紧省内存）
    const limit = maxTalks();
    for (const [k, x] of [...talks].filter(([k, x]) => k !== id && talkFree(x)).sort((a, b) => a[1].at - b[1].at)) { if (talks.size < limit) break; x.remove(); talks.delete(k); }
    f = el('iframe'); f.setAttribute('aria-label', '对话'); f.allow = 'microphone *; camera *; geolocation *; clipboard-read *; clipboard-write *';
    f.src = `/term/chat?${new URLSearchParams({ id, tone: tone(), lang: curLang(), ...(narrow.matches ? { phone: '1' } : {}) })}`;   // 跟外壳同一种语言（外壳地址带 ?lang= 时也一样）
    f.dataset.loading = '1';
    f.addEventListener('load', () => {
      delete f.dataset.loading;
      f.dataset.ready = '1';
      if (id === pick) void loadAgent(id);
      const draft = pendingDraft.get(id);
      if (draft) { pendingDraft.delete(id); f.contentWindow?.postMessage({ catbox: 'draft', text: draft }, '*'); }
      if (id === pick) flushPendingShare();
    });
    $('talks').append(f); talks.set(id, f);
  }
  f.at = Date.now();
  for (const [k, x] of talks) {
    const on = k === id;
    x.toggleAttribute('data-off', !on);
    x.contentWindow?.postMessage({ catbox: 'active', on }, '*');
  }
  reloadStaleChats();
  return f;
}
const dropTalk = id => { talks.get(id)?.remove(); talks.delete(id); };
const usageBook = keep.get('usageCache', {}) || {};
function saveUsageCache(agent, rec) {
  if (!agent || !rec) return;
  const hasWins = Array.isArray(rec.windows) && rec.windows.length > 0;
  if (!hasWins && !rec.authNeeded && usageBook[agent]?.windows?.length) return;
  usageBook[agent] = { windows: rec.windows || [], byModel: rec.byModel || {}, authNeeded: !!rec.authNeeded, at: Date.now() };
  keep.set('usageCache', usageBook);
}
function pushCachedUsage(id, j) {
  const win = talks.get(id)?.contentWindow;
  if (!win || !j) return;
  if (Object.keys(usageBook).length) win.postMessage({ catbox: 'all-usage', byAgent: usageBook }, '*');
  const cur = usageBook[j.agent];
  const imgOpts = j.image?.options || [];
  const imageBy = Object.fromEntries(imgOpts.map(o => [o.agent, { windows: usageBook[o.agent]?.windows || [] }]));
  if (cur) {
    const wins = cur.byModel?.[j.model]?.length ? cur.byModel[j.model] : (cur.windows || []);
    win.postMessage({ catbox: 'usage', agent: j.agent, model: j.model, windows: wins, byModel: cur.byModel || {}, imageBy, authNeeded: !!cur.authNeeded }, '*');
  }
}
// 同一段对话的几次请求会乱序回来：只认最后问的那次。回读到了没有（已经有更新的一次在路上也算）
let agentRequest = 0;
async function loadAgent(id) {
  const request = ++agentRequest;
  const [j, image, slash] = await Promise.all([api(`/api/chat/model?id=${encodeURIComponent(id)}`).catch(() => null), api(`/api/chat/image?options=1&id=${encodeURIComponent(id)}`).catch(() => null), api(`/api/skills/slash?id=${encodeURIComponent(id)}`).catch(() => null)]);
  if (id !== pick || request !== agentRequest) return true;
  if (!Array.isArray(j?.models)) return false;
  tuneNow = { ...j, image };
  talks.get(id)?.contentWindow?.postMessage({ catbox: 'tune', models: j.models, tunes: j.tunes || {}, image, agent: j.agent, model: j.model, effort: j.effort }, '*');
  // 对话框打「/」列的技能
  if (Array.isArray(slash?.skills)) talks.get(id)?.contentWindow?.postMessage({ catbox: 'slash', skills: slash.skills }, '*');
  pushCachedUsage(id, tuneNow);
  void tellUsage();
  return true;
}
async function tellUsage() {
  const j = tuneNow, id = pick;
  if (!j) return;
  usageAt = Date.now();
  const models = j.models.filter(m => m.agent === j.agent).map(m => m.model);
  const u = await api(`/api/chat/usage?agent=${encodeURIComponent(j.agent)}&model=${encodeURIComponent(j.model)}&models=${encodeURIComponent(models.join(','))}`).catch(() => null);
  // 生图那几家各自还剩多少（按它们的生图模型查）
  const imageUse = await Promise.all((j.image?.options || []).map(async o => [o.agent, (await api(`/api/chat/usage?agent=${encodeURIComponent(o.agent)}&model=${encodeURIComponent(o.model || '')}`).catch(() => null)) || {}]));
  // 生图额度那一条只算生图的，不存进这一家的聊天额度
  for (const [a, x] of imageUse) { const ws = (x?.windows || []).filter(w => w.key !== 'image'); if (ws.length) saveUsageCache(a, { windows: ws, byModel: x.byModel || {}, authNeeded: !!x.authNeeded }); }
  const imageBy = Object.fromEntries(imageUse.map(([a, x]) => [a, { windows: (x.windows?.length ? x.windows : usageBook[a]?.windows) || [] }]));
  if (u && Array.isArray(u.windows)) saveUsageCache(j.agent, u);
  if (id !== pick || tuneNow !== j) return;
  const cur = usageBook[j.agent] || u;
  if (!cur) return;
  const wins = (u?.windows?.length ? u.windows : (cur.byModel?.[j.model]?.length ? cur.byModel[j.model] : cur.windows)) || [];
  talks.get(id)?.contentWindow?.postMessage({ catbox: 'usage', agent: j.agent, model: j.model, windows: wins, byModel: (u?.byModel && Object.keys(u.byModel).length ? u.byModel : cur.byModel) || {}, imageBy, authNeeded: !!(u ? u.authNeeded : cur.authNeeded) }, '*');
}
async function tellAllUsage() {
  const j = tuneNow, id = pick;
  if (!j) return;
  if (Object.keys(usageBook).length) talks.get(id)?.contentWindow?.postMessage({ catbox: 'all-usage', byAgent: usageBook }, '*');
  const agents = [...new Set(j.models.map(m => m.agent))];
  const entries = await Promise.all(agents.map(async agent => {
    const ms = j.models.filter(m => m.agent === agent).map(m => m.model);
    const u = await api(`/api/chat/usage?agent=${encodeURIComponent(agent)}&model=${encodeURIComponent(ms[0] || '')}&models=${encodeURIComponent(ms.join(','))}`).catch(() => null);
    if (u && Array.isArray(u.windows)) saveUsageCache(agent, u);
    const cur = usageBook[agent] || { windows: [], byModel: {}, authNeeded: false };
    return [agent, { windows: cur.windows || [], byModel: cur.byModel || {}, authNeeded: !!cur.authNeeded }];
  }));
  if (id !== pick || tuneNow !== j) return;
  talks.get(id)?.contentWindow?.postMessage({ catbox: 'all-usage', byAgent: Object.fromEntries(entries) }, '*');
}
// 存着的额度里有窗口到了重置时间：不等 170 秒，马上重拉
const usageOverdue = () => Object.values(usageBook).some(x => [...(x?.windows || []), ...Object.values(x?.byModel || {}).flat()].some(w => w?.resetAt && w.resetAt <= Date.now()));
setInterval(() => { if (!document.hidden && tuneNow && (Date.now() - usageAt > 170000 || (usageOverdue() && Date.now() - usageAt > 20000))) void tellUsage(); }, 30000);
window.addEventListener('message', async e => {
  const d = e.data, j = tuneNow, id = pick;
  if (d?.catbox === 'overlay' && e.source) { if (d.open) overlayOpen.add(e.source); else overlayOpen.delete(e.source); return; }
  if (d?.catbox === 'swipe' && narrow.matches) {
    if (!paneResting()) return; // 手指拖动已经带着三栏在走（框里横向滑动穿透到外层），交给原生吸附，不再补一次
    const cur = paneNow();
    if (d.dir === 'prev') slideAfterTouch(cur === 'right' ? 'mid' : 'left');
    else if (d.dir === 'next') slideAfterTouch(cur === 'left' ? 'mid' : 'right');
    return;
  }
  // 开弹窗、全屏、切对话、往输入框填字只认外壳自己的框（右栏各页、对话页、弹窗）直接发来的：页面里再嵌的外站框发来的不理
  const ours = e.source === window || [...document.querySelectorAll('iframe')].some(f => f.contentWindow === e.source);
  if (!ours && ['popup', 'popup-close', 'fullscreen', 'go', 'draft'].includes(d?.catbox)) return;
  // 弹窗一律盖在整个 App 上（所有栏之上）：任何页面发 { catbox: 'popup', title, url }，外壳开弹窗装这个本站页面；{ catbox: 'popup-close' } 关掉
  if (d?.catbox === 'popup' && typeof d.url === 'string' && /^\/(?![/\\])/.test(d.url)) { openPopup(String(d.title || ''), d.url); return; }
  if (d?.catbox === 'popup-close') { closePopup(); return; }
  if (d?.catbox === 'fullscreen') { setFull(d.on !== false); return; }
  // 视频项目「录音」页点「浮窗提词」：同源的框（模板页经 /svc/ 嵌在里面，可能隔了几层）发 { catbox: 'prompter', text, title }，交给安卓 App 浮在相机上
  if (d?.catbox === 'prompter' && e.origin === location.origin && typeof d.text === 'string') { nativeSync('overlay.show', { text: d.text.slice(0, 200000), title: String(d.title || '').slice(0, 200) }); return; }
  // 开发 › 后台的背景任务图里点了某段对话：切过去
  if (d?.catbox === 'go' && d.id && byId(d.id)) { choose(d.id, true); revealPick(); return; }
  // 右栏页面把草稿填进聊天输入框：必要时切到对应对话，不自动发送
  if (d?.catbox === 'draft' && typeof d.text === 'string' && d.text.trim()) {
    const cid = d.id && byId(d.id) ? d.id : pick;
    if (cid !== pick) { choose(cid, true); revealPick(); }
    const f = talkFrame(cid);
    if (f?.dataset.ready === '1') f.contentWindow?.postMessage({ catbox: 'draft', text: d.text }, '*');
    else pendingDraft.set(cid, d.text);
    if (narrow.matches) slide('mid');
    return;
  }
  if (d?.catbox === 'log') {
    const frame = [...$('views').querySelectorAll('iframe[name^="cb:"]')].find(x => x.contentWindow === e.source);
    if (!frame) return;
    const level = ['settings', 'warn', 'error', 'crash'].includes(d.level) ? d.level : 'error';
    await api('/api/dev/logs/report', { id: frame.nodeId || pick, level, source: String(d.source || '对话页面').slice(0, 120), message: String(d.message || '页面问题').slice(0, 1200), detail: String(d.detail || '').slice(0, 3000) }).catch(() => null);
    return;
  }
  if (e.source !== talks.get(id)?.contentWindow) return;
  // 对话页的建议可在当前对话下新建，其余放最上层
  if (d?.catbox === 'new-chat' || d?.catbox === 'new-project') {
    const template = typeof d.template === 'string' ? d.template : (d.skill || undefined);
    void addChat(d.child === true ? id : '', template);
    return;
  }
  if (d?.catbox === 'want-tune') { void loadAgent(id); return; }
  if (d?.catbox === 'want-all-usage') { void tellAllUsage(); return; }
  // 对话框里选了 /clear：这段归档、重新开一段（对话页收到「我们关的」自己静默接上新的空白一段）
  if (d?.catbox === 'clear') { await api('/api/chat/reset', { id }).catch(err => sayAlert(err.message)); return; }
  if (d?.catbox === 'login') {
    const agent = String(d.agent || j?.agent || '');
    const r = await api('/api/agent/login', { agent }).catch(err => ({ error: err.message }));
    if (r?.error) sayAlert(r.error);
    talks.get(id)?.contentWindow?.postMessage({ catbox: 'login-res', agent, ok: !!r?.ok, error: r?.error || '' }, '*');
    return;
  }
  // 生图换了一家：存进这一段，重新告诉对话页
  if (d?.catbox === 'image') { await api('/api/chat/image', { id, agent: String(d.agent || '') }).catch(err => sayAlert(err.message)); if (pick === id) void loadAgent(id); return; }
  if (d?.catbox !== 'pick') return;
  const want = { agent: String(d.agent || ''), model: String(d.model || ''), effort: String(d.effort || '') };
  if (j && want.agent === j.agent && want.model === j.model && want.effort === j.effort) {
    // 没变也回发一份当前配置，解开对话页下拉框的禁用态
    talks.get(id)?.contentWindow?.postMessage({ catbox: 'tune', models: j.models, tunes: j.tunes || {}, image: j.image, agent: j.agent, model: j.model, effort: j.effort }, '*');
    return;
  }
  const r = await api('/api/chat/model', { id, ...want }).catch(err => { void sayAlert(err.message); return null; });
  // 框一律不动：同一个 Agent 当场换；要重开的（换了一家、没法当场换），后台收掉重开时对话页收到「我们关的」会静默接回新的那段
  if (r && !r.live) talks.get(id)?.contentWindow?.postMessage({ catbox: 'active', on: !talks.get(id).hasAttribute('data-off') }, '*');
  if (pick === id) {
    if (await loadAgent(id).catch(() => false)) return;
    // 现在的配置没读到：换成了的照新选的说，没换成的照原来的说；都不知道就只让对话页放开按钮
    const now = r && j ? { ...j, ...want } : j;
    talks.get(id)?.contentWindow?.postMessage(now ? { catbox: 'tune', models: now.models, tunes: now.tunes || {}, image: now.image, agent: now.agent, model: now.model, effort: now.effort } : { catbox: 'pick-over' }, '*');
  }
});
function iconOf(n) {
  if (!n) return '';
  if (n.id === 'catbox') return '/logo.svg';
  if (n.icon) return verUrl(n.icon, n.iconStamp);
  // 没模板、自己也没写图标的：一律空纸箱
  return '/cat-default.svg';
}
function drawHead() {
  const n = byId(pick), h = $('where');
  h.textContent = '';
  if (!n) return;
  const src = iconOf(n);
  if (src) {
    const ic = el('img', 'hicon'); ic.src = src; ic.alt = '';
    ic.onerror = () => { if (!ic.dataset.fallback) { ic.dataset.fallback = '1'; ic.src = '/cat-default.svg'; } else ic.remove(); };
    h.append(ic);
  }
  const title = el('span', 'htitle'); title.translate = false;   // 对话名是用户自己起的，切英文不翻（仅内置根名「猫窝」在英文界面显示 CatBox）
  const disp = x => (x.id === 'catbox' && document.documentElement.lang === 'en' && x.name === '猫窝' ? 'CatBox' : x.name);
  const way = []; for (let p = byId(n.parent); p; p = byId(p.parent)) way.unshift(disp(p));
  if (way.length) title.append(el('small', '', `${way.join(' › ')} ›`));
  title.append(el('span', 'hname', disp(n)));
  h.append(title);
  const name = disp(n);
  document.title = name === 'CatBox' ? `CatBox${staging ? ' Staging' : ''}` : `${name} · CatBox${staging ? ' 试用版' : ''}`;
}
// 项目那一行右键或触屏长按弹出的菜单：新建（最上层项目下面加一个；在子项目上就是加一个和它并排的）、改名、删除
let menuFor = '', menuAt = 0;
// 展开或收起一段对话下面的对话（左栏的小箭头、菜单里的「展开下级 / 收起下级」都走这里）
function foldChat(id) {
  if (closed.has(id)) closed.delete(id); else closed.add(id);
  keep.set('closed', [...closed]); drawTree();
}
function menu(id, x, y) {
  const m = $('menu');
  menuFor = id || '';
  m.hidden = !id;
  if (!id) return;
  menuAt = Date.now();
  $('foldkids').hidden = !kidsOf(id).length || !!searchHits();
  $('foldkids').textContent = closed.has(id) ? '展开下级' : '收起下级';
  $('pin').hidden = id === 'catbox';
  $('pin').textContent = byId(id)?.pinned ? '取消置顶' : '置顶';
  $('rename').hidden = id === 'catbox';
  $('drop').hidden = id === 'catbox';
  $('drop').textContent = byId(id)?.hidden ? '彻底删除' : '归档';
  // 按菜单实际多大摆（中英文、字号不同）：右边放不下往左挪，底下放不下往上开（手机底边还有手势条）
  const w = m.offsetWidth || 170, h = m.offsetHeight || 190, gap = 8;
  m.style.left = `${Math.max(gap, Math.min(x, innerWidth - w - gap))}px`;
  m.style.top = `${Math.max(gap, y + h + gap > innerHeight ? Math.min(y - h, innerHeight - h - gap) : y)}px`;
}
let renameEnd = null;
function askRename(cur) {
  return new Promise(resolve => {
    const d = $('rename-dlg'), inp = $('rename-input'), no = $('rename-no');
    if (d.open) { renameEnd?.('no'); if (d.open) d.close(); }
    let settled = false;
    const finish = val => {
      if (settled) return;
      settled = true;
      if (d.open) d.close(val);
      if (renameEnd === finish) renameEnd = null;
      const next = inp.value.trim();
      resolve(val === 'yes' && next ? next : '');
    };
    renameEnd = finish;
    inp.value = String(cur || '');
    no.onclick = () => finish('no');
    d.returnValue = '';
    d.querySelector('form').onsubmit = e => {
      e.preventDefault();
      const v = e.submitter?.value || 'yes';
      if (v === 'yes' && !inp.value.trim()) return;
      finish(v);
    };
    d.oncancel = e => { e.preventDefault(); finish('no'); };
    // close 事件是事后才到的：前一个关掉时的那一下到这里时新的已经开着了，不算这个的
    d.onclose = () => { if (!d.open) finish(d.returnValue); };
    d.showModal();
    inp.focus();
    inp.select();
  });
}
document.addEventListener('click', e => { if (Date.now() - menuAt < 350 || $('menu').contains(e.target)) return; menu(''); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') menu(''); });
$('new').onclick = () => { const n = byId(menuFor); menu(''); if (n) void addChat(n.id); };
$('foldkids').onclick = () => { const id = menuFor; menu(''); if (id) foldChat(id); };
$('pin').onclick = async () => { const n = byId(menuFor); menu(''); if (!n) return; try { await api('/api/tree/pin', { id: n.id, on: !n.pinned }); await loadTree(); } catch (e) { await sayAlert(e.message); } };
// 左栏搜索：输入法拼字时先不过滤（选好字再过滤）；回车打开第一个对上的，Esc、✕ 清空
const treeq = $('treeq'), treeqX = $('treeq-x');
const setTreeQ = v => { if (v === treeQ) return; treeQ = v; treeqX.hidden = !v; if (v) { $('tree').scrollTop = 0; drawTree(); } else { drawTree(); revealPick(); } };
const clearTreeQ = () => { treeq.value = ''; setTreeQ(''); };
treeq.addEventListener('input', e => { if (!e.isComposing) setTreeQ(treeq.value); });
treeq.addEventListener('compositionend', () => setTreeQ(treeq.value));
treeq.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape' && treeq.value) { e.preventDefault(); e.stopPropagation(); clearTreeQ(); return; }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const q = foldQ(treeQ).trim(), first = q && nodes.find(n => n.id !== 'catbox' && (showHidden || !n.hidden) && foldQ(n.name).includes(q));
  if (!first) return;
  choose(first.id, true);
  if (narrow.matches) { treeq.blur(); slide('mid'); }
});
treeqX.onclick = () => { clearTreeQ(); treeq.focus(); };
$('rename').onclick = async () => {
  const n = byId(menuFor); menu('');
  if (!n || n.id === 'catbox') return;
  const next = await askRename(n.name);
  if (!next || next === n.name) return;
  try { await api('/api/tree/rename', { id: n.id, name: next }); await loadTree(); } catch (e) { await sayAlert(e.message); }
};
$('recycle').onclick = () => openPopup('归档', '/raw/catbox/tabs/trash/index.html');
// 文件拖到没接着的地方（浏览器里）：默认会打开这个文件、把整个页面换掉；拦下，光标显示不能放
for (const t of ['dragover', 'drop']) addEventListener(t, e => { if (e.defaultPrevented || !e.dataTransfer?.types?.includes('Files')) return; e.preventDefault(); if (t === 'dragover') e.dataTransfer.dropEffect = 'none'; });
$('drop').onclick = async () => {
  const n = byId(menuFor); menu('');
  if (!n) return;
  const ok = n.hidden
    ? await sayConfirm(`彻底删除「${n.name}」？无痕模式对话不进归档、不留备份，将立刻永久删除本地文件与记录，无法恢复。`)
    : await sayConfirm(n.parent ? `归档「${n.name}」？它和它的对话 30 天后从本地删除，之前能从左栏底下的「归档」恢复，之后只能从备份里找回。` : `归档「${n.name}」？只从树上拿掉，目录不动，30 天内能从左栏底下的「归档」放回来。`, { skipKey: 'skipArchiveConfirm' });
  if (!ok) return;
  const wasPick = pick === n.id || pick.startsWith(`${n.id}.`);
  const fallback = n.parent || 'catbox';
  try {
    const r = await api('/api/tree/remove', { id: n.id });
    for (const id of r.ids || [n.id]) {
      dropTalk(id); dropViews(id);
      if (r.purged || n.hidden) {
        try {
          for (const k of [`catbox-items:${id}`, `catbox-draft:${id}`, `catbox-said:${id}`, `catbox.tune.${id}`]) localStorage.removeItem(k);
        } catch { /* 忽略 */ }
      }
    }
    await loadTree();
    // 等左栏的这会儿用户已经点去别的对话了，就不把他拽回上级
    const stillOn = pick === n.id || pick.startsWith(`${n.id}.`);
    if ((wasPick && stillOn) || !byId(pick)) {
      const target = byId(fallback)?.id || nodes[0]?.id || 'catbox';
      if (pick !== target || !talks.get(target) || talks.get(target).hasAttribute('data-off')) choose(target);
    }
  } catch (e) { await sayAlert(e.message); }
};

// —— 右栏：项目自己的界面，和每个项目都有的「设置」（侧边栏里选文件、存储、服务、定时；项目自己写了名叫「设置」的 ui 会收进侧边栏第一项「通用」，平台多了「手机和别的电脑」）——
// 全局弹窗（见上面 message 里的 popup）：点外面、按 Esc、点 ✕ 都关；关了清空页面
const popup = $('popup'), popupFrame = $('popup-frame');
function openPopup(title, url) {
  const pt = $('popup-title');
  pt.textContent = title;
  // 文件预览弹窗的标题是用户本地路径，标 translate="no" 防被翻译或误报英文残留中文
  pt.translate = !/\/tabs\/file\//.test(String(url || ''));
  popup.dataset.loading = '1';
  popupFrame.onload = () => {
    if (popupFrame.src && !popupFrame.src.startsWith('about:')) delete popup.dataset.loading;
    syncFrameTone(popupFrame);
    // 焦点在弹窗里的页面上时 Esc 到不了外壳：在里面也听一下（中文输入法组字期间不关）
    try { popupFrame.contentWindow.addEventListener('keydown', e => { if (e.key === 'Escape' && !(e.isComposing || e.keyCode === 229)) closePopup(); }); } catch { /* 跨域页面不管 */ }
  };
  popupFrame.src = viewUrl(url);
  if (!popup.open) popup.showModal();
}
function closePopup() { if (popup.open) popup.close(); }
popup.addEventListener('close', () => {
  popupFrame.src = 'about:blank';
  // 焦点别留在已关闭弹窗的 iframe 上：全屏时同步还给顶层退出钮，确保再按 Esc 立刻退全屏
  try { popupFrame.blur(); } catch {}
  if (fullView) try { $('full-exit').focus({ preventScroll: true }); } catch {}
  else try { document.body.focus?.(); } catch {}
});
popup.addEventListener('click', e => { if (e.target === popup) closePopup(); });
$('popup-x').onclick = closePopup;
const views = new Map();
const dropViews = id => {
  for (const [k, x] of [...views]) {
    if (k.startsWith(`${id}|`)) { clearTimeout(uiTimers.get(k)); uiTimers.delete(k); x.remove(); views.delete(k); }
  }
};
const maxViews = () => (narrow.matches ? 3 : 5);
let rightPending = false, rightTimer = 0;
const flushRight = () => {
  clearTimeout(rightTimer); rightTimer = 0;
  if (rightPending && byId(pick)) { rightPending = false; drawTabs(); }
};
// 手机端错峰预加载右栏：切栏动画、对话页接上推送和刚开始滑着看的那一会儿都不抢主线程（右栏的页跟它们同一条主线程），
// 落定 1.5 秒后等主线程空下来再悄悄画好，滑去「页面」栏秒开；点「页面」时不等，立刻画（flushRight）
const scheduleRight = (ms = 1500) => {
  rightPending = true;
  clearTimeout(rightTimer);
  const target = pick;
  const idle = window.requestIdleCallback || (fn => setTimeout(fn, 0));
  rightTimer = setTimeout(() => {
    rightTimer = 0;
    idle(() => {
      if (!rightPending || pick !== target || slideRaf || !byId(target)) return;
      rightPending = false;
      drawTabs();
    }, { timeout: 3000 });
  }, ms);
};
const uiLoaded = new Map(), uiTimers = new Map(), uiReloadAt = new Map();
let tab = '';
// 外网（手机 / Tailscale https://…:4502）打开本机项目服务页面（http://127.0.0.1:<端口>/…）时，自动改走同源反代 /svc/<端口>/…
// 同时统一给右侧项目 iframe URL 注入 ?lang=zh|en（首屏零闪烁、零跨端口轮询）
const isRemoteHost = () => location.protocol === 'https:' || (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost');
function viewUrl(u) {
  if (!u || /^data:|^about:/i.test(u)) return u;
  let out = u;
  if (isRemoteHost()) {
    const m = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)(\/.*)?$/.exec(out);
    if (m) out = `/svc/${m[1]}${m[2] || '/'}`;
  }
  try {
    const parsed = new URL(out, location.origin);
    if (!parsed.searchParams.has('lang')) parsed.searchParams.set('lang', curLang());
    return parsed.origin === location.origin && !/^https?:\/\//i.test(out)
      ? parsed.pathname + parsed.search + parsed.hash
      : parsed.href;
  } catch { return out; }
}
// 服务型页面（本机服务地址）：先问平台它在不在跑，按需起停的顺手叫醒（等它听上，最多十几秒）；还不在就换成平台等待页（写出哪个服务没在跑、能一键启动，服务起来自己换回），不让浏览器报错页露给用户。
// 外壳页的 CSP 只许连本站，所以不从这里直接去探那个端口
async function loadFrame(v, src) {
  // 模板的页：这段对话的模板要的工具（requiresTools，必须的）没装，先换成「需要工具」页（列出缺的、能装的一键装），装好它自己换回来
  if (v.needsTools && v.nodeId) {
    const r = await api(`/api/tools/missing?id=${encodeURIComponent(v.nodeId)}`).catch(() => null);
    if (r?.missing?.length) { v.dataset.loading = '1'; v.addEventListener('load', () => { delete v.dataset.loading; }, { once: true }); v.src = `/raw/catbox/tabs/need/index.html?${new URLSearchParams({ id: v.nodeId, url: src, lang: curLang() })}`; return; }
  }
  if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d+/.test(src)) {
    v.dataset.loading = '1';
    const r = await api('/api/procs/wake', { url: src, wait: 15000 }).catch(() => null);
    if (!r?.up) src = `/raw/catbox/tabs/wait/index.html?${new URLSearchParams({ id: v.nodeId || '', url: src, lang: curLang() })}`;
  }
  // 页面还没打开（手机远程连着时尤其慢）：框上先转圈，打开了收掉
  v.dataset.loading = '1';
  v.addEventListener('load', () => { delete v.dataset.loading; }, { once: true });
  v.src = src;
}
// 左栏「在干活」的光波（shell.css 的 run、runsel）：每行本来从它亮起（或左栏重画）那一刻起算，几行一起亮时光带各在各的位置；
// 一亮就把起点拨到页面时钟的 0，所有行（含选中那行）按同一个时钟走，什么时候亮、重画多少次都同步
const RUN_GLOW = new Set(['runmove', 'runsel']);
// 手机上停在别的栏时左栏的动画是暂停的（shell.css），拨 startTime 会让它又跑起来，所以暂停着的不拨，翻回左栏时再对
function syncGlow() {
  for (const a of document.getAnimations()) if (RUN_GLOW.has(a.animationName) && a.startTime !== 0 && getComputedStyle(a.effect.target).animationPlayState !== 'paused') a.startTime = 0;
}
// 一行刚亮起：顺手按它的位置拨好光带偏移和名字节拍（左栏没重画、只改了状态的也对得上）
let glowQueued = false;
document.addEventListener('animationstart', e => {
  if (!RUN_GLOW.has(e.animationName)) return;
  syncGlow();
  if (!glowQueued) { glowQueued = true; requestAnimationFrame(() => { glowQueued = false; glowChars(); }); }
});
// 左栏一级项目的图标：悬停时抖一下（perk，精神一下），点中时按 iconMotion 动一遍（见 core/tree.mjs）：没写的整张图 wobble；写了预设名就按预设动；
// 分层的叠成几张图，有 motion 的那层按 origin 转、按 clip 截。哪层图拿不到就退回整张图标
// 刚点中的那一行：图标按 iconMotion 动一遍（PICK_MS 内左栏重画也接着动，用负的 animation-delay 续上）
let picked = { id: '', at: 0 };
const PICK_MS = 600;
function markPicked(elm, id) {
  const t = performance.now() - picked.at;
  const on = picked.id === id && t < PICK_MS;
  elm.classList.toggle('picked', on);
  if (!on) return;
  elm.style.setProperty('--pk', `${-Math.round(t)}ms`);
  clearTimeout(elm._pk); elm._pk = setTimeout(() => {
    // 动完鼠标还停在这一行：先别再抖，移开再说
    elm.classList.remove('picked');
    if (elm.matches(':hover')) { elm.classList.add('calm'); elm.addEventListener('mouseleave', () => elm.classList.remove('calm'), { once: true }); }
  }, PICK_MS - t);
}
// 分组角标：草稿画铅笔、定时画钟、已发布画对勾
const GROUP_BADGES = {
  '草稿': ['draft', '<path d="M4 20l1-4L16 5l3 3L8 19z"/>'],
  '定时': ['timed', '<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/>'],
  '发布中': ['publishing', '<path d="M12 19V5m-5 5 5-5 5 5"/>'],
  '已发布': ['done', '<path d="M5.5 12.5l4 4 9-9"/>'],
};
function treeIcon(n, src) {
  const plain = (s = src) => {
    const ic = el('img', 'picon'); ic.src = s; ic.alt = ''; ic.loading = 'lazy';
    ic.dataset.motion = n.icon && typeof n.iconMotion === 'string' && n.iconMotion ? n.iconMotion : 'wobble';
    ic.onerror = () => { if (!ic.dataset.fallback) { ic.dataset.fallback = '1'; ic.src = '/cat-default.svg'; ic.dataset.motion = 'wobble'; } else ic.remove(); };
    return ic;
  };
  const layers = n.icon && n.iconMotion && Array.isArray(n.iconMotion.layers) ? n.iconMotion.layers : null;
  if (!layers) return plain();
  const box = el('span', 'picon layers'); box.setAttribute('aria-hidden', 'true');
  for (const l of layers) {
    const img = el('img'); img.src = verUrl(l.src, n.iconStamp); img.alt = '';
    img.onerror = () => { if (box.isConnected) box.replaceWith(plain()); };
    if (!l.motion) { box.append(img); continue; }
    const part = el('span', 'lpart'); if (l.clip) part.style.clipPath = l.clip;
    img.dataset.motion = l.motion; if (l.origin) img.style.transformOrigin = l.origin;
    part.append(img); box.append(part);
  }
  return box;
}
function verUrl(src, st, param = 'v', prevFrame = null) {
  if (!src || !st || src.startsWith('data:')) return src;
  try {
    const u = new URL(src, location.origin);
    u.searchParams.set(param, String(st));
    if (prevFrame && u.origin === location.origin && !u.hash) {
      try { const h = prevFrame.contentWindow?.location?.hash || ''; if (h) u.hash = h; } catch { /* 跨域忽略 */ }
    }
    return u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
  } catch { return src; }
}
function scheduleUiReload(key, frame, node, st) {
  clearTimeout(uiTimers.get(key));
  const since = Date.now() - (uiReloadAt.get(key) || 0);
  const wait = Math.max(400, 1500 - since);
  uiTimers.set(key, setTimeout(async () => {
    uiTimers.delete(key);
    if (!frame.isConnected || frame.keep) return;
    if (frame.hasAttribute('data-off')) { frame.dataset.stale = String(st); return; }
    const busyList = (await api('/api/busy').catch(() => ({ busy: [] }))).busy || [];
    if (node?.name && busyList.includes(node.name)) return;
    uiLoaded.set(key, st);
    uiReloadAt.set(key, Date.now());
    void loadFrame(frame, verUrl(viewUrl(frame.baseUrl), st, '_cb', frame));
  }, wait));
}
function syncUiStamps() {
  for (const [key, v] of views) {
    if (!v.baseUrl || v.keep) continue;
    const n = byId(v.nodeId);
    const st = n?.uiStamps?.[v.uiName] || 0;
    if (!st || st <= (uiLoaded.get(key) || 0)) continue;
    if (v.hasAttribute('data-off')) { v.dataset.stale = String(st); uiLoaded.set(key, st); continue; }
    scheduleUiReload(key, v, n, st);
  }
  for (const v of views.values()) v.syncGeneral?.();
}
function tabsOf(n) {
  // 页签按名字认（记着上次开的哪页）；同名的第二页起改按编号认（服务器给的编号不重样），不然两页一起亮、后一页开不到
  const named = new Set();
  const tabList = (n.tabs || n.ui || [])
    .filter(u => u.name !== '设置' && (!narrow.matches || u.mobile !== false))
    .map(u => { const key = named.has(u.name) && u.id ? `ui:#${u.id}` : `ui:${u.name}`; named.add(u.name); return { key, name: u.name, url: u.url, keep: u.keep }; });
  // 每一级都有「系统」，手机上也一样
  return [...tabList, { key: 'settings', name: '系统' }];
}
// 右栏末尾带二级菜单的「系统」页签：设置、任务（进行中、待办 / 待议、定时）、Token、开发（含后台：在跑的 Agent、服务和临时进程），最后是「文档」（子页简介：模板是什么、有哪些页、下级模板、相关技能、文档；子页规范、文件）
function allSettingsItems(id) {
  const n = byId(id), own = (n?.tabs || n?.ui || []).find(u => u.name === '设置');
  return [
    ...(own ? [{ key: 'general', name: '设置', url: own.url, keep: own.keep, frame: `cb:${id}|ui:${own.name}` }] : []),
    { key: 'todo', name: '任务', url: `/raw/catbox/tabs/dev/index.html?id=${encodeURIComponent(id)}&view=todo` },
    { key: 'tokens', name: 'Token', url: `/raw/catbox/tabs/tokens/index.html?id=${encodeURIComponent(id)}` },
    { key: 'dev', name: '开发', url: id === 'catbox' ? '/raw/catbox/tabs/dev/index.html' : `/raw/catbox/tabs/dev/index.html?id=${encodeURIComponent(id)}` },
    { key: 'about', name: '文档', url: `/raw/catbox/tabs/context/index.html?id=${encodeURIComponent(id)}` },
  ];
}
function tabIconSvg(name, key) {
  if (key === 'settings' || /设置|系统/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';
  if (/直播记录/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
  if (/直播/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="2.5"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.5 5.5a9.5 9.5 0 0 0 0 13M18.5 5.5a9.5 9.5 0 0 1 0 13"/></svg>';
  if (/剪辑/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9.5l5 2.5-5 2.5z"/></svg>';
  if (/录像|录音/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8"/></svg>';
  if (/数据|统计/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h16M7 16v-5M12 16V7M17 16v-8"/></svg>';
  if (/行程|日历/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M8 2v4M16 2v4M3 10h18"/></svg>';
  if (/学习|作业|识字/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5z"/><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20"/></svg>';
  if (/清单|待办|事项|任务/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2"/></svg>';
  if (/定时/.test(name)) return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M9 2h6"/></svg>';
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/></svg>';
}
// 新的待议：这段对话（连下级）有比这台设备上次看「任务」更新的待议，「系统」页签和子菜单里的「任务」挂黄点；
// 看了「任务」就算看过。待议变了经 todos 事件重取
let triageLatest = 0, triageRequest = 0;
const triageSeenKey = id => `todoSeen.${id}`;
function viewingTodo() {
  if (tab !== 'settings' || document.hidden || (narrow.matches && document.body.dataset.pane !== 'right')) return false;
  const list = allSettingsItems(pick), want = keep.get(`set.${pick}`, '');
  return (list.some(x => x.key === want) ? want : list[0]?.key) === 'todo';
}
function paintTriage() {
  const key = triageSeenKey(pick);
  const hasNew = triageLatest > Number(keep.get(key, 0));
  const viewed = hasNew && viewingTodo();
  if (viewed) keep.set(key, triageLatest);
  const on = hasNew && !viewed;
  for (const b of document.querySelectorAll('#tabs [data-tkey="settings"], .setnav [data-skey="todo"]')) b.toggleAttribute('data-new', on);
}
async function checkTriage() {
  const id = pick, request = ++triageRequest;
  const j = await fetch(`/api/dev/todos?id=${encodeURIComponent(id)}&scope=1`).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (id !== pick || request !== triageRequest || !j) return;
  triageLatest = Math.max(0, ...(j.todos || []).filter(t => t.kind === 'triage' && (t.status || 'todo') === 'todo').map(t => Number(t.updatedAt || t.at) || 0));
  paintTriage();
}
let triageFor = '';
function drawTabs() {
  const n = byId(pick), bar = $('tabs');
  bar.textContent = '';
  if (!n) return;
  const list = tabsOf(n);
  // 手机上只有一个页签也照样显示底部页签栏，看得出这页是什么
  bar.hidden = false;
  if (!list.some(t => t.key === tab)) tab = keep.get(`tab.${n.id}`, '') || list[0].key;
  if (tab === 'tasks') tab = 'settings'; // 以前单独的「任务」页签并回了「系统」
  if (!list.some(t => t.key === tab)) tab = list[0].key;
  for (const t of list) {
    const b = el('button', ''); b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(t.key === tab));
    const ic = el('span', 'ticon'); ic.innerHTML = tabIconSvg(t.name, t.key);
    b.append(ic, el('span', 'tlabel', t.name));
    b.dataset.tkey = t.key;
    b.onclick = () => { tab = t.key; keep.set(`tab.${n.id}`, tab); drawTabs(); };
    bar.append(b);
  }
  if (triageFor !== n.id) { triageFor = n.id; triageLatest = 0; void checkTriage(); }
  paintTriage();
  // 选中的页签露出来；只滚页签栏自己（scrollIntoView 会连手机上三栏的横滑一起滚）
  const on = bar.querySelector('[aria-selected="true"]');
  if (on) {
    const l = on.offsetLeft - bar.offsetLeft, r = l + on.offsetWidth, pad = 30;
    if (l < bar.scrollLeft) bar.scrollLeft = Math.max(0, l - pad);
    else if (r > bar.scrollLeft + bar.clientWidth - (narrow.matches ? 0 : 130)) bar.scrollLeft = r - bar.clientWidth + (narrow.matches ? pad : 130 + pad);
  }
  tabEdges();
  showView(n, list.find(t => t.key === tab));
}
// 页签栏放不下时，哪边还有没露出来的页签，哪边边缘就淡出去，看得出能滑
function tabEdges() {
  const bar = $('tabs');
  const max = bar.scrollWidth - bar.clientWidth;
  bar.classList.toggle('more-left', bar.scrollLeft > 1);
  bar.classList.toggle('more-right', max - bar.scrollLeft > 1);
}
// 一次单指滑动松手时回 { dx, dy, dt, target }。刚翻完页吸附还没停稳时浏览器有时只发 pointerup、不发 touchend，两个都听，先到的算；
// 挂在捕获阶段，页面自己拦了冒泡也收得到
function onSwipe(node, done) {
  let sx = 0, sy = 0, st = 0, live = false;
  const opt = { passive: true, capture: true };
  node.addEventListener('touchstart', e => {
    live = e.touches.length === 1;
    if (live) { const t = e.touches[0]; sx = t.clientX; sy = t.clientY; st = Date.now(); }
  }, opt);
  const end = (x, y, target) => { if (!live) return; live = false; done({ dx: x - sx, dy: y - sy, dt: Date.now() - st, target }); };
  node.addEventListener('touchend', e => { const t = e.changedTouches[0]; if (t) end(t.clientX, t.clientY, e.target); }, opt);
  node.addEventListener('pointerup', e => { if (e.pointerType === 'touch') end(e.clientX, e.clientY, e.target); }, opt);
}
function bindViewSwipe(frame) {
  frame.addEventListener('load', () => {
    syncFrameTone(frame);
    try {
      const doc = frame.contentDocument;
      // 记在文档上：框先载入空白页再换真页面时 window 会沿用，记在 window 上真页面就绑不上了
      if (!doc || doc.__cbSwipe) return;
      doc.__cbSwipe = true;
      const canScrollX = (node, dx) => {
        for (let p = node; p && p !== doc.body && p !== doc.documentElement; p = p.parentElement) {
          if (p.tagName === 'CANVAS' || (p.tagName === 'INPUT' && p.type === 'range') || p.closest?.('.leaflet-container')) return true;
          if (p.scrollWidth > p.clientWidth + 4) {
            const ox = doc.defaultView.getComputedStyle(p).overflowX;
            if (ox === 'auto' || ox === 'scroll') {
              if (dx > 0 && p.scrollLeft > 2) return true;
              if (dx < 0 && p.scrollLeft + p.clientWidth < p.scrollWidth - 2) return true;
            }
          }
        }
        return false;
      };
      onSwipe(doc, ({ dx, dy, dt, target }) => {
        if (!narrow.matches || dt > 550 || Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
        if (canScrollX(target, dx) || !paneResting()) return;
        // 界面右滑回对话；界面已在最右，左滑不动（不绕回项目）
        if (dx > 0) slideAfterTouch('mid');
      });
    } catch { /* 跨域 iframe 忽略 */ }
  });
}
function showView(n, t) {
  const key = `${n.id}|${t.key}`;
  let v = views.get(key);
  const st = t.url ? (n.uiStamps?.[t.name] || 0) : 0;
  if (!v) {
    // 项目界面可能要麦克风、摄像头（录像）、剪贴板、全屏：框上放开，用不用由 Mac 外壳只给本机页面
    // 框的名字 cb:<项目>|<页签>：Mac 外壳凭它认出是哪一页在说话、盖在哪儿（见 app/main.mjs）
    if (t.url) {
      v = el('iframe'); v.name = `cb:${key}`; v.keep = !!t.keep; v.baseUrl = t.url; v.uiName = t.name; v.nodeId = n.id; v.needsTools = true;
      v.setAttribute('aria-label', t.name);
      v.allow = 'microphone *; camera *; clipboard-read *; clipboard-write *; fullscreen *; autoplay *';
      void loadFrame(v, verUrl(viewUrl(t.url), st, '_cb'));
      bindViewSwipe(v);
      uiLoaded.set(key, st);
    }
    else { v = el('div', 'view'); v.draw = settingsView(v, n.id); }
    $('views').append(v); views.set(key, v);
  } else if (v.baseUrl && v.dataset.stale) {
    const nextSt = Math.max(Number(v.dataset.stale) || 0, st);
    delete v.dataset.stale;
    uiLoaded.set(key, nextSt);
    uiReloadAt.set(key, Date.now());
    void loadFrame(v, verUrl(viewUrl(v.baseUrl), nextSt, '_cb', v));
  } else if (v.baseUrl && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+/.test(v.baseUrl)) {
    // 早就开着的页：它的服务可能闲着睡了，切回来先叫醒；真是刚叫醒的就重载这一页
    const frame = v;
    void api('/api/procs/wake', { url: v.baseUrl, wait: 15000 }).then(r => { if (r?.woke) void loadFrame(frame, verUrl(viewUrl(frame.baseUrl), Math.max(uiLoaded.get(key) || 0, st), '_cb', frame)); }, () => {});
  }
  v.at = Date.now();
  for (const [k, x] of views) x.toggleAttribute('data-off', k !== key);
  if (fullView && fullView !== v) setFull(false);
  v.draw?.();
  const vLimit = maxViews();
  for (const [k, x] of [...views].filter(([k, x]) => k !== key && !x.keep).sort((a, b) => a[1].at - b[1].at)) { if (views.size <= vLimit) break; clearTimeout(uiTimers.get(k)); uiTimers.delete(k); x.remove(); views.delete(k); }
  frames();
  shownTell();
}
function settingsView(box, id) {
  box.className = 'view settings';
  const curKey = `set.${id}`;
  const wrap = el('div', 'setwrap');
  const nav = el('nav', 'setnav'); nav.setAttribute('aria-label', '设置');
  const body = el('div', 'setbody stack');
  wrap.append(nav, body);
  box.append(wrap);
  const panes = new Map();
  let cur = keep.get(curKey, '');
  function show(want) {
    const list = allSettingsItems(id);
    if (want && list.some(x => x.key === want)) { cur = want; keep.set(curKey, cur); }
    if (!list.some(x => x.key === cur)) cur = list[0].key;
    nav.textContent = '';
    for (const it of list) {
      const b = el('button', '', it.name); b.type = 'button'; b.dataset.skey = it.key;
      if (it.key === cur) b.setAttribute('aria-current', 'page');
      b.onclick = () => show(it.key);
      nav.append(b);
    }
    const it = list.find(x => x.key === cur);
    let p = panes.get(it.key);
    const gKey = `${id}|ui:设置`;
    const gSt = it.key === 'general' ? (byId(id)?.uiStamps?.['设置'] || 0) : 0;
    if (!p) {
      if (it.url) {
        p = el('iframe'); if (it.frame) p.name = it.frame; p.keep = !!it.keep;
        if (it.key === 'general') { p.baseUrl = it.url; p.uiName = '设置'; p.nodeId = id; uiLoaded.set(gKey, gSt); }
        p.setAttribute('aria-label', it.name);
        p.allow = 'microphone *; camera *; clipboard-read *; clipboard-write *; fullscreen *; autoplay *';
        void loadFrame(p, it.key === 'general' ? verUrl(viewUrl(it.url), gSt, '_cb') : viewUrl(it.url));
        bindViewSwipe(p);
      }
      else p = el('div', 'view');
      body.append(p); panes.set(it.key, p);
    } else if (p.baseUrl && p.dataset.stale) {
      const nextSt = Math.max(Number(p.dataset.stale) || 0, gSt);
      delete p.dataset.stale;
      uiLoaded.set(gKey, nextSt);
      uiReloadAt.set(gKey, Date.now());
      void loadFrame(p, verUrl(viewUrl(p.baseUrl), nextSt, '_cb', p));
    }
    for (const [k, x] of panes) x.toggleAttribute('data-off', k !== it.key);
    paintTriage();
    p.draw?.();
    frames();
  }
  box.open = key => show(key);
  box.reloadActive = () => {
    const p = panes.get(cur);
    if (!p) return;
    if (p.tagName === 'IFRAME') {
      const base = p.baseUrl || p.src;
      void loadFrame(p, verUrl(viewUrl(base), Date.now(), '_cb', p));
    } else p.draw?.();
  };
  box.syncGeneral = () => {
    const p = panes.get('general');
    if (!p?.baseUrl || p.keep) return;
    const n = byId(id), st = n?.uiStamps?.['设置'] || 0;
    const gKey = `${id}|ui:设置`;
    if (!st || st <= (uiLoaded.get(gKey) || 0)) return;
    if (box.hasAttribute('data-off') || p.hasAttribute('data-off')) { p.dataset.stale = String(st); uiLoaded.set(gKey, st); return; }
    scheduleUiReload(gKey, p, n, st);
  };
  return () => show();
}
// 全屏：右栏露着的这一页盖满整个屏幕，跟着手机方向转（安卓壳另把状态栏、导航栏藏起来，转向不看系统的方向锁）；
// 能用浏览器全屏的顺带全屏；Esc、角上的退出钮、浏览器自己退出全屏都退出；页面里也可发 { catbox: 'fullscreen', on } 自己进出
const shownView = () => {
  return [...$('views').children].find(x => !x.hasAttribute('data-off'));
};
// 进出一次编一个号：浏览器全屏的进出事件是异步到的，退出那次迟到的事件不能把紧接着又进的全屏关掉
let fullGen = 0, fsGen = -1;
function setFull(on) {
  const v = on ? shownView() : null;
  if (on && !v) return;
  if ((v || null) === fullView) return;
  fullGen++;
  const was = fullView;
  was?.classList.remove('full');
  // 从铺满（fixed）退回右栏时 Chromium 偶尔不给 iframe 重排，退出后还是整窗那么大：改一下尺寸逼它重排
  if (was) { was.style.width = '99%'; void was.offsetWidth; was.style.width = ''; }
  fullView = v || null;
  fullView?.classList.add('full');
  document.body.classList.toggle('full', !!fullView);
  $('full-exit').hidden = !fullView;
  // 安卓壳自己藏系统栏、管转向（WebView 里调网页全屏要壳另外接，不接会黑屏）；别处用浏览器全屏
  if (nativeHas('ui.fullscreen')) nativeSync('ui.fullscreen', { on: !!fullView });
  else try {
    if (fullView && !document.fullscreenElement) document.documentElement.requestFullscreen?.({ navigationUI: 'hide' })?.catch?.(() => {});
    else if (!fullView && document.fullscreenElement) document.exitFullscreen?.()?.catch?.(() => {});
  } catch { /* 不让全屏的环境照样铺满窗口 */ }
  // 退出钮别抢游戏的焦点：进了全屏把焦点交给这一页，并在同源右栏及其内嵌子框（如系统页签）里听一下 Esc
  if (fullView?.tagName === 'IFRAME') { bindFullEsc(fullView); try { fullView.focus(); } catch { /* 跨域照样能点 */ } }
  else if (fullView) { for (const f of fullView.querySelectorAll('iframe')) bindFullEsc(f); }
  frames();
  shownTell();
}
for (const id of ['desk-full', 'mtop-full']) $(id).onclick = () => setFull(true);
if (nativeHas('ui.fullscreen')) nativeSync('ui.fullscreen', { on: false });
$('full-exit').onclick = () => setFull(false);
document.addEventListener('fullscreenchange', () => {
  // 全屏的是某个框：页面里的视频自己按的，不归这里管（进来不退它，它退了也不跟着动）
  if (document.fullscreenElement && document.fullscreenElement !== document.documentElement) return;
  if (document.fullscreenElement) { fsGen = fullGen; if (!fullView) document.exitFullscreen?.()?.catch?.(() => {}); return; }
  // 用户自己退了浏览器全屏（不是我们退的）：跟着退
  if (fullView && fsGen === fullGen) setFull(false);
  fsGen = -1;
});
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !fullView || e.isComposing || e.keyCode === 229) return;
  if (popup.open || document.querySelector('dialog[open]') || !$('menu').hidden) return;
  setFull(false);
});
addEventListener('resize', () => { if (fullView) frames(); });
// 告诉 Mac 外壳右栏每个框在窗口里的哪儿、露没露出来（项目的外壳程序把平台网页盖在框里的某一块上，框藏了它也收起来）；变了才说
let framesWas = '';
function frames() {
  if (!window.catbox?.frames) return;
  const box = $('views').getBoundingClientRect(), list = [];
  for (const v of $('views').querySelectorAll('iframe[name^="cb:"]')) {
    const r = v.getBoundingClientRect();
    const b = v === fullView ? { left: 0, top: 0, right: innerWidth, bottom: innerHeight } : box;
    const x = Math.max(r.left, b.left, 0), y = Math.max(r.top, b.top, 0), right = Math.min(r.right, b.right, innerWidth), bottom = Math.min(r.bottom, b.bottom, innerHeight);
    const on = !v.closest('[data-off]') && right - x > 40 && bottom - y > 40 && document.visibilityState === 'visible';
    list.push({ name: v.name, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), clip: { x: Math.round(x), y: Math.round(y), w: Math.round(Math.max(0, right - x)), h: Math.round(Math.max(0, bottom - y)) }, on });
  }
  const now = JSON.stringify(list);
  if (now !== framesWas) { framesWas = now; window.catbox.frames(list); }
}
setInterval(frames, 250);
// 告诉右栏每个页面自己露没露出来（{ catbox: 'shown', on }）：切走的页面只是藏起来（visibility），手机上划到别的栏时页面只是挪出屏幕，页面里自己都看不出；
// 要露着、有大小、大半在屏幕里、外壳在前台才算露出来。变了才说，新载入的页面先说一次
const shownWas = new WeakMap();
const inView = el => { const r = el.getBoundingClientRect(), w = Math.min(r.right, innerWidth) - Math.max(r.left, 0), h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0); return w > r.width / 2 && h > 40; };
function shownTell() {
  for (const v of $('views').querySelectorAll('iframe')) {
    const on = !v.closest('[data-off]') && v.offsetWidth > 40 && v.offsetHeight > 40 && inView(v) && document.visibilityState === 'visible';
    if (shownWas.get(v) === on) continue;
    shownWas.set(v, on);
    v.contentWindow?.postMessage({ catbox: 'shown', on }, '*');
  }
}
setInterval(shownTell, 250);
document.addEventListener('visibilitychange', shownTell);
$('views').addEventListener('load', e => { if (e.target.tagName === 'IFRAME') { shownWas.delete(e.target); shownTell(); } }, true);
addEventListener('resize', frames);
addEventListener('resize', () => glowChars());
// Mac 外壳叫的：换到某个项目的某个页签（项目的外壳程序要把人带过去时用，比如直播记录「剪这条」带到那支视频）
window.catboxGo = (id, tabName) => {
  if (!byId(id)) return false;
  if (id !== pick) { choose(id, true); revealPick(); }
  const t = tabName && tabsOf(byId(id)).find(x => x.name === tabName);
  const sub = !t && tabName && allSettingsItems(id).find(x => x.name === tabName || x.key === tabName);
  if (t) { tab = t.key; keep.set(`tab.${id}`, tab); rightPending = false; drawTabs(); }
  else if (sub) { tab = 'settings'; keep.set(`tab.${id}`, tab); keep.set(`set.${id}`, sub.key); rightPending = false; drawTabs(); views.get(`${id}|settings`)?.open?.(sub.key); }
  if (narrow.matches) slide('right');
  return true;
};
// 安卓 App：点通知进来，打开那段对话；列表还没读到、没有这段时回 false（App 隔一会儿再试）
window.catboxOpenChat = id => {
  if (!byId(id)) return false;
  choose(id, true); revealPick();
  if (narrow.matches) slide('mid');
  return true;
};
// 桌面外壳菜单「管理与连接远端电脑…」：打开猫窝「设置 › 连接」
window.catboxOpenConn = () => {
  window.catboxGo('catbox', 'general');
  const send = () => {
    const f = views.get('catbox|settings')?.querySelector('iframe[src*="tabs/settings/"]');
    if (!f) return false;
    const go = () => f.contentWindow?.postMessage({ catbox: 'settings-tab', tab: 'conn' }, '*');
    const loaded = !f.dataset.loading && f.contentDocument?.readyState === 'complete' && f.contentWindow?.location?.href !== 'about:blank';
    if (loaded) go();
    else f.addEventListener('load', go, { once: true });
    return true;
  };
  if (!send()) setTimeout(send, 120);
};

const setMtopPane = which => {
  const changed = document.body.dataset.pane !== which;
  document.body.dataset.pane = which;
  for (const b of document.querySelectorAll('#mtop .mtop-tabs button[data-pane]')) {
    b.setAttribute('aria-selected', String(b.dataset.pane === which));
  }
  if (which === 'right') { flushRight(); if (changed) paintTriage(); }
  if (which === 'left') setTimeout(() => { glowChars(); syncGlow(); }, 260);   // 翻到左栏：字的位置定了再对一遍，暂停过的光波接回同一个时钟
};
// 点页签、点项目翻页：自己画 200ms 的快速翻页（浏览器自带的 smooth 在安卓 WebView 里慢，也调不了）；
// 翻的时候先关掉吸附，到了再开；手指一碰就停，交给手指（手指滑动本来就是原生跟手吸附）
let slideRaf = 0, slideDone = null;
const flushSlideDone = () => { const fn = slideDone; slideDone = null; fn?.(); };
const stopSlide = () => { if (slideRaf) { cancelAnimationFrame(slideRaf); slideRaf = 0; $('cols').style.scrollSnapType = ''; } flushSlideDone(); };
// 还没起好（服务慢）用户就点了页签或滑了：起好后不再把他拽回对话那一栏
let paneByHand = false;
$('cols').addEventListener('touchstart', () => { if (!booted) paneByHand = true; stopSlide(); }, { passive: true, capture: true });
const slide = (which, instant = false, onDone = null) => {
  if (!booted) paneByHand = true;
  setMtopPane(which);
  const cols = $('cols'), pane = $(which);
  if (!narrow.matches || instant || matchMedia('(prefers-reduced-motion: reduce)').matches) { stopSlide(); pane.scrollIntoView({ behavior: 'instant', inline: 'start', block: 'nearest' }); onDone?.(); return; }
  stopSlide();
  const from = cols.scrollLeft, to = Math.max(0, Math.min(from + pane.getBoundingClientRect().left - cols.getBoundingClientRect().left, cols.scrollWidth - cols.clientWidth));
  if (Math.abs(to - from) < 2) { onDone?.(); return; }
  const t0 = performance.now(), MS = 200, ease = t => 1 - (1 - t) ** 3;
  slideDone = onDone;
  cols.style.scrollSnapType = 'none';
  const step = now => {
    const t = Math.min(1, (now - t0) / MS);
    cols.scrollLeft = from + (to - from) * ease(t);
    if (t < 1) slideRaf = requestAnimationFrame(step);
    else { slideRaf = 0; cols.style.scrollSnapType = ''; flushSlideDone(); }
  };
  slideRaf = requestAnimationFrame(step);
};
// 手势刚松手时浏览器还要给这次滑动收尾（吸附回原位），立刻翻页会被它打断；稍等一下再翻
const slideAfterTouch = which => { setMtopPane(which); setTimeout(() => slide(which), 80); };
$('toleft').onclick = () => slide('left');
$('toright').onclick = () => slide('right');
if ($('leftback')) $('leftback').onclick = () => slide('mid');
$('where').onclick = () => { if (narrow.matches) slide('left'); };
for (const b of document.querySelectorAll('#mtop .mtop-tabs button[data-pane]')) {
  b.onclick = () => slide(b.dataset.pane);
}
// 桌面与手机右上角刷新钮：有服务端更新时直接整页重载；否则刷新项目树 + 当前面板（不丢未发草稿）
async function handleManualRefresh(btn) {
  // 安卓 App 里电脑连不上了（比如关了 Wi-Fi，页面还开在局域网地址上）：让 App 把配对的几个地址重新试一遍，换到能连的那个
  // 离线时点它：重新连接
  if (offNow) { void retryOffline(); return; }
  if (nativeHas('host.reconnect') && !(await fetch('/api/tree?probe=1', { cache: 'no-store', signal: AbortSignal.timeout(3000) }).then(r => r.ok || r.status === 403, () => false))) { nativeSync('host.reconnect'); return; }
  if (updatePending) return reloadHere();
  if (btn) {
    btn.classList.remove('spin');
    void btn.offsetWidth;
    btn.classList.add('spin');
    setTimeout(() => btn.classList.remove('spin'), 520);
  }
  await loadTree();
  const curPane = narrow.matches ? paneNow() : 'right';
  if (curPane === 'right') {
    const v = views.get(`${pick}|${tab}`);
    if (v) {
      if (v.tagName === 'IFRAME') {
        const st = Date.now();
        uiLoaded.set(`${pick}|${tab}`, st);
        void loadFrame(v, verUrl(viewUrl(v.baseUrl || v.src), st, '_cb', v));
      } else if (v.reloadActive) {
        v.reloadActive();
      } else {
        v.draw?.();
      }
    }
  } else if (curPane === 'mid') {
    const f = talks.get(pick);
    if (f) {
      let draft = '';
      try { draft = f.contentDocument?.getElementById('text')?.value?.trim() || ''; } catch { /* 跨域忽略 */ }
      if (draft || !talkFree(f)) {
        f.contentWindow?.postMessage({ catbox: 'active', on: true }, '*');
      } else {
        f.src = verUrl(f.src, Date.now(), '_cb');
      }
    }
    void loadAgent(pick);
  }
}
if ($('mtop-refresh')) $('mtop-refresh').onclick = () => void handleManualRefresh($('mtop-refresh'));
if ($('desk-refresh')) $('desk-refresh').onclick = () => void handleManualRefresh($('desk-refresh'));

// 手机上按系统返回键：先关弹窗/菜单/图片预览，再从项目树或右栏退回对话，避免误退应用
function paneNow() {
  if (!narrow.matches) return 'mid';
  const x = $('cols').scrollLeft, w = $('cols').clientWidth || innerWidth || 1;
  return x < w * 0.5 ? 'left' : x > w * 1.5 ? 'right' : 'mid';
}
// 三栏正停在某一屏上（没在跟手拖动或吸附途中）
function paneResting() {
  const c = $('cols'), w = c.clientWidth || 1;
  return Math.abs(c.scrollLeft - Math.round(c.scrollLeft / w) * w) < 3;
}
let paneRaf = 0;
// 自己画翻页（slideRaf）的途中不按位置改页签：不然翻到一半离上一栏近，高亮会闪回上一栏再跳过来
$('cols').addEventListener('scroll', () => {
  if (!narrow.matches || paneRaf || slideRaf) return;
  paneRaf = requestAnimationFrame(() => { paneRaf = 0; setMtopPane(paneNow()); });
}, { passive: true });
// 返回（安卓的返回键、边缘返回手势）先关最上面那层浮层：弹窗里页面的、外壳自己的弹窗和菜单、露着的页面里的，都关完了才翻栏、退出。
// 页面里开着浮层（菜单、弹窗、大图）的要告诉外壳（发给 window.top，嵌了几层都行）：{ catbox: 'overlay', open: true | false }；返回时外壳给它发 { catbox: 'back' }，页面关掉最上面那层。
// 跟外壳同源的页面不用发：外壳直接关它开着的 dialog 和 popover，或调它的 window.catboxPageBack()（关掉了回 true）
const overlayOpen = new Set();
// 报浮层的那个窗口在不在这个框里（跨域也能顺着 parent 往上找）
const inside = (x, w) => { try { for (let p = x, i = 0; p && i < 8; p = p.parent, i++) { if (p === w) return true; if (p === window || p === p.parent) return false; } } catch { /* 找不到就算不在 */ } return false; };
function frameBack(f) {
  const w = f?.contentWindow;
  if (!w) return false;
  try {
    const doc = w.document;
    if (w.catboxPageBack?.() || w.catboxChatBack?.()) return true;
    const dlg = [...doc.querySelectorAll('dialog[open]')].pop();
    if (dlg) { dlg.close('no'); return true; }
    const pop = [...doc.querySelectorAll(':popover-open')].pop();
    if (pop) { pop.hidePopover(); return true; }
  } catch { /* 跨域：看它自己报的 */ }
  const r = [...overlayOpen].find(x => x.closed ? (overlayOpen.delete(x), false) : inside(x, w));
  if (r) { overlayOpen.delete(r); r.postMessage({ catbox: 'back' }, '*'); return true; }
  return false;
}
window.catboxBack = () => {
  if (popup.open) { if (!frameBack($('popup-frame'))) closePopup(); return true; }
  const dlg = [...document.querySelectorAll('dialog[open]')].filter(d => d !== popup).pop();
  if (dlg) { dlg.close('no'); return true; }
  if (!$('menu').hidden) { menu(''); return true; }
  if (!$('hostmenu').hidden) { hostMenu(false); return true; }
  const pane = narrow.matches ? paneNow() : '';
  if ((fullView || pane === 'right') && frameBack(shownView())) return true;
  if (fullView) { setFull(false); return true; }
  if ((pane === '' || pane === 'mid') && frameBack(talks.get(pick))) return true;
  if (narrow.matches && pane !== 'mid') { slide('mid'); return true; }
  return false;
};
// 安卓系统语音识别结果转交当前对话页
window.catboxSpeechResult = text => {
  if (text) talks.get(pick)?.contentWindow?.postMessage({ catbox: 'speech', text: String(text) }, '*');
};
// 安卓系统「分享 → CatBox」送进来的文字/链接/图片/文件：送进当前对话输入框和附件
let pendingSharePayload = null;
function flushPendingShare() {
  if (!pendingSharePayload) return false;
  const f = talks.get(pick);
  if (!f || f.dataset.ready !== '1' || !f.contentWindow) return false;
  const payload = pendingSharePayload;
  pendingSharePayload = null;
  f.contentWindow.postMessage({ catbox: 'incoming-share', payload }, '*');
  return true;
}
window.catboxIncomingShare = raw => {
  let payload = raw;
  if (typeof raw === 'string') {
    try { payload = JSON.parse(raw); } catch { payload = { text: raw }; }
  }
  if (!payload || typeof payload !== 'object') return false;
  pendingSharePayload = payload;
  if (narrow.matches) slide('mid');
  flushPendingShare();
  return true;
};
// 冷启动兜底：主动取一次原生层暂存的系统分享内容
if (nativeHas('share.takePending')) {
  const got = nativeSync('share.takePending');
  if (got) window.catboxIncomingShare(got);
}
if (narrow.matches) requestAnimationFrame(() => slide(paneBefore || 'mid', true));

// —— 选一个项目 ——
// 不是在左栏里点的（打开、刷新、新建、从别处跳过来）：收起的上级展开，选中那一行不在眼前就滚到中间（只滚左栏自己，手机的三栏不动）
function revealPick() {
  let opened = false;
  for (let p = byId(byId(pick)?.parent); p; p = byId(p.parent)) if (closed.delete(p.id)) opened = true;
  if (opened) { keep.set('closed', [...closed]); drawTree(); }
  const tree = $('tree'), row = tree.querySelector('.node[aria-current="true"]');
  if (!row) return;
  const t = tree.getBoundingClientRect(), r = row.getBoundingClientRect();
  if (r.top < t.top || r.bottom > t.bottom) tree.scrollTop += r.top - t.top - (t.height - r.height) / 2;
}
// 「列表」页签上的黄点。整棵树重画和原地换选中（markPick）都要重算，
// 不然点开干完没看的那段后，那一行的点没了，页签上的还亮着
function syncDots() {
  const badge = $('navbadge');
  // 「列表」页签的黄点只跟列表里的黄点一致：有在等你回答或干完没看的才亮，在跑的不算
  if (badge) badge.hidden = !nodes.some(n => n.id !== pick && ['ask', 'done'].includes(phaseOf(n)));
  // 收起的上级替下级亮的那个点一起算，两处才一致
  for (const row of [$('home'), ...$('tree').querySelectorAll('.node')]) { const id = row.id === 'home' ? 'catbox' : row.dataset.id; row.toggleAttribute('data-under', closed.has(id) && kidsWait(id)); }
}
// 仅原地切换左栏选中态，不重建整棵树 DOM（找不到目标行时再兜底 drawTree）
function markPick(id) {
  for (const prev of document.querySelectorAll('#home[aria-current="true"], #tree .node[aria-current="true"]')) {
    prev.removeAttribute('aria-current');
  }
  const top = $('home');
  const target = id === 'catbox'
    ? (top && !top.hidden ? top : null)
    : [...$('tree').querySelectorAll('.node')].find(r => r.dataset.id === id);
  if (!target) return false;
  target.setAttribute('aria-current', 'true');
  if (target.dataset.phase === 'done') target.removeAttribute('data-phase');
  markPicked(target, id);
  syncDots();
  return true;
}
function choose(id, byHand = false, { deferMid = false } = {}) {
  const cur = byId(id);
  if (!cur) return;
  if (byHand && id !== pick) picked = { id, at: performance.now() };
  pick = id; keep.set('pick', id);
  if (cur.doneAt) markSeen(id, cur.doneAt);
  tuneNow = null;
  if (!markPick(id)) drawTree();
  drawHead();
  $('gone').hidden = !cur.missing; $('gone-dir').textContent = cur.missing ? cur.dir || '' : '';
  if (cur.missing) {
    for (const [, x] of talks) { x.setAttribute('data-off', ''); x.contentWindow?.postMessage({ catbox: 'active', on: false }, '*'); }
  } else if (deferMid) {
    // 手机切栏动画期间只做纯属性切换（已有缓存框直接露出来），避免新建 iframe / 发网络请求跟 200ms 动画抢主线程
    for (const [k, x] of talks) x.toggleAttribute('data-off', k !== id);
  } else {
    talkFrame(id); void loadAgent(id);
  }
  tab = '';
  // 手机上当前不在右栏时先错开切栏动画，落定后后台预加载右栏（滑去「页面」栏秒开）
  if (narrow.matches && document.body.dataset.pane !== 'right') {
    for (const [, x] of views) x.setAttribute('data-off', '');
    shownTell();
    if (deferMid) { clearTimeout(rightTimer); rightTimer = 0; rightPending = true; }
    else scheduleRight();
  } else {
    clearTimeout(rightTimer); rightTimer = 0; rightPending = false;
    drawTabs();
  }
}

// —— 分隔线：拖着改栏宽，记住 ——
const root = document.documentElement;
const widths = keep.get('widths', {});
// 中间那道分隔线正中的按钮：一键收起左边两栏（项目树和对话），右栏占满；再点放回来
const fold = $('fold');
const setWide = on => { $('cols').classList.toggle('wide', on); fold.setAttribute('aria-pressed', String(on)); fold.setAttribute('aria-label', on ? '放出左边两栏' : '收起左边两栏'); };
setWide(!!keep.get('wide', false));
fold.addEventListener('pointerdown', e => e.stopPropagation());
fold.addEventListener('dblclick', e => e.stopPropagation());
fold.onclick = () => { const on = !$('cols').classList.contains('wide'); setWide(on); keep.set('wide', on); };
if (widths.left) root.style.setProperty('--left', `${widths.left}px`);
if (widths.mid) root.style.setProperty('--midw', `${widths.mid}px`);
for (const [bar, which] of [[$('split1'), 'left'], [$('split2'), 'mid']]) {
  bar.addEventListener('pointerdown', e => {
    if ($('cols').classList.contains('wide')) return;
    e.preventDefault(); bar.setPointerCapture(e.pointerId); bar.classList.add('on'); $('cols').classList.add('dragging');
    const move = ev => {
      const leftW = $('left').getBoundingClientRect().width;
      if (which === 'left') { widths.left = Math.max(150, Math.min(420, ev.clientX)); root.style.setProperty('--left', `${widths.left}px`); }
      else { widths.mid = Math.max(320, Math.min(innerWidth - leftW - 200, ev.clientX - leftW - 1)); root.style.setProperty('--midw', `${widths.mid}px`); }
    };
    const up = () => { bar.removeEventListener('pointermove', move); bar.classList.remove('on'); $('cols').classList.remove('dragging'); keep.set('widths', widths); };
    bar.addEventListener('pointermove', move); bar.addEventListener('pointerup', up, { once: true }); bar.addEventListener('pointercancel', up, { once: true });
  });
  bar.addEventListener('dblclick', () => { delete widths[which]; root.style.removeProperty(which === 'left' ? '--left' : '--midw'); keep.set('widths', widths); });
}

await loadTree();
choose(pick);
revealPick();
booted = true;
// 手机一打开是对话那一栏（起好之前用户已经自己换到别的栏就不动）；外壳自己刚重载过的回到重载前那一栏
if (narrow.matches && !paneByHand) slide(paneBefore || 'mid', true);
// 左栏的变化由主服务经事件（tree）推过来；这里只是兜底（事件连接断过、漏了一条），半分钟对一次
setInterval(() => { if (!document.hidden && !treeJob) void loadTree(); }, 30000);
narrow.addEventListener('change', () => { if (byId(pick) && (!narrow.matches || document.body.dataset.pane === 'right')) { rightPending = false; drawTabs(); } });
$('tabs').addEventListener('scroll', tabEdges, { passive: true });
new ResizeObserver(tabEdges).observe($('tabs'));
// 宽屏拉窄（窗口拉窄、平板转竖）、窄屏换了宽度（手机转向）：三栏对齐到正在看的那一栏，不停在列表、页签却写着对话
let paneW = innerWidth, wasNarrow = narrow.matches;
addEventListener('resize', () => {
  const prevNarrow = wasNarrow; wasNarrow = narrow.matches;
  if (innerWidth === paneW && prevNarrow === wasNarrow) return;
  paneW = innerWidth;
  if (!wasNarrow) return;
  const want = !prevNarrow ? 'mid' : document.body.dataset.pane || 'mid';
  requestAnimationFrame(() => slide(want, true));
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) { void loadTree(); if (tab === 'settings') drawTabs(); } });
// 服务按需起停：正看着的那一页（窗口在前面时）每分钟告诉平台一声它用的端口，平台就不把那个服务当闲着收掉
function seenPorts() {
  if (document.hidden) return;
  const ports = [...views.values()].filter(v => !v.hasAttribute('data-off')).map(v => Number((/^https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/.exec(v.baseUrl || '') || [])[1]) || 0).filter(Boolean);
  if (ports.length) void api('/api/procs/seen', { ports }).catch(() => {});
}
setInterval(seenPorts, 60000);
document.addEventListener('visibilitychange', seenPorts);
window.addEventListener('focus', () => { void loadTree(); });
window.addEventListener('online', () => { void loadTree(); });
