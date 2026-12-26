// 设置页四个 Tab：通用（皮肤/语言）、Agent（对话模型勾选 + 生图模型选择）、连接（设备、网页版、备份与仓库、各平台账号）、备份（存在哪、占多大、怎么涨、本地要备的数据各多大；页签编号仍是 data）。
import { drawDevices } from './devices.js';
import { drawWebAccess } from './web-access.js';
import { drawHosts } from './hosts.js';
import { drawData } from './data.js';
import { androidBridge, nativeHas, nativeSync } from '/android-bridge.js';
const MODES = [
  { key: '', name: '跟随系统', color: 'linear-gradient(135deg, #16171c 50%, #ffffff 50%)' },
  { key: 'dark', name: '黑夜', color: '#16171c' },
  { key: 'light', name: '光明', color: '#ffffff' },
];
const LANGS = [{ key: 'zh', name: '中文' }, { key: 'en', name: 'English' }];
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const wire = new BroadcastChannel('catbox-theme');
const system = matchMedia('(prefers-color-scheme: dark)');

let activeTab = (() => { try { return localStorage.getItem('catbox-settings-tab') || 'general'; } catch { return 'general'; } })();
// 配过对的手机、平板跟电脑权限一样：设备、网页版、连接都能管。只有 Google 授权例外——谷歌授权完跳回电脑本机地址，手机上走不通
const onPhone = location.protocol === 'https:';
if (activeTab === 'devices') activeTab = 'conn';
// 地址带 #conn 之类直接打开那个页签（别的页面让用户来授权、登录时用）
if (['general', 'agent', 'conn', 'data'].includes(location.hash.slice(1))) activeTab = location.hash.slice(1);
if (!['general', 'agent', 'conn', 'data'].includes(activeTab)) activeTab = 'general';

let mode = '', lang = 'zh';
let chatModels = [];
let hiddenSet = new Set();
let agentInfo = null;
let integrations = null;
let updates = null, updatesLoaded = false, startingUpdate = '';
const updateChat = new URLSearchParams(location.search).get('id') || 'catbox';


const post = (u, got) => fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Catbox': '1' }, body: JSON.stringify(got) }).then(async r => { const j = await r.json().catch(() => null); return r.ok ? j : { ...(j && typeof j === 'object' ? j : {}), ok: false, error: j?.error || '没连上，稍后再试' }; }, e => { if (!(e instanceof TypeError)) throw e; return { ok: false, error: '没连上，稍后再试' }; });
// 存设置没成（连不上、服务在重启）：说一声，页面上留着原来的值，不装作存好了
// 专有名词标了 translate=no、自动翻译不碰，里面夹的中文（「（本地）」「· 高」）先查对照表换好
const T = s => (window.catboxT ? window.catboxT(s) : s);
const sayFail = m => { const t = m || '没连上，稍后再试'; alert(window.catboxT ? window.catboxT(t) : t); };


// 读接口：没连上、服务出错回 null（跟「真的空」分得开）
const read = url => fetch(url).then(r => (r.ok ? r.json() : null)).catch(() => null);
// 没读到的那块：说一声、给重试，不画成空的或默认值（照着假的一点就把真的盖掉）
function failBox() {
  const box = el('div', 'empty load-fail'), again = el('button', 'pickbtn', '重试');
  again.type = 'button'; again.onclick = () => { box.replaceChildren(el('span', 'cb-loading inline')); void load().then(drawAll); };
  box.append(el('span', '', '没连上'), ' ', again);
  return box;
}

function syncTabs() {
  for (const b of $('subtabs').querySelectorAll('button[data-tab]')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === activeTab));
  }
  $('pane-general').hidden = activeTab !== 'general';
  $('pane-agent').hidden = activeTab !== 'agent';
  $('pane-conn').hidden = activeTab !== 'conn';
  $('pane-data').hidden = activeTab !== 'data';
  if (activeTab === 'data') void drawData();
  if (activeTab === 'conn') { void drawHosts(); void drawWebAccess(); void drawDevices(); }
}
window.addEventListener('message', e => {
  if (e.data?.catbox === 'settings-tab' && ['general', 'agent', 'conn', 'data'].includes(e.data.tab)) {
    activeTab = e.data.tab;
    try { localStorage.setItem('catbox-settings-tab', activeTab); } catch { /* 忽略 */ }
    syncTabs();
  }
});

$('subtabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-tab]');
  if (!b || b.dataset.tab === activeTab) return;
  activeTab = b.dataset.tab;
  try { localStorage.setItem('catbox-settings-tab', activeTab); } catch { /* 忽略 */ }
  syncTabs();
});

function drawPrefs() {
  const now = mode || '';
  $('modes').replaceChildren(...MODES.map(m => {
    const b = el('button', 'pill'); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(now === m.key));
    const sw = el('span', 'swatch'); sw.style.background = m.color;
    b.append(sw, el('span', '', m.name));
    b.onclick = async () => {
      const r = await post('/api/theme', { mode: m.key }).catch(() => null);
      if (!r || r.error) { sayFail(r?.error); return; }   // 没存上：留着原来的，能再点
      mode = m.key; $('theme').href = `/theme.css?t=${Date.now()}`; wire.postMessage('changed'); drawPrefs();
    };
    return b;
  }));
  $('langs').replaceChildren(...LANGS.map(l => {
    const b = el('button', 'pill'); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(lang === l.key));
    const t = el('span', '', l.name); t.translate = false;
    b.append(t);
    b.onclick = async () => {
      if (lang === l.key || b.dataset.wait) return;
      b.dataset.wait = '1';
      const r = await post('/api/theme', { lang: l.key }).catch(() => null);
      if (!r || r.error) { delete b.dataset.wait; sayFail(r?.error); return; }   // 没存上：按钮放开、语言不变，能再点
      lang = l.key; wire.postMessage('lang'); if (window.top === window) location.reload();
    };
    return b;
  }));
}

