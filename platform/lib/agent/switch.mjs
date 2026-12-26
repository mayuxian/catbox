// 一段对话换 Agent、换模型：对话页输入框下面选（/api/talk/model），记进这一段自己的记录，同时成为以后新对话的默认。
// 换的是 Agent（Claude ↔ Codex ↔ Antigravity）一律在当前目录新开一段，以本地对话记录（.catbox/history/）为唯一真相源写交接稿，不再停放复接旧会话。
// 读对话：从对话服务要整段（/api/agent/snapshot，哪个 Agent 都行）；终端方式的 Claude 读 ~/.claude/projects，Codex 读 ~/.codex/sessions。
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { IMAGE_AGENTS, IMAGE_NAMES, claudeDefaultModel, localImageReady } from './agents.mjs';
import { agentEnv } from './proc.mjs';
import { createUsage } from './usage.mjs';
import { HISTORY_CHARS, LEVELS, claudeWork, codexWork, handoffCommand, handoffPrompt, handoffText, itemsWork, latestCodex, transcript, work } from './handoff.mjs';
import { spawnCommand, openAgentLogin } from '../os.mjs';
import { readJson, writeJson } from './jsonfile.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
// 保留厂商已经给出的版本名；只有编号里的版本明确时才补到名称里。
export function modelVersionName(id, name) {
  const family = /^(?:(?:claude-(?:fable|opus|sonnet|haiku)|gemini|gpt|step|glm)-|(?:deepseek|kimi|mimo|minimax)-[vkm])(\d+(?:[.-]\d{1,2})?)(?=$|[-_:])/i.exec(id);
  const version = family?.[1].replace('-', '.');
  if (!version) return name;
  const shown = name.match(/\d+(?:\.\d+)?/g) || [];
  if (shown.includes(version)) return name;
  if (/^gemini /i.test(name) && !shown.length) return name.replace(/^gemini /i, prefix => `${prefix}${version} `);
  return `${name} · ${version}`;
}

// 清单读不到时，只列当前对话和全局设置里已经确认的模型与强度。
function savedModels(efforts, ...tunes) {
  const list = new Map();
  for (const t of tunes) {
    if (typeof t?.model !== 'string' || !t.model) continue;
    const saved = list.get(t.model) || { id: t.model, efforts: [] };
    if (efforts.includes(t.effort) && !saved.efforts.includes(t.effort)) saved.efforts.push(t.effort);
    list.set(t.model, saved);
  }
  return [...list.values()];
}

const LOGIN_CMD = { claude: ['claude', ['auth', 'login']], codex: ['codex', ['login']] };

