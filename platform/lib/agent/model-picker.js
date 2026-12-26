// 选模型的那张卡（Agent / 模型 / 思考强度三栏 + 额度圆环 + 底下额度条）：对话框选模型（chat.js）和设置里「选备用模型」（apps/settings/fallback.html）共用这一份。
// 样子在 model-picker.css。用法：window.catboxPicker.card({ models, draft, usage, loaded, ... }) 回一个 .mp-card；draft 是 { agent, model, effort }，点了就改它再调 onChange 重画。
(() => {
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const EFFORT = { minimal: '最小', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极致' };
  // 界面是英文时额度那一行的时长、星期直接写英文（这几处是拼出来的，对照表接不住）
  const en = () => window.catboxLang === 'en';
  const WEEK_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'], WEEK_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const WEEK = WEEK_ZH;
  const weekday = d => (en() ? WEEK_EN : WEEK_ZH)[d.getDay()];
  const clock = d => { const h = d.getHours(), m = d.getMinutes(); return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`; };
  const WINDOW_MS = { five: 5 * 3600e3, week: 7 * 86400e3, model: 7 * 86400e3 };
  function resetIn(ms) {
    const diff = Number(ms || 0) - Date.now();
    if (diff <= 0) return '';
    if (diff < 60000) return '即将';
    const mins = Math.ceil(diff / 60000);
    if (mins < 60) return `${mins} 分钟后`;
    const hrs = Math.floor(mins / 60), remM = mins % 60;
    if (hrs < 24) return `${hrs} 小时${remM ? ` ${remM} 分` : ''}后`;
    const days = Math.floor(hrs / 24), remH = hrs % 24;
    return `${days} 天${remH ? ` ${remH} 小时` : ''}后`;
  }
  function resetLabel(key, resetAt) {
    if (!resetAt) return '';
    const t = new Date(resetAt);
    const when = key === 'week' || key === 'model' ? `${weekday(t)} ${clock(t)}` : clock(t);
    if (en()) { const left = resetShort(resetAt); return left ? `in ${left} (resets ${when})` : `resets ${when}`; }
    const left = resetIn(resetAt);
    return left ? `${left}（${when} 恢复）` : `${when} 恢复`;
  }
  function resetShort(ms) {
    const diff = Number(ms || 0) - Date.now();
    if (diff <= 0) return '';
    const [d, h, m, soon] = en() ? ['d', 'h', 'm', 'soon'] : ['天', '时', '分', '即将'];
    if (diff < 60000) return soon;
    const mins = Math.ceil(diff / 60000);
    if (mins < 60) return `${mins}${m}`;
    const hrs = Math.floor(mins / 60), remM = mins % 60;
    if (hrs < 24) return `${hrs}${h}${remM ? `${remM}${m}` : ''}`;
    const days = Math.floor(hrs / 24), remH = hrs % 24;
    return `${days}${d}${remH ? `${remH}${h}` : ''}`;
  }
  // 额度：一个圆，外圈 5 小时（一道环），里面紧挨着是每周（实心扇形），圈的长短是还剩多少；颜色看剩的比例除以时间剩的比例（paceColor）：0 红、2/3 黄、相等绿、两倍及以上 #00ff99
  // 生图只知道能不能用（Antigravity）：能用一个绿点，用完了红点，悬停看几点恢复
  function dotOf(w) {
    const out = w.left != null && w.left <= 0, rl = out ? resetLabel('image', w.resetAt) : '';
    const tip = out ? `${w.label}用完了${rl ? ` · ${rl}` : ''}` : `${w.label}能用`;
    const d = el('span', `qdot ${out ? 'out' : 'ok'}`);
    d.dataset.tip = tip; d.setAttribute('role', 'img'); d.setAttribute('aria-label', tip);
    return d;
  }
  // 额度颜色看「剩的比例」除以「这一段时间剩的比例」（r）：一眼看出该省还是能烧。
  // r = 0 红，2/3 黄，1 绿，2 及以上 #00ff99，中间平滑过渡（0～1 按色相走红→黄→绿；1～2 由绿混到 #00ff99）。
  // 不知道几点恢复就退回只看剩多少；用完了一律红
  const GREEN = 145, YELLOW = 90, RED = 25, PLENTY = '#00ff99', MID = 2 / 3;
  const mix = (a, b, t) => a + (b - a) * Math.max(0, Math.min(1, t));
  // 这一段剩的比例除以时间剩的比例；不知道几点恢复给 null
  function paceRatio(w, key) {
    const left = Math.max(0, Math.min(100, Number(w.left) || 0));
    const until = Number(w.resetAt || 0) - Date.now(), whole = WINDOW_MS[key];
    if (!whole || !w.resetAt || until <= 0 || until > whole) return null;
    return left / ((until / whole) * 100);
  }
  // 红→黄→绿那一段的色相（r 到 1 为止）
  function paceHue(w, key) {
    const left = Math.max(0, Math.min(100, Number(w.left) || 0));
    if (left <= 0) return RED;
    const r = paceRatio(w, key);
    if (r == null) return Math.round(RED + left * 1.2);
    if (r >= MID) return Math.round(mix(YELLOW, GREEN, (r - MID) / (1 - MID)));
    return Math.round(mix(RED, YELLOW, r / MID));
  }
  function paceColor(w, key) {
    const base = `oklch(0.72 0.17 ${paceHue(w, key)})`;
    const left = Math.max(0, Math.min(100, Number(w.left) || 0)), r = left > 0 ? paceRatio(w, key) : null;
    if (r == null) return base;
    // 按取整后的百分比判：差一点点到 1 或 2 的（时间走了几毫秒）不画成「混 0%」「混 100%」
    const pct = Math.round((r - 1) * 100);
    if (pct <= 0) return base;
    if (pct >= 100) return PLENTY;
    return `color-mix(in oklab, ${PLENTY} ${pct}%, ${base})`;
  }
  function ringsOf(windows) {
    const img = (windows || []).find(x => x.key === 'image');
    if (img) return [dotOf(img)];
    const r = el('span', 'ring'), tips = [];
    for (const key of ['five', 'week']) {
      let w = (windows || []).find(x => x.key === key);
      // 圆里的每周：这个模型自己的周额度和全部模型的，哪个剩得少画哪个
      for (const own of key === 'week' ? (windows || []).filter(x => x.key === 'model') : []) if (!w || own.left < w.left) w = own;
      if (!w) continue;
      const left = Math.max(0, Math.min(100, Math.round(Number(w.left) || 0)));
      const rl = resetLabel(key, w.resetAt);
      const band = el('i', key);
      band.style.setProperty('--left', `${left}%`);
      band.style.setProperty('--c', paceColor(w, w.key));
      r.append(band);
      tips.push(`${w.label}还剩 ${left}%${rl ? ` · ${rl}` : ''}`);
    }
    if (!tips.length) return [];
    if (tips.length === 1) r.classList.add('solo');
    for (const ownW of (windows || []).filter(x => x.key === 'model')) {
      if (tips.some(t => t.startsWith(ownW.label))) continue;
      const rl = resetLabel(ownW.key, ownW.resetAt);
      tips.push(`${ownW.label}还剩 ${Math.max(0, Math.min(100, Math.round(Number(ownW.left) || 0)))}%${rl ? ` · ${rl}` : ''}`);
    }
    r.dataset.tip = tips.join('\n');
    r.setAttribute('role', 'img'); r.setAttribute('aria-label', tips.join('；'));
    return [r];
  }
  // 额度条：5 小时在左半、每周（和这个模型自己的周额度）在右半；竖线是这一段时间还剩多少，条过了竖线＝用得比时间慢
  function usageLinesOf(windows) {
    const box = el('div', 'mp-qlines');
    for (const key of ['five', 'week', 'model', 'image']) {
      const w = (windows || []).find(x => x.key === key);
      if (!w) continue;
      // 生图只知道能不能用：点 + 能用 / 用完了（几点恢复），不画条
      if (key === 'image') {
        const out = w.left != null && w.left <= 0, cell = el('span', `mp-qcell ${key}`), item = el('span', 'mp-qitem');
        item.append(dotOf(w), el('b', '', w.label), document.createTextNode(` ${out ? '用完了' : '能用'}`));
        if (out && w.resetAt) { const span = resetShort(w.resetAt), at = clock(new Date(w.resetAt)); item.append(el('span', 'mp-qwhen', ` (${span ? `${span} · ` : ''}${en() ? `resets ${at}` : `${at} 恢复`})`)); }
        cell.append(item); box.append(cell); continue;
      }
      const left = Math.max(0, Math.min(100, Math.round(Number(w.left) || 0)));
      const item = el('span', 'mp-qitem');
      item.append(el('b', '', w.label), document.createTextNode(` ${left}%`));
      if (w.resetAt) {
        const t = new Date(w.resetAt);
        const when = key === 'five' || key === 'image' ? clock(t) : `${weekday(t)} ${clock(t)}`;
        const span = resetShort(w.resetAt);
        item.append(el('span', 'mp-qwhen', ` (${span ? `${span} · ` : ''}${when})`));
      }
      const bar = el('span', 'mp-qbar');
      const fill = el('i');
      fill.style.width = `${left}%`;
      fill.style.background = paceColor(w, key);
      bar.append(fill);
      const until = Number(w.resetAt || 0) - Date.now(), whole = WINDOW_MS[key];
      if (whole && w.resetAt && until > 0 && until <= whole) { const now = el('b', 'now'); now.style.left = `${(until / whole) * 100}%`; bar.append(now); }
      const cell = el('span', `mp-qcell ${key}`);
      cell.append(item, bar);
      box.append(cell);
    }
    return box;
  }
  const levelOf = (m, effort) => (effort && m?.efforts?.includes(effort) ? effort : (m?.efforts?.includes('high') ? 'high' : (m?.efforts?.[0] || '')));

  // models：[{ agent, group, model, name, efforts }]；draft：{ agent, model, effort }（点了就改它）；
  // usage(agent)：{ windows, byModel, authNeeded } 或 null；loaded：各家额度读完没有；
  // prefer(agent)：切到这一家时置顶并选中的模型、强度（{ model, effort }）；login(agent, label)：没登录时的「去登录」按钮（不给就不画）；
  // badge(agent, model)：模型右边要不要多一个小号码（选备用模型时的先后）；pickModel(m)：点模型时另有打算（不给就是选它）；
  // pickEffort(effort)：点强度时另有打算；onChange()：改了以后重画
  function card({ models, draft, usage = () => null, loaded = true, prefer = () => ({}), login = null, badge = null, pickModel = null, pickEffort = null, onChange = () => {} }) {
    const modelsOf = agent => models.filter(x => x.agent === agent);
    const agents = [...new Map(models.map(x => [x.agent, x.group])).entries()];
    const list = modelsOf(draft.agent);
    const preferred = prefer(draft.agent)?.model;
    const preferredIndex = list.findIndex(m => m.model === preferred);
    if (preferredIndex > 0) list.unshift(...list.splice(preferredIndex, 1));
    const curModel = list.find(x => x.model === draft.model) || list[0];
    if (curModel) draft.model = curModel.model;
    const efforts = curModel?.efforts?.length ? curModel.efforts : [''];
    if (!efforts.includes(draft.effort)) draft.effort = efforts.includes('high') ? 'high' : (efforts[0] || '');

    const cols = el('div', 'mp-cols');
    // 1. Agent 栏
    const cVendor = el('div', 'mp-col');
    cVendor.append(el('div', 'mp-head', 'Agent'));
    const vList = el('div', 'mp-list');
    for (const [ag, grp] of agents) {
      const b = el('button', 'mp-opt'); b.type = 'button';
      b.setAttribute('aria-selected', String(ag === draft.agent));
      const nm = el('span', 'mp-name', window.catboxT ? window.catboxT(grp) : grp); nm.translate = false;   // Agent 名字不翻，带的「(本地)」这种按对照表换
      b.append(nm);
      const info = usage(ag);
      if (info?.authNeeded && ['claude', 'codex', 'muse', 'grok'].includes(ag)) b.append(el('span', 'logintag', '未登录'));
      else { const rs = ringsOf(info?.windows); if (rs.length) { const rb = el('span', 'irings'); rb.append(...rs); b.append(rb); } }
      b.onclick = () => {
        if (draft.agent === ag) return;
        const mList = modelsOf(ag), had = prefer(ag) || {};
        const picked = mList.find(x => x.model === had.model) || mList[0];
        draft.agent = ag;
        draft.model = picked?.model || '';
        draft.effort = picked ? levelOf(picked, had.effort) : '';
        onChange();
      };
      vList.append(b);
    }
    cVendor.append(vList);
    // 2. 模型栏
    const cModel = el('div', 'mp-col');
    cModel.append(el('div', 'mp-head', '模型'));
    const mListEl = el('div', 'mp-list');
    const agInfo = usage(draft.agent);
    for (const m of list) {
      const b = el('button', 'mp-opt'); b.type = 'button';
      b.setAttribute('aria-selected', String(m.model === draft.model));
      const nm = el('span', 'mp-name', window.catboxT ? window.catboxT(m.name) : m.name); nm.translate = false;
      b.append(nm);
      const tail = el('span', 'mp-tail');
      const no = badge?.(m.agent, m.model);
      if (no) tail.append(el('span', 'mp-no', String(no)));
      const rs = ringsOf(agInfo?.byModel?.[m.model] || agInfo?.windows || []);
      if (rs.length) { const rb = el('span', 'irings'); rb.append(...rs); tail.append(rb); }
      if (tail.childNodes.length) b.append(tail);
      b.onclick = () => {
        if (pickModel) { pickModel(m); onChange(); return; }
        if (draft.model === m.model) return;
        draft.model = m.model;
        draft.effort = m.efforts?.length ? (m.efforts.includes(draft.effort) ? draft.effort : (m.efforts.includes('high') ? 'high' : m.efforts[0])) : '';
        onChange();
      };
      mListEl.append(b);
    }
    cModel.append(mListEl);
    // 3. 思考强度栏
    const cEffort = el('div', 'mp-col mp-col-sm');
    cEffort.append(el('div', 'mp-head', '思考强度'));
    const eList = el('div', 'mp-list');
    for (const ef of efforts) {
      const b = el('button', 'mp-opt'); b.type = 'button';
      b.setAttribute('aria-selected', String(ef === draft.effort));
      b.append(el('span', 'mp-name', ef ? (EFFORT[ef] || ef) : '默认'));
      b.onclick = () => {
        if (draft.effort === ef && !pickEffort) return;
        draft.effort = ef;
        pickEffort?.(ef);
        onChange();
      };
      eList.append(b);
    }
    cEffort.append(eList);
    cols.append(cVendor, cModel, cEffort);
    // 额度实时预览条
    const qBar = el('div', 'mp-quota');
    const selWins = agInfo?.byModel?.[draft.model] || agInfo?.windows || [];
    if (agInfo?.authNeeded && ['claude', 'codex', 'muse', 'grok'].includes(draft.agent)) {
      qBar.append(el('span', 'mp-qtxt', `${curModel?.group || draft.agent} 未登录`));
      if (login) qBar.append(login(draft.agent, '去登录'));
    } else if (selWins.length) qBar.append(usageLinesOf(selWins));
    else if (draft.agent === 'goose') qBar.append(el('span', 'mp-qtxt mute', '本地运行 · 无额度限制'));
    else qBar.append(loaded ? el('span', 'mp-qtxt mute', '暂无额度数据') : el('span', 'cb-loading inline'));
    const box = el('div', 'mp-card');
    box.append(cols, qBar);
    // 三栏里最多几行：调用方据此锁列表高度，切厂商不跳
    box.rows = Math.max(agents.length, ...agents.map(([ag]) => modelsOf(ag).length), ...models.map(m => (m.efforts?.length || 1)), 1);
    return box;
  }
  window.catboxPicker = { EFFORT, WEEK, clock, WINDOW_MS, paceHue, paceColor, resetLabel, dotOf, ringsOf, usageLinesOf, levelOf, card };
})();