// 上下文窗口：一个通用值。「默认」勾着就是各家自己定，滑杆灰着；不勾才能拖滑杆（10 万到 100 万、一格 5 万），松手才存。各家照自己能用的最多截断
const WIN_STEP = 50000, WIN_MIN = 100000, WIN_KEEP = 'catbox-window-last';
const winName = w => ((window.catboxLang || lang) === 'en' ? (w >= 1000000 ? `${w / 1000000}M` : `${Math.round(w / 1000)}K`) : `${w / 10000} 万`);
const winAt = i => WIN_MIN + (+i - 1) * WIN_STEP;
const posOf = w => Math.min(19, Math.max(1, Math.round((w - WIN_MIN) / WIN_STEP) + 1));
const lastWin = () => { try { return +localStorage.getItem(WIN_KEEP) || 300000; } catch { return 300000; } };
async function saveWindow(w) {
  if (w) try { localStorage.setItem(WIN_KEEP, String(w)); } catch { /* 忽略 */ }
  const saved = await post('/api/agents', { window: w }).catch(() => null);
  if (!saved || saved.error) sayFail(saved?.error); else agentInfo = { ...agentInfo, ...saved };
  drawWindows();
}
function drawWindows() {
  const box = $('windows'), out = $('winval'), auto = $('winauto'), now = agentInfo?.window || 0, shown = now || lastWin();
  auto.checked = !now; box.disabled = !now; out.classList.toggle('off', !now);
  box.value = String(posOf(shown)); out.textContent = winName(winAt(box.value));
  const paint = () => box.style.setProperty('--fill', `${((box.value - box.min) / (box.max - box.min)) * 100}%`);
  paint();
  auto.onchange = () => saveWindow(auto.checked ? 0 : winAt(box.value));
  box.oninput = () => { out.textContent = winName(winAt(box.value)); paint(); };
  box.onchange = () => saveWindow(winAt(box.value));
}

// 额度用完时：停下 / 等恢复后接着做（默认）/ 换备用模型。备用模型在弹窗里勾（盖在整个 App 上），按勾的顺序用，没勾的绝不自动用
const LIMIT_MODES = [{ key: 'stop', name: '停下' }, { key: 'wait', name: '等恢复后接着做' }, { key: 'switch', name: '换备用模型' }];
const limitOf = () => agentInfo?.onLimit || { mode: 'wait', fallbacks: [] };
async function saveLimit(patch) {
  const saved = await post('/api/agents', { onLimit: patch }).catch(() => null);   // 只发改的那样，别的由服务端留着
  if (!saved || saved.error) sayFail(saved?.error);
  if (saved?.onLimit) agentInfo = { ...agentInfo, onLimit: saved.onLimit };
  drawLimit();
}
function drawLimit() {
  const { mode, fallbacks } = limitOf();
  $('limit-modes').replaceChildren(...LIMIT_MODES.map(m => {
    const b = el('button', 'pill', m.name); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(mode === m.key));
    b.onclick = () => { if (mode !== m.key) void saveLimit({ mode: m.key }); };
    return b;
  }));
  $('limit-backups').hidden = mode !== 'switch';
  $('limit-list').replaceChildren(...fallbacks.map(raw => {
    const i = raw.lastIndexOf('|'), k = i > 0 ? raw.slice(0, i) : raw, ef = i > 0 ? raw.slice(i + 1) : '';
    const m = chatModels.find(x => `${x.agent}:${x.model}` === k);
    const efLabel = ef ? (window.catboxT ? window.catboxT(window.catboxPicker?.EFFORT?.[ef] || ef) : (window.catboxPicker?.EFFORT?.[ef] || ef)) : '';
    const T = s => (window.catboxT ? window.catboxT(s) : s);
    const li = el('li', '', `${m ? `${T(m.group)} · ${T(m.name)}` : k}${efLabel ? ` · ${efLabel}` : ''}`);
    const input = el('input', 'quota-input'), label = el('label', 'quota-label', T('用量上限'));
    Object.assign(input, { type: 'number', min: '1', max: '100', step: '1', required: true, value: String(limitOf().caps?.[k] ?? 100) });
    input.setAttribute('aria-label', k + ' ' + T('用量上限'));
    input.onchange = () => {
      if (!input.checkValidity()) { input.reportValidity(); input.value = String(limitOf().caps?.[k] ?? 100); return; }
      void saveLimit({ caps: { ...limitOf().caps, [k]: input.valueAsNumber } });
    };
    label.append(input, '%');
    li.append(label);
    if (mode === 'switch' && m && limitOf().caps?.[k]) {
      const usage = el('span', 'quota-used', T('正在检查'));
      li.append(usage);
      void read('/api/chat/usage?' + new URLSearchParams({ agent: m.agent, model: m.model })).then(data => {
        const left = (data?.windows || []).map(w => w.left).filter(n => Number.isFinite(n) && n >= 0 && n <= 100);
        usage.textContent = left.length ? T('已用') + ' ' + Number((100 - Math.min(...left)).toFixed(2)) + '%' : T('用量未知');
      });
    }
    return li;
  }));
  $('limit-pick').onclick = () => window.parent.postMessage({ catbox: 'popup', title: window.catboxT ? window.catboxT('选备用模型') : '选备用模型', url: new URL('fallback.html', location.href).pathname }, '*');
}
new BroadcastChannel('catbox-fallbacks').onmessage = e => { if (e.data?.onLimit) { agentInfo = { ...agentInfo, onLimit: e.data.onLimit }; drawLimit(); } };

