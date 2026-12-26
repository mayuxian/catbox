// 各家还剩多少额度（5 小时、每周）：Claude 跑 claude -p /usage，Codex 问 codex app-server 的 account/rateLimits/read，
// Antigravity 跑 agy -p /usage。只起用户登录好的命令行，不碰令牌；几分钟内问过的用上次的，同时来问的等同一次。
// Antigravity 的生图模型 /usage 里没有：agy 生图撞上额度时会在自己的日志里记下哪个模型、几点恢复，从最近一天的日志里读。
import { tmpdir, homedir } from 'node:os';
import { open, readdir, stat } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { agentEnv, createRpc } from './proc.mjs';
import { spawnCommand } from '../os.mjs';

const TTL = 3 * 60000, RUN_MS = 45000;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const clamp = n => Math.max(0, Math.min(100, Math.round(Number(n))));

// Claude 的恢复时间「Dec 9 at 9:40pm (America/Los_Angeles)」「Dec 10 at 6pm」「9:40pm」→ 毫秒（按本机时区）
export function claudeReset(text, now = Date.now()) {
  const m = String(text || '').match(/(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:,?\s*(\d{4}))?\s*(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return 0;
  const [, mon, day, year, h, min = '0', ap] = m;
  const hour = (Number(h) % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0);
  const base = new Date(now);
  const d = new Date(year ? Number(year) : base.getFullYear(), mon ? MONTHS[mon.toLowerCase()] ?? base.getMonth() : base.getMonth(), mon ? Number(day) : base.getDate(), hour, Number(min));
  if (d.getTime() < now - 864e5 && mon && !year) d.setFullYear(d.getFullYear() + 1);
  else if (d.getTime() < now && !mon) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// claude -p /usage 的输出 → { five, week, scoped: [{ name, left, resetAt }] }（left：还剩百分之几）
export function parseClaude(text, now = Date.now()) {
  const out = { scoped: [] };
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*Current (session|week)(?:\s*\(([^)]+)\))?:\s*(\d+(?:\.\d+)?)% used(?:.*?\bresets\s*(.+))?/i);
    if (!m) continue;
    const w = { left: clamp(100 - Number(m[3])), resetAt: claudeReset(m[4], now) };
    if (m[1].toLowerCase() === 'session') out.five = w;
    else if (!m[2] || /^all models$/i.test(m[2].trim())) out.week = w;
    else out.scoped.push({ name: m[2].trim(), ...w });
  }
  return out;
}

// agy -p /usage 的输出：「组\t窗口\t剩的%\t恢复时间」一行一条 → { 组名: { five, week } }
export function parseAgy(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const [group, label, pct, at] = line.split('\t').map(x => x?.trim());
    if (!group || !/%$/.test(pct || '')) continue;
    const key = /five|5/i.test(label) ? 'five' : /week/i.test(label) ? 'week' : '';
    if (!key) continue;
    (out[group] ||= {})[key] = { left: clamp(parseFloat(pct)), resetAt: Date.parse(at) || 0 };
  }
  return out;
}

