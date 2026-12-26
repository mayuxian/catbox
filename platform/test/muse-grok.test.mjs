import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acpAgent, modelList } from '../lib/agent/acp-agents.mjs';
import { createUsage, parsePlan } from '../lib/agent/usage.mjs';
import { tuneFlags } from '../lib/agent/agents.mjs';

test('Muse 与 Grok 的 ACP、分组模型、推理档位与命令行参数', () => {
  assert.deepEqual(acpAgent('muse').acp, ['acp']);
  assert.deepEqual(acpAgent('grok').acp, ['agent', 'stdio']);
  const list = modelList({ configOptions: [{ id: 'model', options: [{ options: [{ value: 'm-1', name: 'M' }] }] },
    { id: 'reasoning_effort', options: [{ value: 'high' }, { value: 'invalid' }] }] });
  assert.deepEqual(list, [{ id: 'm-1', name: 'M', efforts: ['high'] }]);
  for (const id of ['grok', 'muse']) assert.equal(tuneFlags(id, { model: 'm-1', effort: 'high' }), '--model m-1 --reasoning-effort high');
});
test('用量解析区分未知、未登录和剩余百分比，主动查询绕过缓存', async () => {
  let percent = 30;
  const usage = createUsage({ run: async (id, args) => {
    assert.deepEqual(args, ['usage', '--json']);
    if (id === 'muse') throw new Error('Login required');
    return JSON.stringify({ status: 'ok', period: 'weekly', usedPercent: percent });
  } });
  assert.equal(await usage.authNeeded('muse'), true);
  assert.equal((await usage.forModel('grok'))[0].left, 70);
  percent++;
  assert.equal((await usage.forModel('grok', '', { fresh: true }))[0].left, 69);
  assert.deepEqual(parsePlan('grok', { partialFailure: true, usedPercent: 23 }), {});
  assert.deepEqual(parsePlan('muse', { allowance: { window: { used_percent: 75, resets_at_ms: 123 } } }),
    { five: { left: 25, resetAt: 123 }, week: null });
});
