// 对话页：把这一条的 Agent 对话画出来，说的话、选的选项送回去。对话在终端服务里跑（platform/agent/host.mjs），这一页只是窗口。
const params = new URLSearchParams(location.search), q = `?id=${encodeURIComponent(params.get('id') ?? '')}`;
// 手机：窄的，或者触屏又很矮（手机横过来）
const isNarrowTop = () => { let w = window; try { if (window.top?.innerWidth) w = window.top; } catch { /* 跨域用自己 */ } return w.innerWidth <= 760 || (w.matchMedia?.('(pointer: coarse)').matches && w.innerHeight <= 500); };
const isMobileUa = /Android|iPhone|iPod|Mobile/i.test(navigator.userAgent);
let phone = params.get('phone') === '1' || isMobileUa || isNarrowTop();
const syncPhone = () => {
  phone = params.get('phone') === '1' || isMobileUa || isNarrowTop();
  document.documentElement.toggleAttribute('data-phone', phone);
  // 手机上回车是换行（发送点发送钮），键盘上那个键也写成换行
  document.getElementById('text')?.setAttribute('enterkeyhint', phone ? 'enter' : 'send');
};
syncPhone();
try { window.top?.addEventListener('resize', syncPhone); } catch { /* 跨域忽略 */ }
const initTone = params.get('tone');
document.documentElement.dataset.mode = initTone === 'light' || initTone === 'dark' ? initTone : (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
// 平台换了皮肤：重新拿一次 /theme.css
const reTheme = () => { const l = document.getElementById('theme'); if (l) l.href = `/theme.css?t=${Date.now()}`; };
if ('BroadcastChannel' in window) new BroadcastChannel('catbox-theme').onmessage = reTheme;
// 外壳说现在是深是浅（跟随系统时系统变了、别的设备换了皮肤）：原地换，不用重开对话页
// 同源时外壳先改好 data-mode 再调 catboxTone，这里照样重拿一次 /theme.css（换的可能是皮肤本身）；跨源只收得到消息
window.catboxTone = t => { if (t !== 'dark' && t !== 'light') return; document.documentElement.dataset.mode = t; reTheme(); };
window.addEventListener('message', e => { if (e.source === window.parent && e.data?.catbox === 'tone' && document.documentElement.dataset.mode !== e.data.tone) window.catboxTone(e.data.tone); });
// 地址都写相对的：电脑上这一页在终端服务的根下面，手机上在局域网入口的 /term/ 下面
const post = (path, body, type = 'application/json', headers = {}, more = {}) => fetch(path + q, { method: 'POST', body: typeof body === 'string' || body instanceof Blob ? body : JSON.stringify(body || {}), headers: { 'Content-Type': type, 'X-Catbox': '1', ...headers }, ...more });
const $ = id => document.getElementById(id);
// 这个项目里能用的技能（外壳经 postMessage 给，打「/」时列；画用户消息里的技能标签也用）
let slashSkills = [];
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

// —— Agent 回复的 Markdown：用 marked（/raw/catbox/web/vendor/marked.umd.js，和「技能」「关于」同一份），按 GitHub 的写法；原始 HTML 照字面 ——
// 对话里特别的几处：代码块套 codebox、引用块套 quotebox（都带复制）；标题一律 h3；本机图片（file:// 或绝对路径，写成图片或链接都算）经 api/agent/image 显示；
// file:// 和本机绝对路径的链接显示成文件名；整段是网址的行内代码可点；裸网址遇到中文标点、全角字符就断开；
// 编号项底下紧跟着不缩进的「- 」项当成它的子项（Agent 常这么写选项）
const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const URL_RE = /https?:\/\/[^\s<>"'`\u3000-\u303F\uFF00-\uFFEF]+/g;
function trimUrl(raw) {
  let u = raw, tail = '';
  while (u.length > 8) {
    const last = u.slice(-1);
    if (/[.,;:!?]/.test(last)) { tail = last + tail; u = u.slice(0, -1); continue; }
    if (last === ')' && (u.match(/\(/g)?.length || 0) < (u.match(/\)/g)?.length || 0)) { tail = last + tail; u = u.slice(0, -1); continue; }
    if (last === ']' && (u.match(/\[/g)?.length || 0) < (u.match(/\]/g)?.length || 0)) { tail = last + tail; u = u.slice(0, -1); continue; }
    break;
  }
  return [u, tail];
}
// 本机绝对路径：Mac / Linux 的 /…，Windows 的 C:\… 或 C:/…（前面可以带 file://）
const ABS_PATH = String.raw`(?:file:\/\/\/?)?(?:\/|[A-Za-z]:[\\/])`;
const LOCAL_PIC = new RegExp(`^${ABS_PATH}[^\\n]+?\\.(?:png|jpe?g|webp|gif)$`, 'i');
const isLocal = href => new RegExp(`^${ABS_PATH}`).test(href);
// file:///C:/… 去掉 file:// 后是 /C:/…，Windows 上要的是 C:/…
const localPath = s => s.replace(/^file:\/\//i, '').replace(/^\/([A-Za-z]:[\\/])/, '$1');
// 本机路径里有空格（截屏文件名、「xx (2).png」）：Markdown 的链接地址里不能有空格，包上 <> 才认得，图和文件链接才出得来
const PATH_PART = String.raw`(?:[^()<>\n]|\((?:[^()<>\n]|\([^()<>\n]*\))*\))`;   // 括号里再套一层也认
const SPACED_PATH = new RegExp(`(!?\\[[^\\]\\n]*\\]\\()(${ABS_PATH}${PATH_PART}*?\\.[A-Za-z0-9]{1,8})\\)`, 'g');
const decodePath = s => { try { return decodeURIComponent(s); } catch { return s; } };
const picHtml = (at, alt) => {
  const local = localPath(at);
  // file URL 已经编码过。先还原文件名，再编码成接口的查询参数。
  const file = /^file:\/\//i.test(at) ? decodePath(local) : local;
  return `<img class="pic" src="api/agent/image${q}&path=${encodeURIComponent(file)}" alt="${esc(alt || '')}" loading="lazy">`;
};
// 干的活那一行灰字（服务给的「跑命令 …」「看 文件名」）：前面的动作按界面语言换，后面是命令、文件名这些内容，不翻
const STEP_VERB = { 跑命令: 'Run', 看: 'Read', 改: 'Edit', 写: 'Write', 找: 'Find', 读网页: 'Fetch', 搜: 'Search', 派子任务: 'Subagent', 用技能: 'Skill' };
function stepLabel(node, text) {
  const m = /^(跑命令|看|改|写|找|读网页|搜|派子任务|用技能) ([\s\S]*)$/.exec(text);
  const what = Object.assign(document.createElement('span'), { textContent: m ? m[2] : text, translate: false });
  if (m) node.append(window.catboxLang === 'en' ? STEP_VERB[m[1]] : m[1], ' ');
  else if (window.catboxT) what.textContent = window.catboxT(text);   // 整句是平台写的（「要更多权限」）
  node.append(what);
  return node;
}
const fileHtml = (href, label) => { const tip = decodePath(localPath(href)); return `<a class="filelink" href="#file" data-file="${esc(tip)}" title="${esc(tip)}">${label}</a>`; };
const linkHtml = (u, label) => `<a href="${esc(u)}" target="_blank" rel="noreferrer">${label}</a>`;
const mdr = window.marked ? new window.marked.Marked({
  gfm: true, breaks: true,
  renderer: {
    // 原始 HTML 照字面；HTML 注释（<!-- -->）跟 GitHub 一样不显示
    html({ text }) { return /^\s*<!--[\s\S]*-->\s*$/.test(text) ? '' : esc(text); },
    heading({ tokens }) { return `<h3>${this.parser.parseInline(tokens)}</h3>`; },
    code({ text }) { return `<div class="codebox"><pre><code>${esc(text)}</code></pre></div>`; },
    // 引用块多半是写给别人的话：套 quotebox 带复制，复制的是去掉「> 」的原文
    blockquote({ tokens, raw }) { return `<div class="quotebox" data-copy="${esc(raw.replace(/^ {0,3}> ?/gm, '').trim())}"><blockquote>${this.parser.parse(tokens)}</blockquote></div>`; },
    codespan({ text }) {
      const t = text.trim();
      if (/^https?:\/\/\S+$/.test(t)) { const [u, tail] = trimUrl(t); if (!tail) return `<a class="codelink" href="${esc(u)}" target="_blank" rel="noreferrer"><code>${esc(u)}</code></a>`; }
      // 代码格式里写的本机图片绝对路径：照样显示成图
      if (LOCAL_PIC.test(t)) return picHtml(t, '');
      return `<code>${esc(text)}</code>`;
    },
    image({ href, text }) {
      if (LOCAL_PIC.test(href)) return picHtml(href, text);
      return /^https?:\/\//i.test(href) ? linkHtml(href, esc(text || href)) : esc(text || '');
    },
    link({ href, raw, tokens }) {
      if (/^\[/.test(raw) && LOCAL_PIC.test(href)) return picHtml(href, raw.slice(1, raw.indexOf('](')));
      const label = this.parser.parseInline(tokens);
      if (/^file:\/\//i.test(href) || isLocal(href)) return fileHtml(href, label);
      if (/^mailto:/i.test(href)) return linkHtml(href, label);
      if (!/^https?:\/\//i.test(href) && !/^www\./i.test(raw)) return label;
      if (/^[[<]/.test(raw)) return linkHtml(href, label);
      // 裸网址：遇到中文标点、全角字符就断开，网址末尾的标点留在外面
      const cut = /[\u3000-\u303F\uFF00-\uFFEF]/.exec(raw), rest = cut ? raw.slice(cut.index) : '';
      const [u, tail] = trimUrl(cut ? raw.slice(0, cut.index) : raw);
      return linkHtml(/^www\./i.test(u) ? `http://${u}` : u, esc(u)) + esc(tail + rest);
    },
  },
}) : null;
// 编号项底下紧跟着、不缩进的「- 」项：缩进到编号项里面
// 脚注（[^1] 和底下的「[^1]: 内容」）：marked 不认，内容会整段不见；写成看得见的 [1]。只换文里真有定义的编号，代码里的不动
// 代码块的边：开头几个 ` 或 ~，要同一种、不少于开头那么多、后面没别的字才算收尾（```` 里面套着的 ``` 不算）。回现在在哪个代码块里（'' = 不在）
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
const fenceAfter = (open, l) => { const m = FENCE.exec(l); if (!m) return open; if (!open) return m[1][0] === '`' && m[2].includes('`') ? '' : m[1]; return m[1][0] === open[0] && m[1].length >= open.length && !m[2].trim() ? '' : open; };
const NOTE_DEF = /^\[\^([^\]\s]+)\]:[ \t]?/;
function footnotes(lines) {
  const ids = new Set();
  let fence = '';
  for (const l of lines) { const was = fence; fence = fenceAfter(fence, l); if (!was && !fence) { const m = NOTE_DEF.exec(l); if (m) ids.add(m[1]); } }
  if (!ids.size) return l => l;
  return l => l.replace(NOTE_DEF, (all, id) => (ids.has(id) ? `\\[${id}\\] ` : all))
    .split(/(`+[^`]*`+)/).map((part, i) => (i % 2 ? part : part.replace(/\[\^([^\]\s]+)\]/g, (all, id) => (ids.has(id) ? `\\[${id}\\]` : all)))).join('');
}
function nestOptions(text) {
  let fence = '', pad = '';
  const lines = String(text || '').split('\n'), note = footnotes(lines);
  return lines.map(l => {
    const was = fence;
    fence = fenceAfter(fence, l);
    if (was || fence) { if (!was) pad = ''; return l; }
    l = note(l).replace(SPACED_PATH, (all, open, href) => /\s/.test(href) ? `${open}<${href}>)` : all);
    const ol = /^\d+[.)]\s+/.exec(l);
    if (ol) { pad = ' '.repeat(ol[0].length); return l; }
    if (pad && /^[-*]\s+/.test(l)) return pad + l;
    if (!/^\s+\S/.test(l)) pad = '';
    return l;
  }).join('\n');
}
const md = text => (mdr ? mdr.parse(nestOptions(text)) : `<p>${esc(String(text || '')).replace(/\n/g, '<br>')}</p>`);

// —— 复制按钮与纯文本超链接 ——
async function copyText(str, btn, label = '复制') {
  const value = String(str ?? '');
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); ok = true; }
  } catch {}
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
    document.body.append(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
  }
  if (ok && btn) {
    const T = s => (window.catboxT ? window.catboxT(s) : s);
    btn.dataset.copied = '1';
    btn.setAttribute('aria-label', T('已复制'));
    btn.title = T('已复制');
    clearTimeout(btn._t);
    btn._t = setTimeout(() => {
      delete btn.dataset.copied;
      btn.setAttribute('aria-label', T(label));
      btn.title = T(label);
    }, 1500);
  }
}
function copyBtn(getText, cls = 'copybtn', label = '复制') {
  const T = s => (window.catboxT ? window.catboxT(s) : s);
  const b = el('button', cls);
  b.type = 'button'; b.setAttribute('translate', 'yes');   // 放在不翻的回答里也是界面上的钮，提示照翻
  b.setAttribute('aria-label', T(label));
  b.title = T(label);
  b.onclick = e => { e.preventDefault(); e.stopPropagation(); void copyText(typeof getText === 'function' ? getText() : getText, b, label); };
  return b;
}
function attachLinkCopy(root) {
  for (const a of root.querySelectorAll('a[href]')) {
    if (a.classList.contains('filelink') || a.nextElementSibling?.classList?.contains('linkcopy')) continue;
    const raw = a.getAttribute('href') || '';
    if (!/^https?:\/\//i.test(raw)) continue;
    a.after(copyBtn(() => raw, 'copybtn linkcopy', '复制链接'));
  }
}
// 每条消息的时间：今天只写几点几分，今年的带月/日，更早的带年
const pad2 = n => String(n).padStart(2, '0');
function whenOf(at) {
  const d = new Date(Number(at) || 0);
  if (!+d) return '';
  const now = new Date(), hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}/${md} ${hm}`;
}
// 消息下面那一行：时间一直在，复制按钮悬停才出
function msgActs(at, getText) {
  const acts = el('div', 'msgacts'), w = whenOf(at);
  const t = w ? Object.assign(el('time', 'when', w), { translate: false, dateTime: new Date(Number(at)).toISOString() }) : null;
  const c = getText ? copyBtn(getText) : null;
  acts.append(...[t, c].filter(Boolean));
  return acts.childNodes.length ? acts : null;
}
function appendLinkedText(target, text) {
  const s = String(text || '');
  let pos = 0;
  URL_RE.lastIndex = 0;
  for (let m; (m = URL_RE.exec(s));) {
    if (m.index > pos) target.append(document.createTextNode(s.slice(pos, m.index)));
    const [u, tail] = trimUrl(m[0]);
    const a = el('a', '', u);
    a.href = u; a.target = '_blank'; a.rel = 'noreferrer';
    target.append(a, copyBtn(() => u, 'copybtn linkcopy', '复制链接'));
    if (tail) target.append(document.createTextNode(tail));
    pos = m.index + m[0].length;
  }
  if (pos < s.length) target.append(document.createTextNode(s.slice(pos)));
}

// —— 画条目 ——
const log = $('log');
const pendBox = document.createElement('div'); pendBox.className = 'pending';   // 刚发出去还没推回来的几句（见 addPending）
const pends = [];   // { text, at, row, ok }
let items = [], phase = 'idle', attached = [], skillPick = '';
// 刚发出去的一小会儿里，画进来的（自己那条、Agent 开头的回话）一律跟到底，免得往上翻着时发了看不见
let pinUntil = 0;
const nearBottom = () => Date.now() < pinUntil || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
// 自己说的话里贴的图、PDF、文件写成「（贴了一张图/一个 PDF/一个文件：路径）」（见 submit）：画回缩略图或文件卡片，话里不再露路径
const PASTED = /（贴了(一张图|一个 PDF|一个文件)：([^）\n]+)）/g;
// 卡片上显示的名字：路径最后一段（Windows 路径是反斜杠），去掉存的时候加的「时间-随机码-」前缀，看得出是自己传的哪个
const shownName = file => { const last = String(file || '').split(/[\\/]/).pop() || String(file || ''); return last.replace(/^\d{8}-\d{6}-[0-9a-f]{4}-/, '') || last; };
const fileBadge = name => { const ext = String(name || '').split('.').pop(); return ext && ext !== name && ext.length <= 5 ? ext.toUpperCase() : 'FILE'; };
// 用户消息打头的 /技能名（Codex 是 $技能名）：画成一枚技能标签
const SKILL_HEAD = /^([/$])([A-Za-z][\w.:-]*)(?:[ \t]+|\n|$)/;
function skillHead(said) {
  const m = SKILL_HEAD.exec(said);
  if (!m) return null;
  const known = slashSkills.some(x => x.name === m[2]);
  return known || (m[1] === '/' && /^[a-z][a-z0-9.:-]*$/.test(m[2])) ? { name: m[2], rest: said.slice(m[0].length).trim() } : null;
}
function meView(row, it) {
  const text = String(it.text || ''), got = [...text.matchAll(PASTED)];
  const whole = text.replace(PASTED, '').trim(), head = skillHead(whole), said = head ? head.rest : whole, box = el('div', 'sent');
  // 技能标签和正文排在同一行（标签打头）；只有标签没有字时单独一枚
  if (head && !said) box.append(skillTag(head.name));
  if (got.length) {
    const thumbs = el('div', 'thumbs');
    for (const [, kind, file] of got) {
      const name = shownName(file);
      const t = el('div', kind === '一张图' ? 'thumb' : 'thumb doc'); t.title = name; t.translate = false;
      if (kind === '一张图') t.append(Object.assign(el('img'), { src: `api/agent/image${q}&path=${encodeURIComponent(file)}`, alt: '', loading: 'lazy' }));
      else { t.dataset.file = file; t.style.cursor = 'pointer'; t.append(el('span', 'badge', kind === '一个 PDF' ? 'PDF' : fileBadge(name)), el('span', 'fname', name)); }
      thumbs.append(t);
    }
    box.append(thumbs);
  }
  if (said || (!got.length && !head)) {
    const b = el('div', 'bubble');
    b.translate = false;
    if (head) b.append(skillTag(head.name));
    appendLinkedText(b, said);
    if (it.pics) b.append(Object.assign(el('span', '', ` 〔图 ${it.pics} 张〕`), { translate: true }));
    box.append(b);
  }
  const acts = msgActs(it.at, whole || text ? () => whole || text : null);
  if (acts) box.append(acts);
  row.append(box);
}
function view(it) {
  const row = el('div', `row ${it.k}`);
  if (it.k === 'me') { meView(row, it); sawSent(it); }
  else if (it.k === 'ai') {
    const body = el('div', 'aibody');
    body.innerHTML = md(it.text);
    body.translate = false;
    for (const box of body.querySelectorAll('.codebox')) {
      box.append(copyBtn(() => box.querySelector('code')?.textContent || ''));
    }
    for (const box of body.querySelectorAll('.quotebox')) box.append(copyBtn(() => box.dataset.copy || ''));
    attachLinkCopy(body);
    row.append(body);
    const acts = msgActs(it.at, String(it.text || '').trim() ? () => it.text || '' : null);
    if (acts) row.append(acts);
  }
  else if (it.k === 'note') {
    row.textContent = it.text;
    if (/登录过期|重新登录/.test(String(it.text || ''))) {
      const ag = /claude/i.test(it.text) ? 'claude' : /codex/i.test(it.text) ? 'codex' : (tune?.agent || '');
      if (['claude', 'codex', 'muse', 'grok'].includes(ag) && authNeededBy[ag] !== false) row.append(loginBtn(ag, '重新登录'));
    }
  }
  else if (it.k === 'tools') {
    const box = el('details'), sum = el('summary');
    sum.append(stepLabel(el('span'), it.list.at(-1) || ''), ...(it.n > 1 ? [el('b', '', `等 ${it.n} 步`)] : []));
    const ol = el('ol'); for (const t of it.list) ol.append(stepLabel(el('li'), t));
    box.append(sum, ol); row.append(box);
  } else if (it.k === 'ask') askView(it, row);
  return row;
}
// 提问卡片上选了还没发的
const askPicked = new Map();
function askView(it, row) {
  if (it.done || !it.id) {
    row.classList.add('closed');
    if (it.kind === 'permission') {
      if (it.title) stepLabel(row, it.title);
      else row.append(el('span', '', '要权限'));
      row.append(' · ', el('span', '', window.catboxLang === 'en' ? 'answered' : '已回答'));
    } else {
      row.textContent = it.kind === 'plan' ? '批计划 · 已回答' : `${(it.questions || []).map(x => x.q).join(' / ')} · 已回答`;
    }
    return;
  }
  // 提问工具的选择题：和回复下面的快捷选项一个样子——题目一行，选项是芯片（推荐的描边），后面一个「其他」框可以自己写
  if (it.kind === 'question') {
    row.classList.add('qask');
    const REC = /\s*[（(]\s*(?:推荐|recommended)\s*[)）]\s*/i;
    // 选了一半的按提问编号记着：整页重画（换技能清单、翻历史）时照原样放回
    if (!askPicked.has(it.id)) askPicked.set(it.id, { picks: it.questions.map(() => new Set()), own: it.questions.map(() => '') });
    const { picks, own } = askPicked.get(it.id);
    const one = it.questions.length === 1 && !it.questions[0].multi;
    const answerOf = n => [...picks[n], ...(own[n].trim() ? [own[n].trim()] : [])];
    const go = el('button', 'qchip qsend', '发送'); go.type = 'button';
    const syncGo = () => { go.disabled = !it.questions.every((_, n) => answerOf(n).length); };
    go.onclick = () => { if (!go.disabled) answer(it, { answers: it.questions.map((_, n) => answerOf(n)) }); };
    for (const [n, qq] of it.questions.entries()) {
      const box = el('div', 'q');
      const t = el('div', 'qtitle', qq.header ? `${qq.header}：${qq.q}` : qq.q); t.translate = false;
      box.append(t);
      const opts = el('div', 'qgroup');
      for (const o of qq.options) {
        const b = el('button', `qchip${REC.test(o.label) ? ' rec' : ''}`, o.label.replace(REC, '').trim());
        b.type = 'button'; b.translate = false; b.setAttribute('aria-pressed', String(picks[n].has(o.label)));
        if (o.desc) b.title = o.desc;
        b.onclick = () => {
          if (one) return answer(it, { answers: [[o.label]] });
          if (!qq.multi) { picks[n].clear(); own[n] = ''; input.value = ''; }
          if (picks[n].has(o.label)) picks[n].delete(o.label); else picks[n].add(o.label);
          b.setAttribute('aria-pressed', String(picks[n].has(o.label)));
          if (!qq.multi) for (const x of opts.querySelectorAll('.qchip')) if (x !== b) x.setAttribute('aria-pressed', 'false');
          syncGo();
        };
        opts.append(b);
      }
      const input = el('input', 'qown'); input.type = 'text'; input.placeholder = window.catboxT ? window.catboxT('其他') : '其他'; input.translate = false; input.value = own[n];
      input.oninput = () => {
        own[n] = input.value;
        if (!qq.multi && input.value.trim()) { picks[n].clear(); for (const x of opts.querySelectorAll('.qchip')) x.setAttribute('aria-pressed', 'false'); }
        syncGo();
      };
      input.onkeydown = e => {
        // Safari 的中文输入法按回车确认选字时 isComposing 已经是 false，只认得出 keyCode 229
        if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || !input.value.trim()) return;
        e.preventDefault();
        if (one) answer(it, { answers: [[input.value.trim()]] }); else go.click();
      };
      opts.append(input);
      box.append(opts);
      // 选项的说明（Agent 给的）列在芯片下面，手机上没有悬停也看得到
      const descs = qq.options.filter(o => o.desc);
      if (descs.length) {
        const d = el('div', 'qdesc'); d.translate = false;
        for (const o of descs) { const li = el('div'); li.append(el('b', '', o.label.replace(REC, '').trim()), ` ${o.desc}`); d.append(li); }
        box.append(d);
      }
      row.append(box);
    }
    if (!one) { syncGo(); row.append(go); }
    return;
  }
  const h = el('h4');
  if (it.title) stepLabel(h, it.title);
  else h.textContent = '要权限';
  row.append(h);
  if (it.text) row.append(el('pre', '', it.text));
  const opts = el('div', 'opts');
  for (const [n, o] of (it.options || []).entries()) { const b = el('button', `opt${n === 0 ? ' main' : ''}`, o.label); b.type = 'button'; b.onclick = () => answer(it, { option: o.id }); opts.append(b); }
  row.append(opts);
}
async function answer(it, reply) {
  const ctrls = [...log.querySelectorAll(`[data-ask="${CSS.escape(it.id)}"] :is(button, input)`)];
  for (const b of ctrls) b.disabled = true;
  const r = await post('api/agent/answer', { ask: it.id, reply }).catch(() => null);
  if (!r?.ok) {
    for (const b of ctrls) b.disabled = false;
    alert('没能发出去，请再试一次');
  } else {
    askPicked.delete(it.id);
  }
}
// 智能快捷回复：最后一条 AI 回复明确在问时才出可点的芯片，没有就不强行显示。回 [{ title, key, options: [{ label, send, rec }] }]：
// 编号列表每条自带「A」还是「B」的，是几道题（一题一行，逐行点选后一起发）；编号列表本身是几个选项的，是一道没标题的题（点了直接发）
const cutLabel = (t, n = 26) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
function titleOf(s) {
  const bold = /\*\*([^*]{1,40})\*\*/.exec(s);
  const t = (bold ? bold[1] : s.split(/[：:]/)[0]).replace(/^[`"'「『【[]+|[`"'」』】\]]+$/g, '').replace(/[：:，,。.;；？?]+$/, '').trim();
  return cutLabel(t);
}
// 一题里给的几个选项：按「还是 / 或者」切成整段，去掉引号；推荐的（选项后写「（推荐）」「（推荐，理由）」或「(Recommended)」、或我推荐前者 / 后者 / 「A」 / 选项本身）标出来
const REC_MARK = /[（(]\s*(?:推荐|recommended)(?:\s*[，,：:—-][^）)\n]{1,24})?\s*[)）]/i;
// 引号、括号、代码里的是引用或补充说明：判定前把里面的字盖掉（长度不变，位置对得上原文）
const QUOTED = /「[^「」]*」|『[^『』]*』|“[^“”]*”|"[^"\n]*"|`[^`\n]*`|[（(][^（()）]*[)）]|【[^】]*】/g;
const masked = s => s.replace(QUOTED, m => m[0] + '·'.repeat(Math.max(0, m.length - 2)) + m.slice(-1));
// 一行里问的每一句：从上一个句号、分号、冒号或问号之后到这个问号；引号、括号里的问号不算
function asksOf(s) {
  const m = masked(s), out = [];
  let st = 0;
  for (let i = 0; i < m.length; i++) {
    const c = m[i], nx = m[i + 1] || '';
    if (c === '？' || c === '?') {
      const t = s.slice(st, i), lead = t.length - t.trimStart().length;
      out.push({ end: i, t: t.trim(), m: m.slice(st + lead, i).trim() });
      st = i + 1;
    } else if (/[。！!；;：\n]/.test(c) || (c === ':' && !/\d/.test(nx)) || (c === '.' && /\s/.test(nx))) st = i + 1;
  }
  return out;
}
// 问的是「选哪个」（得明说），还是「行不行」；开放题（问哪里、什么、怎么）两样都不是
const PICK = /选哪|哪一?[个种条套块件批步]|哪套|你选|选一|挑一|回个?(?:数字|编号|序号)|which|choose|prefer|pick/i;
const YESNO = /可以吗|好吗|行吗|对吗|确认吗|继续吗|吗[？?]|要.*吗|是否|现在.*吗|[按照]这个|要我|需要.*吗|行不行|要不要|可不可以|好不好|没问题.*[吗了]?[？?]|do you want|want to|would you like|shall i|should\b.*[？?]|^(?:use|merge|send|delete|run|start|proceed)\b.*[？?]|(?:can|could) you confirm|please confirm|ok to proceed/i;
const OPEN = /哪|什么|怎么|如何|多少|为何|\b(?:which|what|how|where|when|who|why)\b/i;
// 这一问是不是只问行不行：不是开放题、不带「还是 / 或者」、问法像确认
const isYesNo = q => !OPEN.test(q.m) && !/还是|或者|\bor\b(?!\s+not)/i.test(q.m) && YESNO.test(`${q.m}?`);
// Agent 跟自己说的下一步，不是在问用户
const SELF_TALK = /^(?:next(?: scenario)?\s*[:,]|while (?:that|waiting)\b|meanwhile\b|small check\b)|next scenario/i;
const LEAD = /^[\s，,、]*(?:另外|那么|那|接下来|下一步|然后)?\s*(?:是否|要不要|是不是)?\s*(?:(?:需要|要|让)我|要用|是要|是用|是|要|选|做|用|你选|你倾向)?\s*/;
// 选项是替用户回话：Agent 说的「帮你 / 给你 / 替你」换成「帮我 / 给我 / 替我」
const asUser = a => a.replace(/^(帮|给|替)你/, '$1我');
const EN_LEAD = /^\s*(?:do you want (?:me )?to|would you like (?:me )?to|shall i|should i)\s+/i;
const unpaired = x => (x.match(/[（(]/g) || []).length !== (x.match(/[)）]/g) || []).length;
function altsOf(s) {
  // 「X 吗？还是 Y？」是一道题：问号后紧跟「还是 / 或者」的并成一句
  s = s.replace(/\*\*/g, '').replace(/[？?](\s*)(?=还是|或者)/g, '，$1');
  const qs = asksOf(s);
  let k = qs.length - 1;
  while (k >= 0 && !/还是|或者|\bor\b/i.test(qs[k].m)) k--;
  // 带选项的那问后面还跟着一句长的别的问题：认不准
  if (k < 0 || qs.slice(k + 1).some(q => q.m.length > 8)) return null;
  const { t: ask, m: bare } = qs[k];
  const zh = /还是|或者/.test(bare);
  // 英文 or 只在明说让用户挑（Do you want / Would you like / Shall I / Should I 开头，或问 which）时当分隔
  if (!zh && !/(?:^|,\s*)(?:do you want|would you like|shall i|should i)\b|\bwhich\b/i.test(bare)) return null;
  const cuts = [], SEP = zh ? /还是|或者/g : /\bor\b/gi;
  for (let m; (m = SEP.exec(bare));) cuts.push([m.index, m.index + m[0].length]);
  const span = (a, b) => [ask.slice(a, b), bare.slice(a, b)];
  let parts = cuts.map(([a], i) => span(i ? cuts[i - 1][1] : 0, a)).concat([span(cuts.at(-1)[1], ask.length)]);
  // 切出来括号不配对的（括号没写全）：认不准，不出选项
  if (parts.some(([x]) => unpaired(x))) return null;
  // 第一项从它最后一个逗号（或「…是」）之后算起
  let [f, fm] = parts[0];
  const trail = /[\s，,]*$/.exec(fm)[0].length;
  f = f.slice(0, f.length - trail); fm = fm.slice(0, fm.length - trail);
  const comma = Math.max(fm.lastIndexOf('，'), fm.lastIndexOf(','));
  if (comma >= 0) { f = f.slice(comma + 1); fm = fm.slice(comma + 1); }
  const is = [...fm.matchAll(/(?<![但还就不总于可只也都要像算])是(?!否|不是)/g)].at(-1);
  if (is?.index > 0) { f = f.slice(is.index); fm = fm.slice(is.index); }
  parts[0] = [f, fm];
  // 「A、B 还是 C」：「还是」前那段按顿号拆开（写着「两处」「都」这类说的是一项，不拆）
  let dun = false;
  if (parts.length === 2 && fm.includes('、') && !/[两二三四几]\s*[个处条样项种件]|都|这些|这几/.test(fm)) {
    const pieces = [];
    let a = 0;
    for (let i = 0; i <= fm.length; i++) if (i === fm.length || fm[i] === '、') { pieces.push([f.slice(a, i), fm.slice(a, i)]); a = i + 1; }
    if (pieces.every(([x]) => x.trim() && x.trim().length <= 20)) { parts = [...pieces, parts[1]]; dun = true; }
  }
  let alts = parts.map(([x]) => asUser(x.replace(/[`「」“”"]/g, '').replace(EN_LEAD, '').replace(LEAD, '').replace(/[\s，,。]+$/, '').replace(/[吗呢]$/, '').trim())).filter(Boolean);
  if (alts.length < 2 || alts.length > (dun ? 5 : 4)) return null;
  // 切出来的仍是「哪个 / 什么 / 怎么」这类问句（如「你现在用哪个 App 或者手表？」），是在问开放题，不是给选项
  if (alts.some(a => /哪[一]?[个种条套块件批步版]|什么|怎么|如何|多少|谁/.test(a))) return null;
  // 选项自己带「（推荐）」的：去掉标记、记下是哪个
  let rec = alts.findIndex(a => REC_MARK.test(a));
  alts = alts.map(a => a.replace(REC_MARK, '').trim());
  const tip = s.slice(qs[k].end), r = rec < 0 && /(?<![不勿别未没非])推荐\s*(前者|后者|第([一二三四五1-5])个?|[「“"]([^」”"]+)[」”"])/.exec(tip);
  if (r?.[1] === '前者') rec = 0;
  else if (r?.[1] === '后者') rec = alts.length - 1;
  else if (r?.[2]) rec = '一二三四五12345'.indexOf(r[2]) % 5;
  else if (r?.[3]) rec = alts.findIndex(a => a === r[3].trim());
  else if (rec < 0 && /(?<![不勿别未没非])推荐/.test(tip)) {
    const t = tip.replace(/\s+/g, '').replace(/[不勿别未没非]推荐/g, '');
    rec = alts.findIndex(a => t.includes(`推荐${a.replace(/\s+/g, '')}`));
  }
  return alts.map((a, i) => ({ label: cutLabel(a, 30), send: a, rec: i === rec }));
}
// 「1. 题：」下面挂「- A（推荐）：…」「- **B**. …」「- **1a（推荐）**：…」的写法：每道编号题一组，下面的字母子项是它的选项。
// 比选项缩进更深的行是选项的说明，比题号缩进深的别的行是题的说明，都跳过；没给选项的题是开放题，出一组只有「其他」框的（至少得有一题给了两个以上选项）。
// 题目这一段得在回复末尾（后面最多再跟两行别的话）；前一行明说「要你定的问题 / 几件事要你定」的，后面再跟附注也认
function nestedAsks(rows0) {
  const REC_OPT = '(?:[（(]\\s*(?:推荐|recommended)(?:\\s*[，,：:—-][^）)\\n]{1,24})?\\s*[)）])';
  const normLine = l => {
    // 编号题行首被加粗包住：**1. 题干？** → 1. 题干？
    const qBold = /^\*\*\s*(\d{1,2}[.、)）]\s+.+?)\s*\*\*$/.exec(l);
    if (qBold) return qBold[1];
    // 子项标识加粗：- **A（推荐）**：说明 / - **1a（推荐）**：说明
    const oKey = new RegExp(`^([-*]\\s*)?\\*\\*\\s*((?:\\d+)?[A-Ea-e])\\s*(${REC_OPT})?\\s*[.、:：)）]?\\s*\\*\\*\\s*[：:.、)）]?\\s*(.*)$`, 'i').exec(l);
    if (oKey) return `${oKey[1] || ''}${oKey[2]}${oKey[3] || ''}：${oKey[4]}`;
    // 子项整句加粗：- **A.（推荐）新增接口**：说明
    const oWhole = new RegExp(`^([-*]\\s*)?\\*\\*\\s*((?:\\d+)?[A-Ea-e])\\s*[.、:：)）]\\s*(${REC_OPT})?\\s*([^*]+?)\\*\\*\\s*(.*)$`, 'i').exec(l);
    if (oWhole) return `${oWhole[1] || ''}${oWhole[2]}${oWhole[3] || ''}：${oWhole[4]}${oWhole[5]}`;
    return l;
  };
  const rows = rows0.map(r => ({ ind: r.ind, t: normLine(r.t) }));
  const Q = /^(\d{1,2})[.、)）]\s+(.+)$/;
  const O = new RegExp(`^(?:[-*]\\s*)?((?:\\d+)?[A-Ea-e])\\s*(${REC_OPT})?\\s*[：:.、)）]\\s*(.+)$`, 'i');
  // 找最后一段题：从一道编号题起，往下是题、选项或比题号缩进深的说明行
  let block = null;
  for (let i = 0; i < rows.length;) {
    if (!Q.test(rows[i].t)) { i++; continue; }
    const qInd = rows[i].ind;
    let j = i + 1;
    while (j < rows.length && ((rows[j].ind === qInd && Q.test(rows[j].t)) || rows[j].ind > qInd || O.test(rows[j].t))) j++;
    block = { st: i, end: j, qInd };
    i = j;
  }
  if (!block) return null;
  const head = rows[block.st - 1]?.t || '';
  if (rows.length - block.end > 2 && !TASKS.test(head)) return null;
  const groups = [];
  let optInd = -1;
  for (let i = block.st; i < block.end; i++) {
    const { ind, t } = rows[i];
    const q = ind === block.qInd && Q.exec(t);
    if (q) { groups.push({ title: titleOf(q[2]), key: q[1], options: [], ask: /[？?]/.test(q[2]), raw: q[2] }); optInd = -1; continue; }
    let o = O.exec(t);
    // 题本身是问句时，下面不带字母的「- **做法（推荐）**：说明」「- 做法。」也是选项：加粗的那段（没加粗取冒号前）当选项
    if (!o && groups.at(-1).ask && (optInd < 0 || ind === optInd)) {
      const b = /^[-*•]\s+(?:\*\*([^*]{1,40})\*\*|([^：:*]{1,40}?)(?:[：:]|[。.；;]?$))/.exec(t);
      const lbl = (b?.[1] || b?.[2] || '').replace(/[。.；;：:]+$/, '').trim();
      if (lbl) o = [t, '', REC_MARK.test(lbl) ? '（推荐）' : '', lbl.replace(REC_MARK, '').trim()];
    }
    // 选项缩进跟这题第一个选项一样；更深的是选项的说明
    if (!o || (optInd >= 0 && ind > optInd)) continue;
    if (optInd < 0) optInd = ind;
    const rawT = o[3].replace(/[。.；;]+$/, '').trim();
    const rec = !!o[2] || REC_MARK.test(rawT);
    const txt = rawT.replace(REC_MARK, '').replace(/^[：:，,\s]+|[：:，,\s]+$/g, '').trim() || rawT;
    const said = o[1] ? `${o[1]}：${txt}` : txt;
    groups.at(-1).options.push({ label: cutLabel(said, 30), send: said, rec });
  }
  if (groups.some(g => g.options.length === 1) || !groups.some(g => g.options.length >= 2)) return null;
  // 没给选项、问的是行不行的题：出「可以 / 先不要」
  for (const g of groups) {
    const asks = g.options.length ? [] : asksOf(g.raw.replace(/\*\*/g, ''));
    if (asks.length && asks.every(isYesNo)) g.options = [{ label: '可以', send: '可以' }, { label: '先不要', send: '先不要' }];
  }
  return groups.map(({ ask, raw, ...g }) => g);
}
// 回复结尾的参考 / 来源链接不算选项：「参考：」这一行连同后面的链接列表、末尾只放链接的行都先拿掉，再把 [字](网址) 换成字
const REF_HEAD = /^(?:#+\s*)?(?:\*\*)?(?:参考(?:资料|链接)?|来源|出处|资料|引用|相关链接|链接|sources?|references?|links?)(?:\*\*)?\s*[：:]?(?:\*\*)?$/i;
const linkOnly = l => {
  if (!/\]\((?:https?:|\/|#)|https?:\/\//.test(l) || /[？?]|还是|或者/.test(l)) return false;
  const rest = l
    .replace(/^\s*(?:[-*•]\s+|\[\d+\]\s+|\d+[.)、]\s+)?/, '')
    .replace(/\[[^\]]*\]\((?:https?:|\/|#)[^)]*\)/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[\s\-–—·•|:：,，。.()（）\[\]「」"']+/g, '');
  return !rest;
};
function dropRefs(lines) {
  let end = lines.length;
  while (end > 0 && linkOnly(lines[end - 1])) end--;
  if (end > 0 && end < lines.length && REF_HEAD.test(lines[end - 1])) end--;
  return lines.slice(0, end).map(l => l.replace(/\[([^\]]+)\]\((?:https?:|\/|#)[^)]*\)/g, '$1'));
}
// 「- **A（推荐）**：说明」「**A.** 说明」「- A. 说明」「A：说明」「- [1] 说明」也算编号项，统一写成「A. 说明（推荐）」
function optLine(l) {
  const m = /^(?:[-*•]\s+)?\*\*\s*([1-9]|[A-E])\s*([（(][^）)]{1,26}[)）])?\s*[.、)）:：]?\s*\*\*\s*[：:.、]?\s*(.+)$/.exec(l)
    || /^(?:[-*•]\s+)?([1-9]|[A-E])\s*([（(][^）)]{1,26}[)）])?\s*[:：]\s*(.+)$/.exec(l)
    || /^[-*•]\s+([1-9]|[A-E])()[.、)）]\s+(.+)$/.exec(l)
    || /^(?:[-*•]\s+)?\[([1-9]|[A-E])\]()\s+(.+)$/.exec(l);
  return m ? `${m[1]}. ${m[3]}${m[2] || ''}` : l;
}
const ENTRY = /^(?:([1-9])[.、)）]|([A-E])[.、)）])\s+(.+)$/;
// 列表前一行说的是「有几件事要你定」：下面各是一件事，不是让人挑一个
const TASKS = /几件事|几个问题|[两三四五六七八九十\d]\s*(?:件事|个问题)|要你定|要你拍板|得你来定/;
const BOLD_ITEM = /^(?:[-*•]\s+)?\*\*([^*]{1,30})\*\*(?:\s*[（(][^）)\n]{1,40}[)）])?\s*[：:]/;
function quickRepliesFor(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return [];
  const raw0 = dropRefs(txt.split('\n').map(l => l.trimEnd()).filter(l => l.trim()));
  if (!raw0.length) return [];
  // 保留缩进：更深的子行是上一项的说明，收选项时跳过
  const rows = raw0.map(l => ({ ind: l.length - l.trimStart().length, t: l.trim() }));
  if (SELF_TALK.test(rows.at(-1).t)) return [];
  const nested = nestedAsks(rows);
  if (nested) return nested;
  const lines = rows.map(r => ({ ind: r.ind, t: optLine(r.t) }));
  const ASK = /[？?]|选哪|哪一个|哪个好|哪一种|哪个编号|挑一版|回个?(?:数字|编号|序号)|选一个编号|确认一下|choose|which option|prefer/i;
  // 明说「要你定的问题 / 几件事要你定」、紧跟着编号列表的：这个列表就是要问的，后面再跟附注也认（取最后这样一段）
  let askedEnd = -1;
  for (let i = lines.length - 2; i >= 0 && askedEnd < 0; i--) {
    if (!TASKS.test(lines[i].t) || !ENTRY.test(lines[i + 1].t)) continue;
    const ind = lines[i + 1].ind;
    askedEnd = i + 1;
    for (let j = i + 2; j < lines.length && (lines[j].ind > ind || (lines[j].ind === ind && ENTRY.test(lines[j].t))); j++) if (lines[j].ind === ind) askedEnd = j;
  }
  if (askedEnd < 0 && !ASK.test(lines.slice(-12).map(l => l.t).join('\n'))) return [];
  const lastLine = lines.at(-1).t;
  const lastAlts = altsOf(lastLine);
  // 编号列表得在回复末尾：后面最多再跟两行（通常是问话，更深的说明行不算）；隔了大段别的话的列表是在交代事情，不是在问
  const entries = [];
  let end = lines.length - 1, tail = 0;
  while (end >= 0 && !ENTRY.test(lines[end].t)) {
    if (!lines[end].ind && ++tail > 2) { end = -1; break; }
    end--;
  }
  if (end < 0 || end < askedEnd) end = askedEnd;
  const base = end >= 0 ? lines[end].ind : 0;
  let st = end + 1;
  for (let i = end; i >= 0 && entries.length < 9; i--) {
    if (lines[i].ind > base) continue;
    const m = lines[i].ind === base && ENTRY.exec(lines[i].t);
    if (!m) break;
    entries.unshift({ key: m[1] || m[2], body: m[3] });
    st = i;
  }
  if (entries.length) {
    const qs = entries.map(e => {
      const alts = altsOf(e.body), asks = asksOf(e.body.replace(/\*\*/g, ''));
      const kind = alts ? 'alts' : !asks.length ? 'say' : asks.some(q => OPEN.test(q.m)) ? 'open' : asks.every(isYesNo) ? 'yn' : 'ask';
      return { e, alts, kind };
    });
    if (qs.every(q => q.alts)) return qs.map(({ e, alts }) => ({ title: titleOf(e.body), key: e.key, options: alts }));
    // 编号题各问各的：有的给选项、有的问行不行，各出一组；开放题那组跳过（跳过后至少还剩两组）
    if (qs.every(q => ['alts', 'yn', 'open'].includes(q.kind)) && qs.some(q => q.kind !== 'open')) {
      const keep = qs.filter(q => q.kind !== 'open');
      if (keep.length === qs.length || keep.length >= 2) {
        return keep.map(({ e, alts }) => ({ title: titleOf(e.body), key: e.key, options: alts || [
          { label: '可以', send: '可以' },
          { label: '先不要', send: '先不要' },
        ] }));
      }
    }
    // 末行自己在给「还是 / 或者」的选项：照末行出
    if (lastAlts && end < lines.length - 1) return [{ title: '', key: '', options: lastAlts }];
    // 编号的每一条都是一道题（问号结尾或叫人选）却有认不出选项的：宁可不出，也不把题当成选项让人点「选 N」
    if (entries.some(e => /[？?]\s*$/.test(masked(e.body)) || /你选/.test(e.body))) return [];
    // 列表本身是几个方案：问话得紧挨着列表（列表后那一两行、中间不隔别的句子，或列表前那一行），而且明说是「选哪个」；
    // 问「哪几条 / 哪些」不是单选；列表前说「有几件事要你定」的，各项是要定的事，不是备选
    const after = lines.slice(end + 1).filter(l => l.ind <= base).map(l => l.t).join('\n'), before = lines[st - 1]?.t || '';
    const pa = PICK.exec(after);
    const letterOpts = entries.every(e => /^[A-E]$/.test(e.key)) && /[？?]/.test(before);
    const picked = (pa && !/[。！!]/.test(after.slice(0, pa.index))) || PICK.test(before) || letterOpts;
    if (entries.length >= 2 && entries.length <= 6 && picked && !/哪几|哪些/.test(`${after}\n${before}`) && !TASKS.test(before)) {
      const options = entries.map(e => {
        const lbl = titleOf(e.body.replace(REC_MARK, '')).trim();
        return lbl && { label: `${e.key}. ${lbl}`, send: `选 ${e.key}：${lbl}`, rec: REC_MARK.test(e.body) };
      }).filter(Boolean);
      if (options.length >= 2) return [{ title: '', key: '', options }];
    }
  }
  // 末行是短陈述附注（不含问号）时，允许退一行看紧挨着的问句（排除倒数第二行本身是编号列表项，避免把多题列表末项当成唯一确认题）
  let askIdx = lines.length - 1;
  if (!/[？?]/.test(lastLine) && lastLine.length <= 40 && lines.length >= 2 && /[？?]/.test(lines.at(-2).t) && !ENTRY.test(lines.at(-2).t)) askIdx = lines.length - 2;
  const askLine = lines[askIdx].t;
  // 「- **做法**：说明」并列两项以上、末行问选哪个：加粗的就是选项
  if (/你选哪|选哪个|选哪条|哪一种|倾向哪个|哪一?版|喜欢哪/.test(askLine)) {
    const picks = [];
    let lv = null;
    for (let i = askIdx - 1; i >= 0 && picks.length < 7; i--) {
      if (lv !== null && lines[i].ind > lv) continue;
      const m = BOLD_ITEM.exec(lines[i].t);
      if (!m) { if (lv === null && lines[i].ind > 0) continue; break; }
      if (lv === null) lv = lines[i].ind;
      else if (lines[i].ind !== lv) break;
      picks.unshift(m[1].trim());
    }
    if (picks.length >= 2 && picks.length <= 6) {
      return [{ title: '', key: '', options: picks.map(p => { const a = p.replace(REC_MARK, '').trim(); return { label: cutLabel(a, 30), send: a, rec: REC_MARK.test(p) }; }) }];
    }
  }
  const askAlts = askIdx === lines.length - 1 ? lastAlts : altsOf(askLine);
  if (askAlts) return [{ title: '', key: '', options: askAlts }];
  // 末行本身是编号列表最后一项且前面多题逻辑已跳过（如含开放题+确认题）：不能只拿末项当整条回复的唯一确认题
  if (entries.length >= 2 && end === lines.length - 1) return [];
  // 问行不行的：这一行里每一问都得是问行不行（问号后面还可以跟一句补充）
  const asks = asksOf(askLine.replace(/\*\*/g, ''));
  if (asks.length && asks.every(isYesNo)) {
    return [{ title: '', key: '', options: [
      { label: '可以，继续', send: '可以，继续' },
      { label: '先等等', send: '先等等' },
    ] }];
  }
  return [];
}
const qBox = el('div', 'qreplies');
// 几道题点到一半时重画不丢：按这条回复记住已选的
let qPicked = { text: '', picks: {}, own: {} };
function syncQuickReplies() {
  qBox.remove();
  qBox.textContent = '';
  if (phase === 'run' || phase === 'ask') return;
  const last = items.at(-1);
  if (!last || last.k !== 'ai') return;
  const groups = quickRepliesFor(last.text);
  if (!groups.length) return;
  if (qPicked.text !== last.text) qPicked = { text: last.text, picks: {}, own: {} };
  const sendText = async text => {
    if (offline) { alert('离线中，连上后再发'); return; }
    qBox.remove();
    const r = await post('api/agent/send', { text }).catch(() => null);
    if (!r?.ok) {
      syncQuickReplies();
      alert('没能发出去，请再试一次');
    }
  };
  const many = groups.length > 1;
  qBox.classList.toggle('many', many);
  const go = el('button', 'qchip qsend', '发送'); go.type = 'button';
  // 每题后面一个自己写的框：写了字就算这题的答案（芯片取消选中），点芯片则清掉框里的字
  const answer = (g, gi) => (qPicked.own[gi] || '').trim() || g.options[qPicked.picks[gi]]?.send;
  const syncGo = () => { go.disabled = !groups.every((g, gi) => answer(g, gi)); };
  go.onclick = () => { if (!go.disabled) sendText(groups.map((g, gi) => `${g.key}. ${g.title}：${answer(g, gi)}`).join('\n')); };
  for (const [gi, g] of groups.entries()) {
    const row = many || g.title ? el('div', 'qgroup') : qBox;
    if (row !== qBox) {
      const t = el('span', 'qtitle', g.key ? `${g.key}. ${g.title}` : g.title); t.translate = false;
      row.append(t);
      qBox.append(row);
    }
    for (const [oi, o] of g.options.entries()) {
      const b = el('button', `qchip${o.rec ? ' rec' : ''}`, o.label);
      b.type = 'button'; b.translate = false; b.title = o.send;   // 按钮放不下省略了的，悬停看全文；点了发的就是这段全文
      if (many) b.setAttribute('aria-pressed', String(qPicked.picks[gi] === oi));
      b.onclick = () => {
        if (!many) return sendText(g.title ? `${g.title}：${o.send}` : o.send);
        qPicked.picks[gi] = oi;
        qPicked.own[gi] = ''; own.value = '';
        for (const x of row.querySelectorAll('.qchip')) x.setAttribute('aria-pressed', String(x === b));
        syncGo();
      };
      row.append(b);
    }
    const own = el('input', 'qown');
    own.type = 'text'; own.placeholder = window.catboxT ? window.catboxT('其他') : '其他'; own.translate = false; own.value = qPicked.own[gi] || '';
    own.oninput = () => {
      qPicked.own[gi] = own.value;
      if (many && own.value.trim()) { delete qPicked.picks[gi]; for (const x of row.querySelectorAll('.qchip')) x.setAttribute('aria-pressed', 'false'); }
      syncGo();
    };
    // 框包在表单里：回车（手机输入法的「发送」「→」键也算）就是提交；只有一题时框后面跟一个发送键，写了字才出来
    const ownForm = el('form', 'qownf');
    own.enterKeyHint = 'send';
    ownForm.onsubmit = e => {
      e.preventDefault();
      if (!own.value.trim()) return;
      if (!many) return sendText(g.title ? `${g.title}：${own.value.trim()}` : own.value.trim());
      go.click();
    };
    ownForm.append(own);
    if (!many) {
      const ownGo = el('button', 'qownsend'); ownGo.type = 'submit'; ownGo.setAttribute('aria-label', '发送'); ownGo.title = '发送';
      ownGo.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>';
      ownForm.append(ownGo);
      const sync = () => ownForm.classList.toggle('has', !!own.value.trim());
      own.addEventListener('input', sync); sync();
    }
    row.append(ownForm);
  }
  if (many) { syncGo(); qBox.append(go); }
  const stick = nearBottom();
  log.append(qBox);
  if (stick) log.scrollTop = log.scrollHeight;
}
// 只画最近一段：一打开（或重连拿到整份）只画最后 SHOW_FIRST 条，往上滑到顶时从手上的条目里再补 SHOW_MORE 条，
// 手上的都画完了才去平台档案取更早的（loadOlder）。长对话（几百条）不再一次画满，切过来不卡。
// shown = 画出来的第一条在 items 里的序号；log 的子元素按「序号 - shown」对（最上面的 olderBox 跳过）
const SHOW_FIRST = 20, SHOW_MORE = 30;
let shown = 0;
function itemNode(i) {
  const node = view(items[i]);
  if (items[i].k === 'ask' && items[i].id) node.dataset.ask = items[i].id;
  return node;
}
function draw(i) {
  if (i < shown) return;
  const stick = nearBottom();
  const node = itemNode(i);
  qBox.remove(); pendBox.remove();
  log.querySelector(':scope > .welcome')?.remove();
  const old = log.children[i - shown + olderOff()];
  if (old) old.replaceWith(node); else log.append(node);
  if (pendBox.childElementCount) log.append(pendBox);
  syncQuickReplies();
  if (!syncWelcome() && stick) log.scrollTop = log.scrollHeight;
}
// 刚发出去、服务器还没推回来的那几句：先画在最底下（半透明、带个小转圈），推回来那条到了就换掉；网络慢时不会像没发出去
// 不占条目的位置（draw 按序号对 log 的子元素），每次画完挪回最底下
const sameSend = (a, b) => String(a || '').trim() === String(b || '').trim();
function addPending(text, at) {
  const row = el('div', 'row me sending');
  meView(row, { k: 'me', text, at });
  const acts = row.querySelector('.msgacts'); if (acts) acts.prepend(el('span', 'spin')); else row.querySelector('.sent')?.append(el('span', 'spin'));
  const p = { text, at, row, ok: false };
  pends.push(p); pendBox.append(row);
  qBox.remove(); log.querySelector(':scope > .welcome')?.remove();
  log.append(pendBox);
  log.scrollTop = log.scrollHeight;
  return p;
}
function dropPending(p) { const i = pends.indexOf(p); if (i >= 0) pends.splice(i, 1); p.row.remove(); if (!pends.length) pendBox.remove(); }
// 推回来一条「我」：对上的那句收掉
// 外壳问：现在换成新版对话页会不会打断人（草稿存在设备上，重载不丢字）：在打字、有正在发的、在录音或在传附件时先不换
window.catboxCanReload = () => !pends.length && !composing && !(rec && rec.state === 'recording') && !micBtn.dataset.wait && !attached.some(a => !a.file && !(a.bad && !a.src)) && !(document.activeElement === text && document.hasFocus());
function settlePending(it) { const p = pends.find(x => sameSend(x.text, it?.text)); if (p) dropPending(p); }
// 重画：同一段（第一条没变）往上翻开过的接着保留，换了一段就回到只画最后一截
let shownFirst = 0;
function drawAll() {
  const first = firstAt(), tail = Math.max(0, items.length - SHOW_FIRST);
  shown = first && first === shownFirst ? Math.min(shown, tail) : tail;
  shownFirst = first;
  log.replaceChildren(); keepOlder();
  const frag = document.createDocumentFragment();
  for (let i = shown; i < items.length; i++) frag.append(itemNode(i));
  log.append(frag);
  if (pendBox.childElementCount) log.append(pendBox);
  syncQuickReplies();
  log.scrollTop = syncWelcome() ? 0 : log.scrollHeight;
  fillUp();
}
// 内容没变、只是样子要跟着换（技能清单到了）：重画完停在原来看的地方
let slashNames = '';
function drawKeep() {
  const top = log.scrollTop, end = log.scrollHeight - top - log.clientHeight < 40;
  drawAll();
  if (!end) log.scrollTop = top;
}
// 往上补手上还没画的那几条，停在原来看的那一条上
function showMore() {
  if (shown <= 0) return false;
  const from = Math.max(0, shown - SHOW_MORE), frag = document.createDocumentFragment();
  for (let i = from; i < shown; i++) frag.append(itemNode(i));
  const h = log.scrollHeight, top = log.scrollTop;
  shown = from;
  log.insertBefore(frag, log.children[olderOff()] || null);
  keepOlder();
  log.scrollTop = top + (log.scrollHeight - h);
  return true;
}
// 画出来的不够一屏（滑不动就触发不了往上取）：补到能滑为止
function fillUp() { while (shown > 0 && log.scrollHeight <= log.clientHeight + 120) showMore(); }
// —— 往上滑到顶接着取更早的：重开后对话页只带最近一段，再往前的从平台档案（/api/chat/older）一页页取，画在最上面一块里；
// 这一块不占条目的序号（draw 按序号对 log 的子元素，跳过它）。清空过、条目整个换了（第一条不是取的时候那条了）就扔掉 ——
const olderBox = el('div', 'older');
let olderItems = [], olderMore = true, olderBusy = false, olderAnchor = 0;
const olderOff = () => (olderBox.parentNode === log ? 1 : 0);
const firstAt = () => Number(items.find(x => Number(x?.at))?.at) || 0;
function keepOlder() {
  if ((olderItems.length || !olderMore) && firstAt() !== olderAnchor) { olderItems = []; olderMore = true; olderAnchor = 0; olderBox.replaceChildren(); }
  if (shown === 0 && (olderItems.length || olderBusy)) log.prepend(olderBox); else olderBox.remove();
}
async function loadOlder() {
  if (!TALK || olderBusy || !olderMore || shown > 0 || !talked()) return;
  const anchor = firstAt();
  const before = Number(olderItems[0]?.at) || anchor;
  if (!before) return;
  olderBusy = true;
  const spin = el('div', 'olderspin'); spin.append(el('span', 'cb-loading inline'));
  olderBox.prepend(spin); if (!olderOff()) log.prepend(olderBox);
  const j = await fetch(`/api/chat/older?id=${encodeURIComponent(TALK)}&before=${before}&limit=50`).then(r => (r.ok ? r.json() : null)).catch(() => null);
  spin.remove();
  olderBusy = false;
  if (!j || firstAt() !== anchor) { keepOlder(); return; }   // 没连上下回滑到顶再取；取的时候条目整个换了就不要了
  const got = Array.isArray(j.items) ? j.items : [];
  olderMore = !!j.more && got.length > 0;
  olderAnchor = anchor;
  if (!got.length) { keepOlder(); return; }
  olderItems = [...got, ...olderItems];
  const h = log.scrollHeight, top = log.scrollTop;
  const frag = document.createDocumentFragment();
  for (const it of got) frag.append(view(it));
  olderBox.prepend(frag);
  keepOlder();
  log.scrollTop = top + (log.scrollHeight - h);   // 停在原来看的那一条上，不跳
}
log.addEventListener('scroll', () => { if (log.scrollTop < 120 && log.scrollHeight > log.clientHeight && !showMore()) void loadOlder(); }, { passive: true });
// 有公开版的项目在空对话中显示开场内容。
const TALK = params.get('id') || '';
const HOME = TALK === 'catbox';
let welcome = null;
const talked = () => items.some(x => x && x.k !== 'note');
const welcomeJson = url => fetch(url).then(r => r.ok ? r.json() : null).catch(() => null);

async function tryWelcome(action, repo, button, status) {
  const draft = value => fillDraft(window.catboxT(value).replace('{repo}', () => repo));
  if (!Object.hasOwn(action, 'template')) {
    draft(action.prompt || action.label);
    return;
  }
  const { template } = action;
  if (template) {
    button.disabled = true;
    status.replaceChildren(el('span', 'cb-loading inline'));
    const result = await welcomeJson('/api/templates');
    if (!button.isConnected) return;
    status.replaceChildren();
    button.disabled = false;
    if (!Array.isArray(result?.templates)) {
      status.textContent = '没连上，稍后再试';
      return;
    }
    if (!result.templates.some(t => t.id === template)) {
      draft(action.install);
      return;
    }
  }
  window.parent.postMessage({ catbox: 'new-chat', template, ...(action.child ? { child: true } : {}) }, '*');
}

// 图标取不到：换成 spare，再不行就不放，不留一个破图
function welcomeLogo(src, className, spare = '') {
  const image = el('img', className);
  image.alt = '';
  image.onerror = () => { if (spare && image.getAttribute('src') !== spare) image.src = spare; else image.remove(); };
  image.src = src;
  return image;
}

function welcomeRepo(url) {
  const link = el('a', 'welcome-repo', url);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.translate = false;
  return link;
}

function welcomeSection() {
  const section = el('section', 'welcome');
  if (welcome.logo) section.append(welcomeLogo(welcome.logo, 'welcome-logo', welcome.spareLogo));
  section.append(el(welcome.detail ? 'h2' : 'p', 'welcome-intro', welcome.intro));
  if (welcome.detail) section.append(el('p', 'welcome-detail', welcome.detail));
  if (welcome.repo) section.append(welcomeRepo(welcome.repo));

  const actions = el('ul', 'welcome-actions');
  const status = el('p', 'welcome-status');
  status.setAttribute('role', 'status');
  for (const action of welcome.actions) {
    const row = el('li', 'welcome-action');
    if (action.logo) row.append(welcomeLogo(action.logo, 'welcome-action-logo'));
    const content = el('div', 'welcome-action-content');
    const button = el('button', '', action.label);
    button.type = 'button';
    button.onclick = () => void tryWelcome(action, action.repo || welcome.repo, button, status);
    content.append(button);
    if (action.description) content.append(el('p', 'welcome-description', action.description));
    if (action.repo) content.append(welcomeRepo(action.repo));
    row.append(content);
    actions.append(row);
  }
  section.append(el('p', 'welcome-label', '试试这些'), actions, status);
  return section;
}

function syncWelcome() {
  const old = log.querySelector(':scope > .welcome');
  const empty = joined && !talked() && !pends.length, wait = log.querySelector(':scope > .welcome-wait');
  // 欢迎文案还在读：空对话里先转圈
  if (!empty || !welcomeBusy) wait?.remove();
  else if (!wait) log.append(el('div', 'cb-loading welcome-wait'));
  if (!welcome || !empty) { old?.remove(); return false; }
  if (!old) log.append(welcomeSection());
  return true;
}

// 读失败（断线、服务在重启）的，下次连上时再读
var welcomeBusy = false, welcomeFailed = false;
async function loadWelcome() {
  if (welcomeBusy || welcome) return;
  welcomeBusy = true; welcomeFailed = false;
  await null;   // 页面脚本头一遍跑完再画
  syncWelcome();
  try { await readWelcome(); } finally { welcomeBusy = false; syncWelcome(); }
}
async function readWelcome() {
  const [config, tree] = await Promise.all([welcomeJson('/raw/catbox/web/chat-welcome.json'), HOME ? null : welcomeJson('/api/tree')]);
  if (!config?.catbox || (!HOME && !tree?.nodes)) { welcomeFailed = true; return; }
  const node = tree?.nodes?.find(n => n.id === TALK && !n.missing);
  const key = HOME ? 'catbox' : node?.welcomeKey || node?.template;
  if (!key || !Object.hasOwn(config, key)) return;
  const project = config[key];
  welcome = {
    ...project,
    logo: node?.icon || project.logo,
    spareLogo: project.logo || '',
    actions: project.actions.map(action => {
      const recommended = config[action.project];
      return recommended ? { ...action, logo: recommended.logo, repo: recommended.repo } : action;
    }),
  };
}
if (TALK) void loadWelcome();
// 在跑的时候输入框上方一个跳动的小点 + 跑了多久
// 这一轮从什么时候开始跑：以服务那边记的为准（刷新页面、换窗口看都接着数），服务的钟和这边差多少按 now 折算
let runSince = 0, runTick = 0, runBase = 0, stopping = false;
function takeRun(m) {
  if ('runAt' in m) runBase = m.runAt ? Date.now() - Math.max(0, (m.now || Date.now()) - m.runAt) : 0;
  if (runBase) runSince = runBase;
  if ('stopping' in m) stopping = !!m.stopping;
}
const runClock = ms => { const s = Math.floor(ms / 1000); return s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function fgSummary() {
  let start = 0;
  for (let i = items.length - 1; i >= 0; i--) if (items[i]?.k === 'me') { start = i + 1; break; }
  let lastStep = '', total = 0, lastKind = '', hasAi = false;
  for (let i = start; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    lastKind = it.k || lastKind;
    if (it.k === 'tools' && Array.isArray(it.list)) {
      total += Math.max(Number(it.n) || 0, it.list.length);
      const tail = it.list.at(-1);
      if (tail) lastStep = String(tail).replace(/\s+/g, ' ').trim();
    } else if (it.k === 'ai' && String(it.text || '').trim()) hasAi = true;
  }
  if (lastKind === 'tools' && lastStep) {
    const prefix = document.documentElement.lang === 'en' ? `Step ${total} · ` : `第 ${total} 步 · `;
    return { text: total > 1 ? `${prefix}${lastStep}` : lastStep, raw: true };
  }
  if (lastKind === 'ai' && hasAi) return { text: '正在回复', raw: false };
  return { text: '思考中…', raw: false };
}
function syncWorkWhat() {
  const w = $('workwhat');
  if (!w) return;
  const s = fgSummary();
  w.translate = !s.raw;
  w.textContent = !s.raw && window.catboxT ? window.catboxT(s.text) : s.text;
  const bar = $('working');
  if (bar) bar.title = s.text;
}
function openRunDetail(focus = '') {
  const id = params.get('id') || '';
  if (!id) return;
  const u = `/raw/catbox/tabs/dev/waiting.html?id=${encodeURIComponent(id)}${focus !== '' ? `&focus=${encodeURIComponent(String(focus))}` : ''}`;
  openPopupPage(window.catboxT ? window.catboxT('运行详情') : '运行详情', u);
}
{
  const bar = $('working');
  if (bar) {
    bar.onclick = () => openRunDetail('fg');
    bar.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRunDetail('fg'); } };
  }
}
function syncWorking(p) {
  if (p === 'run') {
    if (!runSince) runSince = runBase || Date.now();
    syncWorkWhat();
    const show = () => { $('worktime').textContent = runClock(Date.now() - runSince); };
    show();
    if (!runTick) runTick = setInterval(show, 1000);
  } else if (p !== 'ask') { runSince = 0; runBase = 0; stopping = false; clearInterval(runTick); runTick = 0; }
}
// 后台在等的（正在跑的测试、挂着的后台命令、Monitor、子 Agent、定好的回来时间、跨对话派出去还没回话的）：输入框上面一行写出来。
// 打开时、切回这段对话时、重连时、测试状态变动时和每一轮干完时取一次；还有在等的，隔 10 秒再看一眼，等完了这一行自己收掉。
// 一轮刚干完时后台任务可能还没记上：没看到在等的，过一会儿再看两眼（BG_RETRY）
var bgTimer = 0, bgPhase = null, bgSeq = 0;
// 测试可以先在页面上放 window.CATBOX_BG_RETRY 把间隔调短
var BG_NAME = { wake: '定时回来', relay: '等回话', lock: '等资源' }, BG_RETRY = Array.isArray(window.CATBOX_BG_RETRY) ? window.CATBOX_BG_RETRY : [2000, 6000];
// 在外壳里开一个盖住整个 App 的弹窗装这个页面；单独打开时开新标签
function openPopupPage(title, url) {
  if (window.parent && window.parent !== window) window.parent.postMessage({ catbox: 'popup', title, url }, '*');
  else window.open(url, '_blank', 'noopener');
}
async function loadWaiting(retry = []) {
  clearTimeout(bgTimer); bgTimer = 0;
  const box = $('bgwait'), id = params.get('id') || '';
  if (!box || !id) return;
  // 页面藏着不取，看得见了再取
  if (document.hidden || hidden()) return;
  const seq = ++bgSeq;
  const j = await fetch(`/api/chat/waiting?id=${encodeURIComponent(id)}`).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (seq !== bgSeq) return;
  // 没读到（服务正在重启、断了一下）：留着原样，过一会儿再读，不当成后台没活
  if (!j) { bgTimer = setTimeout(loadWaiting, 10000); return; }
  const list = Array.isArray(j?.items) ? j.items : [];
  box.replaceChildren();
  if (list.length) {
    const hasTest = list.some(it => it.kind === 'test');
    box.classList.toggle('testing', hasTest);
    box.classList.add('clickable');
    box.onclick = () => openRunDetail();
    box.append(el('i', 'ring'), el('span', 'bglabel', hasTest ? '后台 · 测试中' : '后台'));
    const agents = list.map((it, idx) => ({ it, idx })).filter(x => x.it.kind === 'agent');
    let agentShown = false;
    list.forEach((it, idx) => {
      if (it.kind === 'agent') {
        if (agentShown) return;
        agentShown = true;
        const one = el('button', 'bgitem link');
        one.type = 'button';
        one.onclick = e => { e.stopPropagation(); openRunDetail(idx); };
        const countLabel = `${agents.length} 个子 Agent`;
        one.append(el('b', '', countLabel));
        const names = agents.map(a => {
          const n = String(a.it.name || '').trim(), tk = String(a.it.task || '').trim();
          return n && tk && n !== tk ? `${n} · ${tk}` : (n || tk);
        }).filter(Boolean);
        const brief = names[0] ? `${names[0]}${agents.length > 1 ? ' …' : ''}` : '';
        if (brief) { const w = el('span', '', brief); w.translate = false; one.append(w); }
        one.title = [countLabel, ...names].join(' · ');
        box.append(one);
        return;
      }
      // 能点开的：等回话的、等资源的直接跳到那段对话（等资源的跳到占着它的那段），其余打开运行详情弹窗并定位到这一项
      const go = (it.kind === 'relay' || it.kind === 'lock') && it.chat
        ? e => { e.stopPropagation(); window.parent?.postMessage({ catbox: 'go', id: it.chat }, '*'); }
        : e => { e.stopPropagation(); openRunDetail(idx); };
      const one = el('button', 'bgitem link');
      one.type = 'button';
      one.onclick = go;
      // 平台自己的说法（后台命令、定时回来、提交档……）跟着界面语言换；任务内容、对话名照原样
      const kind = BG_NAME[it.kind] || it.name || '';
      if (kind) {
        const tag = el('b', '', kind);
        one.append(tag);
      }
      const rawWhat = it.kind === 'relay' ? it.name : it.kind === 'lock' ? [it.name, it.task].filter(Boolean).join(' · ') : it.task;
      const what = it.kind === 'test' && rawWhat && window.catboxT
        ? rawWhat.split('、').map(s => window.catboxT(s)).join(document.documentElement.lang === 'en' ? ', ' : '、')
        : rawWhat;
      if (what && what !== kind) { const w = el('span', '', what); w.translate = false; one.append(w); }
      one.title = [kind, what && what !== kind ? what : ''].filter(Boolean).join(' · ');
      box.append(one);
    });
    box.append(el('span', 'bgmore', '›'));
    bgTimer = setTimeout(loadWaiting, 10000);
  } else {
    box.classList.remove('testing', 'clickable');
    box.onclick = null;
    if (retry.length) bgTimer = setTimeout(() => loadWaiting(retry.slice(1)), retry[0]);
  }
  box.hidden = !list.length;
  hasBgWaiting = list.length > 0;
  syncStuckBar();
}
// 切换模型 / Agent 提示条：处于等待本轮/后台任务结束，或正在切换底层进程时显示
var serverSwitching = null, localSwitching = null;
function showSwitching(sw = serverSwitching || localSwitching) {
  const box = $('switching');
  if (!box) return;
  box.replaceChildren();
  if (!sw) { box.hidden = true; return; }
  const isNow = sw.state === 'switching';
  box.append(el('i', 'ring'), el('span', 'barlabel', isNow ? '切换中' : '等待切换'));
  const what = el('span', 'barwhat');
  const prefix = isNow ? (sw.label ? '正在切换到' : '正在切换模型…') : (sw.reason === 'bg' ? '后台任务结束后换成' : '本轮结束后换成');
  what.append(el('span', '', prefix));
  if (sw.label) { const lbl = el('span', '', sw.label); lbl.translate = false; what.append(document.createTextNode(' '), lbl); }
  box.append(what);
  box.hidden = false;
}
let hiddenSince = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenSince = Date.now(); return; }
  if (!hidden() && bgPhase !== 'gone') void loadWaiting();
  // 手机切后台/锁屏回来，WebView 的 EventSource TCP 可能已半死不活、漏掉别端新消息：静默重连一次拉全量比对（无变化不闪烁）
  if (!hidden() && !offline && joined > 0 && !joining && hiddenSince > 0) {
    hiddenSince = 0;
    void join({ quiet: true });
  }
});
if ('BroadcastChannel' in window) {
  const waitBus = new BroadcastChannel('catbox-events');
  waitBus.onmessage = e => { if (e.data?.topic === 'tests' && !document.hidden && !hidden()) void loadWaiting(); };
}
function setPhase(p, { checkWaiting = false } = {}) {
  // 头一回拿到状态、重连拿到整份、或者一轮干完了：看看后台还在等什么（含正在跑的测试）
  const ended = bgPhase === 'run' || bgPhase === 'ask';
  if (p !== 'gone' && (checkWaiting || (p !== 'run' && p !== 'ask' && (bgPhase === null || ended)))) {
    void loadWaiting(ended && p !== 'run' && p !== 'ask' ? BG_RETRY : []);
  }
  bgPhase = p;
  syncWorking(p);
  // 在跑的小标签占一行，出现/消失时对话框高度变了，原来在最底下就继续贴底
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  phase = p;
  document.documentElement.dataset.phase = p;
  if (stick) log.scrollTop = log.scrollHeight;
  // 在录音或在转文字时按钮一律是发送（点了停录、等字出来一起发），不是停下
  const mb = $('mic'), voice = !!(mb?.dataset.rec || mb?.dataset.wait);
  let pend = false;
  try { pend = sendAfterRec && !!mb?.dataset.wait; } catch { /* 页面刚开头，录音那段还没跑到 */ }
  const stop = (p === 'run' || p === 'ask') && !text.value.trim() && !attached.length && !skillPick && !voice;
  go.classList.toggle('stop', stop);
  go.classList.toggle('stopping', stop && stopping);
  go.classList.toggle('pending', pend);
  go.setAttribute('aria-label', stop ? '停' : '发送');
  syncQuickReplies();
}

// —— 接上对话：没有就开一个；断了过一会儿重新接。藏在后台的框（data-off）断开推送，免得几个框把浏览器的 6 条同源连接占满 ——
const hidden = () => { try { return !!window.frameElement?.hasAttribute('data-off'); } catch { return false; } };
const cover = $('cover'), coverText = cover.querySelector('p'), coverBtn = cover.querySelector('button');
let veilTimer = 0, loadingVeil = false;
function clearVeil() { clearTimeout(veilTimer); veilTimer = 0; }
// 等着的时候（打开、恢复、加载记录、重连）只转圈不写字：veil(WAIT)；出了事要用户点的才写字带按钮
const WAIT = Symbol('wait');
function veil(t, button, act) { clearVeil(); loadingVeil = false; const wait = t === WAIT; coverText.textContent = wait ? '' : t; cover.hidden = false; cover.classList.toggle('wait', wait); coverBtn.hidden = !button; coverBtn.textContent = button || ''; coverBtn.onclick = act || null; }
function veilSoon(ms = 300) { clearVeil(); veilTimer = setTimeout(() => { veilTimer = 0; veil(WAIT); }, ms); }
let stream = null, joined = 0, retryTimer = 0, joinSeq = 0, joining = false;
function disconnect() {
  joinSeq++; joining = false;
  clearVeil();
  clearTimeout(retryTimer); retryTimer = 0;
  if (stream) { stream.close(); stream = null; }
}
const scheduleJoin = (ms, extra = {}) => { clearTimeout(retryTimer); retryTimer = setTimeout(() => { retryTimer = 0; if (!hidden()) void join(extra); }, ms); };
async function join(extra = {}) {
  disconnect();
  if (hidden()) return;
  const seq = joinSeq;
  joining = true;
  // 延迟 300ms 再盖遮罩：命中内存或本地缓存时秒开不闪烁
  // 已经画着存在这台设备上的记录：不盖遮罩，连上了原地换成最新的（离线时一直显示存着的）
  if (!extra.quiet && !items.length) veilSoon(300);
  let r;
  try { r = await post('api/open', { page: 'chat', bg: true, ...extra }); } catch { if (seq === joinSeq) { joining = false; if (!hidden()) scheduleJoin(2000, extra); } return; }
  if (seq !== joinSeq || hidden()) { if (seq === joinSeq) joining = false; return; }
  if (r.status === 409) {
    const j = await r.json().catch(() => ({}));
    if (seq !== joinSeq || hidden()) { if (seq === joinSeq) joining = false; return; }
    joining = false;
    if (j.term) return location.replace(`term${location.search}`);
    return j.busy ? veil('这段对话正在 Claude 应用里', '接过来', () => join({ take: true })) : veil('', '');
  }
  // 清单里没有这段（别处归档了、旧书签）：说一声，不每两秒重开一次、一直显示「正在打开」
  if (r.status === 404 || r.status === 400) { joining = false; return veil('这段对话已经不在了', '再试一次', () => join()); }
  // 起不来：区分对话服务重启导致的瞬时 502/503（自动重连）与 Agent 真实启动失败（停下等用户点重试）；
  // 已经展示着本地缓存的聊天记录时，瞬时 502/503 不盖整屏「对话服务重连中…」遮罩，静默重试
  if (r.status === 502) {
    const j = await r.json().catch(() => ({}));
    if (seq !== joinSeq || hidden()) { if (seq === joinSeq) joining = false; return; }
    joining = false;
    if (j.proxy || !j.error) { if (!items.length) veil(WAIT); scheduleJoin(1500, extra); return; }
    return veil(j.error, '重新打开', () => join());
  }
  if (r.status === 503) {
    const j = await r.json().catch(() => ({}));
    if (seq !== joinSeq || hidden()) { if (seq === joinSeq) joining = false; return; }
    joining = false;
    if (j.stuck) return veil('没能打开', '再试一次', () => join({ retry: true }));
    if (!items.length) veil(WAIT);
    scheduleJoin(1500, extra);
    return;
  }
  if (!r.ok) { joining = false; scheduleJoin(2000, extra); return; }
  joining = false;
  const es = new EventSource(`api/agent/stream${q}`);
  stream = es;
  es.onmessage = e => {
    if (seq !== joinSeq) return;
    const m = JSON.parse(e.data);
    if (m.op === 'reset') {
      clearVeil();
      const same = (extra.quiet || joined > 0) && JSON.stringify(m.items) === JSON.stringify(items);
      items = m.items;
      // 重连拿到整份：服务器确认过的都在里面了；没确认的，最近几条里有同样的话也算到了
      for (const p of [...pends]) if (p.ok || items.slice(-20).some(x => x?.k === 'me' && sameSend(x.text, p.text))) dropPending(p);
      if (!same) drawAll();
      keepItems();
      takeRun(m); setPhase(m.phase, { checkWaiting: true }); showStuck(!!m.stuck);
      serverSwitching = m.switching || null;
      if (serverSwitching) localSwitching = null;
      showSwitching();
      // 首次加载旧会话且尚无本地缓存时，才提示「正在加载记录」；有缓存或新对话立刻展示
      if (m.warming && !m.items.length && m.hasResume) { veil(WAIT); loadingVeil = true; }
      else cover.hidden = true;
      joined++;
      if (welcomeFailed) void loadWelcome();
      syncWelcome();
    }
    else if (m.op === 'warm') { if (!m.warming) { clearVeil(); cover.hidden = true; } }
    else if (m.op === 'stuck') showStuck(m.stuck);
    else if (m.op === 'stopping') { stopping = !!m.stopping; setPhase(phase); }
    else if (m.op === 'switching') { serverSwitching = m.switching || null; localSwitching = null; showSwitching(); }
    else if (m.op === 'put') {
      const fresh = items[m.i] === undefined;
      if (fresh && m.item?.k === 'me') settlePending(m.item);
      items[m.i] = m.item; draw(m.i); keepItems();
      if (phase === 'run') syncWorkWhat();
      // 「正在加载记录」只在一条都没有时盖着：Agent 还在起、记录先来了（被打断的提示、你说的话）就揭开，不等它起完
      if (loadingVeil && !cover.hidden) cover.hidden = true;
      // 这一段换了模型强度（可能是在别的窗口换的）：让剪辑页重新取现在用的
      if (fresh && m.item?.k === 'note' && /^换成 /.test(m.item.text || '')) window.parent.postMessage({ catbox: 'want-tune' }, '*');
    }
    // 没了：我们关的（换 Agent、换模型强度）立刻静默重连不弹遮罩；Agent 自己退出的停下来，点了再开（不然一直重开）
    else if (m.op === 'phase') { takeRun(m); setPhase(m.phase); if (m.phase === 'gone') { showStuck(false); es.close(); if (stream === es) stream = null; if (m.closed) scheduleJoin(120, { quiet: true }); else veil(m.error || 'Agent 退出了', '重新打开', () => join()); } }
  };
  es.onerror = () => {
    if (seq !== joinSeq) return;
    es.close();
    if (stream === es) stream = null;
    if (!hidden()) {
      if (phase === 'run' || phase === 'ask') veilSoon(600);
      scheduleJoin(1500, { quiet: joined > 0 });
    }
  };
}
// 手机上切过来时外壳在做 200ms 的切栏动画，跟它同一条主线程：先露出画好的，动画走完再接推送（整份记录到了再比、再画）
let wakeTimer = 0;
function syncActive() {
  clearTimeout(wakeTimer); wakeTimer = 0;
  if (hidden()) disconnect();
  else if (!stream && !joining && !retryTimer) {
    if (phone && joined > 0) wakeTimer = setTimeout(() => { wakeTimer = 0; if (!hidden() && !stream && !joining && !retryTimer) void join({ quiet: true }); }, 260);
    else void join({ quiet: joined > 0 });
  }
  else void loadWaiting();
}
try { if (window.frameElement) new MutationObserver(syncActive).observe(window.frameElement, { attributes: true, attributeFilter: ['data-off'] }); } catch { /* 跨域时靠外壳发消息 */ }
window.addEventListener('pagehide', disconnect);
// 离线：每段对话最近的记录在这台设备上存一份（最多 12 段、每段最近 80 条）；再打开先画存着的，连上电脑换成最新的，连不上就一直显示存着的
const KEPT = 'catbox-items', KEPT_CHATS = 12, KEPT_ITEMS = 80, keptKey = `${KEPT}:${params.get('id') ?? ''}`;
let keptTimer = 0;
// 往这台设备存东西：存满了先腾掉最旧的别段离线记录再存，不让离线记录挤得草稿、设置都存不进去
function store(key, value) {
  for (;;) {
    try { localStorage.setItem(key, value); return true; } catch {
      let order = []; try { order = JSON.parse(localStorage.getItem(KEPT) || '[]'); } catch { /* 坏了当没有 */ }
      const all = Object.keys(localStorage).filter(k => k.startsWith(`${KEPT}:`));
      const old = [...order, ...all].find(k => k !== key && localStorage.getItem(k) != null);
      if (!old) return false;
      localStorage.removeItem(old);
      try { localStorage.setItem(KEPT, JSON.stringify(order.filter(k => k !== old))); } catch { /* 下次再记 */ }
    }
  }
}
function keepItems() {
  clearTimeout(keptTimer);
  keptTimer = setTimeout(() => {
    try {
      if (!store(keptKey, JSON.stringify(items.filter(Boolean).slice(-KEPT_ITEMS)))) return;
      const order = JSON.parse(localStorage.getItem(KEPT) || '[]').filter(k => k !== keptKey).concat(keptKey);
      for (const old of order.splice(0, Math.max(0, order.length - KEPT_CHATS))) localStorage.removeItem(old);
      localStorage.setItem(KEPT, JSON.stringify(order));
    } catch { /* 存不下就算了 */ }
  }, 800);
}
try { const kept = JSON.parse(localStorage.getItem(keptKey) || 'null'); if (Array.isArray(kept) && kept.length) { items = kept; drawAll(); } } catch { /* 没存过 */ }
if (!hidden()) void join();

// —— 在干活却好几分钟没动静：停下（等它应答，等不到服务会收掉），或者直接重开；两样都接着原来那段 ——
// 只要检测到这个对话还有后台命令/子 Agent/测试等后台任务在跑，就不误弹「好几分钟没动静了」
const stuckBar = $('stuck');
let serverStuck = false, hasBgWaiting = false;
function syncStuckBar() {
  const show = serverStuck && !hasBgWaiting;
  stuckBar.hidden = !show;
  for (const b of stuckBar.querySelectorAll('button')) b.disabled = false;
}
function showStuck(on) {
  serverStuck = !!on;
  if (!serverStuck) { syncStuckBar(); return; }
  if (hasBgWaiting) { syncStuckBar(); return; }
  // 先立刻复查一次后台有没有正在跑的命令/子 Agent，确认真没后台任务再显示提示条（避免误报或闪烁）
  void loadWaiting().then(() => syncStuckBar(), () => syncStuckBar());
}
$('halt').onclick = async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  await askStop();
  if (!stuckBar.hidden) btn.disabled = false;
};
// 停下：按钮当场变成「在停」；再按一次（隔一会儿）服务那边直接收掉。服务说其实没在跑、或者这一段已经没了，就照它的改过来、重新接上
async function askStop() {
  stopping = true; setPhase(phase);
  const r = await post('api/agent/stop').catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  if (j?.phase === 'run' || j?.phase === 'ask') return;
  stopping = false;
  if (j?.phase && j.phase !== 'gone') setPhase(j.phase);
  else { setPhase('idle'); scheduleJoin(120, { quiet: true }); }
}
$('again').onclick = async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  const r = await post('api/agent/stop', { hard: true }).catch(() => null);
  if (!r?.ok) { btn.disabled = false; alert('没能重开，请再试一次'); }
};

// —— 说话 ——
const form = $('say'), text = $('text'), go = $('go'), sayDrag = $('saydrag');
// 往上翻离底部超过一屏时，输入框上方浮一个「到底部」的圆钮，点了马上回到最新
const toBottom = $('tobottom');
function syncToBottom() {
  const far = log.scrollHeight - log.scrollTop - log.clientHeight > log.clientHeight;
  if (far) toBottom.style.bottom = `${form.offsetHeight + 12}px`;
  toBottom.hidden = !far;
}
log.addEventListener('scroll', syncToBottom, { passive: true });
toBottom.onclick = () => { log.scrollTop = log.scrollHeight; syncToBottom(); };
new MutationObserver(() => requestAnimationFrame(syncToBottom)).observe(log, { childList: true, subtree: true });
let sayH = 0;
try { sayH = Math.max(0, Number(localStorage.getItem('catbox.sayH')) || 0); } catch { /* 存不了就算了 */ }
const sayBounds = () => ({ min: 44, max: Math.max(200, Math.round(innerHeight * 0.65)) });
const grow = () => {
  if (!phone && sayH > 0) {
    const { min, max } = sayBounds();
    form.classList.add('custom');
    text.style.height = `${Math.max(min, Math.min(max, sayH))}px`;
  } else {
    form.classList.remove('custom');
    text.style.height = 'auto';
    text.style.height = `${Math.min(text.scrollHeight, 200)}px`;
  }
  setPhase(phase);
};
text.addEventListener('input', grow);
// 输入框上边线拖着改高度，记住；双击恢复自动撑开
if (sayDrag) {
  sayDrag.addEventListener('pointerdown', e => {
    if (phone) return;
    e.preventDefault();
    sayDrag.setPointerCapture(e.pointerId);
    form.classList.add('resizing'); document.body.classList.add('resizing');
    const y0 = e.clientY, h0 = text.getBoundingClientRect().height;
    const move = ev => {
      const { min, max } = sayBounds();
      sayH = Math.max(min, Math.min(max, Math.round(h0 + (y0 - ev.clientY))));
      grow();
    };
    const up = () => {
      sayDrag.removeEventListener('pointermove', move);
      form.classList.remove('resizing'); document.body.classList.remove('resizing');
      try { if (sayH > 0) localStorage.setItem('catbox.sayH', String(sayH)); } catch { /* 存不了就算了 */ }
    };
    sayDrag.addEventListener('pointermove', move);
    sayDrag.addEventListener('pointerup', up, { once: true });
    sayDrag.addEventListener('pointercancel', up, { once: true });
  });
  sayDrag.addEventListener('dblclick', () => {
    sayH = 0;
    try { localStorage.removeItem('catbox.sayH'); } catch { /* 存不了就算了 */ }
    grow();
  });
}
window.addEventListener('resize', () => { if (!phone && sayH > 0) grow(); });
window.addEventListener('storage', e => { if (e.key === 'catbox.sayH') { sayH = Math.max(0, Number(e.newValue) || 0); grow(); } });
if (!phone && sayH > 0) grow();
// 没发出去的话存在这台设备上（localStorage）：页面重新载入、App 关了再开、网络不好发了没回音，都放回输入框。
// 送出时先留着（sent：送出的时间），服务器确认收到才删；重新载入后对话里已经有这句了（送出之后的「我」说的）就不再放回
const draftKey = `catbox-draft:${params.get('id') ?? ''}`;
// 草稿除了字，还带着传好没发的附件和选了的技能：页面换新版、被收掉再开都放回来
const readDraft = () => { try { const j = JSON.parse(localStorage.getItem(draftKey) || 'null'); return j && typeof j.text === 'string' && (j.text || j.files?.length || j.skill) ? j : null; } catch { return null; } };
let draftOn = false;   // 放回来之前不存，免得空的先盖掉
const draftMore = () => { if (!draftOn) return {}; const files = attached.filter(a => a.file).map(a => ({ file: a.file, kind: a.kind, name: a.name })); const sk = ring && ring.list[ring.at]?.text === text.value && ring.list[ring.at]?.skill === skillPick ? ring.list.at(-1).skill : skillPick; return { ...(files.length ? { files } : {}), ...(sk ? { skill: sk } : {}) }; };
const saveDraft = d => { try { const v = { text: '', at: Date.now(), ...d, ...draftMore() }; if (v.text || v.files || v.skill) store(draftKey, JSON.stringify(v)); else localStorage.removeItem(draftKey); } catch { /* 存不了就算了 */ } };
const syncDraft = () => { if (!draftOn) return; const d = readDraft() || { text: '', at: Date.now() }; delete d.files; delete d.skill; saveDraft(d); };
{ const d = readDraft(); if (d?.text && !text.value) { text.value = d.text; grow(); } }
// 字没变（载入时也会来一次 input）：别冲掉「送出过」那个记号
// 翻着发过的话时，存的还是没发的那句（页面重开放回的是它）
let ring = null;
text.addEventListener('input', () => { const mine = flipping() ? ring.list.at(-1).text : text.value; if ((readDraft()?.text || '') !== mine) saveDraft(mine ? { text: mine, at: Date.now() } : null); });
// 对话里出现了送出去的那句或附件：草稿删掉，输入框里还是那句/那批附件的也一并清掉（两台设备的钟差一点也认）
function sawSent(it) {
  let d; try { d = readDraft(); } catch { return; }   // 页面开头先画历史时草稿这一段还没跑到
  if (!d) return;
  const body = String(it.text || '');
  const draftFiles = Array.isArray(d.files) ? d.files.map(f => f?.file).filter(Boolean) : [];
  const hasFiles = draftFiles.length > 0 && draftFiles.every(f => body.includes(f));
  const hasText = !!(d.sent && d.text.trim() && Number(it.at) >= d.sent - 60e3 && body.includes(d.text.trim()));
  if (!hasText && !hasFiles) return;
  // 先清掉已发出的附件、技能和文字，再清 localStorage，避免 saveDraft(null) 里的 draftMore() 把旧附件又写回去
  let picsChanged = false;
  if (draftFiles.length && attached.length) {
    const sentSet = new Set(draftFiles);
    const next = attached.filter(a => !a.file || !sentSet.has(a.file));
    if (next.length !== attached.length) { attached = next; picsChanged = true; }
  }
  if (d.skill && skillPick === d.skill) { skillPick = ''; drawChip(); }
  if (text.value === d.text) { text.value = ''; grow(); }
  if (picsChanged) drawPics();
  saveDraft(null);
}
// —— 打「/」：列内置命令和这个项目里能用的技能；选了技能在框上面变成一枚标签，送出时排在话前面；/clear 这段归档、重新开一段 ——
const BUILTIN = [{ name: 'clear', description: '清空对话，重新开一段', builtin: true, alias: ['new', 'reset'] }];
let slashSel = 0, slashList = [], slashEditing = false;
const slashMenu = el('div', 'slashmenu'); slashMenu.setAttribute('role', 'listbox'); slashMenu.hidden = true;
const chip = el('div', 'skillchip'); chip.hidden = true;
text.before(chip);
text.parentElement.append(slashMenu);
// 技能怎么点名：Codex 用 $名字，其余用 /名字
const skillLead = () => (tune?.agent === 'codex' ? '$' : '/');
function skillTag(name, onRemove) {
  const tag = el('span', 'skilltag');
  const label = el('span', '', name);
  label.translate = false;
  tag.append(el('i', '', '/'), label);
  if (onRemove) { const x = el('button', 'x'); x.type = 'button'; x.setAttribute('aria-label', '去掉技能'); x.onclick = onRemove; tag.append(x); }
  return tag;
}
function drawChip() {
  chip.replaceChildren();
  chip.hidden = !skillPick;
  if (skillPick) chip.append(skillTag(skillPick, () => { skillPick = ''; drawChip(); text.focus(); }));
  setPhase(phase);
  syncDraft();
}
const slashQuery = () => { const m = /^\/([^\s/]*)$/.exec(text.value); return m ? m[1].toLowerCase() : null; };
function slashMatches(qs) {
  const score = x => {
    const n = x.name.toLowerCase(), al = x.alias || [];
    if (!qs) return x.builtin ? 0 : x.own ? 1 : 2;
    if (n === qs || al.includes(qs)) return 0;
    if (n.startsWith(qs) || al.some(a => a.startsWith(qs))) return 1;
    if (n.includes(qs)) return 2;
    return String(x.description || '').toLowerCase().includes(qs) ? 3 : -1;
  };
  return [...BUILTIN, ...slashSkills].map(x => [score(x), x]).filter(([v]) => v >= 0).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
}
function drawSlash() {
  const qs = slashQuery();
  slashList = qs == null ? [] : slashMatches(qs);
  slashMenu.hidden = !slashList.length;
  if (slashMenu.hidden) return;
  slashSel = Math.max(0, Math.min(slashSel, slashList.length - 1));
  slashMenu.replaceChildren(...slashList.map((x, i) => {
    const b = el('button', 'sitem'); b.type = 'button'; b.setAttribute('role', 'option'); b.setAttribute('aria-selected', String(i === slashSel));
    const n = el('b', '', `/${x.name}`); n.translate = false;
    const d = el('span', '', x.description || ''); if (!x.builtin) d.translate = false;
    b.append(n, d);
    b.onpointerdown = e => e.preventDefault();
    b.onclick = () => void pickSlash(x);
    return b;
  }));
  slashMenu.children[slashSel]?.scrollIntoView({ block: 'nearest' });
}
const hideSlash = () => { slashMenu.hidden = true; slashSel = 0; slashEditing = false; };
async function pickSlash(x) {
  if (!x) return;
  hideSlash();
  text.value = '';
  text.dispatchEvent(new Event('input'));
  if (x.builtin) {
    if ((phase === 'run' || phase === 'ask') && !(await ask('清空对话？', '正在干的会停下，这一段归档，重新开一段空白的。', '清空'))) return;
    skillPick = ''; drawChip();
    window.parent.postMessage({ catbox: 'clear' }, '*');
    return;
  }
  skillPick = x.name; drawChip(); text.focus();
}
text.addEventListener('input', () => { slashSel = 0; slashEditing = slashQuery() !== null; drawSlash(); });
text.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== text) hideSlash(); }, 120));
text.addEventListener('keydown', e => {
  if (slashEditing && !(composing || e.isComposing || e.keyCode === 229)) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); e.stopPropagation(); hideSlash(); return; }
    if (!slashMenu.hidden) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); slashSel = (slashSel + (e.key === 'ArrowDown' ? 1 : -1) + slashList.length) % slashList.length; drawSlash(); return; }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') { e.preventDefault(); e.stopImmediatePropagation(); void pickSlash(slashList[slashSel]); return; }
    }
  }
  if (e.key === 'Backspace' && skillPick && text.selectionStart === 0 && text.selectionEnd === 0) { e.preventDefault(); skillPick = ''; drawChip(); }
});
// 连不上电脑（外壳看心跳判定后告诉的）：输入框写「离线中，连上后再发」，点发送不发、字留在框里（草稿也存着），连上了照常发
let offline = false;
function setChatOffline(on) {
  if (offline === !!on) return;
  offline = !!on;
  text.placeholder = offline ? '离线中，连上后再发' : '';
  document.documentElement.toggleAttribute('data-offline', offline);
  if (!offline && heldVoice) retryVoice();
  if (!offline) void retryBad();
  if (!offline && !hidden() && joined > 0 && !joining) void join({ quiet: true });
}
// 本机不启外壳离线心跳或短时瞬断未触发 offline=true 时，浏览器网络恢复也自动补传待传语音与附件并静默拉最新记录
window.addEventListener('online', () => {
  if (!offline && heldVoice) retryVoice();
  if (!offline) void retryBad();
  if (!offline && !hidden() && joined > 0 && !joining) void join({ quiet: true });
});
async function submit({ allowStop = false } = {}) {
  if (offline) { text.focus(); return; }
  // 还在录音或在转文字：先停下、等字出来，再连同输入框里的一起发出去
  if ((rec && rec.state === 'recording') || micBtn.dataset.wait) { sendAfterRec = true; if (rec && rec.state === 'recording') stopRec(); else setPhase(phase); return; }
  // 框里攒了一大段（几次粘贴加起来）：发不过去（服务器一条最多 1 MB），转成文字文件附上再发
  if (new Blob([text.value]).size > LONG_TEXT) { const t = text.value; text.value = ''; grow(); await upload([textFile(t)]); return submit({ allowStop }); }
  const said = text.value.trim(), held = attached.filter(a => a.file), skill = skillPick;
  if (attached.some(a => !a.file && !a.bad)) return;
  if (attached.some(a => a.bad && !a.src)) { alert('有附件没传上去，先把它拿掉再发'); return; }
  if (attached.some(a => a.bad)) { void retryBad(); return; }
  if (!said && !held.length && !skill) { if (allowStop && (phase === 'run' || phase === 'ask')) void askStop(); return; }
  // 选了技能：/名字（Codex 是 $名字）排在话前面
  const lead = [skill ? `${skillLead()}${skill}` : '', said].filter(Boolean).join(' ');
  // 贴的图、PDF、文件跟在话后面写路径：哪家 Agent 都能自己去读（命令行本身收不了图的也一样）
  const full = [lead, ...held.map(a => `（贴了${a.kind === 'image' ? '一张图' : a.kind === 'pdf' ? '一个 PDF' : '一个文件'}：${a.file}）`)].filter(Boolean).join('\n');
  const kept = attached;
  const sentFiles = held.map(a => ({ file: a.file, kind: a.kind, name: a.name }));
  const sent = Date.now();
  keepSaid(lead); ring = null;
  text.value = ''; attached = []; drawPics(); skillPick = ''; drawChip(); hideSlash();
  saveDraft(said || sentFiles.length ? { text: said, ...(sentFiles.length ? { files: sentFiles } : {}), at: sent, sent } : null);
  pinUntil = Date.now() + 2500;
  const pend = addPending(full, sent);
  const r = await post('api/agent/send', { text: full }).catch(() => null);
  // 服务器收下了：去掉转圈，等推回来那条换掉；没收下：这一条撤掉，话放回输入框
  if (r?.ok) { pend.ok = true; pend.row.classList.remove('sending'); pend.row.querySelector('.spin')?.remove(); }
  else { dropPending(pend); syncWelcome(); }
  if (r?.ok) { pinUntil = Date.now() + 2500; log.scrollTop = log.scrollHeight; if (readDraft()?.sent === sent) saveDraft(null); }
  if (!r?.ok) {
    if (said) text.value = text.value.trim() ? `${said}\n${text.value}` : said;
    if (kept.length) attached = [...kept, ...attached];
    drawPics();
    if (!skillPick && skill) skillPick = skill;
    drawChip();
    saveDraft(text.value.trim() ? { text: text.value, at: Date.now(), sent } : null);
    // 电脑回了话说不行的，说出原因；没连上的（没回应）照旧只把话放回来
    if (r) { const j = await r.json().catch(() => null); alert(j?.error || '没能发出去，请再试一次'); }
  }   // 没回音不等于没送到：留着记号，对话里真出现了这句再清
}
form.onsubmit = e => { e.preventDefault(); submit({ allowStop: true }); };
// 手机上点发送：按下那一刻别让输入框失焦。失焦会先收键盘、整页跟着跳，手指抬起时已经不在按钮上，这一下就落空了，得点好几次
go.addEventListener('pointerdown', e => { if (document.activeElement === text) e.preventDefault(); });
// 回车送出，Shift+回车换行。输入法拼字时的回车是选字：以 compositionstart/end 为准（Mac 应用里有的输入法不拼字时回车也报 229）
let composing = false, composedAt = 0, lastKey = { at: 0 };
text.addEventListener('compositionstart', () => { composing = true; });
text.addEventListener('compositionend', () => { composing = false; composedAt = Date.now(); });
// 拼字中途失焦或切走项目时，Chromium 有时不补发 compositionend：主动清掉，免得回车一直发不出去
text.addEventListener('blur', () => { composing = false; });
document.addEventListener('visibilitychange', () => { if (document.hidden) composing = false; });
const picking = e => composing || e.isComposing || Date.now() - composedAt < 60;
text.addEventListener('keydown', e => {
  if (composing && !e.isComposing && e.keyCode !== 229) composing = false;
  lastKey = { key: e.key, shift: e.shiftKey, at: Date.now() };
  if (e.key === 'Enter' && !e.shiftKey && !phone && !picking(e)) { e.preventDefault(); submit(); }
});
// ↑↓ 翻发过的话：↑ 往前、↓ 往回，到头接着转；没发的那句也在圈里。框里有好几行时箭头先照常挪光标，挪不动了（最上一行按 ↑、最下一行按 ↓）才翻。
// 发过的 = 这段对话里「我」说的，加上这台设备记着的（清空对话后还翻得到）；平台代发的（执行待办、报错、跨对话、换模型接着做）不算：
// 条目带 by: 'platform'（server.mjs 的 term）；从 Agent 自己的记录恢复出来的没有这个标记，按开头认
const saidKey = `catbox-said:${params.get('id') ?? ''}`, SAID_ONE = 4000, SAID_ALL = 60000;
const readSaid = () => { try { const a = JSON.parse(localStorage.getItem(saidKey) || '[]'); return (Array.isArray(a) ? a : []).map(x => (typeof x === 'string' ? { text: x, at: 0 } : x)).filter(x => typeof x?.text === 'string'); } catch { return []; } };
// 只记最近的，太长的不记；存不下就算了，不去挤别段对话的离线记录
const keepSaid = s => {
  if (!s || s.length > SAID_ONE) return;
  const list = [...readSaid().filter(x => x.text !== s), { text: s, at: Date.now() }].slice(-50);
  while (list.length > 1 && list.reduce((n, x) => n + x.text.length, 0) > SAID_ALL) list.shift();
  try { localStorage.setItem(saidKey, JSON.stringify(list)); } catch { /* 存不了就算了 */ }
};
const BY_PLATFORM = /^(?:【(?:执行待办|待议讨论|跨对话消息|推送远端|平台)|⚠️|（「[^」]+」那段对话打不开|对话服务已经按你刚才的命令重启好了|CatBox 刚才重启了|额度应该恢复了，接着|试一下额度恢复了没有|已换成 .+接着刚才没做完的事|.+额度用完了，换成 .+接着做|接着做。$|这是从上一个 Agent 交接过来的对话|这段对话中间交给别的 Agent 做了一段)/;
// 每个 { text, skill }：带技能的拆成标签和正文，发的时候按现在的 Agent 重新拼
const saidOf = s => { const head = skillHead(s); return head ? { text: head.rest, skill: head.name } : { text: s, skill: '' }; };
const same = (a, b) => a.text === b.text && a.skill === b.skill;
ring = null;   // { list, at, drafts }：list 最后面几个（drafts 个）是没发的，at 是现在显示哪个
function flip(step) {
  const now = { text: text.value, skill: skillPick };
  if (!ring || !same(now, ring.list[ring.at])) {
    const mine = items.filter(x => x?.k === 'me' && x.by !== 'platform').map(x => ({ text: String(x.text || '').replace(PASTED, '').trim(), at: Number(x.at) || 0 })).filter(x => !BY_PLATFORM.test(x.text));
    // 翻出旧话改了几个字再翻：原来没发的那句还在圈里
    const drafts = [...(ring ? ring.list.slice(-ring.drafts).slice(-3) : []), now].filter((d, i, all) => i === all.length - 1 || ((d.text.trim() || d.skill) && !all.slice(i + 1).some(x => same(x, d))));
    const list = [];
    for (const s of [...readSaid(), ...mine].sort((a, b) => a.at - b.at).reverse()) { const x = saidOf(s.text); if ((x.text || x.skill) && ![...list, ...drafts].some(y => same(x, y))) list.unshift(x); }   // 重复的只留最近那次
    if (!list.length || step > 0) return false;   // 还没翻起来时 ↓ 不管
    ring = { list: [...list, ...drafts], at: list.length + drafts.length - 1, drafts: drafts.length };
  }
  ring.at = (ring.at + step + ring.list.length) % ring.list.length;
  const to = ring.list[ring.at];
  text.value = to.text;
  if (skillPick !== to.skill) { skillPick = to.skill; drawChip(); }
  text.selectionStart = text.selectionEnd = text.value.length;
  text.dispatchEvent(new Event('input'));
  hideSlash();
  text.scrollTop = text.scrollHeight;
  return true;
}
// 正翻着、没动过
const flipping = () => !!ring && same({ text: text.value, skill: skillPick }, ring.list[ring.at]);
// 框里的字是不是只占一行（自动折行的也算多行）
function oneLine() {
  if (text.value.includes('\n')) return false;
  const { height, minHeight } = text.style, cs = getComputedStyle(text), top = text.scrollTop;
  text.style.minHeight = '0'; text.style.height = '0';
  const h = text.scrollHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  text.style.height = height; text.style.minHeight = minHeight; text.scrollTop = top;
  return h < (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5) * 1.6;
}
text.addEventListener('keydown', e => {
  if ((e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || e.defaultPrevented || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey || e.keyCode === 229 || picking(e)) return;
  const step = e.key === 'ArrowUp' ? -1 : 1, a = text.selectionStart, b = text.selectionEnd, end = text.value.length;
  // 正翻着、没动过：直接翻下一个；只有一行，或光标已经在最头上（↑）、最末尾（↓）：也直接翻
  if (a === b && ((flipping() && a === end) || a === (step < 0 ? 0 : end) || oneLine())) { if (flip(step)) e.preventDefault(); return; }
  // 好几行：先让光标自己走，走不动才翻（Mac 上走不动时会先跳到最头上或最末尾，再按一下就翻）
  if (a === b) setTimeout(() => { if (text.selectionStart === a && text.selectionEnd === b && text.value.length === end) flip(step); });
});
// 回车没以 keydown 报上来、却要往框里换行：一样当送出（Shift+回车照样换行；手机上回车就是换行）
text.addEventListener('beforeinput', e => {
  if (e.inputType !== 'insertLineBreak' && e.inputType !== 'insertParagraph') return;
  if (picking(e) || (lastKey.shift && Date.now() - lastKey.at < 500)) return;
  if (!slashMenu.hidden) { e.preventDefault(); void pickSlash(slashList[slashSel]); return; }
  if (phone) return;
  e.preventDefault(); submit();
});
// Esc 打断，和终端里一样；先关上面盖着的（看大图、下拉面板、确认框），输入法选字时按的 Esc（取消候选）不算
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229 || composing) return;
  if (closeViewer()) return;
  if (!pop.hidden) { closePop(false); return; }
  if ($('sure').open) return;
  if (phase === 'run' || phase === 'ask') void askStop();
});
if (!phone) { if (!hidden()) text.focus(); window.addEventListener('focus', () => { if (!hidden()) text.focus(); }); }
window.visualViewport?.addEventListener('resize', () => { if (phone) document.body.style.height = `${window.visualViewport.height}px`; });

// 厂商、模型、强度：输入框下面三个下拉，旁边是这个模型还剩多少额度（5 小时、每周）。
// 剪辑页（外面那一层）告诉这一段能选哪些、现在是哪个、还剩多少；选了告诉它，由它存、交接、重开（见 web/edit.js）
// 选模型那张卡和额度圆环、额度条：和设置里「选备用模型」共用 model-picker.js
const { EFFORT, WEEK, clock, WINDOW_MS, resetLabel, ringsOf, usageLinesOf } = window.catboxPicker;
const vendorBox = $('vendor'), modelBox = $('model'), useBox = $('usage'), drawBox = $('draw'), drawUse = $('drawuse'), under = vendorBox.parentElement;
let tune = null;
const opt = (value, label, on) => { const o = document.createElement('option'); o.value = value; o.textContent = label; o.selected = on; return o; };
const modelsOf = agent => tune.models.filter(x => x.agent === agent);
// 模型和强度：优先保留该厂商上次选过的强度，没有再回退到 high 或首个可用强度
const levelOf = (list, m, effort) => (effort && m?.efforts?.includes(effort) ? effort : (m?.efforts?.includes('high') ? 'high' : (m?.efforts?.[0] || '')));
function choicesOf(list) {
  const top = list[0], out = [];
  // 标签一律「模型 · 强度」：模型有强度就写上，没有强度选项的（本地模型）只写模型名
  const label = (m, e) => `${m.name}${e ? ` · ${EFFORT[e] || e}` : ''}`;
  if (top) {
    for (const e of ['high', 'medium']) if (top.efforts?.includes(e)) out.push([top, e, label(top, e)]);
    if (!out.length) { const e = levelOf(list, top, ''); out.push([top, e, label(top, e)]); }
  }
  for (const m of list.slice(1)) { const e = levelOf(list, m, ''); out.push([m, e, label(m, e)]); }
  return out;
}
function drawPick() {
  const agents = [...new Map(tune.models.map(x => [x.agent, x.group])).entries()];
  vendorBox.replaceChildren(...agents.map(([a, g]) => opt(a, g, a === tune.agent)));
  const list = modelsOf(tune.agent), all = choicesOf(list), key = (m, e) => `${m}|${e}`;
  // 现在用的不在这几项里（以前选的别的强度、清单里没有的模型）也列上，不悄悄改掉
  const now = key(tune.model, tune.effort || '');
  if (!all.some(([m, e]) => key(m.model, e) === now)) {
    const m = list.find(x => x.model === tune.model);
    all.push([{ model: tune.model }, tune.effort || '', `${m?.name || tune.model || '默认模型'}${tune.effort ? ` · ${EFFORT[tune.effort] || tune.effort}` : ''}`]);
  }
  modelBox.replaceChildren(...all.map(([m, e, text]) => opt(key(m.model, e), text, key(m.model, e) === now)));
}
function choose(want) {
  for (const b of [vendorBox, modelBox]) b.disabled = true;
  const picked = tune?.models?.find(x => x.agent === want.agent && x.model === want.model);
  const lbl = picked ? `${want.agent !== tune?.agent ? `${picked.group} ` : ''}${picked.name}${want.effort ? ` · ${EFFORT[want.effort] || want.effort}` : ''}` : (want.model || want.agent || '');
  const busy = phase === 'run' || phase === 'ask';
  localSwitching = { label: lbl, state: busy ? 'wait' : 'switching', reason: busy ? 'run' : '' };
  showSwitching();
  // 切换模型/厂商时先展示缓存的余额，绝不清空导致用量圆环闪没
  const cached = allUsageByAgent[want.agent];
  if (cached) {
    usageBy = cached.byModel || {};
    const wins = cached.byModel?.[want.model]?.length ? cached.byModel[want.model] : (cached.windows || []);
    drawUsage(wins, !!cached.authNeeded, want.agent);
  } else waitUsage();
  window.parent.postMessage({ catbox: 'pick', ...want }, '*');
}
// 换厂商：用最近在任意对话确认的模型和强度，没选过用第一个模型
// 换厂商要停下这一段、交接给另一家：先问一句，不换就把下拉放回去
const sure = $('sure');
function ask(title, text, yes = '换') {
  return new Promise(resolve => {
    if (sure.open) sure.close();
    $('sure-yes').textContent = yes;
    let settled = false;
    const finish = val => { if (settled) return; settled = true; if (sure.open) sure.close(val); resolve(val === 'yes'); };
    sure.querySelector('h3').textContent = title; sure.querySelector('p').textContent = text;
    sure.returnValue = '';
    $('sure-no').onclick = () => finish('no');
    sure.querySelector('form').onsubmit = e => { e.preventDefault(); finish(e.submitter?.value || 'yes'); };
    sure.oncancel = e => { e.preventDefault(); finish('no'); };
    sure.onclose = () => finish(sure.returnValue);
    sure.showModal();
    $('sure-yes').focus();
  });
}
vendorBox.onchange = async () => {
  const agent = vendorBox.value, list = modelsOf(agent), had = tune.tunes[agent] || {};
  const m = list.find(x => x.model === had.model) || list[0];
  if (!m) return;
  const name = m.group, busy = phase === 'run' || phase === 'ask';
  if (!(await ask(`换成 ${name}？`, `${busy ? '当前回复结束后，' : ''}这一段写好交接稿交给 ${name} 接着做。`))) { vendorBox.value = tune.agent; vendorBox.redraw(); return; }
  choose({ agent, model: m.model, effort: levelOf(list, m, had.effort) });
};
// 生图用哪家与模型：选了告诉外面那一层存（这一段自己的）；Agent 生图前去问平台
const imgAgentOf = v => String(v || '').split(':')[0];
function drawImage() {
  const t = tune.image;
  drawBox.hidden = !t?.options?.length;
  if (!t?.options?.length) return;
  const curKey = t.key || t.agent;
  const list = t.options.map(o => opt(o.key || o.agent, o.name, (o.key || o.agent) === curKey));
  if (!t.options.some(o => (o.key || o.agent) === curKey)) list.unshift(opt(curKey, t.name || t.agent, true));
  drawBox.replaceChildren(...list);
}
drawBox.onchange = () => { drawUse.replaceChildren(...imageRings(drawBox.value)); syncModelBtnTip(); window.parent.postMessage({ catbox: 'image', agent: drawBox.value }, '*'); };
modelBox.onchange = () => {
  const [model, effort] = modelBox.value.split('|');
  choose({ agent: tune.agent, model, effort });
};
// 额度：一个圆，外圈 5 小时（一道环），里面紧挨着是每周（实心扇形），圈的长短是还剩多少，颜色也是：用完红、剩一半左右黄、满的绿，中间连续变。
// 模型按钮右边画现在用的，菜单里每个模型旁边画它自己的。鼠标一停上去立刻出提示（两样各还剩多少、几点恢复），移走就没
let usageBy = {}, imageBy = {};
const imageRings = val => ringsOf(imageBy[imgAgentOf(val)]?.windows);
const authNeededBy = {};
function loginBtn(agent, label = '去登录') {
  const b = el('button', 'loginbtn', label);
  b.type = 'button';
  b.dataset.agent = agent;
  b.onclick = e => {
    e.stopPropagation();
    if (b.disabled) return;
    b.disabled = true;
    b.textContent = ['muse', 'grok'].includes(agent) ? '请在电脑终端完成登录' : '请在浏览器完成登录…';
    window.parent?.postMessage({ catbox: 'login', agent }, '*');
    setTimeout(() => { if (b.isConnected && b.disabled) { b.disabled = false; b.textContent = label; } }, 15000);
  };
  return b;
}
let lastChatWins = [], lastChatAuth = false, usageWait = 0;
// 这一家的额度还没到（本机也没存过）：额度圈那里先转圈；外壳一直没送来（取额度失败）20 秒后收掉，不一直转
function waitUsage() {
  clearTimeout(usageWait);
  for (const b of [useBox, $('musage')]) b?.replaceChildren(el('span', 'cb-loading inline'));
  usageWait = setTimeout(() => { usageWait = 0; for (const b of [useBox, $('musage')]) if (b?.firstElementChild?.classList.contains('cb-loading')) b.replaceChildren(); }, 20000);
}
// 页面开着跨过了重置时间：当场按已重置重画
setInterval(() => {
  const now = Date.now();
  const chatExpired = lastChatWins.some(w => w?.resetAt && w.resetAt <= now);
  const imgExpired = Object.values(imageBy).some(x => (x?.windows || []).some(w => w?.resetAt && w.resetAt <= now));
  if (chatExpired || imgExpired) {
    allUsageByAgent = freshBook(allUsageByAgent);
    usageBy = freshBook({ x: { byModel: usageBy } }).x.byModel;
    imageBy = freshImgBook(imageBy);
    drawUsage(lastChatWins, lastChatAuth);
    dialogRender?.();
  }
}, 30000);
function syncModelBtnTip() {
  const btn = $('model-btn');
  if (!btn) return;
  for (const r of btn.querySelectorAll('.ring[data-tip], .qdot[data-tip]')) delete r.dataset.tip;
  delete btn.dataset.tip;
}
// 额度窗口过了重置时间（外壳或本页存的是旧数据）：当场按已重置显示，等新数据来再换
// 到点的窗口按已重置算；生图用完的那一条到点就是「可用」（不报剩多少）
const freshWins = ws => (Array.isArray(ws) ? ws.map(w => (w && w.resetAt && w.resetAt <= Date.now() ? { ...w, left: w.key === 'image' ? null : 100, resetAt: 0 } : w)) : ws);
const freshBook = b => Object.fromEntries(Object.entries(b || {}).map(([a, x]) => [a, { ...x, windows: freshWins(x?.windows), byModel: Object.fromEntries(Object.entries(x?.byModel || {}).map(([m, ws]) => [m, freshWins(ws)])) }]));
const freshImgBook = b => Object.fromEntries(Object.entries(b || {}).map(([a, x]) => [a, { ...x, windows: freshWins(x?.windows || []) }]));
function drawUsage(windows, authNeeded = false, agent = tune?.agent) {
  clearTimeout(usageWait); usageWait = 0;
  windows = freshWins(windows);
  lastChatWins = Array.isArray(windows) ? windows : [];
  lastChatAuth = !!authNeeded;
  if (agent) {
    authNeededBy[agent] = !!authNeeded;
    if (!authNeeded) {
      for (const b of document.querySelectorAll(`.row.note .loginbtn[data-agent="${agent}"]`)) b.remove();
    }
  }
  let loginSlot = $('login-slot');
  if (!loginSlot) {
    const mb = $('model-btn');
    if (mb) { loginSlot = el('span', 'loginslot'); loginSlot.id = 'login-slot'; mb.after(loginSlot); }
  }
  if (authNeeded && ['claude', 'codex', 'muse', 'grok'].includes(agent)) {
    useBox.replaceChildren(el('span', 'logintag', '未登录'));
    if (loginSlot) { loginSlot.hidden = false; loginSlot.replaceChildren(loginBtn(agent, '未登录 · 去登录')); }
  } else {
    useBox.replaceChildren(...ringsOf(windows));
    if (loginSlot) { loginSlot.hidden = true; loginSlot.replaceChildren(); }
  }
  drawUse.replaceChildren(...imageRings(drawBox.value));
  syncModelBtnTip();
  const mu = $('musage');
  if (mu) {
    if (authNeeded && ['claude', 'codex', 'muse', 'grok'].includes(agent)) mu.replaceChildren(el('span', 'logintag', '未登录'));
    else mu.replaceChildren(...ringsOf(windows));
  }
  tip.hidden = true;
}
const tip = el('div', 'tip'); tip.setAttribute('role', 'tooltip'); tip.hidden = true; document.body.append(tip);
document.addEventListener('pointerover', e => {
  // 只给鼠标：手机上手指一点也会发 pointerover，说明框弹出来就收不掉
  if (e.pointerType !== 'mouse') return;
  const r = e.target.closest?.('[data-tip]'); if (!r) return;
  tip.textContent = r.dataset.tip; tip.hidden = false;
  const box = r.getBoundingClientRect(), w = tip.offsetWidth;
  tip.style.left = `${Math.max(6, Math.min(box.left + box.width / 2 - w / 2, innerWidth - w - 6))}px`;
  tip.style.top = `${Math.max(6, box.top - tip.offsetHeight - 6)}px`;
});
document.addEventListener('pointerout', e => { const r = e.target.closest?.('[data-tip]'); if (r && e.relatedTarget?.closest?.('[data-tip]') !== r) tip.hidden = true; });
// 厂商、模型用自己画的菜单：<select> 留着存选项和选中的（藏起来），上面盖一个按钮，点开往上弹一列，高度用满输入框上面的空间
const pop = el('div', 'menu'); pop.setAttribute('role', 'listbox'); pop.hidden = true; document.body.append(pop);
const popback = $('popback');
let popFor = null;
function closePop(back) {
  if (pop.hidden) return;
  pop.hidden = true;
  pop.classList.remove('mpicker');
  pop.style.minWidth = '';
  if (popback) popback.hidden = true;
  popFor?.btn?.setAttribute?.('aria-expanded', 'false');
  if (back) popFor?.btn?.focus?.();
  popFor = null;
  dialogDraft = null;
  dialogRender = null;
}
if (popback) popback.onclick = () => closePop(false);
function openPop(sel, btn) {
  tip.hidden = true;
  if (popFor?.sel === sel) { closePop(true); return; }
  closePop(false);
  popFor = { sel, btn };
  const label = sel.getAttribute('aria-label') || '';
  pop.setAttribute('aria-label', label);
  const head = phone ? [el('div', 'menu-grip'), ...(label ? [el('div', 'menu-title', label)] : [])] : [];
  pop.replaceChildren(...head, ...[...sel.options].map(o => {
    const b = el('button', 'item'); b.type = 'button'; b.append(el('span', 'iname', o.textContent));
    if (sel === modelBox || sel === drawBox) { const rs = sel === drawBox ? imageRings(o.value) : ringsOf(usageBy[o.value.split('|')[0]]); if (rs.length) { const box = el('span', 'irings'); box.append(...rs); b.append(box); } } b.setAttribute('role', 'option'); b.setAttribute('aria-selected', String(o.selected)); b.dataset.value = o.value;
    b.onclick = () => { closePop(true); if (sel.value !== o.value) { sel.value = o.value; sel.dispatchEvent(new Event('change')); } };
    return b;
  }));
  if (phone) {
    if (popback) popback.hidden = false;
  } else {
    const r = btn.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - 308))}px`;
    pop.style.bottom = `${innerHeight - r.top + 6}px`;
    pop.style.maxHeight = `${Math.max(120, r.top - 14)}px`;
    pop.style.minWidth = `${Math.max(r.width, 160)}px`;
  }
  pop.hidden = false; btn.setAttribute('aria-expanded', 'true');
  const on = pop.querySelector('[aria-selected="true"]') || pop.querySelector('.item');
  on?.scrollIntoView({ block: 'nearest' }); if (!phone) on?.focus();
}
// 选模型弹窗里：能点的按钮、所在的那一栏；哪一项（栏里的第几个栏、写的什么），重画后认得出
const popBtns = (box = pop) => [...box.querySelectorAll('button:not(:disabled)')].filter(b => b.offsetParent);
const colOf = b => b?.closest('.mp-col, .mp-img-opts, .mp-acts');
const optKey = b => `${[...pop.querySelectorAll('.mp-col, .mp-img-opts, .mp-acts')].indexOf(colOf(b))}|${b.querySelector('.mp-name')?.textContent || b.textContent}`;
pop.addEventListener('keydown', e => {
  if (popFor?.sel === 'dialog') {
    const cur = document.activeElement, all = popBtns(), step = (list, d) => list[(list.indexOf(cur) + d + list.length) % list.length]?.focus();
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePop(true); }
    // Tab 在弹窗里循环；↑↓ 在本栏里走；←→ 到旁边一栏
    else if (e.key === 'Tab') { e.preventDefault(); step(all, e.shiftKey ? -1 : 1); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); step(popBtns(colOf(cur) || pop), e.key === 'ArrowDown' ? 1 : -1); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const cols = [...pop.querySelectorAll('.mp-col')], i = cols.indexOf(colOf(cur)), to = cols[i + (e.key === 'ArrowRight' ? 1 : -1)];
      if (i >= 0 && to) { e.preventDefault(); (to.querySelector('.mp-opt[aria-selected="true"]') || popBtns(to)[0])?.focus(); }
    }
    return;
  }
  const items = [...pop.children], i = items.indexOf(document.activeElement);
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePop(true); }
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus(); }
  else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); (e.key === 'Home' ? items[0] : items.at(-1))?.focus(); }
  else if (e.key === 'Tab') closePop(false);
});
document.addEventListener('pointerdown', e => { if (popFor && !pop.contains(e.target) && !popFor.btn.contains(e.target)) closePop(false); });
window.addEventListener('resize', () => closePop(false));
window.addEventListener('blur', () => closePop(false));
function menuFor(sel, slot = null) {
  const btn = el('button', 'pick'); btn.type = 'button'; btn.id = `${sel.id}-btn`;
  btn.setAttribute('aria-haspopup', 'listbox'); btn.setAttribute('aria-expanded', 'false'); btn.setAttribute('aria-label', sel.getAttribute('aria-label'));
  // 生图的按钮前面一个画笔，鼠标停上去说是生图
  if (sel.classList.contains('tool')) { btn.classList.add('tool', sel.id); btn.dataset.tip = sel.getAttribute('aria-label'); btn.append(el('span', 'icon')); }
  const label = el('span', 'plabel'); btn.append(label);
  if (slot) btn.append(slot);
  let drawTag = null, drawName = null;
  if (sel === modelBox) {
    drawTag = el('span', 'pdraw'); drawTag.hidden = true;
    drawName = el('span', 'dname'); drawName.translate = false;
    drawTag.append(el('span', 'icon'), drawName, drawUse);
    btn.append(drawTag);
  }
  sel.classList.add('raw'); sel.classList.remove('pick'); sel.tabIndex = -1; sel.setAttribute('aria-hidden', 'true');
  sel.after(btn);
  const redraw = () => {
    if (sel === modelBox) {
      const v = vendorBox.selectedOptions[0]?.textContent || '';
      const m = sel.selectedOptions[0]?.textContent || '';
      label.textContent = v && m ? `${v} · ${m}` : (m || v);
      const d = !drawBox.hidden ? (drawBox.selectedOptions[0]?.textContent || '') : '';
      if (drawTag && drawName) { drawTag.hidden = !d; drawName.textContent = d; }
      btn.disabled = sel.disabled && vendorBox.disabled;
      btn.hidden = sel.hidden && vendorBox.hidden;
      syncModelBtnTip();
    } else {
      label.textContent = sel.selectedOptions[0]?.textContent || '';
      btn.disabled = sel.disabled;
      btn.hidden = sel.hidden;
    }
    if (popFor?.sel === sel) closePop(false);
  };
  btn.onclick = () => (sel === modelBox ? openModelDialog(btn) : openPop(sel, btn));
  btn.addEventListener('keydown', e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (sel === modelBox) openModelDialog(btn); else openPop(sel, btn); } });
  new MutationObserver(redraw).observe(sel, { attributes: true, attributeFilter: ['disabled', 'hidden'], childList: true, subtree: true });
  sel.addEventListener('change', redraw);
  if (sel === modelBox) {
    for (const s of [vendorBox, drawBox]) {
      new MutationObserver(redraw).observe(s, { attributes: true, attributeFilter: ['disabled', 'hidden'], childList: true, subtree: true });
      s.addEventListener('change', redraw);
    }
  }
  sel.redraw = redraw;
  redraw();
}
vendorBox.classList.add('raw'); vendorBox.classList.remove('pick'); vendorBox.tabIndex = -1; vendorBox.setAttribute('aria-hidden', 'true');
vendorBox.redraw = () => modelBox.redraw?.();
drawBox.classList.add('raw'); drawBox.classList.remove('pick'); drawBox.tabIndex = -1; drawBox.setAttribute('aria-hidden', 'true');
menuFor(modelBox, useBox);
// 桌面端与手机端复用的统一模型选择弹窗：三栏（厂商 / 模型 / 思考强度）+ 实时余额预览 + 确认生效
const mModelBtn = $('mmodel');
let allUsageByAgent = {};
let allUsageLoaded = false;
let dialogDraft = null;
let dialogRender = null;