// 排队存，每次存那一刻的样子；存着的时候不拿重取的清单盖掉还没存的勾选，存完再对一次。没存上就说一声、照服务端的来
let savingHidden = 0, hiddenLine = Promise.resolve();
function saveHidden() {
  savingHidden++;
  hiddenLine = hiddenLine.then(async () => {
    const saved = await post('/api/agents/models', { hidden: [...hiddenSet] }).catch(() => null);
    savingHidden--;
    if (!saved || saved.error) sayFail(saved?.error);
    if (!savingHidden) await refreshChatModels(!saved || !!saved.error);
  });
  return hiddenLine;
}

function updatedAgo(at) {
  if (!at) return '—';
  const hours = Math.floor(Math.max(0, Date.now() - at) / 3600e3);
  const format = new Intl.RelativeTimeFormat(window.catboxLang === 'en' ? 'en' : 'zh', { numeric: 'auto' });
  return hours >= 24 ? format.format(-Math.floor(hours / 24), 'day') : hours ? format.format(-hours, 'hour') : T('刚刚');
}
function paintUpdates() {
  const versions = updates?.versions?.agents || {};
  for (const box of document.querySelectorAll('[data-agent-version]')) {
    if (!updatesLoaded) { box.replaceChildren(el('span', 'cb-loading inline')); continue; }
    const agent = box.dataset.agentVersion;
    const v = versions[agent] || {};
    const badge = (label, value) => {
      const span = el('span'), datum = el('span', 'ag-version-value', value || '—');
      datum.translate = false;
      span.append(el('span', '', T(label)), datum);
      return span;
    };
    const latest = badge('最新版本', v.latest);
    if (v.latestAt) latest.title = new Date(v.latestAt).toLocaleString();
    const release = el('span', 'ag-version-release');
    release.append(latest);
    const thisRunning = updates?.agents?.[agent]?.running || startingUpdate === agent;
    if (box.hasAttribute('data-agent-upgradable') && (thisRunning || v.canUpdate)) {
      const button = updateButton(agent);
      button.disabled = !!(thisRunning || updates?.running || startingUpdate);
      button.textContent = T(thisRunning ? '更新中' : '有新版 · 更新');
      release.append(button);
    } else if (v.current && v.latest && !v.canUpdate && !v.stale) {
      release.append(el('span', 'ag-version-status', T('已是最新')));
    }
    // 上次点的更新没成：写在这，原因放悬停提示里（经过发起的对话也收得到）
    const last = updates?.agents?.[agent];
    if (last?.ok === false && !thisRunning) { const bad = el('span', 'ag-version-stale', T('更新失败')); bad.title = T(last.error || ''); release.append(bad); }
    const age = badge('上次更新', updatedAgo(v.installedAt));
    if (v.installedAt) age.title = new Date(v.installedAt).toLocaleString();
    box.replaceChildren(badge('当前版本', v.current), release, age);
    if (v.stale) box.append(el('span', 'ag-version-stale', T('版本来源暂不可用')));
  }
}
let updatesRequest = 0;
async function loadUpdates() {
  const request = ++updatesRequest;
  const next = await fetch('/api/agents/update').then(r => r.ok ? r.json() : null).catch(() => null);
  if (request !== updatesRequest) return;
  if (next) updates = next;
  updatesLoaded = true;
  paintUpdates();
}
let modelsRequest = 0;
async function refreshChatModels(force = false) {
  if (savingHidden) return;
  const request = ++modelsRequest;
  const next = await fetch('/api/agents/models').then(r => r.ok ? r.json() : null).catch(() => null);
  if (savingHidden || request !== modelsRequest) return;
  if (!Array.isArray(next?.models) || document.getElementById('pane-agent').dataset.wait) return;
  const models = list => JSON.stringify(list.map(({ enabled, ...m }) => m));
  const hidden = next.hidden || [];
  if (!force && models(next.models) === models(chatModels) && hidden.length === hiddenSet.size && hidden.every(key => hiddenSet.has(key))) return;
  chatModels = next.models;
  hiddenSet = new Set(hidden);
  drawChatModels();
}
function updateEvent(topic, data) {
  if (topic === 'agent-update') void loadUpdates();
  if (topic === 'self-update') void loadSelf();
  if (topic === 'android-update') void loadAppUpdate();
  if (topic === 'usage' && data?.agent === 'models') void refreshChatModels();
}
if (window.parent !== window && 'BroadcastChannel' in window) {
  new BroadcastChannel('catbox-events').onmessage = e => updateEvent(e.data?.topic, e.data?.data);
} else if (typeof EventSource !== 'undefined') {
  const source = new EventSource('/api/events');
  source.addEventListener('agent-update', () => updateEvent('agent-update'));
  source.addEventListener('self-update', () => updateEvent('self-update'));
  source.addEventListener('android-update', () => updateEvent('android-update'));
  source.addEventListener('usage', e => { try { updateEvent('usage', JSON.parse(e.data)); } catch { /* 忽略损坏的事件 */ } });
}
// 猫窝自己的版本：有新版显示提醒和更新按钮；代码换好、服务还没换新的给重启按钮
let selfRequest = 0, selfStarting = false;
async function loadSelf() {
  const request = ++selfRequest, v = await read('/api/update');
  if (request !== selfRequest) return;
  const box = $('self-version'), plain = text => { const e = el('span', '', text); e.translate = false; return e; };
  if (!v) { const again = el('button', 'pickbtn', '重试'); again.type = 'button'; again.onclick = () => { box.replaceChildren(el('span', 'cb-loading inline')); void loadSelf(); }; box.replaceChildren(el('span', '', '没连上'), again); return; }
  if (v.source) { box.replaceChildren(el('span', '', '开发版')); return; }
  const now = el('b', 'storesize', v.current || '—'); now.translate = false;
  box.replaceChildren(now);
  const busy = selfStarting || v.running;
  if (busy || v.restarting) box.append(el('span', 'cb-loading inline'), el('span', '', busy ? '更新中' : '等对话空下来重启'));
  else if (v.available) {
    const go = el('button', 'ag-update', '更新'), tip = el('span'), notes = el('a', '', '更新内容');
    go.type = 'button'; go.onclick = startSelfUpdate;
    tip.append(el('span', '', '有新版'), ' ', plain(v.latest));
    notes.href = v.url; notes.target = '_blank'; notes.rel = 'noopener';
    box.append(tip, go, notes);
  } else if (v.error) {
    // 代码换好了、后面没做完：再点一次接着做
    const go = el('button', 'pickbtn', '重试'); go.type = 'button'; go.onclick = startSelfUpdate; box.append(go);
  } else if (v.needsRestart) {
    const go = el('button', 'pickbtn', '重启服务'); go.type = 'button';
    go.onclick = () => { try { void window.parent.catboxRelaunch('services'); } catch { /* 不在外壳里 */ } };
    box.append(el('span', '', '重启后用上新版'), go);
  } else if (v.latest && !v.stale) box.append(el('span', 'ag-version-status', '已是最新'));
  if (busy || v.restarting) return;
  if (v.error) { const bad = el('span', 'bad', '更新失败'); bad.title = T(v.error); box.append(bad); }
  if (v.stale) box.append(el('span', 'bad', '版本来源暂不可用'));
}
async function startSelfUpdate() {
  if (selfStarting) return;
  selfStarting = true;
  void loadSelf();
  const r = await post('/api/update', { id: updateChat });
  selfStarting = false;
  if (!r?.ok) sayFail(r?.error);
  await loadSelf();
}
function updateButton(agent) {
  const button = el('button', 'ag-update');
  button.type = 'button';
  button.dataset.agentUpdate = agent;
  button.onclick = async () => {
    if (startingUpdate || updates?.running) return;
    startingUpdate = agent;
    paintUpdates();
    try {
      const result = await post('/api/agents/update', { id: updateChat, agent });
      if (!result?.ok) sayFail(result?.error);
      await loadUpdates();
    } finally {
      startingUpdate = '';
      paintUpdates();
    }
  };
  return button;
}