// agy 日志里额度用完的记录（429 QUOTA_EXHAUSTED）→ { 模型: 恢复时间毫秒 }（同一模型取最晚的）
export function parseAgyExhausted(text) {
  const out = {};
  const re = /"model":\s*"([^"]+)"[\s\S]{0,400}?"quotaResetTimeStamp":\s*"([^"]+)"/g;
  for (const m of String(text || '').matchAll(re)) {
    const at = Date.parse(m[2]);
    if (at && at > (out[m[1]] || 0)) out[m[1]] = at;
  }
  return out;
}

// 读 agy 最近一天的日志找额度用完的记录（只看 QUOTA_EXHAUSTED 那几个文件）
const AGY_HOME = path.join(homedir(), '.gemini', 'antigravity-cli'), AGY_LOG = path.join(AGY_HOME, 'log');
// 没登录的 agy 一问就自己在浏览器开一页登录、一直等着：这台电脑没用过 agy（没有它的目录）就不问；问了没回（多半在等登录）半小时内不再问，免得一次开一页
const AGY_HOLD = 30 * 60000;
const AGY_LOG_TAIL_MAX = 512 * 1024;
async function readLogTail(file, size, maxBytes = AGY_LOG_TAIL_MAX) {
  let fh;
  try {
    const len = Math.min(size, maxBytes);
    if (!len) return '';
    fh = await open(file, 'r');
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, Math.max(0, size - len));
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch { return ''; }
  finally { await fh?.close().catch(() => {}); }
}
async function agyLogExhausted(dir = AGY_LOG, now = Date.now()) {
  const out = {};
  const names = await readdir(dir).catch(() => []);
  for (const name of names) {
    if (!/\.log$/.test(name)) continue;
    const file = path.join(dir, name);
    const st = await stat(file).catch(() => null);
    if (!st || now - st.mtimeMs > 864e5) continue;
    const text = await readLogTail(file, st.size);
    if (!text.includes('QUOTA_EXHAUSTED')) continue;
    for (const [model, at] of Object.entries(parseAgyExhausted(text))) if (at > (out[model] || 0)) out[model] = at;
  }
  return out;
}

// Codex 的 rateLimits → { five, week }（按窗口长短分：五个小时左右的是 5 小时，几天的是每周）
export function parseCodex(limits) {
  const out = {};
  for (const w of [limits?.primary, limits?.secondary]) {
    if (!w || w.usedPercent == null) continue;
    const mins = Number(w.windowDurationMins || 0);
    const key = mins && mins <= 24 * 60 ? 'five' : 'week';
    out[key] = { left: clamp(100 - Number(w.usedPercent)), resetAt: Number(w.resetsAt || 0) * 1000 };
  }
  return out;
}

// 不从价格或剩余 token 猜百分比。未公布额度的计划保留未知状态。
export function parsePlan(agent, raw) {
  const plan = raw?.allowance ?? raw;
  const used = w => w?.usedPercent ?? w?.used_percent;
  const windowOf = w => {
    const n = used(w);
    if (!Number.isFinite(n) || n < 0) return null;
    const resetAt = Number(w.resets_at_ms ?? w.resetsAtMs) || Date.parse(w.resetsAt ?? w.resets_at) || 0;
    return { left: Math.max(0, 100 - n), resetAt };
  };
  if (agent === 'grok') {
    if (plan?.partialFailure || (plan?.status && plan.status !== 'ok')) return {};
    return plan?.period === 'weekly' ? { week: windowOf(plan) } : { plan: windowOf(plan) };
  }
  return { five: windowOf(plan?.window ?? plan?.session), week: windowOf(plan?.weekly ?? plan?.week) };
}
async function cliUsage(agent, run) {
  try {
    const got = JSON.parse(await run(agent, ['usage', '--json']));
    if (/unauth|not.logged|not.signed/i.test(got.status || '')) return { authNeeded: true };
    const plan = parsePlan(agent, got);
    return { plan, authNeeded: false, connected: Object.values(plan).some(Boolean) };
  } catch (e) {
    if (/not (logged|signed) in|unauth|login|sign in|401/i.test(e.message)) return { authNeeded: true };
    return {};
  }
}

// 跑一个命令拿输出（超时就收掉）
function runCmd(bin, args) {
  return new Promise((resolve, reject) => {
    const env = bin === 'muse' ? { ...agentEnv(), MUSE_NO_AUTO_UPDATE: '1', MUSE_LOGIN: '0' } : agentEnv();
    const child = spawnCommand(bin, args, { cwd: tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${bin} 没有回`)); }, RUN_MS);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err = (err + d).slice(-2000); });
    child.on('error', e => { clearTimeout(timer); reject(e.code === 'ENOENT' ? new Error(`找不到命令 ${bin}`) : e); });
    child.on('exit', code => { clearTimeout(timer); if (code === 0 || out.trim()) resolve(out); else reject(new Error(err.trim().split('\n').pop() || `退出码 ${code}`)); });
  });
}

// 问 codex app-server 一次额度，问完收掉。
// 令牌过期时 Codex 自己会拿续期令牌换新的、写回 auth.json，但要一会儿：头一回撞上过期先等它续上再问一次，别马上收掉进程（收早了永远续不上，一直显示未登录）
export const EXPIRED = /token_expired|expired|401/i;
export async function readCodexLimits(rpc, { wait = ms => new Promise(r => setTimeout(r, ms)), refreshMs = 4000 } = {}) {
  await rpc.call('initialize', { clientInfo: { name: 'catbox', title: 'CatBox', version: '1' } });
  rpc.notify('initialized');
  try { return (await rpc.call('account/rateLimits/read', {}))?.rateLimits || null; }
  catch (e) {
    if (!EXPIRED.test(String(e?.message || e))) throw e;
    await wait(refreshMs);
    return (await rpc.call('account/rateLimits/read', {}))?.rateLimits || null;
  }
}
async function codexLimits() {
  const rpc = createRpc({ command: 'codex', args: ['app-server'], cwd: tmpdir(), env: agentEnv(), jsonrpc: false });
  const timer = setTimeout(() => rpc.kill(), RUN_MS);
  try { return await readCodexLimits(rpc); } finally { clearTimeout(timer); rpc.kill(); }
}

// CodeBuddy 每次回话的记录里带着这个模型的额度：rawUsage.quota = { model, percent（用了百分之几）, reset_at（秒）, shared_models }
// 一段记录文字 → { 模型: { left, resetAt, shared } }（同一模型取最后一条）
export function parseCodebuddyQuota(text) {
  const out = {};
  for (const m of String(text || '').matchAll(/"quota"\s*:\s*(\{[^{}]*\})/g)) {
    let q;
    try { q = JSON.parse(m[1]); } catch { continue; }
    if (!q?.model || q.percent == null || !Number.isFinite(Number(q.percent))) continue;
    out[q.model] = { left: clamp(100 - Number(q.percent)), resetAt: Number(q.reset_at || 0) * 1000, shared: Array.isArray(q.shared_models) ? q.shared_models.map(String) : [] };
  }
  return out;
}
// 读 CodeBuddy 最近一周改过的记录（最新的几份）
const CB_ROOT = path.join(homedir(), '.codebuddy', 'projects');
async function codebuddyQuota(root = CB_ROOT, now = Date.now()) {
  const files = [];
  const walk = async (dir, depth) => {
    for (const d of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const f = path.join(dir, d.name);
      if (d.isDirectory() && depth > 0) await walk(f, depth - 1);
      else if (d.isFile() && d.name.endsWith('.jsonl')) {
        const st = await stat(f).catch(() => null);
        if (st && now - st.mtimeMs < 7 * 864e5) files.push({ f, at: st.mtimeMs, size: st.size });
      }
    }
  };
  await walk(root, 3);
  // 从最新的往回看，每个模型取最新那份：一份记录常有几 MB（工具输出），每份最多看末尾 8 MB
  const out = {};
  for (const { f, size } of files.sort((a, b) => b.at - a.at).slice(0, 10)) {
    for (const [m, q] of Object.entries(parseCodebuddyQuota(await readLogTail(f, size, 8 * 1024 * 1024)))) out[m] ||= q;
  }
  return out;
}
// 选单里的模型编号和记录里的写法对上：一样、在共用名单里，或去掉连字符后一样
const cbSame = (a, b) => a === b || a.replace(/-/g, '') === b.replace(/-/g, '');
export function codebuddyFor(quota, model) {
  const m = String(model || '');
  if (!m) return null;
  const hit = Object.entries(quota || {}).find(([k, q]) => cbSame(k, m) || q.shared.some(s => cbSame(s, m)));
  return hit ? hit[1] : null;
}

// Antigravity 登录过没有：最近几次运行的日志里有「登录成功」才算。光看它的目录不行：没登录的 agy 跑一次也会建目录，
// 之后一问额度、模型就自己打开浏览器登录页。令牌在钥匙串里，目录里看不出来；启动时日志里总会先写一句没登录，不能拿来判断。
const AGY_OK = /authenticated successfully/;
export function agyLoggedIn(home = AGY_HOME, recent = 8) {
  let names;
  try { names = readdirSync(path.join(home, 'log')).filter(n => /\d{8}_\d{6}.*\.log$/.test(n)); } catch { return false; }
  const at = n => n.match(/\d{8}_\d{6}/)[0];
  names.sort((a, b) => at(b).localeCompare(at(a)));
  for (const n of names.slice(0, recent)) {
    try { if (AGY_OK.test(readFileSync(path.join(home, 'log', n), 'utf8'))) return true; } catch { /* 读不了的跳过 */ }
  }
  return false;
}
export function createUsage({ run = runCmd, codex = codexLimits, ttl = TTL, now = Date.now, onFresh = null, agyLog = () => agyLogExhausted(AGY_LOG, now()), agyReady = () => agyLoggedIn(), cbQuota = () => codebuddyQuota(CB_ROOT, now()) } = {}) {
  const cache = new Map();
  // 生图额度用完的记录：半分钟内问过的用上次的
  let logAt = 0, logJob = null;
  const exhausted = () => {
    if (!logJob || now() - logAt > 30000) { logAt = now(); logJob = Promise.resolve().then(agyLog).catch(() => ({})); }
    return logJob;
  };
  const fetchers = {
    claude: async () => {
      // 查额度不挂载 MCP 服务器，避免每次 /usage 额外拉起多个 playwright-mcp 进程
      const claude = parseClaude(await run('claude', ['-p', '/usage', '--strict-mcp-config']), now());
      let authNeeded = false;
      if (!claude.five && !claude.week) {
        const st = await run('claude', ['auth', 'status']).catch(() => '');
        try { if (JSON.parse(st).loggedIn === false) authNeeded = true; } catch { /* 忽略 */ }
      }
      return { claude, authNeeded };
    },
    codex: async () => {
      try { return { codex: parseCodex(await codex()), authNeeded: false }; }
      catch (e) {
        if (/login|unauth|401|expired|not logged/i.test(String(e?.message || e))) return { codex: {}, authNeeded: true };
        throw e;
      }
    },
    antigravity: async () => {
      if (!agyReady()) return { agy: {}, authNeeded: true };
      try { return { agy: parseAgy(await run('agy', ['-p', '/usage'])), authNeeded: false }; }
      catch (e) { if (/没有回/.test(String(e?.message || e))) return { agy: {}, authNeeded: true, holdUntil: now() + AGY_HOLD }; throw e; }
    },
    // 不起命令：从它自己的记录里读，没用过的模型没有记录就不显示
    grok: () => cliUsage('grok', run),
    muse: () => cliUsage('muse', run),
    codebuddy: async () => ({ cb: await cbQuota(), authNeeded: false }),
  };
  function refresh(agent, had) {
    const job = fetchers[agent]().then(data => {
      cache.set(agent, { at: now(), data });
      if (had?.data) onFresh?.(agent);
      return data;
    }, e => {
      // 刷新失败时保留旧缓存，避免用量圆环突然消失
      if (had?.data) cache.set(agent, { at: had.at, data: had.data });
      else cache.delete(agent);
      throw e;
    });
    cache.set(agent, { at: had?.at || 0, data: had?.data, job });
    return job;
  }
  // 取到以后有窗口过了重置时间：那份数据作废，要马上重新拉。取的时候就已经过了的不算（记录旧、还没再用过），不然每次都当过期、取个没完
  const overdue = (data, at) => { let hit = false; JSON.stringify(data || {}, (k, v) => { if (k === 'resetAt' && v > at && v <= now()) hit = true; return v; }); return hit; };
  async function raw(agent) {
    const had = cache.get(agent);
    if (had?.data && (now() - had.at < ttl || (had.data.holdUntil || 0) > now()) && !overdue(had.data, had.at)) return had.data;
    // 已有旧缓存：立即先返回旧缓存，同时后台静默刷新（SWR），绝不让界面变空
    if (had?.data) {
      if (!had.job) void refresh(agent, had).catch(() => {});
      return had.data;
    }
    if (had?.job) return had.job;
    return refresh(agent, had);
  }
  async function authNeeded(agent) {
    if (!fetchers[agent]) return false;
    try { return !!(await raw(agent))?.authNeeded; } catch { return false; }
  }
  function invalidate(agent) {
    if (agent) cache.delete(agent);
    else cache.clear();
  }
  // 这个 Agent 下这个模型还剩多少：[{ key: 'five' | 'week' | 'model' | 'image', label, left, resetAt }]（model：这个模型自己的周额度；image：生图模型额度用完了、几点恢复）；拿不到的 Agent 回空
  async function forModel(agent, model = '', { fresh: live = false } = {}) {
    if (!fetchers[agent]) return [];
    const had = cache.get(agent);
    const data = live && had?.job ? await had.job : live && had?.data ? await refresh(agent, had) : await raw(agent);
    let five, week, own, image;
    if (data.claude) {
      ({ five, week } = data.claude);
      // 这个模型单独还有一份周额度（如 Fable）：和「全部模型」的每周分开给，两份口径各显示各的
      own = data.claude.scoped.find(s => model && String(model).toLowerCase().includes(s.name.toLowerCase()));
    } else if (data.codex) ({ five, week } = data.codex);
    else if (data.plan) ({ five, week, plan: own } = data.plan);
    else if (data.cb) own = codebuddyFor(data.cb, model);
    else if (data.agy) {
      const groups = Object.keys(data.agy);
      // 生图的 nano-banana 也算 Gemini 的额度
      const gem = /^(gemini|nano-banana)/i.test(model), name = groups.find(g => (gem ? /gemini/i.test(g) : !/gemini/i.test(g))) || groups[0];
      ({ five, week } = data.agy[name] || {});
      // 生图模型撞上额度：日志里记着几点恢复，没到点就是用完了（nano-banana-pro 在日志里叫 gemini-nano-banana-3）
      if (/nano-banana|image/i.test(model)) {
        const at = Math.max(0, ...Object.entries(await exhausted()).filter(([m]) => /nano-banana|image/i.test(m)).map(([, t]) => t));
        // 生图那一栏只讲生图：用完了是 0% 和几点恢复；没用完时 agy 不报剩多少，只说能用（left: null）
        image = at > now() ? { left: 0, resetAt: at } : { left: null, resetAt: 0 };
        five = week = undefined;
      }
    }
    // 到了重置时间还没拉到新数据的窗口：按已重置算（满额、重置时间未知）
    const fresh = w => (w.resetAt && w.resetAt <= now() ? { left: 100, resetAt: 0 } : w);
    return [['five', '5 小时', five], ['week', '每周', week], ['model', own ? (data.cb || data.plan ? '额度' : `${own.name} 每周`) : '', own], ['image', '生图', image]].filter(([, , w]) => w).map(([key, label, w]) => ({ key, label, left: fresh(w).left, resetAt: fresh(w).resetAt || 0 }));
  }
  return { forModel, authNeeded, invalidate, connected: async agent => !!(await raw(agent))?.connected, has: agent => !!fetchers[agent] };
}