function syncMobileBtn() {
  if (!mModelBtn) return;
  const lbl = mModelBtn.querySelector('.mlabel');
  const mText = modelBox.selectedOptions[0]?.textContent || vendorBox.selectedOptions[0]?.textContent || '';
  if (lbl) lbl.textContent = mText;
  mModelBtn.disabled = modelBox.disabled && vendorBox.disabled;
}

function agentUsageInfo(agent) {
  if (allUsageByAgent[agent]) return allUsageByAgent[agent];
  if (tune && agent === tune.agent) return { windows: Object.values(usageBy)[0] || [], byModel: usageBy, authNeeded: !!authNeededBy[agent] };
  return null;
}

// 弹窗里还没动过的草稿跟着现在的配置走；动过了就留着用户选的
var dialogTouched = false;
const freshDraft = () => ({ agent: tune.agent, model: tune.model, effort: tune.effort || '', image: drawBox.value || tune.image?.agent || '' });
function openModelDialog(anchorBtn) {
  if (!tune?.models?.length) return;
  tip.hidden = true;
  if (popFor?.sel === 'dialog') { closePop(false); return; }
  closePop(false);
  popFor = { sel: 'dialog', btn: anchorBtn || mModelBtn || vendorBox };
  pop.classList.add('mpicker');
  pop.setAttribute('aria-label', '选择模型');
  dialogTouched = false;
  dialogDraft = freshDraft();

  if (!allUsageLoaded) {
    window.parent?.postMessage({ catbox: 'want-all-usage' }, '*');
  } else {
    // 后台刷新多厂商余额缓存（不阻塞弹窗打开）
    window.parent?.postMessage({ catbox: 'want-all-usage' }, '*');
  }

  const agents = [...new Map(tune.models.map(x => [x.agent, x.group])).entries()];
  // 按当前已启用选项里三栏的最大行数锁定列表高度：既不留多余空白，切厂商也不跳动
  const maxRows = Math.max(
    agents.length,
    ...agents.map(([ag]) => modelsOf(ag).length),
    ...tune.models.map(m => (m.efforts?.length || 1)),
    1,
  );
  pop.style.setProperty('--mp-list-h', `${Math.min(260, maxRows * 35 + 8)}px`);
  pop.style.removeProperty('--mp-list-fit');
  const render = () => {
    if (popFor?.sel !== 'dialog' || !dialogDraft) return;
    const mainCard = window.catboxPicker.card({
      models: tune.models, draft: dialogDraft, usage: agentUsageInfo, loaded: allUsageLoaded, login: loginBtn,
      prefer: ag => tune.tunes[ag],
      onChange: () => { dialogTouched = true; render(); },
    });

    // 桌面端与手机端统一附带生图选择卡（同款 .mp-card 整体卡片：一行选生图 Agent，每家一个，底部同步展示额度）
    const extra = [];
    const imgOpts = tune.image?.options || [];
    if (!drawBox.hidden && imgOpts.length) {
      const matchedOpt = imgOpts.find(o => (o.key || o.agent) === dialogDraft.image || o.agent === imgAgentOf(dialogDraft.image));
      const curOpt = matchedOpt || imgOpts[0];
      const dImgAg = matchedOpt ? matchedOpt.agent : '';
      if (matchedOpt) dialogDraft.image = matchedOpt.key || matchedOpt.agent;

      const imgCard = el('div', 'mp-card img');
      const row = el('div', 'mp-img-row');
      row.append(el('span', 'mp-img-label', '生图'));
      const optsWrap = el('div', 'mp-img-opts');
      for (const o of imgOpts) {
        const k = o.key || o.agent;
        const b = el('button', 'mp-opt compact'); b.type = 'button';
        b.setAttribute('aria-selected', String(o.agent === dImgAg));
        const nm = el('span', 'mp-name', window.catboxT ? window.catboxT(o.vendorName || o.name) : (o.vendorName || o.name)); nm.translate = false;
        b.append(nm);
        const rs = imageRings(o.agent);
        if (rs.length) { const rb = el('span', 'irings'); rb.append(...rs); b.append(rb); }
        b.onclick = () => {
          if (dImgAg === o.agent) return;
          dialogDraft.image = k;
          dialogTouched = true;
          render();
        };
        optsWrap.append(b);
      }
      row.append(optsWrap);

      const iqBar = el('div', 'mp-quota');
      const qAg = dImgAg || curOpt.agent;
      const imgWins = imageBy[qAg]?.windows?.length ? imageBy[qAg].windows : (agentUsageInfo(qAg)?.windows || []);
      if (imgWins.length) {
        iqBar.append(usageLinesOf(imgWins));
      } else if (qAg === 'local') {
        iqBar.append(el('span', 'mp-qtxt mute', '本地运行 · 无额度限制'));
      } else {
        iqBar.append(allUsageLoaded ? el('span', 'mp-qtxt mute', '暂无额度数据') : el('span', 'cb-loading inline'));
      }

      imgCard.append(row, iqBar);
      extra.push(imgCard);
    }

    // 底部确认栏：无缝切换，不暴露底层交接细节
    const chatChanged = dialogDraft.agent !== tune.agent || dialogDraft.model !== tune.model || dialogDraft.effort !== (tune.effort || '');
    const imageChanged = !drawBox.hidden && drawBox.options.length > 0 && !!dialogDraft.image && dialogDraft.image !== drawBox.value;
    const changed = chatChanged || imageChanged;
    const foot = el('div', 'mp-foot');
    const acts = el('div', 'mp-acts');
    const cancel = el('button', 'mp-btn', '取消'); cancel.type = 'button';
    cancel.onclick = () => closePop(true);
    const ok = el('button', 'mp-btn main', '确认');
    ok.type = 'button';
    ok.disabled = !changed;
    ok.onclick = () => {
      const want = { agent: dialogDraft.agent, model: dialogDraft.model, effort: dialogDraft.effort };
      const nextImg = dialogDraft.image;
      closePop(true);
      if (imageChanged && nextImg) { drawBox.value = nextImg; drawBox.dispatchEvent(new Event('change')); }
      if (chatChanged) choose(want);
    };
    acts.append(cancel, ok);
    foot.append(acts);

    const head = phone ? [el('div', 'menu-grip')] : [];
    // 重画以后焦点回到原来那一项（键盘操作时）
    const at = pop.contains(document.activeElement) ? optKey(document.activeElement) : null;
    pop.replaceChildren(...head, mainCard, ...extra, foot);
    if (at) (popBtns().find(b => optKey(b) === at) || popBtns()[0])?.focus();
  };

  dialogRender = render;
  render();

  if (popback) popback.hidden = false;
  if (!phone && anchorBtn) {
    const r = anchorBtn.getBoundingClientRect();
    const w = Math.min(540, innerWidth - 16);
    pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - w - 8))}px`;
    pop.style.bottom = `${innerHeight - r.top + 8}px`;
    pop.style.maxHeight = `${Math.max(220, r.top - 16)}px`;
    pop.style.minWidth = `${w}px`;
  }
  pop.hidden = false;
  // 矮屏（iPad 横屏这类）放不下：先收模型列表下面的空白，整窗尽量不用滚就看得到「确认」（等弹出动画走完再量）
  const fitList = () => {
    if (popFor?.sel !== 'dialog' || pop.hidden) return;
    const over = pop.scrollHeight - pop.clientHeight;
    if (over <= 0) return;
    const now = parseFloat(pop.style.getPropertyValue('--mp-list-fit')) || Math.min(260, maxRows * 35 + 8);
    const fit = `${Math.max(3 * 35 + 8, now - over)}px`;
    pop.style.setProperty('--mp-list-h', fit);
    pop.style.setProperty('--mp-list-fit', fit);
  };
  fitList();
  setTimeout(fitList, 400);
  popFor.btn?.setAttribute?.('aria-expanded', 'true');
  if (!phone) (pop.querySelector('.mp-opt[aria-selected="true"]') || popBtns()[0])?.focus();
}

if (mModelBtn) {
  mModelBtn.onclick = () => openModelDialog(mModelBtn);
  for (const s of [vendorBox, modelBox, drawBox]) {
    new MutationObserver(syncMobileBtn).observe(s, { attributes: true, attributeFilter: ['disabled', 'hidden'], childList: true, subtree: true });
    s.addEventListener('change', syncMobileBtn);
  }
  syncMobileBtn();
}
window.addEventListener('message', e => {
  const d = e.data;
  if (e.source !== window.parent) return;
  if (d?.catbox === 'offline') { setChatOffline(!!d.on); return; }
  if (d?.catbox === 'active') { if (d.on) { syncActive(); void loadWaiting(); } else disconnect(); return; }
  if (d?.catbox === 'speech' && d.text) { insertAtCursor(String(d.text)); return; }
  if (d?.catbox === 'draft' && d.text) { fillDraft(String(d.text)); return; }
  if (d?.catbox === 'incoming-share' && d.payload) { acceptIncomingShare(d.payload); return; }
  if (d?.catbox === 'slash' && Array.isArray(d.skills)) { slashSkills = d.skills.filter(x => x && typeof x.name === 'string').map(x => ({ name: x.name, description: String(x.description || ''), own: !!x.own })); if (slashEditing && document.activeElement === text) drawSlash(); const names = JSON.stringify(slashSkills.map(x => x.name)); if (names !== slashNames) { slashNames = names; if (items.some(x => x?.k === 'me')) drawKeep(); } return; }
  if (d?.catbox === 'all-usage' && d.byAgent && typeof d.byAgent === 'object') { allUsageByAgent = freshBook(d.byAgent); allUsageLoaded = true; dialogRender?.(); return; }
  if (d?.catbox === 'usage' && tune && d.agent === tune.agent && d.model === tune.model && Array.isArray(d.windows)) { usageBy = d.byModel && typeof d.byModel === 'object' ? freshBook({ x: { byModel: d.byModel } }).x.byModel : {}; imageBy = d.imageBy && typeof d.imageBy === 'object' ? freshImgBook(d.imageBy) : {}; allUsageByAgent[d.agent] = { windows: freshWins(d.windows), byModel: usageBy, authNeeded: !!d.authNeeded }; drawUsage(d.windows, !!d.authNeeded); dialogRender?.(); return; }
  // 外壳换完了、现在的配置却没读到：放开按钮，留着手上的
  if (d?.catbox === 'pick-over') { localSwitching = null; showSwitching(); for (const b of [vendorBox, modelBox]) b.disabled = false; if (tune) drawPick(); return; }
  if (d?.catbox !== 'tune' || !Array.isArray(d.models)) return;
  applyTune(d);
  try { localStorage.setItem(TUNE_KEY, JSON.stringify({ models: d.models, tunes: d.tunes, image: d.image, agent: d.agent, model: d.model, effort: d.effort })); } catch { /* 存不了就算了 */ }
});
function applyTune(d) {
  tune = { models: d.models.filter(x => x && typeof x.name === 'string').map(x => ({ agent: String(x.agent), model: String(x.model), name: x.name, group: String(x.group || x.agent), efforts: Array.isArray(x.efforts) ? x.efforts.map(String) : [] })), tunes: d.tunes && typeof d.tunes === 'object' ? d.tunes : {}, image: d.image && typeof d.image === 'object' ? d.image : null, agent: String(d.agent || ''), model: String(d.model || ''), effort: String(d.effort || '') };
  localSwitching = null; showSwitching();
  for (const b of [vendorBox, modelBox]) b.disabled = false;
  drawPick(); drawImage();
  const cached = allUsageByAgent[tune.agent];
  if (cached) {
    usageBy = cached.byModel || {};
    const wins = cached.byModel?.[tune.model]?.length ? cached.byModel[tune.model] : (cached.windows || []);
    drawUsage(wins, !!cached.authNeeded);
  } else if (tune.models.length) waitUsage();
  under.hidden = !tune.models.length;
  if (dialogDraft && !dialogTouched) dialogDraft = freshDraft();
  dialogRender?.();
}
// 刷新后第一帧就把底下的模型和额度画出来：用这一段上次的模型清单（本页存）和外壳存的各家额度（同源 catbox.usageCache），
// 外壳的新数据到了再原地换掉，不等、不闪、不跳
const TUNE_KEY = `catbox.tune.${params.get('id') ?? ''}`;
try {
  const last = JSON.parse(localStorage.getItem(TUNE_KEY) || 'null'), book = JSON.parse(localStorage.getItem('catbox.usageCache') || 'null');
  if (book && typeof book === 'object') {
    allUsageByAgent = freshBook(Object.fromEntries(Object.entries(book).map(([a, x]) => [a, { windows: x?.windows || [], byModel: x?.byModel || {}, authNeeded: !!x?.authNeeded }])));
    imageBy = freshImgBook(Object.fromEntries(Object.entries(book).map(([a, x]) => [a, { windows: x?.windows || [] }])));
  }
  if (Array.isArray(last?.models) && last.models.length) applyTune(last);
} catch { /* 没有缓存就等外壳 */ }


// 贴图、复制粘贴文件、拖文件、点 + 选文件（图片、PDF、文档等任意文件）：输入框最上面出一排预览卡片，右上角叉子拿掉；存进平台运行目录 uploads/，发的时候把路径跟在话后面
const pics = $('pics'), addBtn = $('addfile'), fileIn = $('filein');
function drawPics() {
  for (const a of [...pics.querySelectorAll('img')].map(i => i.src)) if (!attached.some(x => x.url === a)) URL.revokeObjectURL(a);
  pics.replaceChildren(...attached.map(a => {
    const isImg = a.kind === 'image' && a.url;
    const box = el('div', isImg ? 'pic' : 'pic doc'); box.title = a.name || '';
    if (!a.file && !a.bad) box.dataset.wait = '1'; if (a.bad) box.dataset.bad = '1';
    if (isImg) box.append(Object.assign(el('img'), { src: a.url, alt: '' }));
    else box.append(el('span', 'badge', a.kind === 'pdf' ? 'PDF' : fileBadge(a.name)), Object.assign(el('span', 'fname', a.name || '文件'), { translate: false }));
    const x = el('button', 'x'); x.type = 'button'; x.setAttribute('aria-label', '拿掉');
    x.onclick = () => { attached = attached.filter(y => y !== a); drawPics(); text.focus(); };
    box.append(x);
    return box;
  }));
  pics.hidden = !attached.length;
  form.toggleAttribute('data-pics', !!attached.length);
  grow();
  syncDraft();
}
{
  const d = readDraft();
  if (Array.isArray(d?.files)) attached = d.files.filter(f => typeof f?.file === 'string' && f.file).map(f => ({ url: f.kind === 'image' ? `api/agent/image${q}&path=${encodeURIComponent(f.file)}` : '', kind: String(f.kind || 'file'), name: String(f.name || ''), file: f.file, bad: false }));
  if (typeof d?.skill === 'string') skillPick = d.skill;
  draftOn = true;
  if (attached.length) drawPics();
  if (skillPick) drawChip();
}
async function upload(files) {
  for (const f of files) {
    if (!f) continue;
    // 读不了的（拖进来的是文件夹、选完文件被挪走了）：当场说，不当成断网一直重传、挡着发送；空文件也说一声，不悄悄当没拖
    try { await f.slice(0, 1).arrayBuffer(); } catch { alert('读不了这个文件（文件夹要先打成压缩包）'); continue; }
    if (!f.size) { alert(`「${f.name || 'file'}」是空的`); continue; }
    const isImg = /^image\/(png|jpeg|gif|webp)$/.test(f.type) || /\.(png|jpe?g|gif|webp)$/i.test(f.name || '');
    const isPdf = f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
    const a = { url: isImg ? URL.createObjectURL(f) : '', kind: isImg ? 'image' : isPdf ? 'pdf' : 'file', name: f.name || (isPdf ? 'document.pdf' : isImg ? 'image.png' : 'file'), file: '', src: f };
    attached.push(a); drawPics();
    await uploadOne(a);
  }
  text.focus();
}
const UPLOAD_MAX = 2 * 1024 ** 3;
async function uploadOne(a) {
  // 太大的不传，当场说（跟服务器的上限一样）
  if (a.src.size > UPLOAD_MAX) { a.bad = true; a.src = null; drawPics(); alert('文件太大（最多 2 GB）'); return; }
  a.bad = false; drawPics();
  const r = await post('api/file', a.src, a.src.type || 'application/octet-stream', { 'X-File-Name': encodeURIComponent(a.name) }).catch(() => null);
  const j = r ? await r.json().catch(() => null) : null;
  if (r?.ok && j?.file) { a.file = j.file; if (j.kind) a.kind = j.kind; if (a.kind === 'image' && !a.url) a.url = `api/agent/image${q}&path=${encodeURIComponent(j.file)}`; }
  else {
    a.bad = true;
    // 服务器明说不收（太大之类）：说出原因、不再重传；连不上、对话服务没起来的留着连上了再传
    if (r && r.status >= 400 && r.status < 500 && j?.error) { a.src = null; alert(j.error); }
  }
  drawPics();
}
// 没传上去的（离线、断网）：连上了、或按发送时再传一次；不悄悄扔掉只发字
const retryBad = () => Promise.all(attached.filter(a => a.bad && a.src).map(uploadOne));
addBtn.onclick = () => fileIn.click();
fileIn.onchange = () => { const list = [...(fileIn.files || [])]; fileIn.value = ''; if (list.length) void upload(list); };
// 粘贴很长的文字（整份日志、整篇文档）：不塞进输入框（服务器一条最多 1 MB，太长了发不出去也看不了），存成文字文件当附件，Agent 自己去读
const LONG_TEXT = 256 * 1024;
const textFile = t => new File([t], document.documentElement.lang === 'en' ? 'pasted-text.txt' : '粘贴的文字.txt', { type: 'text/plain' });
document.addEventListener('paste', e => {
  const cd = e.clipboardData; let files = [...(cd?.files || [])];
  if (!files.length) files = [...(cd?.items || [])].filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
  if (!files.length) { const t = cd?.getData('text/plain') || ''; if (t.length > LONG_TEXT / 4 && new Blob([t]).size > LONG_TEXT) files = [textFile(t)]; }
  if (!files.length) return; e.preventDefault(); void upload(files);
}, true);
// 文件拖到没接着的地方（浏览器里）：默认会打开这个文件、把整个页面换掉；拦下，光标显示不能放
for (const t of ['dragover', 'drop']) addEventListener(t, e => { if (e.defaultPrevented || !e.dataTransfer?.types?.includes('Files')) return; e.preventDefault(); if (t === 'dragover') e.dataTransfer.dropEffect = 'none'; });
for (const target of [log, form]) {
  target.addEventListener('dragover', e => { e.preventDefault(); target.classList.add('drop'); });
  target.addEventListener('dragleave', () => target.classList.remove('drop'));
  target.addEventListener('drop', e => { e.preventDefault(); target.classList.remove('drop'); void upload([...(e.dataTransfer?.files || [])]); });
}

// 语音录入：点一下开录，再点一下停下并交给本机 whisper 转成字插进输入框；不支持录音时在安卓 App 里调系统语音输入
const micBtn = $('mic'), recTime = $('rectime');
let rec = null, recStream = null, recChunks = [], recTimer = 0, recAt = 0, sendAfterRec = false, micStarting = false;
// 录音时输入框里画实时波形
const recWave = $('recwave');
let waveCtx = null, waveRaf = 0;
function startWave(stream) {
  if (!recWave) return;
  try {
    waveCtx = new (window.AudioContext || window.webkitAudioContext)();
    const an = waveCtx.createAnalyser(); an.fftSize = 1024;
    waveCtx.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.fftSize), g = recWave.getContext('2d'), hist = [];
    recWave.hidden = false;
    const color = getComputedStyle(document.documentElement).getPropertyValue('--honey').trim() || '#f5b92e';
    // 按时间推格子，不按帧：手机 120Hz 屏按帧推会快一倍。每 STEP 毫秒推一格，这段时间里最大的音量画成这一格
    const STEP = 60;
    let acc = 0, lastPush = performance.now();
    const tick = () => {
      an.getByteTimeDomainData(buf);
      let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      acc = Math.max(acc, peak);
      const now = performance.now();
      if (now - lastPush >= STEP) { hist.push(Math.min(1, acc / 64)); acc = 0; lastPush = now - ((now - lastPush) % STEP); }
      const dpr = devicePixelRatio || 1, w = recWave.clientWidth, h = recWave.clientHeight, bars = Math.floor(w / 4);
      if (recWave.width !== w * dpr) { recWave.width = w * dpr; recWave.height = h * dpr; }
      while (hist.length > bars) hist.shift();
      g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h); g.fillStyle = color;
      hist.forEach((v, i) => { const bh = Math.max(2, v * h); g.fillRect(w - (hist.length - i) * 4, (h - bh) / 2, 2, bh); });
      waveRaf = requestAnimationFrame(tick);
    };
    tick();
  } catch { stopWave(); }
}
function stopWave() {
  cancelAnimationFrame(waveRaf); waveRaf = 0;
  if (waveCtx) { void waveCtx.close().catch(() => {}); waveCtx = null; }
  if (recWave) recWave.hidden = true;
}
function fillDraft(str) {
  if (!str) return;
  const cur = text.value.trim();
  text.value = cur ? `${text.value.replace(/\s+$/, '')}\n\n${str}` : str;
  text.selectionStart = text.selectionEnd = text.value.length;
  text.dispatchEvent(new Event('input'));
  if (!phone) text.focus();
}
function acceptIncomingShare(payload) {
  if (!payload || typeof payload !== 'object') return;
  const subject = typeof payload.subject === 'string' ? payload.subject.trim() : '';
  const body = typeof payload.text === 'string' ? payload.text.trim() : '';
  const combined = subject && body && !body.includes(subject) ? `${subject}\n${body}` : (body || subject);
  if (combined) fillDraft(combined);
  const rawFiles = Array.isArray(payload.files) ? payload.files : [];
  if (rawFiles.length) {
    const files = [];
    for (const f of rawFiles) {
      if (!f || typeof f.base64 !== 'string' || !f.base64) continue;
      try {
        const bin = atob(f.base64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        files.push(new File([arr], String(f.name || 'shared-file'), { type: String(f.mime || 'application/octet-stream') }));
      } catch { /* ignore bad base64 */ }
    }
    if (files.length) void upload(files);
  }
}
function insertAtCursor(str) {
  if (!str) return;
  const s = text.selectionStart ?? text.value.length, e = text.selectionEnd ?? text.value.length;
  const before = text.value.slice(0, s), after = text.value.slice(e);
  const sep = before && !/[\s，。！？,.!?]$/.test(before) ? ' ' : '';
  text.value = before + sep + str + after;
  const pos = (before + sep + str).length;
  text.selectionStart = text.selectionEnd = pos;
  text.dispatchEvent(new Event('input'));
  // 语音出来的字：手机上不聚焦（一聚焦就弹键盘），电脑上聚焦好接着打字
  if (!phone) text.focus();
}
function stopRec() {
  clearInterval(recTimer); recTimer = 0;
  stopWave();
  if (recTime) { recTime.hidden = true; recTime.textContent = '0:00'; }
  if (rec && rec.state !== 'inactive') rec.stop();
  for (const t of recStream?.getTracks?.() || []) t.stop();
  recStream = null;
  delete micBtn.dataset.rec; setPhase(phase);
}
// 录完在转文字：输入框里跳三个点加「识别中」，发送键也在等，免得以为卡住了
const recBusy = $('recbusy');
function voiceBusy(on) { if (recBusy) recBusy.hidden = !on; setPhase(phase); }
function androidListen() {
  try {
    const b = window.CatboxAndroid || window.parent?.CatboxAndroid;
    if (typeof b?.callSync === 'function') {
      const r = JSON.parse(b.callSync('speech.listen', '{}', '') || 'null');
      if (r?.ok) return true;
    }
  } catch { /* 非安卓壳 */ }
  return false;
}
// 录好的交给电脑转成字。连不上电脑（离线、断网）：录音留着、「识别中」一直亮，连上了再转，说的话不丢
let heldVoice = null, heldTimer = 0, voiceTries = 0;
const voiceFlush = () => { if (sendAfterRec) { sendAfterRec = false; void submit(); } };
async function transcribe(blob) {
  micBtn.dataset.wait = '1'; voiceBusy(true);
  let held = false;
  try {
    // 转文字最多等 90 秒：服务卡住也不让麦克风一直灰着按不动
    const r = await post('api/voice', blob, blob.type || 'audio/webm', {}, { signal: AbortSignal.timeout(90000) });
    const j = await r.json().catch(() => ({}));
    // 对话服务正在重启（502、503、504）：跟断网一样留着，过一会儿再转
    if ([502, 503, 504].includes(r.status)) throw Object.assign(new Error('服务没起来'), { name: 'Later' });
    voiceTries = 0;
    if (r.ok && j.text) insertAtCursor(j.text);
    else if (!r.ok || j.error) { sendAfterRec = false; alert(j.error || '语音识别失败'); }
  } catch (e) {
    // 断网的一直留着；服务没起来、等太久的再试几回还不行才放弃
    if (offline || e?.name === 'TypeError' || (['Later', 'TimeoutError'].includes(e?.name) && ++voiceTries <= (e.name === 'Later' ? 12 : 1))) {
      held = true; heldVoice = blob;
      // 外壳没判成离线（一下子断了又好）：隔几秒自己再试
      if (!offline) { clearTimeout(heldTimer); heldTimer = setTimeout(retryVoice, 5000); }
      return;
    }
    voiceTries = 0; sendAfterRec = false; alert('语音识别失败');
  } finally { if (!held) { delete micBtn.dataset.wait; voiceBusy(false); voiceFlush(); } }
}
function retryVoice() { clearTimeout(heldTimer); const b = heldVoice; heldVoice = null; if (b) void transcribe(b); }
micBtn.onclick = async () => {
  if (micBtn.dataset.wait || micStarting) return;
  // 录着（或被系统暂停了）：这一下是停
  if (rec && rec.state !== 'inactive') { stopRec(); return; }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    if (!androidListen()) alert('当前环境不支持语音输入');
    return;
  }
  try {
    micStarting = true;
    try { recStream = await navigator.mediaDevices.getUserMedia({ audio: true }); } finally { micStarting = false; }
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find(m => MediaRecorder.isTypeSupported?.(m)) || '';
    recChunks = [];
    rec = mime ? new MediaRecorder(recStream, { mimeType: mime }) : new MediaRecorder(recStream);
    rec.ondataavailable = e => { if (e.data?.size) recChunks.push(e.data); };
    rec.onstop = async () => {
      // 不是我们停的（麦克风被别的程序占了、设备拔了）：把录音的样子收掉，不然按钮一直红着
      if (micBtn.dataset.rec) stopRec();
      const blob = new Blob(recChunks, { type: rec?.mimeType || mime || 'audio/webm' });
      rec = null; recChunks = [];
      if (blob.size < 200) { voiceFlush(); return; }
      await transcribe(blob);
    };
    rec.start();
    sendAfterRec = false;
    startWave(recStream);
    micBtn.dataset.rec = '1'; setPhase(phase);
    recAt = Date.now();
    if (recTime) {
      recTime.textContent = '0:00';
      recTime.hidden = false;
      recTimer = setInterval(() => {
        const s = Math.max(0, Math.floor((Date.now() - recAt) / 1000));
        recTime.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      }, 500);
    }
  } catch { stopRec(); if (!androidListen()) alert('没有麦克风权限'); }
};

// 点开对话或附件里的图片：全屏黑底大图预览
const viewer = $('viewer'), viewerImg = $('viewer-img');
function openViewer(src) { if (!viewer || !viewerImg || !src) return; viewerImg.src = src; viewer.hidden = false; }
function closeViewer() { if (!viewer || viewer.hidden) return false; viewer.hidden = true; if (viewerImg) viewerImg.src = ''; return true; }
if (viewer) {
  viewer.onclick = e => { if (e.target === viewer) closeViewer(); };
  $('viewer-close').onclick = () => closeViewer();
}
for (const area of [log, pics]) {
  area?.addEventListener('click', e => {
    const img = e.target.closest?.('img.pic, .thumb img, .pic img');
    if (img?.src) { e.preventDefault(); openViewer(img.src); return; }
    const fl = e.target.closest?.('a.filelink, .thumb.doc[data-file]');
    if (fl?.dataset.file) {
      e.preventDefault();
      const p = fl.dataset.file;
      const title = fl.title?.trim() || fl.textContent.trim() || p.replace(/#.*$/, '').split('/').pop() || p;
      const url = `/raw/catbox/tabs/file/index.html?path=${encodeURIComponent(p)}`;
      if (window.parent && window.parent !== window) window.parent.postMessage({ catbox: 'popup', title, url }, '*');
      else window.open(url, '_blank', 'noopener');
    }
  });
}
window.catboxChatBack = () => {
  if (closeViewer()) return true;
  if (!pop.hidden) { closePop(false); return true; }
  if (sure?.open) { sure.close('no'); return true; }
  return false;
};

// 手机窄屏下：iframe 内左右轻滑穿透给外壳切换三栏（项目 ↔ 对话 ↔ 界面），避开横向可滚区域与输入控件
if (window.parent && window.parent !== window) {
  let sx = 0, sy = 0, st = 0, skip = false, lefts = new Map();
  // 能左右滚的（宽表格、长代码）：按手指按下那一刻的位置算——滑到头时这一滑本来就是在滚它，不再顺带切栏
  const scrollers = node => {
    const out = [];
    for (let p = node; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      if (p.scrollWidth > p.clientWidth + 4 && /^(auto|scroll)$/.test(getComputedStyle(p).overflowX)) out.push(p);
    }
    return out;
  };
  const canScrollX = (node, dx) => {
    for (let p = node; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(p.tagName) && p.type === 'range') return true;
    }
    for (const p of scrollers(node)) {
      const left = lefts.has(p) ? lefts.get(p) : p.scrollLeft;
      if (Math.abs(p.scrollLeft - left) > 2) return true;
      if (dx > 0 && left > 2) return true;
      if (dx < 0 && left + p.clientWidth < p.scrollWidth - 2) return true;
    }
    return false;
  };
  document.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || !viewer.hidden || !pop.hidden) { skip = true; return; }
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY; st = Date.now(); skip = false;
    lefts = new Map(scrollers(e.target).map(p => [p, p.scrollLeft]));
  }, { passive: true });
  document.addEventListener('touchend', e => {
    if (skip || !e.changedTouches.length) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - sx, dy = t.clientY - sy, dt = Date.now() - st;
    if (dt > 550 || Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
    if (canScrollX(e.target, dx)) return;
    window.parent.postMessage({ catbox: 'swipe', dir: dx > 0 ? 'prev' : 'next' }, '*');
  }, { passive: true });
}
window.catboxBooted?.();
// 存在这台设备上的记录（见 keepItems）：电脑那边还没推来整份就先画出来
if (items.length && !joined) { cover.hidden = true; drawAll(); }