// agents：createAgents 造的；chat：{ term(接口, { method, id, body }) 调对话服务, ensure(id) 把这一段开起来, logFor(id) 终端方式的 Claude 记录文件 }；
// store：每段对话的记录（resolve、find、setHandoff、doneHandoff、parkedOf、ownAgent、ownTunes、setAgent、setTune）；dir：交接稿存哪
export function createSwitch({ agents, chat, store: edit, dir, codexRoot, wait = 1500, holdMs = 30000, usage = null, pendingFile = '', claudeNames = async () => ({}), onUsageChange = null, localImage = localImageReady, limits = null }) {
  usage ||= createUsage({ onFresh: agent => onUsageChange?.(agent) });
  let limitsRef = limits;
  const bindLimits = l => { limitsRef = l; };
  const loginJobs = new Map();
  function startLogin(agent) {
    if (agent === 'muse' || agent === 'grok') {
      if (process.env.CATBOX_STAGING || process.env.CATBOX_TEST || process.env.NODE_TEST_CONTEXT) throw new Error('试用版不启动真实登录');
      return openAgentLogin(agent, agentEnv());
    }
    const cmd = LOGIN_CMD[agent];
    if (!cmd) throw new Error('这个 Agent 不支持命令行一键登录');
    if (loginJobs.has(agent)) return { ok: true, agent, running: true };
    const [bin, args] = cmd;
    const child = spawnCommand(bin, args, { cwd: tmpdir(), env: agentEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const tm = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* 忽略 */ } }, 5 * 60000);
    loginJobs.set(agent, child);
    const done = code => {
      clearTimeout(tm);
      if (loginJobs.get(agent) === child) loginJobs.delete(agent);
      if (code === 0) {
        usage.invalidate?.(agent);
        onUsageChange?.(agent);
      }
    };
    child.once('exit', code => done(code));
    child.once('error', () => done(1));
    return { ok: true, agent, started: true };
  }
  // 一个会话现在这段对话：读出来的东西和它在底下那个 Agent 里的会话编号（按换之前的 Agent 读）
  async function read(s, from) {
    const where = await edit.resolve(s.id);
    const cwd = where?.cwd || '';
    if (s.kind === 'chat') {
      const r = await chat.term('agent/snapshot', { id: s.id }).catch(() => null);
      const j = r?.ok ? await r.json() : null;
      return { cwd, native: j?.native || s.native || '', ...itemsWork(j?.items) };
    }
    if (!where) return { cwd, native: '', ...work() };
    if (from === 'claude') {
      const f = await chat.logFor(s.id);
      return { cwd, native: f ? path.basename(f, '.jsonl') : '', ...claudeWork(f ? await readFile(f, 'utf8').catch(() => '') : '') };
    }
    if (from === 'codex') { const w = codexWork(await latestCodex(cwd, codexRoot)); return { ...w, cwd, native: w.id }; }
    return { cwd, native: '', ...work() };
  }
  async function open() {
    const r = await chat.term('sessions').catch(() => null);
    return r?.ok ? ((await r.json()).sessions || []).map(s => ({ ...s, kind: s.kind || 'term' })) : [];
  }
  // 把一段对话从 before 交给 shell：以本地完整对话记录为唯一真相源写交接稿，一律在当前目录新开一段，不再停放复接旧会话
  async function handOver({ id, phase }, item, w, before, shell, fromName, toName) {
    // dir 可以是函数：每一段的交接稿存在它自己的目录里
    const into = typeof dir === 'function' ? await dir(id) : dir;
    await mkdir(into, { recursive: true });
    const base = path.join(into, `${id.replace(/[^\w.-]/g, '_')}-${Date.now()}`), file = `${base}.md`, history = `${base}.history.md`;
    const all = transcript(w.turns, fromName, HISTORY_CHARS);
    if (w.turns.length) await writeFile(history, `# ${item?.title || item?.project} · 和 ${fromName} 的全部原话\n\n${all.text}\n`);
    await writeFile(file, handoffText({ from: fromName, to: toName, project: item?.title || item?.project, cwd: w.cwd, turns: w.turns, files: w.files, commands: w.commands, history, back: false, earlier: [], cut: phase === 'run' || phase === 'ask' }));
    const cli = shell.id === 'claude' ? randomUUID() : '';
    // 换 Agent 不替用户立刻自动发消息：交接稿放进 handoff，等用户下一次说话时随那句一起带给新 Agent
    const go = '';
    await edit.setHandoff(id, { to: shell.id, command: handoffCommand(shell, file, cli, ''), prompt: handoffPrompt(file), cli, file, resume: '', go });
  }
  // 收掉这一段，照库里记的（新 Agent、交接、模型强度）再开；换 Agent 时后台秒开（bg: true），不等 1.5s，用户立刻可继续发消息。
  // 正在干活（whenIdle）或后台还等着东西（whenFree）：对话服务不收，等跑完再换过去，绝不终止正在运行的对话。
  const holding = new Map();
  const pendingMoves = new Map();
  // 每段对话最近一次要换的序号：等着换的时候又改了主意，前一次问完回来发现序号变了就作罢
  const turns = new Map();
  const nextTurn = id => { const n = (turns.get(id) || 0) + 1; turns.set(id, n); return n; };
  // 等着换的落盘：只重启主服务时接着等（resume）
  let saving = Promise.resolve();
  const savePending = () => {
    if (!pendingFile) return saving;
    const all = Object.fromEntries([...pendingMoves].map(([id, { to, model, effort, label, say }]) => [id, { to, model, effort, label, say }]));
    return (saving = saving.then(() => writeJson(pendingFile, all)).catch(e => console.error(`等着换的 Agent 没记上：${e.message || e}`)));
  };
  function dropHold(id) {
    if (holding.has(id)) { clearTimeout(holding.get(id)); holding.delete(id); }
    if (pendingMoves.has(id)) { clearTimeout(pendingMoves.get(id).timer); pendingMoves.delete(id); void savePending(); }
  }
  function cancelHold(id, notify = true) {
    nextTurn(id);
    dropHold(id);
    if (notify) void chat.term('agent/switching', { method: 'POST', id, body: { clear: true } }).catch(() => {});
  }
  const goOn = label => `已换成 ${label}，接着刚才没做完的事继续做。`;
  async function sayAfterLimit(id, text) {
    await limitsRef?.clear?.(id).catch?.(() => {});
    const stepMs = wait ? Math.min(wait, 1500) : 20;
    for (let i = 0; i < 10; i++) {
      await chat.ensure?.(id).catch(() => null);
      const r = await chat.term('agent/send', { method: 'POST', id, body: { text } }).catch(() => null);
      if (r?.ok) return true;
      await sleep(stepMs);
    }
    return false;
  }
  async function reopen(id, handed, { bg = false, label = '', say = '', turn = nextTurn(id) } = {}) {
    const r = await chat.term('close', { method: 'POST', id, body: { whenFree: true, whenIdle: true, ...(label ? { label } : {}) } }).catch(() => null);
    const res = await r?.json?.().catch(() => null);
    if (res?.held) {
      if (turns.get(id) !== turn) return { held: false, dropped: true };
      if (holding.has(id)) clearTimeout(holding.get(id));
      const delay = res.reason === 'run' ? Math.min(holdMs, 2000) : holdMs;
      const t = setTimeout(() => { holding.delete(id); reopen(id, handed, { bg: true, label, say, turn }).catch(e => console.error(`换过去没成（${id}）：${e.message || e}`)); }, delay);
      t.unref?.();
      holding.set(id, t);
      return { held: true, reason: res.reason || 'bg' };
    }
    if (!bg && wait) await sleep(wait);
    const ok = await chat.ensure(id, true, { bg });
    if (!ok.ok) throw new Error(ok.error || `开不起来（${ok.status}）`);
    if (handed) await edit.doneHandoff(id);
    const said = say ? await sayAfterLimit(id, say) : false;
    onUsageChange?.('models');
    return { held: false, said };
  }
  const nameOf = async id => ((await agents.names()).find(a => a.id === id) || {}).name || id;
  // 一段对话现在用的 Agent（这一段自己选的，没选跟默认）
  const shellOf = async id => agents.shell(await edit.ownAgent(id), await edit.ownTunes(id));
  // 只换这一段对话的 Agent：正在干活或后台有任务时不终止，等跑完再读最新对话写交接稿并切过去；回 { agent, moved, held? }
  // say：换好以后替用户说的那句（额度用完接着做）
  async function move(id, to, { model = '', effort = '', label = '', say = '', onlyIdle = false } = {}) {
    if (onlyIdle && (holding.has(id) || pendingMoves.has(id))) return { held: true };
    const turn = nextTurn(id);
    const item = await edit.find(id);
    if (!item) throw new Error('清单里没有这一条');
    if (!(await agents.names()).some(a => a.id === to)) throw new Error('没有这个 Agent');
    const before = await shellOf(id);
    if (before.id === to) { cancelHold(id); await edit.setAgent(id, to); return { agent: to, moved: false }; }
    const targetLabel = label || await nameOf(to);
    // 先问对话服务现在能不能收（dry: true）：正在干活或后台在等就不中断、也不提前写残缺交接稿，等跑完再切
    const probe = await chat.term('close', { method: 'POST', id, body: { whenFree: true, whenIdle: true, dry: true, ...(onlyIdle ? { silent: true } : {}), label: targetLabel } }).catch(() => null);
    const probed = await probe?.json?.().catch(() => null);
    if (turns.get(id) !== turn) return { agent: before.id, moved: false, dropped: true };
    if (onlyIdle && (!probe?.ok || !probed || probed.held)) return { held: true };
    if (probed?.held) {
      if (holding.has(id)) { clearTimeout(holding.get(id)); holding.delete(id); }
      const prev = pendingMoves.get(id);
      if (prev) clearTimeout(prev.timer);
      const delay = probed.reason === 'run' ? Math.min(holdMs, 2000) : holdMs;
      const entry = { to, model, effort, label: targetLabel, say, timer: null };
      entry.timer = setTimeout(() => {
        if (pendingMoves.get(id) !== entry) return;
        move(id, to, { model, effort, label: targetLabel, say }).catch(e => console.error(`换过去没成（${id}）：${e.message || e}`));
      }, delay);
      entry.timer.unref?.();
      pendingMoves.set(id, entry);
      void savePending();
      return { agent: before.id, moved: false, held: true, reason: probed.reason || 'bg', pending: { agent: to, model, effort, label: targetLabel, reason: probed.reason || 'bg' } };
    }
    dropHold(id);
    void chat.term('agent/switching', { method: 'POST', id, body: { label: targetLabel, state: 'switching' } }).catch(() => {});
    const s = (await open()).find(x => x.id === id) || { id, kind: 'chat' };
    // 换之前先把对话读出来（读法跟着原来的 Agent）
    const w = await read(s, before.id).catch(() => ({ cwd: '', native: '', ...work() }));
    await edit.setAgent(id, to);
    if (model || onlyIdle) await edit.setTune(id, to, { model, effort });
    await handOver(s, item, w, before, await shellOf(id), await nameOf(before.id), await nameOf(to));
    const rr = await reopen(id, true, { bg: true, label: targetLabel, say, turn });
    return { agent: to, moved: !rr?.held, ...(rr?.said ? { said: true } : {}), ...(rr?.held ? { held: true, reason: rr.reason } : {}) };
  }
  // 主服务起来时：上次还等着换的接着换；换不成的把对话里「等待切换」的提示收掉
  async function resume() {
    if (!pendingFile) return;
    for (const [id, x] of Object.entries((await readJson(pendingFile, {})) || {})) {
      if (pendingMoves.has(id) || !x?.to) continue;
      await move(id, x.to, x).catch(e => { console.error(`接着换没成（${id}）：${e.message || e}`); cancelHold(id); });
    }
    await savePending();
  }
  // 只换这一段的模型、强度（Agent 不变）：记进库，收掉照原来那段接着开；回 { agent, tune }
  async function retune(id, want) {
    if (!(await edit.find(id))) throw new Error('清单里没有这一条');
    const agent = (await shellOf(id)).id, { models } = await agents.choices(agent);
    const model = String(want.model || ''), known = models.find(m => m.id === model);
    if (model && models.length && !known) throw new Error('没有这个模型');
    // 这个模型不能选的强度不给（agy 给了对不上会报错）
    const effort = known && !known.efforts.includes(want.effort) ? '' : String(want.effort || '');
    await edit.setTune(id, agent, { model, effort });
    await reopen(id, false);
    return { agent, tune: { model, effort } };
  }
  // 先选 Agent、再选它下面的模型：各个 Agent 能用的模型列成一张清单（按 Agent 分组）。回 [{ agent, group: Agent 名字, model, name, efforts }]
  async function catalog({ includeHidden = false, keep = null, tunes = null } = {}) {
    const hidden = includeHidden ? new Set() : new Set((await agents.hiddenModels?.().catch(() => [])) || []);
    const claudeModels = await claudeNames().catch(() => ({}));
    const savedTunes = tunes ?? (await agents.lastTunes?.().catch(() => ({})) || {});
    const out = [];
    for (const a of await agents.names()) {
      const { models: found, efforts } = await agents.choices(a.id);
      const models = found.length ? found : savedModels(efforts, keep?.agent === a.id ? keep : null, savedTunes[a.id]);
      // 拿不到模型清单的（自定义的，或装了但还没跑过一次、清单还没生成的，比如新装的 Codex）也列一项「默认」：
      // 不然选单里没有这一家，这段明明在用它，输入框底下却落到排第一的那家、写「默认模型」
      if (!models.length) {
        const key = `${a.id}:`;
        const isKeep = keep && keep.agent === a.id && !keep.model;
        if (includeHidden || !hidden.has(key) || isKeep) {
          out.push({ agent: a.id, group: a.name || a.id, model: '', name: '默认', efforts: a.builtin === false ? [] : efforts || [] });
        }
        continue;
      }
      for (const m of models) {
        const key = `${a.id}:${m.id}`;
        const isKeep = keep && keep.agent === a.id && keep.model === m.id;
        if (!includeHidden && hidden.has(key) && !isKeep) continue;
        const name = a.id === 'claude' && /^[a-z]+$/.test(m.id)
          ? claudeModels[m.id] || `${m.id[0].toUpperCase()}${m.id.slice(1)}`
          : modelVersionName(m.id, m.name || m.id);
        out.push({ agent: a.id, group: a.name || a.id, model: m.id, name, efforts: Array.isArray(m.efforts) ? m.efforts : efforts || [] });
      }
    }
    return out;
  }
  // 这一段现在用的模型：自己选过的，没选跟设置；Claude 没写模型的照 Claude 自己设置里的
  async function current(id) {
    const shell = await shellOf(id);
    let model = shell.tune?.model || '';
    if (!model && shell.id === 'claude') model = claudeDefaultModel().replace(/\[1m\]$/, '');
    return { agent: shell.id, model, effort: shell.tune?.effort || '' };
  }
  // 手动选的就是以后的默认（新开的对话、后台一次性的活都用它）。换默认之前，开着的、没自己选过的几段钉在原来的默认上，不跟着换
  async function makeDefault(agent, model, effort) {
    const was = await agents.shell(), wasTune = { model: was.tune?.model || '', effort: was.tune?.effort || '' };
    if (was.id === agent && wasTune.model === model && wasTune.effort === effort) return false;
    for (const s of await open()) {
      if (await edit.ownAgent?.(s.id)) continue;
      await edit.setAgent(s.id, was.id);
      await edit.setTune(s.id, was.id, wasTune);
    }
    await agents.save({ current: agent, tune: { [agent]: { model, effort } } });
    return true;
  }
  // 选 Agent、模型、强度：同一个 Agent 的尽量当场换，跨 Agent 的走交接（见 move）；
  // 正在运行绝不终止当前回复；如果上一次是因为额度/流量用完而停止的，换完模型立刻自动接着做。
  async function choose(id, want) {
    if (!(await edit.find(id))) throw new Error('清单里没有这一条');
    const beforeCur = await current(id);
    const entry = (await catalog({ keep: beforeCur })).find(m => m.agent === want.agent && m.model === want.model);
    if (!entry) throw new Error('没有这个模型');
    const effort = entry.efforts.includes(want.effort) ? want.effort : '';
    const before = beforeCur.agent;
    const curSession = (await open()).find(x => x.id === id);
    const wasLimit = Boolean((curSession?.limit && curSession.phase !== 'run') || (!curSession && await limitsRef?.isLimited?.(id).catch(() => false)));
    const modelChanged = before !== entry.agent || beforeCur.model !== entry.model;
    const shouldResume = wasLimit && modelChanged;
    const shortLabel = `${entry.name}${effort ? `，强度${LEVELS[effort] || effort}` : ''}`;
    const fullLabel = `${entry.group} ${shortLabel}`;
    if (before !== entry.agent && !(await edit.ownAgent?.(id))) {
      await edit.setAgent(id, before);
      await edit.setTune(id, before, { model: beforeCur.model, effort: beforeCur.effort });
    }
    const defaultChanged = await makeDefault(entry.agent, entry.model, effort);
    if (before !== entry.agent) {
      const moved = await move(id, entry.agent, { model: entry.model, effort, label: fullLabel, say: shouldResume ? goOn(fullLabel) : '' });
      if (moved.held && defaultChanged) onUsageChange?.('models');
      return { ...moved, model: entry.model, effort, resumed: shouldResume && !moved.held };
    }
    cancelHold(id, pendingMoves.has(id));
    await edit.setTune(id, entry.agent, { model: entry.model, effort });
    // 同一个 Agent：开着的对话当场换，页面不动（live）；没开着、或者是终端方式的才收掉重开
    const r = await chat.term('agent/retune', { method: 'POST', id, body: { model: entry.model, effort, label: shortLabel } }).catch(() => null);
    if (r?.ok) {
      if (shouldResume) await sayAfterLimit(id, goOn(fullLabel));
      if (defaultChanged) onUsageChange?.('models');
      return { agent: entry.agent, model: entry.model, effort, moved: false, live: true, resumed: shouldResume };
    }
    const rr = await reopen(id, false, { label: fullLabel, say: shouldResume ? goOn(fullLabel) : '' });
    if (rr?.held && defaultChanged) onUsageChange?.('models');
    return { agent: entry.agent, model: entry.model, effort, moved: false, ...(rr?.held ? { held: true, reason: rr.reason } : {}), resumed: shouldResume && !rr?.held };
  }
  // 生图用哪家与模型：每家使用设置页单选确定的生图模型与质量
  async function imageOf(id) {
    const names = new Map([...(await agents.names()).map(a => [a.id, a.name]), ...Object.entries(IMAGE_NAMES).filter(([k]) => k !== 'local' || localImage())]);
    const talk = await current(id);
    const options = await Promise.all(IMAGE_AGENTS.filter(a => names.has(a)).map(async a => {
      const cur = await agents.image(talk.agent, a);
      const eff = cur.effort || 'high';
      return { key: `${a}:${cur.model || ''}:${eff}`, agent: a, vendorName: names.get(a), model: cur.model || '', effort: eff, modelLabel: cur.model || '', name: names.get(a) };
    }));
    const own = (await edit.ownImage?.(id)) || '';
    const ownAg = own.split(':')[0];
    const matchedOwn = own ? (options.find(o => o.key === own) || options.find(o => o.agent === ownAg)) : null;
    const defImg = await agents.image(talk.agent, '');
    const pickOpt = matchedOwn || options.find(o => o.agent === defImg.id) || options[0];
    const img = await agents.image(talk.agent, pickOpt ? pickOpt.agent : '');
    const eff = img.effort || 'high';
    const key = `${img.id}:${img.model || ''}:${eff}`;
    return { key, agent: img.id, name: pickOpt?.name || names.get(img.id) || img.id, model: img.model || '', effort: eff, command: img.command || '', own: !!matchedOwn, options };
  }
  async function handle({ req, url, send, body, remote }) {
    const p = url.pathname.replace(/^\/api\/talk(\/|$)/, '/api/chat$1');
    // 生图用哪家：GET ?id= 回这一段的（Agent 生图之前读）；POST { id, agent } 选（支持 "agent" 或 "agent:model:effort"），空的是回到设置里的
    if (p === '/api/chat/image' && req.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      if (!(await edit.find(id))) { send(404, { error: '没有这个对话' }); return true; }
      const { options, ...now } = await imageOf(id);
      send(200, url.searchParams.has('options') ? { ...now, options } : now);
      return true;
    }
    if (p === '/api/chat/image' && req.method === 'POST') {
      const j = (await body()) || {}, id = String(j.id || ''), want = String(j.key || j.agent || '');
      if (!(await edit.find(id))) { send(400, { error: '没有这个对话' }); return true; }
      const opts = (await imageOf(id)).options;
      const wantAg = want.split(':')[0];
      const hit = want ? (opts.find(o => o.key === want) || opts.find(o => o.agent === wantAg)) : null;
      if (want && !hit) { send(400, { error: '这一家不会生图' }); return true; }
      await edit.setImage(id, hit ? hit.agent : '');
      send(200, await imageOf(id));
      return true;
    }
    // 对话页底下的 Agent 和模型按钮：GET ?id= 回能选的和这一段现在用的；POST { id, agent, model, effort } 换
    if (p === '/api/chat/model' && req.method === 'GET') {
      const id = url.searchParams.get('id') || '';
      const cur = await current(id);
      // 当前对话的配置在 cur。切换厂商时，各对话共用各家最近确认的模型和强度。
      const tunes = await agents.lastTunes?.().catch(() => ({})) || {};
      send(200, { models: await catalog({ keep: cur, tunes }), tunes, ...cur });
      return true;
    }
    if (p === '/api/agents/models' && req.method === 'GET') {
      const [all, hidden] = await Promise.all([catalog({ includeHidden: true }), agents.hiddenModels?.() || []]);
      const hset = new Set(hidden);
      send(200, { models: all.map(m => ({ ...m, enabled: !hset.has(`${m.agent}:${m.model}`) })), hidden });
      return true;
    }
    if (p === '/api/agents/models' && req.method === 'POST') {
      const j = (await body()) || {};
      const hidden = Array.isArray(j.hidden) ? j.hidden : [];
      await agents.save({ hiddenModels: hidden });
      onUsageChange?.('models');
      send(200, { ok: true, hidden: await agents.hiddenModels?.() || [] });
      return true;
    }
    if (p === '/api/agent/check-login' && req.method === 'POST') {
      const { agent } = await body();
      if (!['muse', 'grok'].includes(agent)) { send(400, { error: '未知登录方式' }); return true; }
      usage.invalidate?.(agent);
      const authNeeded = await usage.authNeeded(agent);
      const connected = !authNeeded && !!(await usage.connected?.(agent));
      if (!authNeeded) { agents.refreshModels?.(); onUsageChange?.('models'); }
      send(200, { authNeeded, connected });
      return true;
    }
    if (p === '/api/chat/usage' && req.method === 'GET') {
      const agent = url.searchParams.get('agent') || '', many = (url.searchParams.get('models') || '').split(',').filter(Boolean).slice(0, 40);
      try {
        const windows = await usage.forModel(agent, url.searchParams.get('model') || '');
        const byModel = Object.fromEntries(await Promise.all(many.map(async m => [m, await usage.forModel(agent, m)])));
        const authNeeded = !!(await usage.authNeeded?.(agent));
        send(200, { windows, byModel, authNeeded });
      } catch (e) { send(200, { windows: [], byModel: {}, authNeeded: false, error: String(e.message || e).slice(0, 200) }); }
      return true;
    }
    const answer = async run => { const j = (await body()) || {}; try { send(200, await run(j)); } catch (e) { send(400, { error: String(e.message || e).slice(0, 200) }); } return true; };
    if (p === '/api/agent/login' && req.method === 'POST') {
      return answer(j => startLogin(String(j.agent || '')));
    }
    if (p === '/api/chat/model' && req.method === 'POST') return answer(j => choose(String(j.id || ''), { agent: String(j.agent || ''), model: String(j.model || ''), effort: String(j.effort || '') }));
    return false;
  }
  return { move, resume, retune, choose, catalog, current, handle, usage, bindLimits };
}
