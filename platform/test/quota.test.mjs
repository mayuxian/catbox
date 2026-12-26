import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuota, usedPercent } from '../core/quota.mjs';
import { onLimitOf } from '../lib/agent/agents.mjs';

test('上限仅保留顺序中模型的有效整数，与思考档位无关', () => {
  const fallbacks = ['muse:m|high', 'grok:', 'a:x', 'b:y'];
  const caps = { 'muse:m': 80, 'grok:': 50, 'a:x': 100, 'b:y': -1, 'z:z': 60 };
  assert.deepEqual(onLimitOf({ onLimit: { mode: 'switch', fallbacks, caps } }),
    { mode: 'switch', fallbacks, caps: { 'muse:m': 80, 'grok:': 50 } });
  assert.equal(usedPercent([{ left: null }]), null);
  assert.equal(usedPercent([{ left: 20 }, { left: 80 }, { left: null }]), 80);
});
function fixture() {
  const policy = { mode: 'switch', fallbacks: ['a:x', 'a:y|high', 'b:z'], caps: { 'a:x': 80, 'a:y': 60, 'b:z': 90 } };
  const used = { x: 79, y: 10, z: 10 }, calls = [], notes = [], auth = new Set();
  const cur = { agent: 'a', model: 'x' };
  const chat = { term: async (op, { body }) => {
    if (op === 'agent/note') notes.push(body.text);
    if (op === 'agent/retune') calls.push(body.model);
    return { ok: true, json: async () => ({ held: !!cur.busy }) };
  } };
  const switcher = {
    usage: { forModel: async (_, model, { fresh }) => fresh && used[model] != null ? [{ left: 100 - used[model] }] : [], authNeeded: async a => auth.has(a) },
    current: async () => ({ ...cur }),
    catalog: async () => policy.fallbacks.map(k => ({ agent: k[0], model: k[2], efforts: ['high'], group: k[0], name: k[2] })),
    move: async (_, agent, t) => { calls.push(t.model); Object.assign(cur, { agent, model: t.model }); return { moved: true }; },
  };
  const store = { setTune: async (_, agent, t) => Object.assign(cur, t) };
  const { turn } = createQuota({ chat, agents: { onLimit: async () => policy }, switcher, store });
  return { before: () => turn('chat', 'before'), done: () => turn('chat', 'done'), calls, notes, used, cur, policy, auth };
}
test('预计超限提前换同家模型，按档位续接，完成时不再重复换', async () => {
  const f = fixture();
  await f.before(); await f.done();
  assert.deepEqual(f.calls, ['y']); assert.equal(f.cur.effort, 'high'); assert.match(f.notes[0], /预计/);
});
test('正好够用先做完，再跳过上限模型，重复通知不重切，前一项恢复也不回切', async () => {
  const f = fixture(); f.used.x = 78; f.used.y = 60;
  await f.before(); assert.equal(f.calls.length, 0);
  f.used.x = 80; await Promise.all([f.done(), f.done()]);
  assert.deepEqual(f.calls, ['z']);
  f.used.x = 1; f.used.z = 90;
  assert.match((await f.before()).error, /没有可用/); assert.deepEqual(f.calls, ['z']);
});
test('近期真实增量参与下一轮估算', async () => {
  const f = fixture(); f.used.x = 30; await f.before(); f.used.x = 37; await f.done();
  f.used.x = 74; await f.before(); assert.deepEqual(f.calls, ['y']);
});
test('用量未知会提示，跳过未知的限额备选、未登录的备选', async () => {
  const f = fixture(); f.used.x = null; await f.before(); assert.match(f.notes[0], /未读到/);
  f.used.x = 80; f.used.y = null; f.auth.add('b');
  assert.ok((await f.before()).error); assert.deepEqual(f.calls, []);
});
test('保护后台任务，保留用户手动修改，未开启时不切换', async () => {
  const f = fixture(); f.cur.busy = true; assert.ok((await f.before()).error);
  f.used.x = 77; f.cur.busy = false; await f.before(); f.cur.model = 'y'; f.used.y = 60; await f.done();
  f.policy.mode = 'wait'; await f.before(); assert.deepEqual(f.calls, []);
});

test('真实对话接口在投递前跨 Agent 重开，消息只到新实例一次，后续超限拒发', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { createTerm } = await import('../lib/term/service.mjs');
  const top = await mkdtemp(path.join(tmpdir(), 'catbox-quota-'));
  const heard = [], stages = [];
  const driver = agent => (_, emit) => ({
    kind: 'acp', id: () => agent + '-test', async start() {}, async history() { return []; },
    send(text) {
      heard.push([agent, text]);
      emit({ t: 'turn', phase: 'run' });
      emit({ t: 'ai', text: '收到' });
      emit({ t: 'turn', phase: 'done' });
    }, interrupt() {}, close() {},
  });
  let agent = 'muse', quota;
  const svc = await createTerm({
    port: 0, runtimeDir: path.join(top, 'run'),
    resolve: async () => ({ cwd: top, spec: { agent } }),
    drivers: { muse: driver('muse'), grok: driver('grok') },
    quotaTurn: (id, stage) => { stages.push(stage); return quota.turn(id, stage); },
  });
  t.after(async () => { await svc.close(); await rm(top, { recursive: true, force: true, maxRetries: 3 }); });
  const term = (api, { body = {} } = {}) => fetch('http://127.0.0.1:' + svc.port + '/api/' + api + '?id=p1', {
    method: 'POST', headers: { Authorization: 'Bearer ' + svc.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const open = async () => assert.ok((await term('open', { body: { page: 'chat' } })).ok);
  let grokLeft = 70;
  const switcher = {
    current: async () => ({ agent, model: '' }),
    catalog: async () => [{ agent: 'grok', model: '', group: 'Grok', name: '默认' }],
    usage: { forModel: async a => [{ left: a === 'muse' ? 20 : grokLeft }] },
    move: async (_, next) => {
      assert.ok((await term('close')).ok);
      agent = next; await open(); return { moved: true };
    },
  };
  quota = createQuota({ chat: { term }, agents: { onLimit: async () => ({
    mode: 'switch', fallbacks: ['muse:', 'grok:'], caps: { 'muse:': 80, 'grok:': 85 },
  }) }, switcher });
  await open();
  assert.equal((await term('agent/send', { body: { text: '第一条' } })).status, 200);
  assert.deepEqual(heard, [['grok', '第一条']]);
  assert.deepEqual(stages, ['before', 'done']);
  grokLeft = 14;
  assert.equal((await term('agent/send', { body: { text: '第二条' } })).status, 409);
  assert.equal(heard.length, 1);
});