function drawChatModels() {
  const box = $('chat-models');
  box.textContent = '';
  if (!chatModels.length) {
    box.append(el('div', 'empty', '暂无可用模型'));
    return;
  }
  const groups = new Map();
  for (const m of chatModels) {
    if (!groups.has(m.agent)) groups.set(m.agent, { agent: m.agent, name: m.group || m.agent, list: [] });
    groups.get(m.agent).list.push(m);
  }
  for (const g of groups.values()) {
    const card = el('div', 'ag-card');
    const head = el('div', 'ag-head');
    const left = el('div');
    const title = el('b', '', T(g.name)); title.translate = false;
    left.append(title);
    const canUpgrade = ['claude', 'codex', 'antigravity'].includes(g.agent);
    if (canUpgrade || agentInfo?.agents?.some(a => a.id === g.agent && a.builtin)) {
      const versions = el('div', 'ag-version');
      versions.dataset.agentVersion = g.agent;
      versions.toggleAttribute('data-agent-upgradable', canUpgrade);
      left.append(versions);
    }
    head.append(left);

    const wrap = el('div', 'ag-models');
    const checks = [];
    const syncChecks = () => {
      const enabled = checks.filter(input => input.checked).length;
      for (const input of checks) input.disabled = input.checked && enabled === 1;
    };
    for (const m of g.list) {
      const key = `${m.agent}:${m.model}`;
      const label = el('label', 'model-check');
      const check = el('input');
      check.type = 'checkbox';
      check.checked = !hiddenSet.has(key);
      const nm = el('span', '', T(m.name)); nm.translate = false;
      label.append(check, nm);
      checks.push(check);
      check.onchange = () => {
        if (check.checked) hiddenSet.delete(key); else hiddenSet.add(key);
        syncChecks();
        void saveHidden();
      };
      wrap.append(label);
    }
    syncChecks();
    card.append(head, wrap);
    box.append(card);
  }
  paintUpdates();
}

function drawImageModels() {
  const box = $('image-models');
  box.textContent = '';
  const imgMap = agentInfo?.imageModels || {};
  const names = new Map([['local', '本地 (Z-Image)'], ...(agentInfo?.agents || []).map(a => [a.id, a.name || a.id])]);
  const ids = Object.keys(imgMap).filter(id => Array.isArray(imgMap[id]) && imgMap[id].length);
  if (!ids.length) {
    box.append(el('div', 'empty', '暂无生图模型'));
    return;
  }
  for (const ag of ids) {
    const list = imgMap[ag];
    const cur = agentInfo?.imageTune?.[ag] || { model: list[0], effort: 'high' };
    const card = el('div', 'ag-card');
    const head = el('div', 'ag-head');
    const left = el('div');
    const title = el('b', '', T(names.get(ag) || ag)); title.translate = false;
    left.append(title, el('small', '', `${cur.model} · ${cur.effort === 'medium' ? '中' : '高'}`));
    head.append(left);

    const wrap = el('div', 'ag-models');
    // 第一个模型支持高/中两档，其余模型默认高档
    const choices = [];
    list.forEach((m, idx) => {
      if (idx === 0) {
        choices.push({ model: m, effort: 'high', label: `${m} · 高` });
        choices.push({ model: m, effort: 'medium', label: `${m} · 中` });
      } else {
        choices.push({ model: m, effort: 'high', label: m });
      }
    });
    for (const c of choices) {
      const active = cur.model === c.model && (cur.effort || 'high') === c.effort;
      const chip = el('button', 'mchip'); chip.type = 'button';
      chip.setAttribute('aria-pressed', String(active));
      const nm = el('span', '', T(c.label)); nm.translate = false;
      chip.append(el('i'), nm);
      chip.onclick = async () => {
        if (active) return;
        const saved = await post('/api/agents', { imageTune: { [ag]: { model: c.model, effort: c.effort } } }).catch(() => null);
        if (!saved || saved.error) sayFail(saved?.error); else agentInfo = saved;
        drawImageModels();
      };
      wrap.append(chip);
    }
    card.append(head, wrap);
    box.append(card);
  }
}

