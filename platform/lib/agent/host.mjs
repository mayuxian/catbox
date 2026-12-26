// Agent 对话的宿主：住在终端服务那个进程里（它由应用带起来，Agent 操作电脑的权限算在应用头上），和终端会话并排。
// 一条（剪辑页左栏的一条，以后是任何应用里的一段对话）要么是对话、要么是终端，记在运行目录 agent-modes.json；默认对话。
// 接口：/api/agent/stream（SSE，先给整份、再给一条条改动）、/api/agent/snapshot（整段）、/api/agent/send、/api/agent/answer、/api/agent/stop。
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readJson, writeJson } from './jsonfile.mjs';
import { createSession, DRIVERS, FILL } from './session.mjs';
import { agentEnv } from './proc.mjs';
import { ensureOllama, LOCAL_AGENTS, LOCAL_IDLE_MS, unloadOllama } from './local.mjs';
import { createArchive } from './archive.mjs';
import { CONTINUE } from './handoff.mjs';
import { RESTARTED, takeRestartBy } from '../start-plan.mjs';

export const CUT_NOTE = '上次退出时这一轮被打断了，接着做';
import { ACP_AGENTS } from './acp-agents.mjs';
import { spawnCommand } from '../os.mjs';

// tune：给每段对话的看门参数（测试里调短）
// 各家命令行测过的版本：装的比它旧，开对话时说一句该升级了
export const TESTED = { antigravity: '1.5.11', claude: '2.1.337', codex: '0.166.0', ...Object.fromEntries(ACP_AGENTS.filter(a => a.tested).map(a => [a.id, a.tested])) };
const BINS = { antigravity: 'agy', claude: 'claude', codex: 'codex', goose: 'goose', ...Object.fromEntries(ACP_AGENTS.map(a => [a.id, a.bin])) };
const LABELS = { antigravity: 'Antigravity', claude: 'Claude', codex: 'Codex', ...Object.fromEntries(ACP_AGENTS.map(a => [a.id, a.name])) };
const older = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); return false; };
// 装的版本（读 <命令> --version 里第一个 x.y.z），读不出回空
export const cliVersion = agent => new Promise(resolve => {
  if (!BINS[agent]) return resolve('');
  let out = '';
  const c = spawnCommand(BINS[agent], ['--version'], { env: agentEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  const t = setTimeout(() => c.kill(), 8000);
  c.stdout.on('data', d => { out += d; });
  c.on('error', () => { clearTimeout(t); resolve(''); });
  c.on('close', () => { clearTimeout(t); resolve(out.match(/\d+\.\d+\.\d+/)?.[0] || ''); });
});
export function versionNote(agent, have) {
  const want = TESTED[agent];
  return have && want && older(have, want) ? `${LABELS[agent] || agent} 命令行是 ${have}，比 CatBox 测过的 ${want} 旧，出问题先升级` : '';
}

// onNative(条, Agent, 新会话编号, 目录)：底下新开了一段时报出来，由CatBox服务记下（以后按它接）
// version(Agent)：查装的版本（内置驱动默认查版本，每个 Agent 只查一次）
// 对话页能显示的本机图片：图片后缀、在给的几个目录里面（按真实路径算，软链绕不出去）
export const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const HOME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const AGENT_IMAGE_ROOTS = [
  path.join(os.homedir(), '.gemini'),
  path.join(os.homedir(), '.claude'),
  path.join(os.homedir(), '.codex'),
  os.tmpdir(),
  '/tmp',
];
export async function imageIn(want, roots) {
  if (want.startsWith('file://')) { try { want = fileURLToPath(want); } catch { return ''; } }
  if (!path.isAbsolute(want) || !IMAGE_TYPES[path.extname(want).toLowerCase()]) return '';
  // 先照字面找，没有再当成网址编码过的（空格写成 %20）找一次
  let plain = want;
  try { plain = decodeURIComponent(want); } catch { /* 名字里真有 % */ }
  const real = await realpath(want).catch(() => realpath(plain)).catch(() => '');
  if (!real || !(await stat(real).catch(() => null))?.isFile()) return '';
  for (const r of roots.filter(Boolean)) { const top = await realpath(r).catch(() => ''); if (top && (real === top || real.startsWith(top + path.sep))) return real; }
  return '';
}
// 没人看着、闲着的对话最多留这么多个热着（一个 Agent 进程两三百兆）：一口气点开二十段，超出的先收最早闲下来的，再点开从对话记录接上
export const MAX_IDLE = 3;
export function createAgentHost({ runtimeDir, archiveDir = '', drivers = DRIVERS, tune = {}, onNative = () => {}, onLimit = () => {}, quotaTurn, stillWaiting = async () => false, version = agent => drivers[agent] === DRIVERS[agent] ? cliVersion(agent) : '', ensureLocal = ensureOllama, unloadLocal = unloadOllama, localIdleMs = LOCAL_IDLE_MS, localLeaveMs = 3000, maxIdle = MAX_IDLE }) {
  const versions = new Map();
  const file = path.join(runtimeDir, 'agent-modes.json');
  const cacheDir = path.join(runtimeDir, 'chat-cache');
  // 平台自己的对话档案（按项目按月，跟哪家 Agent 无关）：每次存条目时顺手记进去
  const archive = archiveDir ? createArchive({ dir: archiveDir }) : null;
  const cacheFile = id => path.join(cacheDir, `${String(id || 'misc').replace(/[^\p{L}\p{N}_.-]+/gu, '_')}.json`);
  const cacheOps = new Map(), cacheGen = new Map();
  const serialCache = (id, fn) => {
    const prev = cacheOps.get(id) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    cacheOps.set(id, next);
    return next;
  };
  // 还没写完的存档：服务退出前等它们落盘（flush）
  const writes = new Set();
  const track = p => { writes.add(p); p.finally(() => writes.delete(p)).catch(() => {}); return p; };
  const flush = (ms = 2000) => Promise.race([Promise.allSettled([...writes]), new Promise(r => setTimeout(r, ms))]);
  const readCache = async (id, spec) => {
    if (!spec || spec.prompt) return [];
    await (cacheOps.get(id) || Promise.resolve()).catch(() => {});
    const j = await readJson(cacheFile(id), null);
    if (!j || !Array.isArray(j.items) || !j.items.length) return [];
    if (spec.keepHistory) return j.items;
    if (j.agent && spec.agent && j.agent !== spec.agent) return [];
    if (spec.resume && j.native && j.native !== spec.resume) return [];
    if (!spec.resume && j.native) return [];
    return j.items;
  };
  const writeCache = (id, agent, native, items, gen) => serialCache(id, () => {
    if (gen !== (cacheGen.get(id) || 0)) return;
    return writeJson(cacheFile(id), { v: 1, agent, native: native || '', at: Date.now(), items }).catch(() => {});
  });
  const clearCache = id => {
    cacheGen.set(id, (cacheGen.get(id) || 0) + 1);
    return serialCache(id, () => rm(cacheFile(id), { force: true }).catch(() => {}));
  };
  // farewells：一段自己收掉时留的话（停不下来、重开），下次开这一条时放在最后
  // interruptedFile：服务重启时正处于 run/ask 的对话把中断提示落盘，重启后重新打开时展示给用户
  const interruptedFile = path.join(runtimeDir, 'interrupted.json');
  const readInterrupted = () => {
    try { return existsSync(interruptedFile) ? JSON.parse(readFileSync(interruptedFile, 'utf8') || '{}') : {}; } catch { return {}; }
  };
  const writeInterrupted = map => {
    try { mkdirSync(path.dirname(interruptedFile), { recursive: true }); writeFileSync(interruptedFile, JSON.stringify(map)); } catch { /* 写盘失败不影响退出 */ }
  };
  // 取走这一段的中断记号：{ text 提示, go 重新打开时自动发的那句（接着做 / 被打断时排着没发的几句） }，过了一天的不算
  const popInterrupted = id => {
    const map = readInterrupted();
    const rec = map[id];
    if (!rec) return null;
    delete map[id];
    writeInterrupted(map);
    if (rec.at && Date.now() - rec.at > 24 * 3600e3) return null;
    return { text: String(rec.text || ''), go: String(rec.go || '') };
  };
  // 还等着接着做的（服务重启前正在干活的那几段）：主服务起来后挨个打开，打开时自动发 go
  const pendingInterrupted = () => Object.entries(readInterrupted()).filter(([, v]) => v?.go && !(v.at && Date.now() - v.at > 24 * 3600e3)).map(([id]) => id);
  // limitsFile：因为额度用完停下的记号 { 编号: { at, resetAt } }，再说话就清掉；对话服务重启后开这一条时带回去，主服务照它到点接着做
  const limitsFile = path.join(runtimeDir, 'limits.json');
  const readLimits = () => { try { return existsSync(limitsFile) ? JSON.parse(readFileSync(limitsFile, 'utf8') || '{}') : {}; } catch { return {}; } };
  const saveLimit = (id, v) => {
    const map = readLimits();
    if (v) map[id] = v; else if (map[id]) delete map[id]; else return;
    try { mkdirSync(path.dirname(limitsFile), { recursive: true }); writeFileSync(limitsFile, JSON.stringify(map)); } catch { /* 写不了只是重启后接不上 */ }
  };
  const cwds = new Map(), leaveTimers = new Map();
  const sessions = new Map(), starting = new Map(), farewells = new Map();
  const hasLiveLocal = () => [...sessions.values()].some(x => x.phase !== 'gone' && LOCAL_AGENTS.has(x.agent));
  const cancelLeave = id => { const t = leaveTimers.get(id); if (t) { clearTimeout(t); leaveTimers.delete(id); } };
  const scheduleLeaveClose = (id, s) => {
    if (!LOCAL_AGENTS.has(s.agent)) return;
    cancelLeave(id);
    const t = setTimeout(() => {
      leaveTimers.delete(id);
      const cur = sessions.get(id);
      if (cur === s && !cur.warming && !cur.watchers() && !['run', 'ask'].includes(cur.phase)) close(id);
    }, localLeaveMs);
    t.unref?.();
    leaveTimers.set(id, t);
  };
  let modes = null, modesLoading = null;
  const load = async () => {
    if (modes) return modes;
    modesLoading ||= readJson(file, {}).then(j => { modes = j && typeof j === 'object' && !Array.isArray(j) ? j : {}; return modes; }).finally(() => { modesLoading = null; });
    return modesLoading;
  };

  // 这一条用对话还是终端：记过的照记的；没记过的，终端里正开着就是终端，不然对话
  async function modeOf(id, ptyOpen = false) {
    const m = (await load())[id];
    if (m === 'term' || m === 'chat') return m;
    // 终端正开着、没记过（还没有对话方式时开的）：记成终端，终端退出以后也不会忽然变成对话
    if (ptyOpen) { await setMode(id, 'term', { keep: true }); return 'term'; }
    return 'chat';
  }
  async function setMode(id, mode, { keep = false } = {}) {
    const all = await load();
    all[id] = mode === 'term' ? 'term' : 'chat';
    await writeJson(file, all);
    if (all[id] === 'term' && !keep) close(id);
  }
  const canChat = agent => !!drivers[agent];

  // where：CatBox服务回的「在哪个目录、接哪段对话」（edit-projects.mjs 的 resolve，带 spec）
  const opening = new Map();
  // background=true（页面交互打开）：立刻把带本地缓存历史的会话放进 sessions 并后台静默起进程，实现秒开；
  // background=false（定时任务、换 Agent 等）：照旧等底层进程起好再返回。
  async function open(id, where, { background = false } = {}) {
    const up = starting.get(id);
    if (up) return background ? up.s : up.job;
    const pre = opening.get(id);
    if (pre) return pre.then(s => (background ? s : (starting.get(id)?.job || s)));
    const had = sessions.get(id);
    if (had && had.phase !== 'gone') return had;
    const token = {};
    const prep = (async () => {
      const spec = where.spec || {};
      if (LOCAL_AGENTS.has(spec.agent)) await Promise.resolve(ensureLocal()).catch(() => {});
      const cachedItems = await readCache(id, spec);
      // 准备期间被 close() 关掉了：不再新建会话，免得起孤儿进程
      if (opening.get(id)?.token !== token) throw new Error('对话已经关了');
      const cut = popInterrupted(id);
      const greet = farewells.get(id) || cut?.text || '';
      const prompt = spec.prompt || cut?.go || '';
      const gen = cacheGen.get(id) || 0;
      // 平台档案里这段最近的记录（上次清空之后的）：本地对话记录是准的，显示和接着记都以它为准（session.mjs）
      const earlier = archive ? await archive.recent(id, { since: Number(spec.clearedAt) || 0, limit: spec.keepHistory ? 600 : FILL, home: where.cwd || '' }).catch(() => []) : [];
      if (opening.get(id)?.token !== token) throw new Error('对话已经关了');
      const s = createSession({
        id, agent: spec.agent, drivers, cachedItems,
        onDone: () => { if (quotaTurn) void quotaTurn(id, 'done').catch(() => {}); },
        limit: readLimits()[id] || null,
        onLimit: v => { saveLimit(id, v); if (v) Promise.resolve(onLimit(id, v)).catch(() => {}); },
        options: { earlier, cwd: where.cwd, resume: spec.resume || '', last: !!spec.last, sessionId: spec.sessionId || '', prompt, notes: spec.notes || '', handoff: spec.handoff || '', keepHistory: !!spec.keepHistory, env: agentEnv(process.env, { CATBOX_EDIT_ID: id, CATBOX_EDIT_DIR: where.cwd || '', CATBOX_AGENT: spec.agent || '' }), greet, ...(spec.tune || {}) },
        onFarewell: text => farewells.set(id, text),
        // 平台要重起底下的 Agent 前先问：这段在后台还等着的不重起（收了 Agent 进程，后台的活跟着就断了）
        bgBusy: () => stillWaiting(id),
        onNative: native => Promise.resolve(onNative(id, spec.agent, native, where.cwd || '')).catch(() => {}),
        onItems: (list, info) => {
          if (archive) void track(archive.append(id, list, { agent: spec.agent, native: info?.native || spec.resume || '', running: info?.phase === 'run', home: where.cwd || '' }).catch(e => console.error(`对话档案：${e.message}`)));
          return track(writeCache(id, spec.agent, info?.native || spec.resume || '', list, gen));
        },
        ...tune,
      });
      farewells.delete(id); cwds.set(id, where.cwd || '');
      sessions.set(id, s);
      const job = s.start().then(() => {
        // 起的时候被关掉了（换成终端、换 Agent）：不放回去
        if (starting.get(id)?.s !== s) { s.close(); throw new Error('对话已经关了'); }
        const nat = s.native();
        if (nat) Promise.resolve(onNative(id, spec.agent, nat, where.cwd || '')).catch(() => {});
        // 版本比测过的旧：在对话里说一句
        if (!versions.has(spec.agent)) versions.set(spec.agent, Promise.resolve(version(spec.agent)).catch(() => ''));
        versions.get(spec.agent).then(have => { const t = versionNote(spec.agent, have); if (t && s.phase !== 'gone') s.note(t); });
        return s;
      }, e => {
        if (sessions.get(id) === s) sessions.delete(id);
        s.close();
        throw e;
      }).finally(() => { if (starting.get(id)?.s === s) starting.delete(id); });
      starting.set(id, { s, job });
      return s;
    })().finally(() => { if (opening.get(id)?.token === token) opening.delete(id); });
    prep.token = token;
    opening.set(id, prep);
    const s = await prep;
    const job = starting.get(id)?.s === s ? starting.get(id).job : Promise.resolve(s);
    if (background) { job.catch(() => {}); return s; }
    return job;
  }
  function close(id, { clear = false } = {}) {
    cancelLeave(id);
    opening.delete(id);
    const up = starting.get(id);
    const upLocal = up && LOCAL_AGENTS.has(up.s.agent);
    if (up) { starting.delete(id); up.s.close({ persist: !clear }); }
    const s = sessions.get(id);
    const wasLocal = upLocal || (s && LOCAL_AGENTS.has(s.agent));
    if (s) { sessions.delete(id); s.close({ persist: !clear }); }
    // 最后一个本地 Agent 会话关闭或切走时，立刻通知 Ollama 卸载模型释放内存
    if (wasLocal && !hasLiveLocal()) void Promise.resolve(unloadLocal()).catch(() => {});
  }
  const list = () => [...sessions.values()].filter(s => s.phase !== 'gone').map(s => ({ id: s.id, kind: 'chat', agent: s.agent, startedAt: s.startedAt, outAt: s.outAt, doneAt: s.doneAt, phase: s.phase, why: s.why(), native: s.native(), queued: s.queued?.() || [], limit: s.limit?.() || null }));
  let lastNoteAt = 0;
  async function platformNote(id, text, cwd) {
    const s = sessions.get(id);
    const at = lastNoteAt = Math.max(Date.now(), lastNoteAt + 1);
    s?.note(text, at);
    await archive?.append(id, [{ k: 'note', text, at }], { home: cwd, agent: s?.agent, native: s?.native() });
  }
  const get = id => sessions.get(id);

  // send、readBody 由终端服务给（它已经认过口令）
  async function handle({ req, res, url, id, send, readBody }) {
    const p = url.pathname;
    if (!p.startsWith('/api/agent/')) return false;
    const s = sessions.get(id);
    if (req.method === 'GET' && p === '/api/agent/stream') {
      if (!s) { send(404, { error: '这一条还没有对话' }); return true; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      const beat = setInterval(() => res.write(': 在\n\n'), 20000);
      cancelLeave(id);
      // 对话没了（关掉、Agent 退出）就结束这条推送，页面重新接
      const off = s.listen(msg => {
        res.write(`data: ${JSON.stringify(msg)}\n\n`);
        if (msg.op === 'phase' && msg.phase === 'gone') { clearInterval(beat); res.end(); }
        // 本地 Agent 在后台跑完当前轮且没人盯着时，立刻进入收尾回收
        if (msg.op === 'phase' && LOCAL_AGENTS.has(s.agent) && !['run', 'ask', 'gone'].includes(msg.phase) && !s.watchers()) scheduleLeaveClose(id, s);
      });
      req.on('close', () => {
        clearInterval(beat);
        off();
        if (LOCAL_AGENTS.has(s.agent) && !s.watchers() && !s.warming && !['run', 'ask'].includes(s.phase)) scheduleLeaveClose(id, s);
      });
      return true;
    }
    // 整段对话（换 Agent 时写交接稿、以及前台运行详情弹窗用）
    if (req.method === 'GET' && p === '/api/agent/snapshot') {
      if (!s) { send(404, { error: '这一条还没有对话' }); return true; }
      const snap = s.snapshot();
      send(200, { agent: s.agent, native: s.native(), phase: s.phase, runAt: snap.runAt || 0, items: snap.items });
      return true;
    }
    // 对话里提到的本机图片（Agent 写的 file:// 或绝对路径）：允许当前项目目录、平台目录、运行目录以及各家 Agent 产物/临时目录
    if (req.method === 'GET' && p === '/api/agent/image') {
      const file = await imageIn(String(url.searchParams.get('path') || ''), [cwds.get(id), HOME_DIR, path.dirname(runtimeDir), ...AGENT_IMAGE_ROOTS]);
      if (!file) { send(404, { error: '没有这张图' }); return true; }
      const mime = IMAGE_TYPES[path.extname(file).toLowerCase()];
      if (!mime) { send(404, { error: '没有这张图' }); return true; }
      const stream = createReadStream(file);
      res.on('close', () => { if (!res.writableEnded) stream.destroy(); });
      stream.on('error', () => {
        if (!res.headersSent) send(404, { error: '没有这张图' });
        else res.destroy();
      });
      stream.once('open', () => {
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
        stream.pipe(res);
      });
      return true;
    }
    if (req.method !== 'POST') return false;
    if (!s) { send(404, { error: '这一条还没有对话' }); return true; }
    const raw = (await readBody(req, 1 << 20)).toString('utf8');
    let j;
    try { j = raw ? JSON.parse(raw) : {}; } catch { send(400, { error: '请求格式不正确' }); return true; }
    if (!j || typeof j !== 'object' || Array.isArray(j)) j = {};
    if (p === '/api/agent/send') {
      if (quotaTurn && String(j.text || '').trim() && !['run', 'ask', 'gone'].includes(s.phase) && !s.limit?.()) {
        const result = await quotaTurn(id, 'before').catch(() => ({ error: '用量检查失败，请稍后再发。' }));
        if (result.error) { send(409, result); return true; }
      }
      // 检查时跨 Agent 交接会重开会话，只向当前实例投递一次。
      send(sessions.get(id)?.send(j.text, { by: j.by === 'platform' ? 'platform' : '' }) ? 200 : 409, {});
      return true;
    }
    // 同一个 Agent 里换模型强度：这一段接着，不关
    if (p === '/api/agent/retune') { send(s.retune({ model: String(j.model || ''), effort: String(j.effort || ''), label: String(j.label || '') }) ? 200 : 409, {}); return true; }
    // 跨 Agent 切换状态（等待本轮/后台结束、正在切换、或取消）
    if (p === '/api/agent/switching') { s.setSwitching?.(j.clear ? null : { label: String(j.label || ''), state: j.state === 'switching' ? 'switching' : 'wait', reason: String(j.reason || ''), external: true }); if (j.clear) { s.holding = false; s.holdKey = ''; } send(200, { ok: true }); return true; }
    if (p === '/api/agent/answer') { send(s.answer(String(j.ask || ''), j.reply || {}) ? 200 : 409, {}); return true; }
    // 停下（hard：直接重开）
    if (p === '/api/agent/stop') { if (j.hard) s.restart(); else s.interrupt(); send(200, { phase: s.phase }); return true; }
    return false;
  }
  // 没人看着、这么久没动静、也不在干活或等你的，收掉（再点开从对话记录接上）；
  // stillWaiting(编号)：这段在后台还等着什么（后台命令、Monitor、定好的回来时间……），等着的不收，收了它们就跟着断了。
  // 本地 Agent（Goose）即使开着页面，超过 localIdleMs（默认 10 分钟）没对话也自动收掉并卸载模型省内存
  // 后台任务刚结束时留一段唤醒观察期（默认 15 秒，测试跟 holdMs 走），避免闲置回收或跨 Agent 切换抢在 Agent 自主唤醒前杀进程
  const bgSettleMs = tune.bgSettleMs ?? Math.min(tune.holdMs ?? 30000, 15000);
  async function bgBusyOrSettling(s, waitingNow = stillWaiting) {
    if (await waitingNow(s.id).catch(() => true)) {
      s._bgSeen = true;
      s._bgClearAt = 0;
      return true;
    }
    if (s._bgSeen && bgSettleMs > 0) {
      const now = Date.now();
      if (!s._bgClearAt) { s._bgClearAt = now; return true; }
      if (now - s._bgClearAt < bgSettleMs) return true;
      s._bgSeen = false;
      s._bgClearAt = 0;
    }
    return false;
  }
  async function sweep(idleMs, waitingNow = stillWaiting) {
    const now = Date.now();
    for (const s of [...sessions.values()]) {
      if (s.phase === 'gone') { close(s.id); continue; }
      if (s.warming || ['run', 'ask'].includes(s.phase)) continue;
      if (LOCAL_AGENTS.has(s.agent)) {
        if ((!s.watchers() && now - s.outAt > localLeaveMs) || now - s.outAt > Math.min(idleMs, localIdleMs)) close(s.id);
      } else if (!s.watchers() && now - s.outAt > idleMs) {
        if (await bgBusyOrSettling(s, waitingNow)) continue;
        if (sessions.get(s.id) === s && !s.watchers() && s.phase !== 'run' && s.phase !== 'ask') close(s.id);
      }
    }
    const idle = [...sessions.values()].filter(s => s.phase !== 'gone' && !s.warming && !(s.queued?.() || []).length && !['run', 'ask'].includes(s.phase) && !LOCAL_AGENTS.has(s.agent) && !s.watchers()).sort((a, b) => b.outAt - a.outAt);
    for (const s of idle.slice(maxIdle)) {
      if (await bgBusyOrSettling(s, waitingNow)) continue;
      if (sessions.get(s.id) === s && !s.watchers() && s.phase !== 'run' && s.phase !== 'ask') close(s.id);
    }
  }
  // MCP / 技能热插拔：单条或按 Agent 批量无感重载底层驱动（保留聊天记录与原会话编号）。
  // 在干活的等这一轮完了、后台还等着的（后台命令、Monitor……）等它们完了，都由会话自己挂起（bgBusy）
  function reload(id, reason = '') {
    const s = sessions.get(id);
    if (!s || s.phase === 'gone') return { count: 0, ids: [], deferred: [] };
    const r = s.reload(reason);
    if (!r?.ok) return { count: 0, ids: [], deferred: [] };
    return { count: 1, ids: [id], deferred: r.deferred ? [id] : [] };
  }
  // 平台要收掉这一段重开（换 Agent、换模型）：正在干活（idle=true）或后台还等着的回 reason（'run' | 'bg'）不收，对话里说一句并推 switching 给前端
  async function holdForBackground(id, { idle = false, label = '', silent = false } = {}) {
    const s = sessions.get(id);
    if (!s || s.phase === 'gone') return false;
    const front = idle && (s.phase === 'run' || s.phase === 'ask');
    if (!front && !(await bgBusyOrSettling(s))) return false;
    const reason = front ? 'run' : 'bg';
    if (silent) return reason;
    const key = `${reason}:${label}`;
    s.setSwitching?.({ label, state: 'wait', reason, external: true });
    if (s.holdKey !== key) {
      s.holding = true;
      s.holdKey = key;
      if (label) s.note(front ? `正在干活，本轮结束后换成 ${label}` : `后台还有任务在跑，等任务结束后换成 ${label}`);
      else s.note(front ? '正在干活，本轮结束后再换过去' : '后台还有任务在跑，等它跑完再换过去');
    }
    return reason;
  }
  function reloadAll({ agent = '', reason = '' } = {}) {
    if (agent) versions.delete(agent); else versions.clear();
    const ids = [], deferred = [];
    for (const s of [...sessions.values()]) {
      if (s.phase === 'gone') continue;
      if (agent && s.agent !== agent) continue;
      const r = s.reload(reason);
      if (!r?.ok) continue;
      ids.push(s.id);
      if (r.deferred) deferred.push(s.id);
    }
    return { count: ids.length, ids, deferred };
  }
  // 服务退出前记下所有正在干活（run / ask）的对话：重启后主服务挨个打开，打开时提示被打断过并自动接着做（被打断时排着没发的几句一并发）
  function shutdown(reason = CUT_NOTE) {
    const interrupted = [];
    const map = readInterrupted();
    const now = Date.now();
    const by = takeRestartBy(runtimeDir, now);
    for (const s of [...sessions.values()]) {
      if (s.phase === 'run' || s.phase === 'ask') {
        interrupted.push(s.id);
        const queued = s.queued?.() || [];
        const go = s.id === by ? [RESTARTED, ...queued].join('\n\n') : queued.length ? queued.join('\n\n') : CONTINUE;
        map[s.id] = { text: reason, at: now, go };
        s.note('对话服务停了，这一轮被打断');
      }
    }
    if (interrupted.length) writeInterrupted(map);
    for (const id of [...sessions.keys()]) close(id);
    return interrupted;
  }
  return { modeOf, setMode, sweep, canChat, open, close, clearCache, reload, reloadAll, holdForBackground, shutdown, flush, pendingInterrupted, list, get, handle, platformNote, closeAll: () => { for (const id of [...sessions.keys()]) close(id); } };
}
