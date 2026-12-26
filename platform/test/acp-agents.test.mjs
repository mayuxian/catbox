// 别家 ACP Agent：没装的不显示；模型清单照 ACP 报的拿；一次性命令的参数拆对
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACP_AGENTS, hasCommand, modelList, onceCommand } from '../lib/agent/acp-agents.mjs';
import { createAgents, findModels, tuneFlags, BUILTIN_AGENTS } from '../lib/agent/agents.mjs';
import { parseArgs } from '../lib/agent/acp-once.mjs';
import { DRIVERS } from '../lib/agent/session.mjs';
import { fakeCommand } from './_fake.mjs';

test('ACP 那几家都进了内置清单和驱动表，Gemini CLI 不在里面', () => {
  for (const a of ACP_AGENTS) {
    assert.ok(BUILTIN_AGENTS.some(b => b.id === a.id && b.acp), `${a.id} 在内置清单里`);
    assert.equal(typeof DRIVERS[a.id], 'function', `${a.id} 有驱动`);
  }
  assert.ok(!BUILTIN_AGENTS.some(b => b.id === 'gemini') && !DRIVERS.gemini, '不接 Gemini CLI');
  assert.equal(onceCommand(ACP_AGENTS.find(a => a.id === 'codebuddy')), 'codebuddy -p --output-format text');
  assert.match(onceCommand({ id: 'x', bin: 'opencode', acp: ['acp'] }), /acp-once\.mjs" opencode acp$/, '没有 -p 的借 ACP 跑一轮');
  assert.deepEqual(ACP_AGENTS.map(a => a.id), ['codebuddy', 'muse', 'grok'], '只放实测过的，别家由用户自己照注释加');
});

test('按 PATH 找命令：有的找得到，没有的找不到', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'catbox-has-'));
  try {
    await fakeCommand(dir, 'fakeagent');
    assert.equal(hasCommand('fakeagent', { env: { PATH: dir }, now: 1 }), true);
    assert.equal(hasCommand('nosuchagent-x', { env: { PATH: dir }, now: 1 }), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('没装的内置 Agent 不显示，自己加的照显示', async () => {
  let cfg = { current: 'claude', custom: [{ id: 'mine', name: '我的', command: 'mine' }] };
  const store = { read: async () => cfg, write: async v => { cfg = v; } };
  const agents = createAgents({ store, has: a => ['claude', 'codebuddy'].includes(a.bin), models: async () => ({}) });
  assert.deepEqual((await agents.names()).map(a => a.id), ['claude', 'codebuddy', 'mine']);
});

test('只装 Codex 时：生图列表不泄露未装的 antigravity，默认 current 落到 codex', async () => {
  let cfg = {}, r = null;
  const store = { read: async () => cfg, write: async v => { cfg = v; } };
  const agents = createAgents({ store, has: a => a.bin === 'codex', models: async () => ({}) });
  await agents.handle({ req: { method: 'GET' }, url: new URL('http://127.0.0.1/api/agents'), send: (_, v) => { r = v; } });
  assert.equal(r.current, 'codex');
  assert.ok(!r.imageAgents.includes('antigravity'), '未装 antigravity 不出现在生图列表');
  assert.ok(r.imageAgents.includes('codex') && r.imageAgents.includes('local'));
});

test('只装 Claude 和 Antigravity（未装 Codex）时：Claude 对话默认生图落到顺位第一的 antigravity 而不崩溃', async () => {
  let cfg = { current: 'claude' };
  const store = { read: async () => cfg, write: async v => { cfg = v; } };
  const agents = createAgents({ store, has: a => ['claude', 'agy'].includes(a.bin), models: async () => ({}) });
  const img = await agents.image('claude');
  assert.equal(img.id, 'antigravity');
  assert.ok(img.command.includes('agy'));
});

test('自定义第三方 Agent（无预置模型清单）在 catalog() 中保留默认项，不从设置页和选模型面板消失', async () => {
  const { createSwitch } = await import('../lib/agent/switch.mjs');
  let cfg = { current: 'claude', custom: [{ id: 'mycli', name: 'MyCustomCLI', command: 'echo ok' }] };
  const store = { read: async () => cfg, write: async v => { cfg = v; } };
  const agents = createAgents({ store, has: a => a.bin === 'claude', models: async () => ({}) });
  const sw = createSwitch({ agents, edit: { dir: async () => '/tmp', agent: async () => '', tune: async () => ({}), setAgent: async () => {}, setTune: async () => {}, handoff: async () => '' }, open: async () => [], close: async () => {}, reopen: async () => {} });
  const list = await sw.catalog({ includeHidden: true });
  const custom = list.find(x => x.agent === 'mycli');
  assert.ok(custom, '自定义 Agent 应出现在 catalog 中');
  assert.equal(custom.group, 'MyCustomCLI');
  assert.equal(custom.name, '默认');
  // 畸形 custom 项（非对象、非字符串 id/name/command）一律过滤，不污染 agents.json 与 imageAgents
  const saved = await agents.save({ custom: [null, 123, ['x'], { id: 1, name: {}, command: [] }, { id: 'ok-cli', name: {}, command: [] }] });
  assert.deepEqual(cfg.custom, [{ id: 'ok-cli', name: 'ok-cli', command: '' }]);
  assert.ok(!saved.imageAgents.includes(null) && !saved.imageAgents.includes(1));
});

test('装了但还拿不到模型清单的 Agent（新装还没跑过的 Codex）也列一项「默认」：这段用它时输入框底下写它，不落到排第一的那家', async () => {
  const { createSwitch } = await import('../lib/agent/switch.mjs');
  let cfg = { current: 'codex' };
  const store = { read: async () => cfg, write: async v => { cfg = v; } };
  const agents = createAgents({ store, has: a => ['claude', 'codex'].includes(a.bin), models: async () => ({}) });
  const sw = createSwitch({ agents, edit: { dir: async () => '/tmp', agent: async () => '', tune: async () => ({}), setAgent: async () => {}, setTune: async () => {}, handoff: async () => '' }, open: async () => [], close: async () => {}, reopen: async () => {} });
  const codex = (await sw.catalog()).filter(x => x.agent === 'codex');
  assert.deepEqual(codex.map(x => [x.model, x.name, x.group]), [['', '默认', 'Codex']]);
  assert.ok(codex[0].efforts.includes('high'), '强度照这家的能选');
});

const FAKE = [{ id: 'a1', bin: 'fake-a1', acp: ['acp'] }, { id: 'a2', bin: 'fake-a2', acp: ['acp'] }];
test('查不到 Antigravity 模型时，选单保留上次用的模型和强度', async () => {
  const { createSwitch } = await import('../lib/agent/switch.mjs');
  const store = { read: async () => ({ current: 'claude', tune: { antigravity: { model: 'gemini-x-medium' } } }) };
  const agents = createAgents({ store, has: a => ['agy', 'claude'].includes(a.bin), models: async () => ({}) });
  const sw = createSwitch({ agents, chat: {} });
  assert.deepEqual((await sw.catalog()).filter(m => m.agent === 'antigravity'), [
    { agent: 'antigravity', group: 'Antigravity', model: 'gemini-x', name: 'gemini-x', efforts: ['medium'] },
  ]);
  const forChat = async model => (await sw.catalog({ keep: { agent: 'antigravity', model, effort: 'high' } }))
    .filter(m => m.agent === 'antigravity').map(m => [m.model, m.efforts]);
  assert.deepEqual(await forChat('gemini-y'), [['gemini-y', ['high']], ['gemini-x', ['medium']]]);
  assert.deepEqual(await forChat('gemini-x'), [['gemini-x', ['high', 'medium']]]);
});

test('探测暂时失败时继续提供上次的模型和可选强度，恢复后采用新清单', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const model = { id: 'gemini-x', name: 'Gemini X', efforts: ['medium', 'high'] };
  const next = { id: 'gemini-y', name: 'Gemini Y', efforts: ['high'] };
  const results = [{ antigravity: [model] }, {}, { antigravity: [next] }, { antigravity: [] }];
  const agents = createAgents({ models: async () => results.shift() });
  for (const expected of [[model], [model], [next], []]) {
    assert.deepEqual((await agents.choices('antigravity')).models, expected);
    now += 11 * 60000;
  }
});

test('没装的 ACP Agent 给空模型清单（不去起它），装了的问它', async () => {
  const asked = [];
  const got = await findModels({ codexCache: '/nonexistent', agy: '/nonexistent-agy', acp: FAKE, has: bin => bin === FAKE[0].bin, askAcp: async a => { asked.push(a.id); return [{ id: 'm1', name: 'M1', efforts: [] }]; } });
  assert.deepEqual(asked, ['a1']);
  assert.deepEqual(got.a1, [{ id: 'm1', name: 'M1', efforts: [] }]);
  assert.deepEqual(got.a2, []);
});

test('模型清单：不标免费、同名分开、偏好的排前面、强度只留认识的', () => {
  const got = { configOptions: [{ id: 'model', options: [
    { value: 'hy4std', name: 'Hy4', description: 'x0.29 credits', _meta: { effortOptions: [{ value: 'high' }] } },
    { value: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', _meta: { effortOptions: [{ value: 'high' }, { value: 'enabled' }] } },
    { value: 'hy4flash', name: 'Hy4 flash', description: 'x0.03 credits' },
    { value: 'bad id!', name: '坏的' },
  ] }] };
  assert.deepEqual(modelList(got, ['hy4flash-free']), [
    { id: 'hy4flash-free', name: 'Hy4 flash（hy4flash-free）', efforts: ['high'] },
    { id: 'hy4std', name: 'Hy4', efforts: ['high'] },
    { id: 'hy4flash', name: 'Hy4 flash（hy4flash）', efforts: [] },
  ]);
  assert.deepEqual(modelList({ models: { availableModels: [{ modelId: 'a', name: 'A' }] } }).map(m => m.id), ['a'], '没有配置项的用 availableModels');
});

test('命令行参数：CodeBuddy 带 --model；没有选模型参数的不带；acp-once 拆出模型强度', () => {
  assert.equal(tuneFlags('codebuddy', { model: 'hy4flash-free', effort: 'high' }), '--model hy4flash-free');
  assert.equal(tuneFlags('opencode', { model: 'x', effort: 'high' }), '');
  assert.deepEqual(parseArgs(['opencode', 'acp', '--model', 'm', '--effort', 'low']), { bin: 'opencode', args: ['acp'], model: 'm', effort: 'low' });
  assert.deepEqual(parseArgs(['junie', '--acp', 'true']), { bin: 'junie', args: ['--acp', 'true'], model: '', effort: '' });
});

test('Antigravity 没登录过（没有目录，或有目录但日志里从没登录成功）就不跑 agy models：没登录的 agy 一跑就弹浏览器登录页', async () => {
  const top = await mkdtemp(path.join(os.tmpdir(), 'catbox-agy-')), mark = path.join(top, 'ran');
  const agy = await fakeCommand(top, 'agy', `require('fs').writeFileSync(${JSON.stringify(mark)}, ''); process.stdout.write('gemini-x-high\\tGemini X (High)\\n');`);
  try {
    const none = await findModels({ codexCache: '/nonexistent', agy, agyHome: path.join(top, 'nope'), acp: [] });
    assert.equal(existsSync(mark), false, '没有 agy 目录不该跑 agy');
    assert.equal(none.antigravity, undefined);
    // 没登录的 agy 跑过一次也会建目录、写日志（开头总有一句没登录）：照样不该跑
    await mkdir(path.join(top, 'home', 'log'), { recursive: true });
    await writeFile(path.join(top, 'home', 'log', 'cli-20260101_000000.log'), 'E0101 error getting token source: You are not logged into Antigravity.\n');
    await findModels({ codexCache: '/nonexistent', agy, agyHome: path.join(top, 'home'), acp: [] });
    assert.equal(existsSync(mark), false, '只有目录、没登录成功过不该跑 agy');
    await writeFile(path.join(top, 'home', 'log', 'cli-20260102_000000.log'), 'E0102 You are not logged into Antigravity.\nI0102 OAuth: authenticated successfully as someone@example.com\n');
    const got = await findModels({ codexCache: '/nonexistent', agy, agyHome: path.join(top, 'home'), acp: [] });
    assert.ok(existsSync(mark));
    assert.deepEqual(got.antigravity, [{ id: 'gemini-x', name: 'Gemini X', efforts: ['high'] }]);
  } finally { await rm(top, { recursive: true, force: true }); }
});

test('agy models 没回（没登录，在浏览器里开了登录页等着）：半小时内不再跑，不会每分钟开一页登录', async () => {
  const top = await mkdtemp(path.join(os.tmpdir(), 'catbox-agyhold-')), count = path.join(top, 'n');
  const agy = await fakeCommand(top, 'agy', `require('fs').appendFileSync(${JSON.stringify(count)}, 'x\\n'); setTimeout(() => {}, 5000);`);
  await mkdir(path.join(top, 'home', 'log'), { recursive: true });
  await writeFile(path.join(top, 'home', 'log', 'cli-20260101_000000.log'), 'OAuth: authenticated successfully as someone@example.com\n');
  try {
    const agyHold = { until: 0 };
    for (let i = 0; i < 3; i++) await findModels({ agyWait: 1500, agyHold, codexCache: '/nonexistent', agy, agyHome: path.join(top, 'home'), acp: [] });
    assert.equal((await readFile(count, 'utf8')).trim().split('\n').length, 1, '只跑了一次');
  } finally { await rm(top, { recursive: true, force: true }); }
});

test('选模型按家族分开（Gemini 在前、Claude 在后），家族里贵的在上，认不出价格的排后面保持原序', async () => {
  const store = { read: async () => ({}), write: async () => {} };
  const found = { antigravity: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5', 'claude-sonnet-5-5'].map(id => ({ id, name: id, efforts: [] })) };
  const agents = createAgents({ store, has: () => true, models: async () => found });
  const ids = (await agents.choices('antigravity')).models.map(m => m.id);
  assert.deepEqual(ids, ['gemini-4-carbon', 'gemini-pro-orchestrator', 'gemini-4-neon', 'gemini-pro-orchestrator-neon', 'gemini-4-hydrogen', 'gemini-helium', 'claude-opus-5-5', 'claude-sonnet-5-5'], '同一家族放一起，家族里贵的在上');
  assert.deepEqual((await agents.choices('claude')).models.map(m => m.id), ['fable', 'opus', 'sonnet', 'haiku']);
});
