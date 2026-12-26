// 用户设置的是已用百分比。取最紧张的窗口，未知值不能当作还有 100%。
export function usedPercent(windows) {
  const left = windows.map(w => w.left).filter(n => Number.isFinite(n) && n >= 0 && n <= 100);
  return left.length ? 100 - Math.min(...left) : null;
}
const keyOf = m => m.agent + ':' + (m.model || '');
const keyOfRaw = raw => raw.split('|')[0];
export const laterModels = (order, key) => order.slice(order.findIndex(raw => keyOfRaw(raw) === key) + 1);
const blocked = '预计会超过用量上限，顺序中没有可用的后续模型。请手动选择模型或调整上限。';
const busy = '对话状态已变或仍有任务在跑，请稍后再发。';

export function createQuota({ chat, agents, switcher, store }) {
  const turns = new Map(), costs = new Map(), locks = new Map();
  // 用最近五轮的正增量均值（百分点）估算。取不到首个样本时预留两点。
  const estimate = key => {
    const samples = costs.get(key) || [];
    return samples.length ? Math.ceil(samples.reduce((a, b) => a + b, 0) / samples.length) : 2;
  };
  const note = (id, text) => chat.term('agent/note', { method: 'POST', id, body: { text } }).catch(() => {});
  async function read(m) {
    try { return usedPercent(await switcher.usage.forModel(m.agent, m.model, { fresh: true })); }
    catch { return null; }
  }
  async function available(m, caps, sample) {
    const key = keyOf(m), used = sample === undefined ? await read(m) : sample;
    if (await switcher.usage.authNeeded?.(m.agent)) return false;
    return caps[key] ? used !== null && used + estimate(key) <= caps[key] : used !== 100;
  }
  async function select(id, policy, key, stage, used) {
    const list = await switcher.catalog({ includeHidden: true });
    for (const raw of laterModels(policy.fallbacks, key)) {
      const [next, want] = raw.split('|');
      const m = list.find(x => keyOf(x) === next);
      if (!m || next === key) continue;
      const start = await read(m);
      if (!(await available(m, policy.caps, start))) continue;
      // 用量查询可能很慢，不能覆盖期间的手动选项或打断前后台任务。
      const cur = await switcher.current(id);
      if (keyOf(cur) !== key || JSON.stringify(await agents.onLimit()) !== JSON.stringify(policy)) return { error: busy };
      const label = m.group + ' ' + m.name;
      const tune = { model: m.model, effort: m.efforts?.includes(want) ? want : '' };
      if (cur.agent === m.agent) {
        const probe = await chat.term('close', { method: 'POST', id, body: { whenFree: true, whenIdle: true, dry: true, silent: true } });
        if (!probe.ok || (await probe.json()).held) return { error: busy };
        const r = await chat.term('agent/retune', { method: 'POST', id, body: { ...tune, label } });
        if (r.ok) await store.setTune(id, m.agent, tune);
        else await switcher.retune(id, tune);
      } else {
        const result = await switcher.move(id, m.agent, { ...tune, label, onlyIdle: true });
        if (!result.moved) return { error: busy };
      }
      const reason = stage === 'done' ? '本轮完成，接近用量上限' : '预计本轮会超过用量上限';
      await note(id, reason + '（' + key + ' ' + Number(used.toFixed(2)) + '% / ' + policy.caps[key] + '%），已切换至 ' + label);
      if (stage === 'before' && policy.caps[next] && start !== null) turns.set(id, { key: next, start });
      return { switched: true };
    }
    if (stage === 'done') {
      await note(id, '接近用量上限，顺序中没有可用的后续模型。下次发送前将重新检查。');
      return {};
    }
    return { error: blocked };
  }
  async function check(id, stage) {
    const previous = turns.get(id);
    turns.delete(id);
    if (stage === 'done' && !previous) return {};
    const policy = await agents.onLimit();
    if (policy.mode !== 'switch' || !policy.caps) return {};
    const cur = await switcher.current(id), key = keyOf(cur), cap = policy.caps[key];
    if (!cap || (stage === 'done' && previous.key !== key)) return {};
    const used = await read(cur);
    if (stage === 'done') {
      if (used !== null && used > previous.start) costs.set(key, [...(costs.get(key) || []), used - previous.start].slice(-5));
      if (used !== null && used < previous.start) return {}; // 新的计费窗口
      if (Math.max(previous.start, used ?? 0) + Math.max(5, estimate(key)) >= cap)
        return select(id, policy, key, stage, used ?? previous.start);
      return {};
    }
    if (used === null) {
      await note(id, '未读到当前模型用量，本轮沿用当前模型，无法预估是否超限。');
      return {};
    }
    if (used + estimate(key) > cap) return select(id, policy, key, stage, used);
    turns.set(id, { key, start: used });
    return {};
  }
  // 结束通知与下一次发送可能挨在一起。按对话串行化，不阻塞其他对话。
  function turn(id, stage) {
    const job = (locks.get(id) || Promise.resolve()).then(() => check(id, stage))
      .catch(() => ({ error: '用量检查或切换失败，请检查模型设置后重试。' }))
      .finally(() => { if (locks.get(id) === job) locks.delete(id); });
    locks.set(id, job);
    return job;
  }
  return { turn, available };
}
