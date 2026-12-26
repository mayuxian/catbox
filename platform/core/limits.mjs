// 额度用完时怎么办（设置 › Agent「额度用完时」，存在 agents.json 的 onLimit）：
//   stop   停下不动，等你自己来
//   wait   停下，等额度恢复了自动说一句「接着做」（默认；恢复时间过了一分钟后就做；不知道几点恢复的先等半小时试一次，
//          试了还是没额度就把间隔翻倍（一小时、两小时……最长 8 小时），同一段对话前面报过的恢复时间还没到就照它等）
//   switch 按你勾的顺序找下一个还有额度的备用模型，交给它接着做；都没额度就退回 wait。没勾的模型绝不自动用
// 对话服务在一段对话因为额度用完停下时记下 limit（/sessions 里带 { at, resetAt }，落盘在它的 runtime/limits.json），并马上 POST /api/limits/hit 告诉这里；
// 这里每次停下只处理一回，处理过哪次、几点接着做落盘在数据目录 limit-waits.json：主服务或对话服务重启了，到点照样接着做。
// 万一通知丢了，每 10 分钟再对一遍。
import { createQuota, laterModels } from './quota.mjs';
import { readFile } from 'node:fs/promises';
import { writeText } from '../lib/agent/jsonfile.mjs';
const MISS_MS = 60e3, MISS_MAX = 30 * 60e3;
const RETRY_MS = 30 * 60e3;   // 不知道几点恢复：先等半小时试一次
const RETRY_MAX = 8 * 3600e3; // 一直没恢复：间隔翻倍，最长这么久
const TRIED_MS = 10 * 60e3;   // 试了以后这么久之内又撞上额度，算「试了还没恢复」
const AFTER_MS = 60e3;        // 恢复时间过后再等一分钟，免得卡点
// 备用模型写成 'Agent:模型|强度'（没强度不带 |）
const split = k => { const i = k.lastIndexOf('|'); return i > 0 ? [k.slice(0, i), k.slice(i + 1)] : [k, '']; };
const sleep = ms => new Promise(r => setTimeout(r, ms).unref?.());
const KEEP_MS = 7 * 86400e3;  // 处理过的记号留一周，免得重启后同一次停下又处理一回

