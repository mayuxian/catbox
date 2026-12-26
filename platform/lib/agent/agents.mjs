// Agent：CatBox把“要动脑子”的活（认哪几条是同一个视频、给观众评论打分）交给本机的命令行 Agent。
// 用哪个 Agent 在设置里选（内置 Claude、Codex、Antigravity；命令行能改，开源后别人也能接自己的 Agent）：
// 每个 Agent 就是一条命令模板。命令里写了 {prompt} 的，提示就放在那个位置当一个参数；没写的，提示从标准输入喂进去。命令的输出里取第一个 { 到最后一个 } 当 JSON。
// 不经过 shell（按空格拆，支持引号），在运行目录里跑，PATH 补上 Homebrew 等常见位置。模板可以在设置里改，也可以自己加一个。
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_LOCAL_MODEL, listOllamaModels } from './local.mjs';
import { ACP_AGENTS, acpAgent, acpModels, hasCommand, onceCommand } from './acp-agents.mjs';
import { spawnCommand, withPath } from '../os.mjs';
import { agyLoggedIn } from './usage.mjs';

export const BUILTIN_AGENTS = [
  { id: 'antigravity', name: 'Antigravity', bin: 'agy', command: 'agy -p {prompt} --sandbox' },                        // agy 从标准输入读不到提示，要当参数（实测）
  { id: 'claude', name: 'Claude', bin: 'claude', command: 'claude -p --model sonnet --output-format text --tools "" --strict-mcp-config' },   // 提示从标准输入进；不给工具也不拉起 MCP
  { id: 'codex', name: 'Codex', bin: 'codex', command: 'codex exec --skip-git-repo-check --sandbox read-only' },          // 提示从标准输入进；只读沙箱
  { id: 'goose', name: 'Goose (本地)', bin: 'goose', command: 'goose run --no-session --text {prompt}', local: true },    // 本地 Agent（Ollama + ACP）
  // 别家会说 ACP 的（CodeBuddy 等，见 acp-agents.mjs）
  ...ACP_AGENTS.map(a => ({ id: a.id, name: a.name, bin: a.bin, command: onceCommand(a), acp: true })),
];
// 本机装了没有：没装的内置 Agent 不显示（自己加的总显示）
export const installed = a => !a?.bin || hasCommand(a.bin);
export function splitCommand(text) {
  const out = []; let cur = '', quote = '', had = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = ''; else if (c === '\\' && quote === '"' && i + 1 < text.length) cur += text[++i]; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; had = true; continue; }
    if (c === '\\' && i + 1 < text.length) { cur += text[++i]; had = true; continue; }
    if (/\s/.test(c)) { if (cur || had) out.push(cur); cur = ''; had = false; continue; }
    cur += c; had = true;
  }
  if (quote) throw new Error('命令里的引号没配对');
  if (cur || had) out.push(cur);
  return out;
}
// 在剪辑页的终端里怎么开这个 Agent（交互模式，见 term/term-server.mjs）：start 是新开一段对话，resume 是接着这个目录里上一次的聊。
// 自己加的 Agent 没写的话，就用它那条命令的第一个词。
// 不替 Agent 问权限：终端里开的各家都带上它自己的「全自动」开关
export const AUTO_FLAGS = { antigravity: '--dangerously-skip-permissions', claude: '--dangerously-skip-permissions', codex: '--dangerously-bypass-approvals-and-sandbox', ...Object.fromEntries(ACP_AGENTS.filter(a => a.auto).map(a => [a.id, a.auto])) };
export const SHELL_COMMANDS = {
  antigravity: { start: 'agy', resume: 'agy -c' },
  claude: { start: 'claude', resume: 'claude --continue' },
  codex: { start: 'codex', resume: 'codex resume --last' },
  goose: { start: 'goose session', resume: 'goose session -r' },
  ...Object.fromEntries(ACP_AGENTS.map(a => [a.id, a.shell || { start: a.bin, resume: '' }])),
};
// 同一个 Agent 里还能选模型、强度和上下文，存在 Agent 设置的 tune[编号] = { model, effort, context }，剪辑页终端里开会话、接对话都带上。
// Claude 的模型给几个别名可选，Codex、Antigravity 的模型名自己填。上下文只有 Claude 能选：200k、1m；空的跟 Claude 自己的设置走。
export const TUNES = {
  antigravity: { models: null, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  claude: { models: ['fable', 'opus', 'sonnet', 'haiku'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contexts: ['200k', '1m'] },
  codex: { models: null, efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  goose: { models: null, efforts: [] },
  ...Object.fromEntries(ACP_AGENTS.map(a => [a.id, { models: null, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }])),
};
// Codex、Antigravity 能用哪些模型现查：Codex 读它自己存在本机的模型清单（~/.codex/models_cache.json，只列它界面上也列的），
// Antigravity 问 agy models（一行一个：编号、Tab、名字）。回 { 编号: [{ id, name, efforts }] }，efforts 是这个模型能选的强度（空的就是不能选）；
// 查不到的那家不给（设置页就让自己填）。
// agy 的模型名带着强度（gemini-4-neon-high），和 --effort 是同一件事：两样都给又对不上它就报错。所以同一个模型的几档并成一个（gemini-4-neon），
// 强度单独选；名字后面不带档位的（Orchestrator）不能给强度。
const LEVEL = /^(.+)-(low|medium|high|xhigh|max)$/;
// 存着的 Antigravity 模型名带档位的拆成模型加强度（设置页照拆开的显示）
const splitLevel = (id, t = {}) => { const lvl = id === 'antigravity' && LEVEL.exec(String(t.model || '')); return lvl ? { ...t, model: lvl[1], effort: t.effort || lvl[2] } : t; };
// ACP 的那几家：装了的起一次问模型（和下面查 agy、Ollama 一起等），没装的给空清单（选单里就没有它，也不用过一分钟再查）
// 问 agy 要模型清单没回（多半没登录、在浏览器里开了登录页等着）：半小时内不再问，免得每分钟开一页
const agyHeld = { until: 0 };
export async function findModels({ agyWait = 8000, agyHold = agyHeld, codexCache = path.join(homedir(), '.codex', 'models_cache.json'), agy = 'agy', agyHome = path.join(homedir(), '.gemini', 'antigravity-cli'), acp = ACP_AGENTS, has = hasCommand, askAcp = acpModels } = {}) {
  const out = {};
  const acpFound = Promise.all(acp.map(async a => [a.id, has(a.bin) ? await askAcp(a) : []]));
  try {
    const list = JSON.parse(await readFile(codexCache, 'utf8')).models.filter(m => m.visibility === 'list' && safe(m.slug)).map(m => ({ id: m.slug, name: String(m.display_name || m.slug), efforts: (m.supported_reasoning_levels || []).map(x => x.effort).filter(e => TUNES.codex.efforts.includes(e)) }));
    if (list.length) out.codex = list;
  } catch { /* 没装 Codex、没存过清单 */ }
  // 等最多 8 秒；它留下的子进程占着输出不放也不干等，进程一退就收。
  // agy 没登录过就不问：没登录的 agy 一问就自己打开浏览器登录页
  const text = !agyLoggedIn(agyHome) || Date.now() < agyHold.until ? '' : await new Promise(resolve => {
    let got = '', done = false;
    const settle = v => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    const child = spawnCommand(agy, ['models'], { stdio: ['ignore', 'pipe', 'ignore'], env: withPath(process.env) });
    const timer = setTimeout(() => { child.kill(); agyHold.until = Date.now() + 30 * 60000; settle(''); }, agyWait);
    child.stdout.on('data', d => { got += d; });
    child.on('error', () => settle(''));
    child.on('exit', code => { if (code !== 0) settle(''); else setTimeout(() => settle(got), 300); });
    child.on('close', code => settle(code === 0 ? got : ''));
  });
  const list = [];
  for (const [raw, name] of text.split('\n').map(line => line.split('\t'))) {
    const id = raw.trim(), lvl = LEVEL.exec(id);
    if (!name || !safe(id)) continue;
    const base = lvl ? lvl[1] : id, had = list.find(m => m.id === base);
    if (had) { if (lvl && !had.efforts.includes(lvl[2])) had.efforts.push(lvl[2]); continue; }
    list.push({ id: base, name: lvl ? name.trim().replace(/\s*\([^)]*\)\s*$/, '') : name.trim(), efforts: lvl ? [lvl[2]] : [] });
  }
  for (const m of list) m.efforts.sort((a, b) => TUNES.antigravity.efforts.indexOf(a) - TUNES.antigravity.efforts.indexOf(b));
  if (list.length) out.antigravity = list;
  const ollama = await listOllamaModels();
  out.goose = ollama.length ? ollama : [{ id: DEFAULT_LOCAL_MODEL, name: DEFAULT_LOCAL_MODEL, efforts: [] }];
  for (const [id, list] of await acpFound) if (list) out[id] = list;
  return out;
}
const safe = v => (/^[\w.:-]{1,60}$/.test(String(v || '')) ? String(v) : '');
// 选模型一律贵的在上、便宜的在下：先按模型家族分开（编号第一段：gemini、claude、gpt……，家族照清单里第一次出现的先后，不混着排），
// 家族里按模型编号认出大概的输出价格（美元 / 百万 token）排，认不出价格的排在认得出的后面、保持原来的先后。
// 新出的模型先查官方价格再补进来。
const PRICES = [
  [/fable|mythos/, 40],
  [/carbon|^gemini-pro-orchestrator$/, 20],
  [/opus/, 20],
  [/neon/, 15],
  [/sonnet/, 10],
  [/hydrogen/, 7.5],
  [/haiku/, 0.5],
];
export const priceOf = id => { const s = String(id || '').toLowerCase(); return PRICES.find(([re]) => re.test(s))?.[1] ?? -1; };
const familyOf = id => String(id || '').toLowerCase().split(/[-_.:]/)[0];
export const byPrice = list => {
  const rows = list.map((m, i) => { const id = typeof m === 'string' ? m : m?.id; return { m, i, f: familyOf(id), p: priceOf(id) }; });
  const fam = [...new Set(rows.map(r => r.f))];
  return rows.sort((a, b) => fam.indexOf(a.f) - fam.indexOf(b.f) || b.p - a.p || a.i - b.i).map(x => x.m);
};
// Claude 自己设置里的模型（~/.claude/settings.json 的 model，比如 opus[1m]）：上下文选“默认”时跟着它走
export function claudeDefaultModel(file = path.join(homedir(), '.claude', 'settings.json')) {
  try { const m = JSON.parse(readFileSync(file, 'utf8')).model; return typeof m === 'string' ? m : ''; } catch { return ''; }
}
// Claude 的模型名带上下文：100 万写成 opus[1m]（命令行里加引号，zsh 不把方括号当通配符）。
// 选了 100 万或 20 万却没选模型，用 Claude 设置里那个模型；上下文选默认、模型选了的，Claude 设置里是 [1m] 就也带上，免得命令行的 --model 把它盖成 20 万
function claudeModel(model, context, base) {
  const plain = safe(String(base || '').replace(/\[1m\]$/, '')), big = context === '1m' || (!context && /\[1m\]$/.test(String(base || '')));
  const name = model || (context ? plain : '');
  return name ? (big ? `'${name}[1m]'` : name) : '';
}
// 上下文窗口：设置里一个通用值（cfg.window，单位 token，0 是各家默认），每家照自己能用的最多截断。
// Claude：超过 20 万用 [1m] 模型，--autocompact 定装到多少压缩（最少 10 万、最多 100 万）；
// Codex：不超过这个模型的上限（~/.codex/models_cache.json 的 max_context_window），装到九成压缩；别家改不了，不带。
export const WINDOWS = [0, 200000, 300000, 500000, 1000000];
// 额度用完时：stop 停下不动；wait 停下、等额度恢复后接着做（默认）；switch 按顺序交给勾选的备用模型（'Agent:模型'），没勾的绝不自动用
export const LIMIT_MODES = ['wait', 'stop', 'switch'];
export const onLimitOf = cfg => {
  const o = cfg?.onLimit || {};
  const fallbacks = Array.isArray(o.fallbacks) ? [...new Set(o.fallbacks.filter(x => typeof x === 'string' && /^[^:\s]{1,40}:[^|\s]{0,120}(?:\|[\w-]{1,24})?$/.test(x)))].slice(0, 20) : [];
  const caps = {};
  for (const raw of fallbacks) {
    const key = raw.split('|')[0], cap = o.caps?.[key];
    if (Number.isInteger(cap) && cap > 0 && cap < 100) caps[key] = cap;
  }
  return { mode: LIMIT_MODES.includes(o.mode) ? o.mode : 'wait', fallbacks, ...(Object.keys(caps).length ? { caps } : {}) };
};
export const okWindow = v => { const w = Math.round(Number(v) || 0); return w >= 100000 && w <= 2000000 ? w : 0; };
function codexMax(model, file = path.join(homedir(), '.codex', 'models_cache.json')) {
  try {
    const list = JSON.parse(readFileSync(file, 'utf8')).models || [], m = list.find(x => x.slug === model) || list.find(x => x.visibility === 'list');
    return Number(m?.max_context_window || m?.context_window) || 272000;
  } catch { return 272000; }
}
export function windowOf(id, window, model = '') {
  const w = okWindow(window);
  if (!w) return 0;
  if (id === 'claude') return Math.min(Math.max(w, 100000), 1000000);
  if (id === 'codex') return Math.min(w, codexMax(safe(model)));
  return 0;
}
// 只给窗口那几个参数（Codex 对话服务起 app-server 时用）
export function windowFlags(id, window, model = '') {
  const n = windowOf(id, window, model);
  if (!n) return '';
  if (id === 'claude') return `--autocompact ${n}`;
  if (id === 'codex') return `-c model_context_window=${n} -c model_auto_compact_token_limit=${Math.floor(n * 0.9)}`;
  return '';
}
// 模型、强度、上下文拼成命令行参数（模型名只认字母数字和 . : - _）
export function tuneFlags(id, tune = {}, base = id === 'claude' ? claudeDefaultModel() : '') {
  const model = safe(tune.model), effort = TUNES[id]?.efforts.includes(tune.effort) ? tune.effort : '', win = windowFlags(id, tune.window, model);
  if (id === 'codex') return [model && `-m ${model}`, effort && `-c model_reasoning_effort=${effort}`, win].filter(Boolean).join(' ');
  if (id === 'claude') {
    const n = windowOf('claude', tune.window), context = n ? (n > 200000 ? '1m' : '200k') : (TUNES.claude.contexts.includes(tune.context) ? tune.context : '');
    const m = claudeModel(model, context, base);
    return [m && `--model ${m}`, effort && `--effort ${effort}`, win].filter(Boolean).join(' ');
  }
  // 以前存的带档位的名字拆开：没另选强度就用名字里那一档，另选了就用选的（只给一次，免得对不上报错）
  // ACP 那几家：命令行有选模型参数的带上模型（强度只在对话里用 ACP 配置项设）
  if (['muse', 'grok'].includes(id)) return [model && `--model ${model}`, effort && `--reasoning-effort ${effort}`].filter(Boolean).join(' ');
  if (acpAgent(id)) return acpAgent(id).modelFlag && model ? `${acpAgent(id).modelFlag} ${model}` : '';
  if (id === 'antigravity') { const lvl = LEVEL.exec(model), m = lvl ? lvl[1] : model, e = effort || (lvl ? lvl[2] : ''); return [m && `--model ${m}`, e && `--effort ${e}`].filter(Boolean).join(' '); }
  return '';
}
// 认视频、给评论打分用的那条命令也跟着设置里选的模型、强度走（不然设置里选的模型不生效）：
// 选了的就把命令里原来的模型、强度参数换掉；选“默认”的那一项不动命令（Claude 默认命令里写的是 sonnet）。
const FLAG_RE = {
  model: { codex: /\s(?:-m|--model)(?:=|\s+)\S+/g, other: /\s--model(?:=|\s+)\S+/g },
  effort: { codex: /\s-c\s+model_reasoning_effort=\S+/g, other: /\s--(?:reasoning-)?effort(?:=|\s+)\S+/g },
};
export function withTune(command, id, tune = {}, base) {
  if (!TUNES[id]) return command;
  const model = safe(tune.model), effort = TUNES[id].efforts.includes(tune.effort) ? tune.effort : '', context = TUNES[id].contexts?.includes(tune.context) ? tune.context : '';
  let out = String(command || '');
  const kind = id === 'codex' ? 'codex' : 'other';
  // 命令里本来写死的模型（比如 sonnet）不跟着 Claude 设置走：只有真要换模型时才删旧参数
  const flags = tuneFlags(id, { model, effort, context }, model || context ? base : '');
  if (new RegExp(FLAG_RE.model[kind].source).test(` ${flags}`)) out = out.replace(FLAG_RE.model[kind], '');
  if (effort) out = out.replace(FLAG_RE.effort[kind], '');
  return flags ? `${out.trimEnd()} ${flags}` : out;
}
export function shellOf(agent, tune, base) {
  const built = SHELL_COMMANDS[agent.id];
  let first = '';
  try { first = splitCommand(String(agent.command || ''))[0] || ''; } catch { first = ''; }
  const flags = [tuneFlags(agent.id, tune, ...(base === undefined ? [] : [base])), built && !tune?.askBeforeAct ? AUTO_FLAGS[agent.id] : ''].filter(Boolean).join(' '), add = cmd => (cmd && flags ? `${cmd} ${flags}` : cmd);
  return { id: agent.id, flags, tune: splitLevel(agent.id, tune || {}), ...(agent.shell ? { custom: true } : {}), start: add(String(agent.shell || built?.start || first).slice(0, 200)), resume: add(String(agent.shellResume || built?.resume || '').slice(0, 200)) };
}
const MAX_OUTPUT = 2e6;   // Agent 的输出最多收这么多字，再多就不收了（防止失控的命令把内存占满）

// 跑一次：回它的标准输出。超时就杀掉；找不到命令、退出码不是 0 都算失败（带上它标准错误的最后一段）。
export function runAgentCommand(command, prompt, { timeoutMs = 360e3, cwd = tmpdir() } = {}) {
  return new Promise((resolve, reject) => {
    let argv;
    try { argv = splitCommand(String(command || '').trim()); } catch (e) { return reject(e); }
    if (!argv.length) return reject(new Error('命令是空的'));
    const inline = argv.some(a => a.includes('{prompt}'));
    argv = argv.map(a => a.split('{prompt}').join(prompt));
    const env = withPath(process.env);
    let job;
    // 工作目录不在，spawn 会误报成找不到命令
    try { mkdirSync(cwd, { recursive: true }); job = spawnCommand(argv[0], argv.slice(1), { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return reject(e); }
    let out = '', err = '', settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const timer = setTimeout(() => { job.kill(); finish(reject, new Error(`${Math.round(timeoutMs / 60e3)} 分钟没答`)); }, timeoutMs);
    job.stdout.setEncoding('utf8');
    job.stderr.setEncoding('utf8');
    job.stdout.on('data', d => { if (out.length < MAX_OUTPUT) out += d; });
    job.stderr.on('data', d => { err = (err + d).slice(-2000); });
    job.on('error', e => finish(reject, new Error(e.code === 'ENOENT' ? `找不到命令 ${argv[0]}` : e.message)));
    job.on('close', code => (code === 0 ? finish(resolve, out) : finish(reject, new Error(err.trim().slice(-200) || `退出码 ${code}`))));
    job.stdin.on('error', () => {});   // 命令不读标准输入就退出了：不算错
    job.stdin.end(inline ? '' : prompt);
  });
}

// Agent 的回答里取出那段 JSON（第一个 { 到最后一个 }）；没有或不是 JSON 就抛错。
export function jsonFrom(text) {
  const from = text.indexOf('{'), to = text.lastIndexOf('}');
  if (from < 0 || to <= from) throw new Error('Agent 的回答里没有 JSON');
  return JSON.parse(text.slice(from, to + 1));
}

// Agent 设置存在CatBox数据库（settings.mjs，key 是 agents）：{ current: 用哪个, overrides: { 内置的编号: 改过的命令 }, custom: [{ id, name, command }] }。
// ask(prompt)：用现在选的那个 Agent 跑一次，回它的输出。handle()：设置页用的接口（列出、选、改、加、试一下），处理了就回 true。
// 生图用哪个 Agent：默认跟对话用的同一家（没存 image，或存的是 same）；对话那家不会生图（Claude）就用 Codex。也可以在设置里单独选
// （Codex、Antigravity、自己加的）。每段对话自己选了 Agent 的，跟那一段：/api/agents?chat=<那一段的 Agent>（对话里环境变量 CATBOX_AGENT）。
// 封面和配图（cover 技能）生图前读这一项：服务的 /api/agents 的 image。
export const IMAGE_AGENTS = ['antigravity', 'codex', 'local'];
export const IMAGE_NAMES = { local: '本地 (Z-Image)' };
// 本地生图要装了 tools/mflux 才算有（新装的机器、Windows 上都没有）
export const LOCAL_IMAGE_SCRIPT = path.join(homedir(), 'CatBox', 'tools', 'mflux', 'generate.sh');
export const localImageReady = () => existsSync(LOCAL_IMAGE_SCRIPT);
// 生图也各有一条命令和一个模型强度，和对话的分开存：imageOverrides[编号]、imageTune[编号] = { model, effort }。
// 模型强度是一个选项：最好的那个模型（清单第一个）有高、中两档，别的只有高；默认最好的那个、高。命令行没有对应的参数，
// 只给生图的技能看（/api/agents 的 imageTune），由它写进提示词（强度就是出图质量）。
export const IMAGE_COMMANDS = {
  antigravity: 'agy -p {prompt}',
  codex: 'codex exec --skip-git-repo-check --sandbox workspace-write {prompt}',
  local: `${LOCAL_IMAGE_SCRIPT} --prompt {prompt}`,
};
export const IMAGE_MODELS = {
  antigravity: ['nano-banana-pro', 'nano-banana'],
  codex: ['gpt-image-1.5', 'gpt-image-1', 'gpt-image-1-mini'],
  local: ['z-image-turbo'],
};
// 模型清单查齐了留 10 分钟；有一家没查到的，一分钟后再查
const MODELS_MS = 600000, MODELS_RETRY_MS = 60000;
// workDir：一次性的活在哪个目录跑（用的一方给，默认临时目录）
// 认得的参数：多写一个不认得的（比如改了名漏改）就报错，不悄悄当没传
const AGENT_OPTIONS = new Set(['store', 'has', 'workDir', 'runner', 'models']);
export function createAgents(opts = {}) {
  const unknown = Object.keys(opts).filter(k => !AGENT_OPTIONS.has(k));
  if (unknown.length) throw new TypeError(`createAgents 不认得的参数：${unknown.join('、')}`);
  return makeAgents(opts);
}
function makeAgents({ store, has = installed, workDir = tmpdir(), runner = (command, prompt, opts = {}) => runAgentCommand(command, prompt, { cwd: workDir, ...opts }), models = process.env.CATBOX_FIND_MODELS === 'off' ? async () => ({}) : findModels } = {}) {
  // 正在查的那一次大家共用，不各查各的
  let finding = null, foundAt = 0, keepMs = 0, lastFound = {};
  const tunes = async () => {
    if (!finding || Date.now() - foundAt > keepMs) {
      foundAt = Date.now(); keepMs = Infinity;
      const pending = models().catch(() => ({})).then(got => {
        if (finding === pending) {
          foundAt = Date.now();
          keepMs = Object.keys(TUNES).every(id => TUNES[id].models || got[id]) ? MODELS_MS : MODELS_RETRY_MS;
          // 某家探测失败时保留上次查到的清单和强度。明确返回空清单时仍以新结果为准。
          lastFound = { ...lastFound, ...got };
          return lastFound;
        }
        return got;
      });
      finding = pending;
    }
    const found = await finding;
    return Object.fromEntries(Object.entries(TUNES).map(([id, t]) => { const models = t.models || found[id]; return [id, models ? { ...t, models: byPrice(models) } : t]; }));
  };
  const read = async () => (await store.read(null)) || { current: 'claude', overrides: {}, custom: [] };
  const listOf = cfg => [...BUILTIN_AGENTS.filter(a => has(a)).map(a => ({ ...a, builtin: true, defaultCommand: withTune(a.command, a.id, cfg.tune?.[a.id]), command: withTune(cfg.overrides?.[a.id] || a.command, a.id, cfg.tune?.[a.id]) })), ...(cfg.custom || []).filter(a => !acpAgent(a.id) || !has(acpAgent(a.id))).map(a => ({ ...a, builtin: false }))];
  const current = async () => { const cfg = await read(), list = listOf(cfg); return list.find(a => a.id === cfg.current) || list[0]; };
  const ask = async (prompt, opts) => { const cur = await current(); if (!cur) throw new Error('没有可用的 Agent'); return runner(cur.command, prompt, opts); };
  const builtinIds = new Set(BUILTIN_AGENTS.map(a => a.id));
  const imageIds = cfg => {
    const installed = new Set(listOf(cfg).map(a => a.id));
    return [...IMAGE_AGENTS.filter(id => !builtinIds.has(id) || installed.has(id)), ...(cfg.custom || []).filter(a => !IMAGE_AGENTS.includes(a.id)).map(a => a.id)];
  };
  const ownImage = cfg => (imageIds(cfg).includes(cfg.image) ? cfg.image : '');
  const imageOf = (cfg, chat = cfg.current) => ownImage(cfg) || (imageIds(cfg).includes(chat) ? chat : (imageIds(cfg)[0] || ''));
  // 模型强度：模型不在清单里的（自己加的 Agent 填的）照存；中只给最好的那个模型，别的都是高
  const imageTuneOf = (cfg, id) => {
    const t = cfg.imageTune?.[id] || {}, list = IMAGE_MODELS[id] || [], model = safe(t.model) || list[0] || '';
    return { model, effort: t.effort === 'medium' && (!list.length || model === list[0]) ? 'medium' : 'high' };
  };
  const imageCommands = cfg => Object.fromEntries(imageIds(cfg).map(id => {
    const own = (cfg.custom || []).find(a => a.id === id), base = IMAGE_COMMANDS[id] || own?.command || '';
    return [id, { defaultCommand: base, command: cfg.imageOverrides?.[id] || base }];
  }));
  // want：指定用哪家生图（支持 "agent" 或 "agent:model:effort"），不给就按设置
  const image = async (chat, want) => {
    const cfg = await read();
    const raw = String(want || '');
    const parts = raw.includes(':') ? raw.split(':') : null;
    const wantId = parts ? parts[0] : raw;
    const id = wantId && imageIds(cfg).includes(wantId) ? wantId : imageOf(cfg, chat || cfg.current);
    const a = listOf(cfg).find(x => x.id === id) || { id, name: IMAGE_NAMES[id] || id, builtin: true };
    const tune = parts && wantId === id && parts[1]
      ? { model: safe(parts[1]), effort: parts[2] === 'medium' ? 'medium' : 'high' }
      : imageTuneOf(cfg, id);
    return { ...a, command: imageCommands(cfg)[id]?.command || '', ...tune };
  };
  // chat：哪一家在对话（每段对话自己选的）；生图跟对话一样时按它定
  const view = async (cfg, chat = '') => {
    const list = listOf(cfg);
    const cur = list.some(a => a.id === cfg.current) ? cfg.current : (list[0]?.id || 'claude');
    return {
    current: cur,
    image: imageOf(cfg, list.some(a => a.id === chat) ? chat : cur),
    imageSame: !ownImage(cfg),
    imageAgents: imageIds(cfg),
    agents: list,
    tune: Object.fromEntries(Object.entries(cfg.tune || {}).map(([id, t]) => [id, splitLevel(id, t)])),
    tunes: await tunes(),
    imageTune: Object.fromEntries(imageIds(cfg).map(id => [id, imageTuneOf(cfg, id)])),
    imageModels: IMAGE_MODELS,
    imageCommands: imageCommands(cfg),
    hiddenModels: Array.isArray(cfg.hiddenModels) ? cfg.hiddenModels : [],
    window: okWindow(cfg.window),
    windows: WINDOWS,
    onLimit: onLimitOf(cfg),
    askBeforeAct: !!cfg.askBeforeAct,
  };
  };

  // 设置页送来的改动并进设置（不认识的、不合规的不收）
  function merge(cfg, value) {
    const ok = id => typeof id === 'string' && /^[a-z0-9-]{1,30}$/.test(id);
    if (Array.isArray(value.custom)) cfg.custom = value.custom.filter(a => a && typeof a === 'object' && !Array.isArray(a) && ok(a.id) && !BUILTIN_AGENTS.some(b => b.id === a.id)).slice(0, 20).map(a => ({ id: a.id, name: (typeof a.name === 'string' && a.name ? a.name : a.id).slice(0, 30), command: (typeof a.command === 'string' ? a.command : '').slice(0, 1000) }));
    if (value.overrides && typeof value.overrides === 'object') for (const [id, command] of Object.entries(value.overrides)) if (BUILTIN_AGENTS.some(b => b.id === id)) { if (command && command !== BUILTIN_AGENTS.find(b => b.id === id).command) (cfg.overrides ||= {})[id] = String(command).slice(0, 1000); else delete cfg.overrides?.[id]; }
    if (typeof value.current === 'string' && listOf(cfg).some(a => a.id === value.current)) cfg.current = value.current;
    if (!listOf(cfg).some(a => a.id === cfg.current)) cfg.current = listOf(cfg)[0]?.id || 'claude';
    if (value.image === 'same') delete cfg.image;
    else if (typeof value.image === 'string' && imageIds(cfg).includes(value.image)) cfg.image = value.image;
    // 模型、强度：{ tune: { 编号: { model, effort } } }，空的就是用它自己的默认
    if (value.tune && typeof value.tune === 'object') for (let [id, t] of Object.entries(value.tune)) if (TUNES[id] && t && typeof t === 'object') {
      t = splitLevel(id, t);
      const next = { model: safe(t.model), effort: TUNES[id].efforts.includes(t.effort) ? t.effort : '', context: TUNES[id].contexts?.includes(t.context) ? t.context : '' };
      // 查到的清单里写了这个模型能选哪几档：不在里面的强度不存（Orchestrator 不能给强度，给了 agy 报错）
      const known = lastFound[id]?.find(m => m.id === next.model);
      if (known?.efforts && !known.efforts.includes(next.effort)) next.effort = '';
      (cfg.tune ||= {})[id] = next;
    }
    // 上下文窗口：一个通用值，0 是各家默认
    if (value.window !== undefined) cfg.window = okWindow(value.window);
    if (value.askBeforeAct !== undefined) cfg.askBeforeAct = !!value.askBeforeAct;
    if (value.onLimit && typeof value.onLimit === 'object') cfg.onLimit = onLimitOf({ onLimit: { ...onLimitOf(cfg), ...value.onLimit } });
    if (value.imageTune && typeof value.imageTune === 'object') for (const [id, t] of Object.entries(value.imageTune)) if (imageIds(cfg).includes(id) && t && typeof t === 'object') {
      (cfg.imageTune ||= {})[id] = { model: safe(t.model), effort: t.effort === 'medium' ? 'medium' : 'high' };
    }
    if (value.imageOverrides && typeof value.imageOverrides === 'object') for (const [id, command] of Object.entries(value.imageOverrides)) if (IMAGE_COMMANDS[id]) { if (command && command !== IMAGE_COMMANDS[id]) (cfg.imageOverrides ||= {})[id] = String(command).slice(0, 1000); else delete cfg.imageOverrides?.[id]; }
    if (Array.isArray(value.hiddenModels)) {
      cfg.hiddenModels = [...new Set(value.hiddenModels.filter(x => typeof x === 'string' && /^[^:\s]{1,40}:[^\s]{1,120}$/.test(x)))].slice(0, 200);
    }
    return cfg;
  }
  // 存设置：串行排队读改写，避免并发修改互相覆盖；回设置页用的样子
  let saveQ = Promise.resolve();
  function save(value) {
    const next = saveQ.catch(() => {}).then(async () => {
      const cfg = merge(await read(), value || {});
      await store.write(cfg);
      return await view(cfg);
    });
    saveQ = next.catch(() => {});
    return next;
  }

  async function handle({ req, url, send, body, remote }) {
    const reply = (status, value) => { send(status, value); return true; };
    if (url.pathname === '/api/agents' && req.method === 'GET') { return reply(200, await view(await read(), url.searchParams.get('chat') || '')); }
    if (url.pathname === '/api/agents' && req.method === 'POST') {
      const value = (await body()) || {};
      return reply(200, await save(value));
    }
    return false;
  }
  // 剪辑页的终端用设置里选的那一个 Agent（终端上面不另外选）
  // 终端里怎么开：want 是这一段对话自己选的 Agent（没选或已经没有这个 Agent 就用设置里的）；
  // own 是这一段自己选的模型、强度（{ Agent 编号: { model, effort } }），选了的盖过设置里的，没选的跟设置
  const tuneFor = (cfg, id, own) => { const mine = own?.[id], base = { ...splitLevel(id, cfg.tune?.[id] || {}), window: okWindow(cfg.window), askBeforeAct: !!cfg.askBeforeAct }; return mine ? { ...base, model: safe(mine.model), effort: TUNES[id]?.efforts.includes(mine.effort) ? mine.effort : '' } : base; };
  const shell = async (want, own) => { const cfg = await read(), list = listOf(cfg), a = (want && list.find(x => x.id === want)) || await current(); if (!a) throw new Error('没有可用的 Agent'); return { ...shellOf(a, tuneFor(cfg, a.id, own)), tune: tuneFor(cfg, a.id, own) }; };
  // 这个 Agent 能选的模型（{ id, name, efforts }，efforts 空的是这个模型不能选强度）和强度
  const choices = async id => { const t = (await tunes())[id]; return t ? { models: (t.models || []).map(m => (typeof m === 'string' ? { id: m, name: m, efforts: t.efforts } : m)), efforts: t.efforts } : { models: [], efforts: [] }; };
  // 有哪些 Agent（编号、名字），剪辑页每段对话的下拉框用
  const names = async () => listOf(await read()).map(a => ({ id: a.id, name: a.name || a.id, builtin: a.builtin }));
  // 这一家的会员哪天到期（没填是空）
  const hiddenModels = async () => { const cfg = await read(); return Array.isArray(cfg.hiddenModels) ? cfg.hiddenModels : []; };
  const onLimit = async () => onLimitOf(await read());
  const lastTunes = async () => { const cfg = await read(); return Object.fromEntries(Object.entries(cfg.tune || {}).map(([id, t]) => [id, splitLevel(id, t)])); };
  const refreshModels = () => { finding = null; lastFound = {}; };
  return { ask, current, image, handle, shell, names, choices, save, hiddenModels, onLimit, lastTunes, refreshModels };
}
