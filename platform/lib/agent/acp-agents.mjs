// 会说 ACP（Agent Client Protocol）的别家命令行 Agent：在这里加一行，对话、终端、一次性的活、Agent 选单就都有它。
// 本机没装的不显示（hasCommand 按 PATH 找命令）。这里只放实测过的（tested 写测过的版本）；别人要接自己的 Agent，照表末的注释加一行。
// Antigravity（agy）和 Goose 的模型、环境变量各有讲究，还在 session.mjs、agents.mjs 里单独写。
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { agentEnv, createRpc } from './proc.mjs';
import { findCommand } from '../os.mjs';

// acp：起 ACP 的参数；once：一次性的活（提示从标准输入进）用的命令，没写的走 acp-once.mjs 借 ACP 跑一轮；
// shell：终端里交互开（start 新开、resume 接上一次）；auto：终端里全自动的开关；modelFlag：命令行选模型的参数（一次性和终端都带上）
export const ACP_AGENTS = [
  {
    id: 'codebuddy', name: 'CodeBuddy', bin: 'codebuddy', tested: '2.191.1',
    acp: ['--acp', '--permission-mode', 'bypassPermissions'],
    once: 'codebuddy -p --output-format text', modelFlag: '--model',
    shell: { start: 'codebuddy', resume: 'codebuddy -c' }, auto: '--dangerously-skip-permissions',
    // Hy4 flash（不花积分、按额度用）排第一（选单里第一个是默认、分高中两档）
    prefer: ['hy4flash-free'],
  },
  {
    id: 'muse', name: 'Muse Code', bin: 'muse', tested: '1.5.4',
    acp: ['acp'], once: 'muse exec {prompt}', modelFlag: '--model',
    shell: { start: 'muse', resume: 'muse resume --last' },
  },
  {
    id: 'grok', name: 'Grok Build', bin: 'grok', tested: '2.0.25',
    acp: ['agent', 'stdio'], once: 'grok -p {prompt} --output-format plain', modelFlag: '--model',
    shell: { start: 'grok', resume: 'grok --continue' },
  },
  // 接你自己的 Agent：它的命令行会说 ACP 就行（看它文档里的 acp / --acp，官方清单 agentclientprotocol.com/overview/agents）。
  // 照上面加一行，最少只要 id、name、bin、acp 四样，例如：
  //   { id: 'opencode', name: 'OpenCode', bin: 'opencode', acp: ['acp'] },
  // 加完：先在终端里把它登录好；重启猫窝，选单里就有它（模型清单现查）；platform/lib/agent/drivers/compat.json 的 agents 里记一行测的结果。
];
export const acpAgent = id => ACP_AGENTS.find(a => a.id === id) || null;

const ONCE = fileURLToPath(new URL('./acp-once.mjs', import.meta.url));
// 一次性的活用的命令：自己有 -p 的用它的，没有的借 ACP 跑一轮
export const onceCommand = a => a.once || `node "${ONCE}" ${[a.bin, ...a.acp].join(' ')}`;

// 本机有没有这个命令（PATH 加上 Homebrew 等常见位置；结果留一分钟，装上或卸掉一分钟内就跟上）
const seen = new Map();
export function hasCommand(bin, { env = agentEnv(), now = Date.now() } = {}) {
  if (!bin) return false;
  const hit = seen.get(bin);
  if (hit && now - hit.at < 60000) return hit.ok;
  const ok = !!findCommand(bin, env);
  seen.set(bin, { ok, at: now });
  return ok;
}

// 这家能用哪些模型：起一次 ACP、开一段新的，看它报的模型清单（configOptions 里 id 为 model 的一项，或 models.availableModels），
// 强度用模型自己写的 effortOptions。最多等 waitMs，拿不到回空（null）
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
export function acpModels(a, { waitMs = 20000, cwd = tmpdir() } = {}) {
  return new Promise(resolve => {
    let rpc = null, done = false;
    const settle = v => { if (done) return; done = true; clearTimeout(timer); try { rpc?.kill(); } catch { /* 已经退了 */ } resolve(v); };
    const timer = setTimeout(() => settle(null), waitMs);
    try {
      rpc = createRpc({ command: a.bin, args: a.acp, cwd, env: a.id === 'muse' ? { ...agentEnv(), MUSE_LOGIN: '0', MUSE_NO_AUTO_UPDATE: '1' } : agentEnv(), onExit: () => settle(null), onText: () => {} });
    } catch { settle(null); return; }
    rpc.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
      .then(() => rpc.call('session/new', { cwd, mcpServers: [] }))
      .then(got => settle(modelList(got, a.prefer)), () => settle(null));
  });
}
export function modelList(got, prefer = []) {
  const opt = (got?.configOptions || []).find(o => o.id === 'model');
  const flatten = items => (items || []).flatMap(x => x.options ? flatten(x.options) : [x]);
  const levels = flatten(got?.configOptions?.find(o => /thought|effort|reason/i.test(o.id + ' ' + o.category))?.options);
  const raw = opt?.options?.length ? flatten(opt.options).map(o => ({ id: o.value, name: o.name, desc: o.description, meta: o._meta }))
    : (got?.models?.availableModels || []).map(m => ({ id: m.modelId, name: m.name, desc: m.description, meta: m._meta }));
  const list = raw.filter(m => /^[\w.:-]{1,60}$/.test(String(m.id || ''))).map(m => ({
    id: String(m.id),
    // 不标「免费」：说明写 x0.00 credits 的也有额度、会用完，剩多少看额度圆环
    name: String(m.name || m.id).slice(0, 40),
    efforts: (m.meta?.effortOptions || levels).map(e => e.value).filter(e => LEVELS.includes(e)).sort((x, y) => LEVELS.indexOf(x) - LEVELS.indexOf(y)),
  }));
  // 同名的（花积分的 Hy4 flash 和不花积分的）后面带上编号分开
  const dup = new Set(list.filter(m => list.filter(x => x.name === m.name).length > 1).map(m => m.id));
  for (const m of list) if (dup.has(m.id)) m.name = `${m.name}（${m.id}）`;
  return [...list.filter(m => prefer.includes(m.id)), ...list.filter(m => !prefer.includes(m.id))];
}