export function createLimits({ chat, agents, switcher, store, file = '', every = 10 * 60e3, after = AFTER_MS, now = Date.now, log = line => console.error(line), alerts = null, gap = 3000 }) {
  // id → { at: 处理过的那次 limit.at, due: 几点接着做（0 = 不用等）, resetAt: 已知的恢复时间, tries: 不知道几点恢复时连着试了几回, poked: 上回去试的时间 }
  const quota = createQuota({ chat, agents, switcher, store });
  const handled = new Map();
  const timers = new Map();    // id → 等恢复的定时器
  let loop = null, loaded = null, saving = Promise.resolve();

  const load = () => (loaded ||= (async () => {
    if (!file) return;
    let j = {};
    try { j = JSON.parse(await readFile(file, 'utf8').catch(() => '{}') || '{}'); } catch { j = {}; }
    for (const [id, v] of Object.entries(j && typeof j === 'object' ? j : {})) if (v && Number(v.at) && now() - v.at < KEEP_MS) handled.set(id, { at: Number(v.at), due: Number(v.due) || 0, resetAt: Number(v.resetAt) || 0, tries: Number(v.tries) || 0, poked: Number(v.poked) || 0, miss: Number(v.miss) || 0, text: String(v.text || '') });
  })().catch(() => { loaded = null; }));
  const save = () => {
    if (!file) return saving;
    saving = saving.then(() => writeText(file, JSON.stringify(Object.fromEntries(handled)), { mode: 0o644 })).catch(e => log(`额度：记号写不进去：${e.message || e}`));
    return saving;
  };
  const mark = (id, at, due = 0, more = {}) => { const prev = handled.get(id); handled.set(id, { resetAt: 0, tries: 0, poked: 0, miss: 0, text: '', ...(prev?.at === at ? prev : {}), ...more, at, due }); return save(); };

  async function sessions() {
    const r = await chat.term('sessions').catch(() => null);
    const j = r?.ok ? await r.json().catch(() => null) : null;
    return j?.sessions || [];
  }
  // 对话开着就直接说；没开着先开起来；换 Agent 刚重开的，起好之前会被拒，多试几次
  async function say(id, text) {
    for (let i = 0; i < 10; i++) {
      await chat.ensure(id).catch(() => null);
      const r = await chat.term('agent/send', { method: 'POST', id, body: { text } }).catch(() => null);
      if (r?.ok) return true;
      await sleep(gap);
    }
    log(`额度：${id} 发不出去`);
    return false;
  }
  // 这个模型还有没有额度：查得到的看各窗口剩多少，查不到的（别家、本地）当有
  async function hasQuota(agent, model) {
    try {
      const ws = await Promise.race([switcher.usage.forModel(agent, model), sleep(20e3).then(() => [])]);
      return !ws.some(w => Number(w.left) <= 0);
    } catch { return true; }
  }
  // 到点 due 接着做；重启后照落盘的 due 重新定上（已经过了的马上做）
  function arm(id, at, due) {
    clearTimeout(timers.get(id));
    const t = setTimeout(async () => {
      timers.delete(id);
      // 对话服务重启过、这一条还没开：先开起来，它会带回落盘的额度记号
      await chat.ensure(id).catch(() => null);
      const s = (await sessions()).find(x => x.id === id);
      const had = handled.get(id) || {}, known = (had.resetAt || 0) > 0;
      // 期间你自己说过话、或者已经接着在干：不用再催
      if (s && (!s.limit || s.limit.at !== at || s.phase === 'run')) { await mark(id, at, 0, { poked: now() }); return; }
      log(`额度：${id} 到点了，接着做`);
      // 不知道几点恢复的只是去试一下，不说「恢复了」；发出去了才算完，没发出去的隔一阵再来
      if (await say(id, had.text || (known ? '额度应该恢复了，接着刚才没做完的事继续做。' : '试一下额度恢复了没有：恢复了就接着刚才没做完的事继续做。'))) await mark(id, at, 0, { poked: now(), miss: 0, text: '' });
      else await again(id, at);
    }, Math.max(0, due - now()));
    t.unref?.();
    timers.set(id, t);
  }
  // 没发出去：1 分钟后再来，每次翻倍，最多隔半小时；连着几次都不行就报给用户，照样接着试
  async function again(id, at, text = handled.get(id)?.text || '') {
    const miss = (handled.get(id)?.miss || 0) + 1, due = now() + Math.min(MISS_MAX, MISS_MS * 2 ** (miss - 1));
    await mark(id, at, due, { miss, text });
    if (miss === 3) await alerts?.report({ key: `limit:${id}:${at}`, to: id, title: '额度恢复了但没接上', text: `⚠️ 额度到点了，但「${id}」一直打不开或发不进去（可能正开在 Claude 应用里），刚才没做完的事还停着。平台会接着试；也可以自己打开那段对话说一声「接着做」。` }).catch(() => {});
    arm(id, at, due);
  }
  // prev：这段对话上一次停下的记号（处理新的一次之前取）
  async function waitFor(id, at, resetAt, prev = null) {
    // 这次没说几点恢复，但前面报过、还没到：照前面的等
    if (!resetAt && prev?.resetAt > now()) resetAt = prev.resetAt;
    // 不知道几点恢复：上回去试了、没多久又撞上，间隔翻倍
    const tries = !resetAt && prev?.poked && at - prev.poked < TRIED_MS ? (prev.tries || 0) + 1 : 0;
    const due = now() + (resetAt ? Math.max(0, resetAt - now()) + after : Math.min(RETRY_MS * 2 ** tries, RETRY_MAX));
    await mark(id, at, due, { resetAt, tries, poked: 0 });
    arm(id, at, due);
  }
  async function handOff(id, at, resetAt, fallbacks, prev = null, caps = null) {
    const cur = await switcher.current(id).catch(() => null);
    const list = await switcher.catalog({ includeHidden: true }).catch(() => []);
    const curKey = cur ? `${cur.agent}:${cur.model}` : '';
    for (const raw of caps ? laterModels(fallbacks, curKey) : fallbacks) {
      const [key, want] = split(raw);
      if (key === curKey) continue;
      const entry = list.find(m => `${m.agent}:${m.model}` === key);
      if (!entry || !(caps ? await quota.available(entry, caps) : await hasQuota(entry.agent, entry.model))) continue;
      const from = list.find(m => `${m.agent}:${m.model}` === curKey);
      const label = `${entry.group} ${entry.name}`;
      const text = `${from ? `${from.group} ${from.name}` : '刚才的模型'}额度用完了，换成 ${label} 接着做刚才没做完的事。`;
      log(`额度：${id} 换给 ${key}`);
      try {
        const effort = entry.efforts?.includes(want) ? want : '';
        await store.setTune(id, entry.agent, { model: entry.model, effort });
        if (cur?.agent === entry.agent) {
          const r = await chat.term('agent/retune', { method: 'POST', id, body: { model: entry.model, effort, label } }).catch(() => null);
          if (!r?.ok) await switcher.retune(id, { model: entry.model, effort });
        } else {
          // 后台还有任务在跑：等它跑完才换得过去，这句也等换好了由那边说；这会儿发只会又撞上旧 Agent 的额度
          const r = await switcher.move(id, entry.agent, { model: entry.model, effort, label, say: text });
          if (r?.held) return;
          if (r?.said) return;
        }
      } catch (e) { log(`额度：${id} 换 ${key} 没换成：${e.message || e}`); continue; }
      if (!(await say(id, text))) await again(id, at, text);
      return;
    }
    log(`额度：${id} 备用模型都没额度，等恢复`);
    await waitFor(id, at, resetAt, prev);
  }
  async function check() {
    await load();
    const list = await sessions();
    const { mode, fallbacks, caps } = await agents.onLimit();
    for (const s of list) {
      if (!s.limit || handled.get(s.id)?.at === s.limit.at || s.phase === 'run') continue;
      const prev = handled.get(s.id) || null;
      await mark(s.id, s.limit.at, 0);
      if (mode === 'stop') continue;
      if (mode === 'switch' && fallbacks.length) await handOff(s.id, s.limit.at, s.limit.resetAt || 0, fallbacks, prev, caps);
      else await waitFor(s.id, s.limit.at, s.limit.resetAt || 0, prev);
    }
  }
  const run = () => check().catch(e => log(`额度：${e.message || e}`));
  // 起来时：落盘里还没到点的接着定上，再对一遍
  async function resume() {
    await load();
    const cut = now() - KEEP_MS;
    for (const [id, v] of handled) if (v.at < cut) handled.delete(id); else if (v.due && !timers.has(id)) arm(id, v.at, v.due);
    await run();
  }
  // POST /api/limits/hit（对话服务在一段对话因为额度用完停下时发）：马上处理
  async function handle({ req, url, send, body, remote }) {
    if (url.pathname === '/api/limits/turn' && req.method === 'POST') {
      if (remote) { send(403, {}); return true; }
      const { id, stage } = await body();
      if (typeof id !== 'string' || !id || !['before', 'done'].includes(stage)) { send(400, {}); return true; }
      const result = await quota.turn(id, stage);
      send(result.error ? 409 : 200, result);
      return true;
    }
    if (url.pathname !== '/api/limits/hit' || req.method !== 'POST') return false;
    // 对话服务先回了这里，sessions 里也要能看到这次停下，稍等一下再对
    setTimeout(() => void run(), 500).unref?.();
    send(200, { ok: true });
    return true;
  }
  async function isLimited(id) {
    await load();
    if (handled.get(id)?.due) return true;
    const s = (await sessions()).find(x => x.id === id);
    return !!(s?.limit && s.phase !== 'run');
  }
  async function clear(id) {
    await load();
    clearTimeout(timers.get(id));
    timers.delete(id);
    const prev = handled.get(id);
    if (prev?.due) { handled.set(id, { ...prev, due: 0 }); await save(); }
  }
  return {
    check, handle, resume, isLimited, clear,
    start() { if (!loop) { void resume(); loop = setInterval(() => void run(), every); loop.unref?.(); } },
    stop() { clearInterval(loop); loop = null; for (const t of timers.values()) clearTimeout(t); timers.clear(); },
  };
}