// 备份与仓库：备份存到哪在这里直接选（Drive / 文件夹 / 整机备份，core/backup-target.mjs），没选就标红；代码仓库交给猫窝的 Agent 帮着配
const KEEP_TEXT = '每小时增量快照，两天内每小时、一个月内每天、三个月内每周、再往前每月一张永久保留';
let picking = false, pickErr = '', pickKind = '', pickFolder = '';
function backupRow(b) {
  const kind = b.kind || 'none';
  const val = kind === 'drive' ? `Google Drive · CatBox/snapshots/ · ${T(KEEP_TEXT)}`
    : kind === 'folder' ? `${b.folder}/catbox-snapshots/ · ${T(KEEP_TEXT)}`
    : kind === 'timemachine' ? T('Time Machine 等整机备份') : T('还没有备份');
  const [dot, status] = !b.configured ? ['bad', kind === 'drive' ? '缺授权' : '未配置']
    : b.last ? [b.last.ok ? 'on' : 'warn', b.last.ok ? `上次 ${when(b.last.at)}` : '上次失败'] : ['on', kind === 'timemachine' ? '自备份' : '已连接'];
  return { kind: 'backup', title: '数据备份', dot, status, val: b.last && !b.last.ok && b.last.error ? b.last.error : val };
}
let pickBusy = false;
async function pickBackup(kind, folder = '') {
  if (pickBusy) return;
  pickBusy = true;
  pickErr = ''; pickKind = kind; pickFolder = folder;
  try {
    const res = await post('/api/dev/backup-target', { kind, folder }).catch(() => null);
    if (!res?.ok) { pickErr = res?.error || '没存上，稍后再试'; return; }
    picking = false; pickKind = ''; pickFolder = '';
    const next = await fetch('/api/dev/integrations').then(r => (r.ok ? r.json() : null)).catch(() => null);
    if (next) integrations = next;
  } finally {
    pickBusy = false;
    drawIntegrations();
  }
}
function backupPicker(b) {
  const box = el('div', 'int-pick');
  const seg = el('div', 'int-seg');
  const folderBox = el('div', 'int-folder');
  const input = el('input'); input.type = 'text'; input.spellcheck = false; input.translate = false;
  const cur = pickKind || b.kind;
  input.placeholder = '/Volumes/…'; input.value = pickKind === 'folder' ? pickFolder : b.kind === 'folder' ? (b.folder || '') : '';
  input.oninput = () => { pickKind = 'folder'; pickFolder = input.value; };
  const save = el('button', 'int-btn main', '保存'); save.type = 'button'; save.disabled = pickBusy;
  const lockAll = () => { save.disabled = true; for (const x of seg.children) x.disabled = true; };
  save.onclick = () => { if (pickBusy || save.disabled) return; lockAll(); void pickBackup('folder', input.value.trim()); };
  input.onkeydown = e => { if (e.key === 'Enter' && !(e.isComposing || e.keyCode === 229)) save.click(); };
  folderBox.append(input, save);
  folderBox.hidden = cur !== 'folder';
  for (const [kind, label] of [['drive', 'Google Drive'], ['folder', '文件夹'], ['timemachine', '整机备份']]) {
    const btn = el('button', 'int-chip', label); btn.type = 'button'; btn.disabled = pickBusy;
    btn.setAttribute('aria-pressed', String(cur === kind));
    if (kind === 'drive') btn.translate = false;
    btn.onclick = () => {
      if (pickBusy || btn.disabled) return;
      for (const x of seg.children) x.setAttribute('aria-pressed', String(x === btn));
      if (kind === 'folder') { pickKind = 'folder'; pickFolder = input.value; folderBox.hidden = false; input.focus(); } else { folderBox.hidden = true; lockAll(); void pickBackup(kind); }
    };
    seg.append(btn);
  }
  box.append(seg, folderBox);
  if (pickErr) box.append(el('div', 'int-err', pickErr));
  return box;
}

function drawIntegrations() {
  const box = $('integrations');
  if (!box) return;
  if (!integrations) { box.replaceChildren(failBox()); return; }
  box.textContent = '';
  const b = integrations?.backup || {};
  const g = integrations?.git || {};
  const rows = [
    backupRow(b),
    {
      kind: 'git',
      title: '代码仓库',
      dot: g.configured ? 'on' : '',
      status: g.configured ? '已连接' : '未配置',
      val: g.configured ? `${g.provider || 'Git'} · ${g.repo || g.url} (${g.branch || 'main'})` : T('未配置远端仓库'),
    },
  ];
  for (const r of rows) {
    const row = el('div', 'int-row');
    const info = el('div', 'int-info');
    const top = el('div', 'int-top');
    top.append(el('span', `int-dot${r.dot ? ` ${r.dot}` : ''}`), el('b', '', r.title), el('span', 'int-status', r.status));
    const val = el('div', 'int-val', r.val); val.translate = false; val.title = r.val;
    info.append(top, val);
    const btn = el('button', 'int-btn', '更改');
    btn.type = 'button';
    btn.onclick = async () => {
      if (r.kind === 'backup') { picking = !picking; pickErr = ''; pickKind = ''; pickFolder = ''; drawIntegrations(); return; }
      btn.disabled = true;
      btn.textContent = '已交给对话';
      const res = await post('/api/dev/integrations/change', { kind: r.kind }).catch(() => ({ ok: false }));
      if (!res?.ok) { btn.disabled = false; btn.textContent = '更改'; alert(res?.error || '没连上，稍后再试'); return; }
      setTimeout(() => { btn.disabled = false; btn.textContent = '更改'; }, 4000);
    };
    row.append(info, btn);
    box.append(row);
    if (r.kind === 'backup' && picking) box.append(backupPicker(b));
  }
}

const when = iso => { const d = new Date(iso); return Number.isNaN(+d) ? '' : `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

// 连接：平台统一管的账号（Google、GitHub、各平台网页登录），所有项目都能用；没人用的标「闲置」；已连接的都能点两下删除（在用的第二下写明在用）
let conns = [];
let connsFailed = false;
const loadConns = () => read('/api/connections').then(j => { connsFailed = !j; if (j) conns = Array.isArray(j.list) ? j.list : []; });
function connState(c) {
  if (c.kind === 'web' && c.unknown) return ['', '外壳未开'];
  if (!c.connected) return [c.users.length ? 'warn' : '', c.kind === 'web' ? '未登录' : '未连接'];
  if (c.idle) return ['', '闲置'];
  return ['on', '已连接'];
}
function drawCliAccounts() {
  const box = $('cli-accounts');
  const agents = (agentInfo?.agents || []).filter(a => a.builtin && ['muse', 'grok'].includes(a.id));
  $('cli-section').hidden = !agents.length;
  box.replaceChildren();
  for (const a of agents) {
    const row = el('div', 'cli-account'), title = el('b', '', a.name);
    title.translate = false;
    const state = el('span', '', '正在检查'), sign = el('button', 'pickbtn', '登录'), check = el('button', 'pickbtn', '刷新状态');
    row.append(title, state, sign, check); box.append(row);
    const show = data => {
      state.textContent = T(data?.authNeeded ? '未登录' : data?.connected || data?.windows?.length ? '已连接' : '状态未知');
    };
    sign.onclick = async () => {
      sign.disabled = true;
      const j = await post('/api/agent/login', { agent: a.id });
      state.textContent = T(j?.ok ? '请在电脑终端完成登录' : j?.error || '登录失败');
      sign.disabled = false;
    };
    check.onclick = async () => {
      check.disabled = true;
      show(await post('/api/agent/check-login', { agent: a.id }));
      check.disabled = false;
      const list = await read('/api/agents/models');
      if (list?.models) { chatModels = list.models; drawAgentPane(); }
    };
    void read('/api/chat/usage?agent=' + a.id).then(show);
  }
}
function drawConnections() {
  drawCliAccounts();
  const box = $('connections');
  if (connsFailed && !conns.length) { box.replaceChildren(failBox()); return; }
  if (!box) return;
  box.textContent = '';
  const used = c => c.connected || c.users.length;
  // 点了授权、登录没成：原因写在这一行下面，不是点了没反应
  const failed = (info, res) => { info.querySelector('.int-err')?.remove(); info.append(el('div', 'int-err', res?.error || '没连上，稍后再试')); };
  // 有钥匙、登录态的（已连接）排最前，其次有人在用还没连的，没人用的最后；同一档里照原来的顺序
  const rank = c => (c.connected ? 0 : c.users.length ? 1 : 2);
  const list = [...conns].sort((x, y) => rank(x) - rank(y));
  for (const c of list) {
    const row = el('div', `int-row${used(c) ? '' : ' dim'}`);
    const info = el('div', 'int-info');
    const top = el('div', 'int-top');
    const [dot, text] = connState(c);
    const name = el('b', '', c.name); name.translate = false;
    top.append(el('span', `int-dot${dot ? ` ${dot}` : ''}`), name, el('span', 'int-status', text));
    info.append(top);
    const who = [...new Set(c.users.map(u => u.byName))];
    if (who.length) {
      const tags = el('div', 'int-users');
      for (const u of c.users.filter((u, i, a) => a.findIndex(x => x.byName === u.byName) === i)) { const t = el('span', 'int-tag', u.byName); if (u.by !== 'platform') t.translate = false; tags.append(t); }
      info.append(tags);
    }
    const acts = el('div', 'int-acts');
    const button = (label, fn) => { const btn = el('button', 'int-btn', label); btn.type = 'button'; btn.onclick = () => fn(btn); acts.append(btn); return btn; };
    if (!onPhone && c.kind === 'google' && !c.connected) button('授权', async btn => {
      btn.disabled = true;
      const res = await post('/api/connections/login', { id: c.id }).catch(() => null);
      btn.disabled = false;
      if (res?.url) window.open(res.url, '_blank');
      else failed(info, res);
    });
    if (c.kind === 'web' && !c.unknown && !c.connected) button('登录', async btn => {
      btn.disabled = true;
      const res = await post('/api/connections/login', { id: c.id }).catch(() => null);
      if (res?.handed) { btn.textContent = '已交给对话'; setTimeout(() => { if (btn.isConnected) { btn.disabled = false; btn.textContent = '登录'; } }, 4000); return; }
      if (!res || res.error) { btn.disabled = false; failed(info, res); return; }
      setTimeout(() => { btn.disabled = false; }, 1500);
    });
    if (c.removable) button('删除', async btn => {
      // 已连接的都能删；还有项目在用的，第二下写明「在用」再确认
      if (!btn.classList.contains('sure')) { btn.classList.add('sure'); btn.textContent = c.users.length ? '在用，确认删除' : '确认删除'; setTimeout(() => { if (btn.isConnected) { btn.classList.remove('sure'); btn.textContent = '删除'; } }, 4000); return; }
      btn.disabled = true;
      // Google 删一项是整个吊销后按剩下的重新授权：给了地址就直接打开谷歌授权页
      const res = await post('/api/connections/remove', { id: c.id, force: true }).catch(() => null);
      if (!res || res.error) sayFail(res?.error);
      if (res?.url) window.open(res.url, '_blank');
      await loadConns(); drawConnections();
    });
    row.append(info, acts);
    box.append(row);
  }
}
const onConnEvent = async () => { const [, ig] = await Promise.all([loadConns(), read('/api/dev/integrations')]); if (ig) integrations = ig; drawConnections(); drawIntegrations(); };
const onDevices = () => { if (activeTab === 'conn') { void drawWebAccess(); void drawDevices(); } };
// 存储：通用里一个按钮，点开在整个 App 上弹出
// 存储旁边先写 CatBox 一共占了多大（和弹窗里「下面这些占」同一个数），算不出来就不写
const bytes = n => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
// 重新扫描完（inventory 事件）再取一次，数字跟着变
const loadStorage = () => fetch('/api/inventory?id=catbox').then(r => (r.ok ? r.json() : null)).then(j => { const t = (j?.sections || []).reduce((s, p) => s + (p.size || 0), 0); if (t > 0) $('storage-size').textContent = bytes(t); }).catch(() => {}).finally(() => { delete $('storage-size').dataset.wait; });
$('storage-size').dataset.wait = '1';
void loadStorage();
$('storage-open').onclick = () => window.parent.postMessage({ catbox: 'popup', title: window.catboxT ? window.catboxT('存储') : '存储', url: '/raw/catbox/tabs/inventory/storage.html?id=catbox' }, '*');
const onTopic = topic => { if (topic === 'connections') void onConnEvent(); else if (topic === 'devices') onDevices(); else if (topic === 'inventory') void loadStorage(); };
if ('BroadcastChannel' in window && window.parent !== window) new BroadcastChannel('catbox-events').addEventListener('message', e => onTopic(e.data?.topic));
else if (typeof EventSource !== 'undefined') { const es = new EventSource('/api/events'); for (const t of ['connections', 'devices', 'inventory']) es.addEventListener(t, () => onTopic(t)); }

// 皮肤和语言一取到就先画（这一步快）；Agent、连接要问各家命令行和账号，可能要好几秒，取到之前那几块转圈（data-wait）
const loadTheme = () => read('/api/theme').then(t => { if (t) { mode = t.mode || ''; lang = t.lang || 'zh'; } });
async function load() {
  const [, am, ag, ig] = await Promise.all([
    loadTheme(),
    read('/api/agents/models'),
    read('/api/agents'),
    read('/api/dev/integrations'),
    loadConns(),
  ]);
  // 这次没读到的，留着上次读到的
  if (am) { chatModels = Array.isArray(am.models) ? am.models : []; if (!savingHidden) hiddenSet = new Set(Array.isArray(am.hidden) ? am.hidden : []); modelsRead = true; }
  if (ag) agentInfo = ag;
  if (ig) integrations = ig;
}
let modelsRead = false;
// Agent 那一页靠两份数据：没读齐就整页换成「没连上 · 重试」
function drawAgentPane() {
  const pane = $('pane-agent'), ready = !!agentInfo && modelsRead;
  pane.querySelector(':scope > .load-fail')?.remove();
  pane.toggleAttribute('data-fail', !ready);
  if (!ready) { pane.prepend(failBox()); return; }
  drawWindows(); drawAskAct(); drawLimit(); drawChatModels(); drawImageModels();
}
function drawAll() { drawPrefs(); drawIntegrations(); drawConnections(); drawAgentPane(); }

// 安卓 App 专用的桥和钥匙（钥匙在外壳主页面上，同源能读；旧版安卓壳不要钥匙）
function phoneApp() { return androidBridge(); }
// 安卓 App 专用：通知三选一，记在手机上；系统没允许时给个去开的按钮
const NOTIFY = [{ key: 'events', name: '有事才通知' }, { key: 'off', name: '始终不通知' }, { key: 'always', name: '常驻通知' }];
function drawNotify() {
  const now = nativeHas('notify.state') ? nativeSync('notify.state') : null;
  $('sec-notify').hidden = !now;
  if (!now) return;
  $('notify').replaceChildren(...NOTIFY.map(m => {
    const b = el('button', 'pill', m.name); b.type = 'button'; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(now.mode === m.key));
    b.onclick = () => nativeSync('notify.setMode', { mode: m.key });   // 存好了 App 发 catbox-notify，照它存下的重画
    return b;
  }));
  $('notify-off').hidden = now.allowed || now.mode === 'off';
  $('notify-allow').onclick = () => nativeSync('notify.allow');
}
try { window.top.addEventListener('catbox-notify', drawNotify); window.addEventListener('pagehide', () => window.top.removeEventListener('catbox-notify', drawNotify)); } catch { /* 跨域框里没有安卓桥 */ }

// 安卓 App 原地更新：电脑本地在安卓代码更新后生成正式 APK；客户端只读检查现成 APK 是否更新，直接下载校验原地覆盖
let appUpdateReq = 0, appUpdateData = null;
const isAndroidClient = () => !!phoneApp() || /Android/i.test(navigator.userAgent || '');
function startNativeInstall(v) {
  if (!nativeHas('update.install') || !v?.ready || !v?.sha256) return;
  const apkUrl = new URL('/api/android/apk', location.origin).href;
  nativeSync('update.install', { url: apkUrl, sha256: v.sha256 });
}
function triggerApkDownload() {
  const a = document.createElement('a');
  a.href = '/api/android/apk';
  a.download = 'CatBox.apk';
  document.body.append(a);
  a.click();
  a.remove();
}
function drawAppUpdate() {
  const sec = $('sec-app-update'), box = $('app-update');
  if (!sec || !box) return;
  if (!isAndroidClient()) { sec.hidden = true; return; }
  sec.hidden = false;
  const v = appUpdateData;
  if (!v) {
    const again = el('button', 'pickbtn', '重试'); again.type = 'button';
    again.onclick = () => { box.replaceChildren(el('span', 'cb-loading inline')); void loadAppUpdate(); };
    box.replaceChildren(el('span', '', '没连上'), again);
    return;
  }
  const info = nativeHas('app.info') ? nativeSync('app.info') : null;
  const native = nativeHas('update.state') ? nativeSync('update.state') : null;
  const plain = text => { const e = el('span', '', text); e.translate = false; return e; };

  if (info && info.packageName && info.packageName !== v.packageName) {
    const meta = el('div', 'app-meta');
    meta.append(el('span', 'app-ver', info.versionName || '—'), el('span', 'app-stat', '测试版不接受正式包原地升级'));
    meta.firstChild.translate = false;
    box.replaceChildren(meta);
    return;
  }
  if (info && native && native.state && native.state !== 'idle' && native.state !== 'need_permission' && native.state !== 'error') {
    const meta = el('div', 'app-meta');
    if (native.state === 'downloading') {
      meta.append(el('span', 'cb-loading inline'), el('span', 'app-stat', '正在下载安装包…'), plain(`${native.progress || 0}%`));
      box.replaceChildren(meta);
      return;
    }
    if (native.state === 'verifying') { meta.append(el('span', 'cb-loading inline'), el('span', 'app-stat', '正在校验安装包…')); box.replaceChildren(meta); return; }
    if (native.state === 'installing') { meta.append(el('span', 'cb-loading inline'), el('span', 'app-stat', '正在准备安装…')); box.replaceChildren(meta); return; }
    if (native.state === 'confirming') { meta.append(el('span', 'app-stat', '请在系统弹窗确认更新')); box.replaceChildren(meta); return; }
    if (native.state === 'done') { meta.append(el('span', 'app-stat', '已提交系统安装')); box.replaceChildren(meta); return; }
  }
  if (info) {
    const meta = el('div', 'app-meta'), act = el('div', 'app-act');
    const now = el('span', 'app-ver', info.versionName || '—'); now.translate = false;
    const hasNew = !!(v.ready && v.versionCode > Number(info.versionCode || 0));
    meta.append(now);
    if (hasNew) {
      meta.append(el('span', 'app-stat has-new', '有新版本'));
      const go = el('button', 'ag-update', '更新'); go.type = 'button';
      go.onclick = () => {
        if (native?.canInstall === false || info.canInstall === false) { nativeSync('update.allowInstall'); return; }
        startNativeInstall(v);
      };
      act.append(go);
    } else {
      meta.append(el('span', 'app-stat', v.ready ? '已是最新' : '电脑上还没有打好安装包'));
      const check = el('button', 'pickbtn', '检查更新'); check.type = 'button';
      check.onclick = () => { box.replaceChildren(el('span', 'cb-loading inline')); void loadAppUpdate(); };
      act.append(check);
    }
    if (native?.state === 'error' && native.error) meta.append(el('span', 'app-note', native.error));
    box.replaceChildren(meta, act);
    return;
  }
  // 旧版安卓壳或安卓手机浏览器：直接下载本地已打好的正式 APK 手动覆盖安装，之后即可应用内一键更新
  const meta = el('div', 'app-meta'), act = el('div', 'app-act');
  if (v.ready) {
    const ver = el('span', 'app-ver', v.versionName || '—'); ver.translate = false;
    const dl = el('button', 'ag-update', '下载安装包'); dl.type = 'button'; dl.onclick = triggerApkDownload;
    meta.append(ver);
    act.append(dl);
  } else {
    meta.append(el('span', 'app-stat', '电脑上还没有打好安装包'));
  }
  meta.append(el('span', 'app-note', '旧版请先下载后手动覆盖安装，装好后即可在应用内一键更新'));
  box.replaceChildren(meta, act);
}
async function loadAppUpdate() {
  if (!isAndroidClient()) return;
  const req = ++appUpdateReq;
  const v = await read('/api/android/update');
  if (req !== appUpdateReq) return;
  appUpdateData = v;
  drawAppUpdate();
}
try { window.top.addEventListener('catbox-update', drawAppUpdate); window.addEventListener('pagehide', () => window.top.removeEventListener('catbox-update', drawAppUpdate)); } catch { /* 跨域框里没有安卓桥 */ }

// 安卓 App 专用：WebView 调试默认关，验收时在设置里打开
function drawWebDebug() {
  const sec = $('sec-webdebug'), cb = $('webdebug');
  if (!sec || !cb) return;
  if (!nativeHas('web.debugSet')) { sec.hidden = true; return; }
  sec.hidden = false;
  cb.checked = !!nativeSync('web.debugGet');
  cb.onchange = () => {
    const ok = nativeSync('web.debugSet', { on: cb.checked });
    if (ok === null) cb.checked = !cb.checked;
  };
}

wire.onmessage = async () => { await load(); $('theme').href = `/theme.css?t=${Date.now()}`; drawPrefs(); };
system.addEventListener('change', drawPrefs);
const waits = ['pane-agent', 'integrations', 'connections'];
for (const id of waits) $(id).dataset.wait = '1';
syncTabs();
drawNotify();
drawWebDebug();
void loadAppUpdate();
void loadSelf();
await loadTheme();
drawPrefs();
await load();
for (const id of waits) delete $(id).dataset.wait;
drawPrefs();
drawIntegrations();
drawConnections();
function drawAskAct() {
  const cb = $('askact');
  if (!cb) return;
  cb.checked = !!agentInfo?.askBeforeAct;
  cb.onchange = async () => {
    const saved = await post('/api/agents', { askBeforeAct: cb.checked }).catch(() => null);
    if (!saved || saved.error) sayFail(saved?.error); else agentInfo = { ...agentInfo, ...saved };
    cb.checked = !!agentInfo.askBeforeAct;
  };
}
drawAgentPane();
void loadUpdates();

// 由外壳确认并执行重启。
try {
  if (window.parent !== window && typeof window.parent.catboxRelaunch === 'function') {
    $('relaunch').onclick = () => void window.parent.catboxRelaunch('app');
    $('relaunch-svc').onclick = () => void window.parent.catboxRelaunch('services');
    $('sec-relaunch').hidden = false;
  }
} catch { /* 跨域框读不到外壳 */ }
