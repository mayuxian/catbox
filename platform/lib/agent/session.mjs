// 一段 Agent 对话：底下是哪个 Agent 由驱动管，这里只管大家都一样的东西——对话条目、要你回答的、现在在干嘛、谁在看。
// 条目：{ k: 'me' | 'ai' | 'tools' | 'note' | 'ask', … }（和手机对话页、Claude 记录解析出来的一样）。
// 状态五种：idle 空闲、run 在干、ask 等你、done 干完了、error 出错；驱动退出了是 gone。
// 不让它卡死：在干活时好几分钟没动静（电脑睡着的时间不算）就告诉页面（stuck），页面给停下、重开；停下等它应答，等不到就收掉，
// 下一句接着原来那段。Agent 报的错归成几种说清楚（plain.mjs），原话和它的退出、认不出的消息都记进日志（CatBox日志）。
import { SESSION_LOST, errorKind, explainError } from './plain.mjs';
import { agentEnv } from './proc.mjs';
import { createClaudeDriver } from './drivers/claude.mjs';
import { createCodexDriver } from './drivers/codex.mjs';
import { createAcpDriver } from './drivers/acp.mjs';
import { DEFAULT_LOCAL_MODEL, OLLAMA_URL } from './local.mjs';
import { ACP_AGENTS } from './acp-agents.mjs';

// FILL：对话页起来时至少给这么多条历史；Agent 自己的记录读出来不够（截图多的会话记录很大，末尾一段装不下几条），从平台档案往前补
// 新开一段时附上的最近往来：总共多少字、每条最多多少字
const RECAP_CHARS = 6000, RECAP_ONE = 1200;
export const FILL = 50;
const KEEP = 600, START_MS = 60000, STILL_MS = 5 * 60000, STOP_MS = 15000;
// 启动期要接的那段不存在、或绑死的旧目录已经不在了；发话期只认 SESSION_LOST，不把工具报错的 ENOENT 误判成会话丢失
const BOOT_LOST = new RegExp(`${SESSION_LOST.source}|no such file or directory|enoent|not a directory`, 'i');
const NAMES = { antigravity: 'Antigravity', claude: 'Claude', codex: 'Codex', goose: 'Goose (本地)', ...Object.fromEntries(ACP_AGENTS.map(a => [a.id, a.name])) };

// 每个底层 Agent 用哪个驱动、命令是什么。别家会说 ACP 的 Agent 加在 acp-agents.mjs 里
const asks = o => !!(o.askBeforeAct || o.tune?.askBeforeAct);
export const DRIVERS = {
  claude: (o, emit) => createClaudeDriver({ ...o, askBeforeAct: asks(o) }, emit),
  codex: (o, emit) => createCodexDriver({ ...o, askBeforeAct: !!(o.askBeforeAct || o.tune?.askBeforeAct) }, emit),
  antigravity: (o, emit) => createAcpDriver({ bin: 'agy', args: asks(o) ? ['acp'] : ['acp', '--dangerously-skip-permissions'], ...o, askBeforeAct: asks(o) }, emit),
  goose: (o, emit) => createAcpDriver({
    bin: 'goose',
    args: ['acp', '--with-builtin', 'developer'],
    ...o,
    askBeforeAct: asks(o),
    env: agentEnv(o.env || process.env, {
      GOOSE_PROVIDER: 'ollama',
      GOOSE_MODEL: o.model || DEFAULT_LOCAL_MODEL,
      OLLAMA_HOST: OLLAMA_URL,
      GOOSE_MODE: asks(o) ? 'approve' : 'auto',
    }),
  }, emit),
  ...Object.fromEntries(ACP_AGENTS.map(a => [a.id, (o, emit) => createAcpDriver({ bin: a.bin, args: asks(o) && a.auto ? a.acp.filter(x => x !== a.auto) : a.acp, tune: 'config', ...o, askBeforeAct: asks(o) }, emit)])),
};

// bgBusy()：这段在后台还等着什么（后台命令、Monitor、定好的回来时间……），平台要重起底下的 Agent 前先问，等着的不重起；holdMs：等着时隔多久再问一次；
// log：写日志（终端服务的输出进CatBox日志）；stillMs：在干活时多久没动静算卡住；stopMs：停下以后等它应答多久；
// onFarewell：自己收掉时留的话（为什么收、没送出去的），宿主下次开这一条时放在最后
// 没给 bgBusy（单测、不在对话服务里）：不问后台，照原来当场收
const NO_BG = async () => false;
export function createSession({ id, agent, options = {}, drivers = DRIVERS, cachedItems = [], limit = null, onLimit = () => {}, onDone = () => {}, onNative = () => {}, onChange = () => {}, onFarewell = () => {}, onItems = null, bgBusy = NO_BG, holdMs = 30000, bgSettleMs = Math.min(holdMs, 15000), log = line => console.error(line), stillMs = STILL_MS, stopMs = STOP_MS }) {
  const make = drivers[agent];
  if (!make) throw Object.assign(new Error(`${agent} 还不能用对话方式`), { code: 'NO_DRIVER' });
  const seed = Array.isArray(cachedItems) && cachedItems.length ? cachedItems : (Array.isArray(options.earlier) ? options.earlier : []);
  const initial = seed.slice(-KEEP).map(x => (x?.k === 'ask' && !x.done ? { ...x, done: true } : { ...x }));
  const items = initial.slice(), listeners = new Set();
  let phase = options.prompt ? 'run' : 'idle', error = '', startedAt = Date.now(), outAt = Date.now(), doneAt = 0, driver = null;
  // waiting：这一轮在干时又发进来的话（不管是排在这边还是交给命令行自己排），这一轮结束就清；换 Agent 时带给新的那一段
  const queue = [], warmQueue = [], waiting = [];
  const say = text => log(`[对话 ${id} ${agent}] ${String(text).slice(0, 2000)}`);
  const plain = (raw, kind = '') => explainError(raw, { resetAt, agent: NAMES[agent] || agent, kind });
  // gen：第几个驱动（接不上时换一个）；fresh：接不上原来那段、新开了一段时说的话
  // swapping：正在底下重起驱动；laterTune：在干活或预热时换的模型强度，完事再重起；laterReload：配置更新待这一轮完了无感重载
  // switching：前端可见的「等待切换 / 正在切换」状态（同 Agent 换模型或跨 Agent 等待本轮/后台结束）
  let gen = 0, fresh = '', swapping = null, laterTune = false, tuneLabel = '', switching = null, laterReload = false, reloadReason = '', warming = false, ready = false, saveTimer = null;
  // asleep：配置更新时这一段正闲着，底下的进程先收掉、不马上重起（免得一堆没人用的 Agent 同时起来、冷不丁弹系统权限框）；
  // 下次说话（或换模型强度后说话）再起，接着原来那段。sleepNative：收掉前记下的原会话编号
  let asleep = '', sleepNative = '', sleepTalked = false;
  // held：平台要重起底下的 Agent（换模型强度、配置更新），但这段在后台还等着东西：先不重起，隔 holdMs 再看，空了、后台也等完了再重起。
  // 重起 = 收掉 Agent 进程，它在后台起的命令、Monitor 会跟着被它自己收掉
  let held = null, holdTimer = null;
  // talked：这一段在当前 Agent 底下真说过话（交接过来的别家记录不算），决定重起时要不要接着原来的编号
  // limitAt：这一段最近一次因为额度用完停下的时间（再说话就清掉），主服务据此按设置停着、等恢复接着做或换备用模型；
  // 宿主把它落盘（limit 带进来的是重启前记下的），变了用 onLimit 报出去
  let limitAt = Number(limit?.at) || 0;
  const tellLimit = () => { try { onLimit(limitAt ? { at: limitAt, resetAt: resetOf() } : null); } catch { /* 报不出去不影响对话 */ } };
  // 几点恢复：只认停下以后才到的时间（停下之前就过了的是上一回的，不算），过了也照报，主服务据此马上接着做
  const resetOf = () => (resetAt > limitAt ? resetAt : 0);
  // 额度用完怎么认：先看驱动照 Agent 给的记号标的 kind（rate_limit_event、错误代号），没标才退回去看原话
  const seeLimit = (raw, kind = '') => { if ((kind || errorKind(raw)) === 'limit') { limitAt = Date.now(); onChange(); tellLimit(); } };
  let talked = false, resetAt = Number(limit?.resetAt) || 0, retried = false, stopping = false, stopTimer = null, runAt = options.prompt ? Date.now() : 0, stopAt = 0, stuck = false, quiet = 0, holdUntil = 0, tickAt = Date.now(), ticker = null;
  // inFlight：本轮刚送给底层驱动、还没收到任何回复的原始用户文本；recoverTried：防发话期会话丢失死循环（每轮最多自动新开重发一次）
  let inFlight = '', recoverTried = 0;

  const persist = (now = false, as = phase) => {
    if (!onItems || warming) return;
    if (now) {
      clearTimeout(saveTimer); saveTimer = null;
      Promise.resolve(onItems(items.slice(), { native: driver?.id?.() || options.resume || '', phase: as })).catch(() => {});
      return;
    }
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; persist(true); }, 400);
    saveTimer.unref?.();
  };
  const broadcast = msg => { for (const fn of listeners) fn(msg); };
  const setSwitching = val => {
    const next = val ? { label: String(val.label || ''), state: val.state === 'switching' ? 'switching' : 'wait', reason: String(val.reason || ''), ...(val.external ? { external: true } : {}) } : null;
    if (JSON.stringify(switching) === JSON.stringify(next)) return;
    switching = next;
    broadcast({ op: 'switching', switching });
  };
  const put = (i, item) => { broadcast({ op: 'put', i, item }); persist(false); };
  const push = item => {
    items.push(item);
    if (items.length > KEEP) { items.splice(0, items.length - KEEP); broadcast(snapshot()); persist(false); return; }
    put(items.length - 1, item);
  };
  const pendingAsks = () => items.filter(x => x.k === 'ask' && !x.done);
  // gone 是终点：退出以后迟到的事件（被拒掉的请求、出错）不能把它改回活的
  const setPhase = (p, err = '') => {
    if (phase === 'gone') return;
    if (p === 'gone') { clearInterval(ticker); clearTimeout(stopTimer); }
    if (p !== 'run') { quiet = 0; if (stuck) setStuck(false); }
    if (p !== 'run' && p !== 'ask') waiting.length = 0;
    const next = pendingAsks().length && p !== 'gone' ? 'ask' : p;
    if (next === phase && err === error) return;
    const busy = x => x === 'run' || x === 'ask';
    if (busy(next) && !busy(phase)) runAt = Date.now();
    else if (!busy(next)) { runAt = 0; stopping = false; }
    phase = next; error = err;
    broadcast({ op: 'phase', phase, error, runAt, stopping, now: Date.now() });
    onChange();
  };

  const setStuck = v => { stuck = v; broadcast({ op: 'stuck', stuck: v }); if (v) say(`${Math.round(stillMs / 60000)} 分钟没动静`); };
  // 在干活时数没动静的时间；两次之间隔得太久是电脑睡着了，那一段不算
  const tick = Math.max(20, Math.min(15000, stillMs / 4));
  function watch() {
    const now = Date.now(), dt = now - tickAt;
    tickAt = now;
    if (phase !== 'run' || stuck || dt > tick * 3) return;
    // 正在等一步本来就要跑很久的（长命令、子 Agent）：它的期限加一分钟之内不算没动静
    if (now < holdUntil) return;
    quiet += dt;
    if (quiet >= stillMs) setStuck(true);
  }
  // 收掉这一段（停不下来、你点了重开）：留话给下次开的那一段，页面重新接上原来那段
  function hard(why) {
    say(why);
    const left = queue.splice(0);
    onFarewell(left.length ? `${why}；这几句没送出去：${left.join(' / ')}` : why);
    close();
  }
  function close({ persist: wantPersist = true } = {}) {
    // 收掉就不会再变了：按已经停下存，最后一条（说到一半的回复、刚发还没回的话）也进档案
    if (wantPersist && ready && items.length) persist(true, 'gone');
    clearTimeout(saveTimer); saveTimer = null;
    clearTimeout(holdTimer); holdTimer = null; held = null;
    if (phase !== 'gone') { clearInterval(ticker); clearTimeout(stopTimer); warming = false; phase = 'gone'; broadcast({ op: 'phase', phase, error: '', closed: true }); onChange(); }
    if (!asleep) driver?.close();
    listeners.clear();
  }

  function emit(ev) {
    outAt = Date.now();
    quiet = 0;
    if (stuck) setStuck(false);
    if (ev.t === 'log') { say(ev.text); return; }
    // 已主动收掉（phase === 'gone'）后，底层进程迟到的 exit / 报错只记日志，绝不再往对话条目或缓存里塞「退出码 143」
    if (phase === 'gone') return;
    if (ev.t === 'alive') return;
    if (ev.t === 'wait') { holdUntil = Math.max(holdUntil, Date.now() + ev.ms + 60000); return; }
    if (ev.t === 'limit') { resetAt = ev.resetAt; if (limitAt) tellLimit(); return; }
    if (ev.t === 'retry') { say(`在重试：${ev.text}`); if (!retried) { retried = true; push({ k: 'note', text: '出错了，正在重试…', at: Date.now() }); } return; }
    if (ev.t === 'err') { seeLimit(ev.text, ev.kind); say(`出错：${ev.text}`); push({ k: 'note', text: plain(ev.text, ev.kind), at: Date.now() }); return; }
    if (ev.t === 'id') { onNative(ev.id); return; }
    // 驱动自己接不上原来那段、新开了（Codex、ACP）
    if (ev.t === 'fresh') { say(`接不上原来那段，新开了：${ev.text || ''}`); fresh = '原来那段对话接不上，新开了一段'; return; }
    if (ev.t === 'ai') {
      inFlight = ''; recoverTried = 0;
      const lastOne = items.at(-1);
      if (ev.append && lastOne?.k === 'ai' && lastOne.key === ev.key) { lastOne.text += ev.text; put(items.length - 1, lastOne); return; }
      push({ k: 'ai', text: ev.text, key: ev.key, at: Date.now() });
      return;
    }
    if (ev.t === 'me') { push({ k: 'me', text: ev.text, at: Date.now() }); return; }
    if (ev.t === 'tool') {
      inFlight = ''; recoverTried = 0;
      const lastOne = items.at(-1);
      if (lastOne?.k === 'tools') { lastOne.list = [...lastOne.list, ev.label].slice(-30); lastOne.n++; put(items.length - 1, lastOne); }
      else push({ k: 'tools', list: [ev.label], n: 1, at: Date.now() });
      return;
    }
    if (ev.t === 'note') { push({ k: 'note', text: ev.text, at: Date.now() }); return; }
    if (ev.t === 'ask') { push({ k: 'ask', ...ev.ask, done: false, at: Date.now() }); setPhase('ask'); onChange(); return; }
    if (ev.t === 'asked') {
      const i = items.findIndex(x => x.k === 'ask' && x.id === ev.id && !x.done);
      if (i >= 0) { items[i] = { ...items[i], done: true }; put(i, items[i]); }
      setPhase(phase === 'ask' ? 'run' : phase);
      return;
    }
    if (ev.t === 'turn') {
      let { phase: p, error: err = '' } = ev;
      // 发话期会话/轨迹失效（如 ACP 的 session/load 乐观返回成功，到 session/prompt 才报 trajectory not found）：
      // 自动清掉失效会话编号、新开一段并附上本地对话摘要重发刚才那句，不把原始错误露给用户
      if (p === 'error' && !stopping && SESSION_LOST.test(err) && recoverTried < 1) {
        recoverTried++;
        say(`会话已失效，自动新开一段继续：${err}`);
        options.resume = ''; options.sessionId = ''; options.last = false;
        onNative('');
        if (inFlight) { queue.unshift(inFlight); inFlight = ''; }
        push({ k: 'note', text: '原来那段对话已失效，已自动新开一段继续', at: Date.now() });
        setPhase('run');
        void swap('会话已失效', '', { fresh: true });
        return;
      }
      const finished = p === 'done' && !stopping && (phase === 'run' || phase === 'ask');
      if (p !== 'run') {
        if (p === 'done') { inFlight = ''; recoverTried = 0; }
        else inFlight = '';
        doneAt = Date.now(); retried = false; holdUntil = 0;
        // 这一轮完了，还挂着的提问没人等了，收起来（不然一直停在等你）
        for (const [i, x] of items.entries()) if (x.k === 'ask' && !x.done) { items[i] = { ...x, done: true }; put(i, items[i]); }
        // 你点的停下：不算出错
        if (stopping) { stopping = false; clearTimeout(stopTimer); if (p === 'error') say(`停下时它说：${err}`); p = 'done'; err = ''; push({ k: 'note', text: '已停下', at: Date.now() }); }
      }
      if (p === 'error') { seeLimit(err, ev.kind); say(`这一轮出错：${err}`); err = plain(err, ev.kind); if (!(items.at(-1)?.k === 'note' && items.at(-1).text === err)) push({ k: 'note', text: err, at: Date.now() }); }
      setPhase(p, err);
      if (p !== 'run') persist(true);
      if (p !== 'run' && laterTune) { const lbl = tuneLabel; laterTune = false; laterReload = false; reloadReason = ''; void swapWhenFree('', lbl); }
      else if (p !== 'run' && laterReload) { const r = reloadReason; laterReload = false; reloadReason = ''; void swapWhenFree(r); }
      else if (p !== 'run' && held) void swapWhenFree(held.why, held.label);
      else if (p !== 'run') {
        if (switching && !switching.external && switching.state === 'wait' && switching.reason === 'run') { tuneLabel = ''; setSwitching(null); }
        if (queue.length) flush();
        else if (finished) onDone();
      }
      return;
    }
    if (ev.t === 'exit') { seeLimit(ev.error); const err = ev.error ? plain(ev.error) : ''; if (err) push({ k: 'note', text: err, at: Date.now() }); setPhase('gone', err); }
  }
  // 不能插话的（ACP）：在干活时说的话先排着，这一轮完了一起送
  const flush = () => { const text = queue.splice(0).join('\n\n'); if (text) toAgent(text); };
  // 起来后第一次往 Agent 发话：前面附上按本地对话记录要补的（见 leadFrom），只附一次
  let lead = '';
  const toAgent = text => { inFlight = text; const t = lead ? `${lead}\n\n【用户这次说的】\n${text}` : text; lead = ''; driver.send(t); };
  // 本地对话记录里最后一次回复之后、还没人回的话：换过 Agent、上一家退出或被打断时，这家 Agent 多半没收到，原话补上；换过 Agent 的再写明交接稿在哪。
  // 它自己的记录（own）里已经有的不补：被打断的那一轮它收到过，再补一遍它会把那件事（比如一条重启命令）从头再做
  function leadFrom(history, own = [], { skipTexts = [], forceRecap = false } = {}) {
    const lastAi = history.findLastIndex(x => x?.k === 'ai' && String(x.text || '').trim());
    const heard = own.filter(x => x?.k === 'me').map(x => String(x.text || ''));
    const skip = new Set(skipTexts.map(t => String(t || '').trim()).filter(Boolean));
    const missed = history.slice(lastAi + 1).filter(x => x?.k === 'me' && String(x.text || '').trim()).map(x => String(x.text).trim()).filter(t => !skip.has(t) && !heard.some(h => h.includes(t)) && !String(options.prompt || '').includes(t));
    const parts = [];
    if (options.handoff) parts.push(options.handoff);
    // 新开的一段（原来那段接不上、没记下编号）又没有交接稿，或发话期会话失效被迫从零新开：把本地记录最近的往来附上，不然它会当成一段新对话
    if ((!own.length && !options.handoff) || forceRecap) { const r = recapOf(history.slice(0, lastAi + 1)); if (r) parts.push(r); }
    if (missed.length) parts.push(`按本地对话记录，上次回复之后用户还说了这几句，还没人回（可能没送到你这里），一并处理：\n${missed.map((t, i) => `${i + 1}. ${t}`).join('\n')}`);
    return parts.length ? `【平台补充】\n${parts.join('\n\n')}` : '';
  }
  // 最近的往来（用户和 Agent 说的话，不带工具步骤）：从后往前取，总长不超过 RECAP_CHARS，每条过长的截断
  function recapOf(list) {
    const lines = [];
    let size = 0;
    for (const x of [...list].reverse()) {
      if (x?.k !== 'me' && x?.k !== 'ai') continue;
      let t = String(x.text || '').trim();
      if (!t) continue;
      if (t.length > RECAP_ONE) t = `${t.slice(0, RECAP_ONE)}…`;
      const line = `${x.k === 'me' ? '用户' : '你'}：${t}`;
      if (size + line.length > RECAP_CHARS) break;
      lines.unshift(line); size += line.length;
    }
    if (!lines.length) return '';
    return `这是这段对话新开的一段，你不记得前面的事。按本地对话记录，最近的往来是（更早的在这段对话目录的 .catbox/history/ 里）：\n${lines.join('\n\n')}`;
  }

  // 起一个驱动（一分钟没起来就算起不来）；换掉的那个驱动迟到的事件不再算数（日志照记）
  async function boot(opts) {
    // 起的时候它退出了不算没了（起不来由 start 报，接不上时还要换一个）
    const g = ++gen;
    let up = false;
    // 还没起好时它报的一轮出错（如 --resume 接不上时 Claude 先吐一条 error_during_execution 再退出）：只记日志，
    // 接不上由下面降级新开，起不来由 start 报，都不往对话里塞原始错误
    driver = make(opts, ev => {
      if (ev.t === 'log') return emit(ev);
      if (g !== gen) return;
      if (!up && ev.t === 'turn') { if (ev.phase === 'error') say(`起的时候它说：${ev.error || ''}`); return; }
      if (up || ev.t !== 'exit') emit(ev);
    });
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('Agent 一分钟没起来')), START_MS); });
    try { await Promise.race([driver.start(), late]); up = true; } finally { clearTimeout(timer); }
  }
  // 换模型强度或 MCP/技能热插拔时：在底下无感重起驱动、接着同一段，页面不动；
  // 换的时候说的话先排着，起好了一起送
  // 接不上、新开了一段，而新的这段还没有编号（Claude 说第一句话才给）：让宿主把记着的旧编号划掉，下次别再去接
  function forgetLost() { if (!driver?.id?.()) onNative(''); }
  // 平台要重起时走这里：正在干活、预热、重起中的等这一轮完了再看；后台还等着的先挂起，隔 holdMs 再看；
  // 后台任务刚结束时留一个 bgSettleMs 观察期，避免抢在 Agent 收到后台完成通知、自主唤醒继续干活之前把进程杀掉
  async function swapWhenFree(why = '', label = '') {
    const prevHeld = held;
    held = {
      why,
      label: label || prevHeld?.label || '',
      noted: !!prevHeld?.noted,
      wasBgBusy: !!prevHeld?.wasBgBusy,
      bgClearAt: prevHeld?.bgClearAt || 0,
      bgClearOutAt: prevHeld?.bgClearOutAt || 0,
    };
    clearTimeout(holdTimer); holdTimer = null;
    if (phase === 'gone') { held = null; return; }
    if (warming || swapping || phase === 'run' || phase === 'ask') { held.bgClearAt = 0; return; }
    // 睡着的：Agent 进程已经收了，重起不会断掉什么
    if (!asleep && await bgBusy().catch(() => true)) {
      if (phase === 'gone' || !held) return;
      held.wasBgBusy = true;
      held.bgClearAt = 0;
      if (!why) {
        const lbl = held.label || tuneLabel || options.model || '新模型';
        setSwitching({ label: lbl, state: 'wait', reason: 'bg' });
        if (!held.noted) { held.noted = true; push({ k: 'note', text: `后台还有任务在跑，等任务结束后换成 ${lbl}`, at: Date.now() }); }
      }
      holdTimer = setTimeout(() => { if (held) void swapWhenFree(held.why, held.label); }, holdMs);
      holdTimer.unref?.();
      // 换还要等，用户排着的话不跟着等
      if (queue.length && phase !== 'run' && phase !== 'ask') flush();
      return;
    }
    if (!held || phase === 'gone' || warming || swapping || phase === 'run' || phase === 'ask') return;
    if (!asleep && held.wasBgBusy && bgSettleMs > 0) {
      const now = Date.now();
      if (!held.bgClearAt || held.bgClearOutAt !== outAt) {
        held.bgClearAt = now;
        held.bgClearOutAt = outAt;
        holdTimer = setTimeout(() => { if (held) void swapWhenFree(held.why, held.label); }, bgSettleMs);
        holdTimer.unref?.();
        return;
      }
      const left = bgSettleMs - (now - held.bgClearAt);
      if (left > 0) {
        holdTimer = setTimeout(() => { if (held) void swapWhenFree(held.why, held.label); }, left);
        holdTimer.unref?.();
        return;
      }
    }
    const w = held.why, lbl = held.label; held = null;
    return swap(w, lbl);
  }
  // 闲着时的配置更新：底下的进程先收掉，下次说话再起
  function sleep(why) {
    sleepNative = driver?.id?.() || ''; sleepTalked = talked;
    asleep = why;
    say(`${why}，先收掉，下次说话再起`);
    // 换一代：收掉的驱动迟到的退出事件不算这一段没了
    gen++;
    driver?.close();
  }
  function swap(why = '', label = '', { fresh: forceFresh = false } = {}) {
    const native = forceFresh ? '' : ((asleep ? sleepNative : driver?.id?.()) || '');
    // 睡着的那个驱动已经收掉了，不用再关；收掉之前没真说过话的，醒来也不去接预分配的编号（叫醒它的那句不算）
    const old = asleep ? null : driver, said = asleep ? sleepTalked : talked;
    asleep = ''; sleepNative = '';
    const whyLabel = why || '换模型强度';
    if (!why) setSwitching({ label: label || tuneLabel || options.model || '新模型', state: 'switching' });
    const hasTurns = !forceFresh && !!(options.resume || said);
    const nextOpts = forceFresh
      ? { ...options, resume: '', sessionId: '', last: false, prompt: '' }
      : (native && hasTurns ? { ...options, resume: native, sessionId: '', last: false, prompt: '' } : { ...options, prompt: '' });
    say(`${whyLabel}，重起${forceFresh ? '新开一段' : `接着 ${native || '原来那段'}`}`);
    swapping = boot(nextOpts)
      .catch(e => {
        if (!nextOpts.resume || !BOOT_LOST.test(String(e?.message || e)) || phase === 'gone') throw e;
        say(`${whyLabel}接不上 ${nextOpts.resume}：${e.message}；新开一段`);
        driver?.close();
        return boot({ ...options, resume: '', sessionId: '', last: false, prompt: '' }).then(forgetLost);
      })
      .then(async () => {
        if (phase === 'gone') { swapping = null; driver?.close(); return; }
        // 重起后落到了新的一段（接不上新开、或它自己换了编号）：它的记录是空的，下一句前附上最近的往来
        const own = await driver.history().catch(() => []);
        if (phase === 'gone') { swapping = null; driver?.close(); return; }
        if (!own.length && (items.some(x => x?.k === 'ai') || options.handoff)) lead = leadFrom(items.slice(), own, { skipTexts: queue, forceRecap: forceFresh });
        swapping = null;
        // 重起的时候又换了一次或配置又改了：再重起一次
        if (laterTune) { const lbl = tuneLabel; laterTune = false; laterReload = false; reloadReason = ''; return swap('', lbl); }
        if (laterReload) { const r = reloadReason; laterReload = false; reloadReason = ''; return swap(r); }
        if (!switching?.external) { tuneLabel = ''; setSwitching(null); }
        if (queue.length) flush();
        else if (forceFresh && phase === 'run') setPhase('idle');
      }, e => { swapping = null; if (!switching?.external) { tuneLabel = ''; setSwitching(null); } say(`${whyLabel}后起不来：${e.message || e}`); driver?.close(); setPhase('gone', plain(e.message || e)); });
    old?.close();
    return swapping;
  }

  const snapshot = () => ({ op: 'reset', items: items.slice(), phase, error, agent, stuck, warming, hasResume: !!options.resume, runAt, stopping, switching, now: Date.now() });

  return {
    id, agent, cwd: options.cwd || '',
    cachedCount: initial.length,
    watchers: () => listeners.size,
    get warming() { return warming; },
    get phase() { return phase; },
    get startedAt() { return startedAt; },
    get outAt() { return outAt; },
    get doneAt() { return doneAt; },
    native: () => (asleep ? sleepNative : driver?.id?.()) || '',
    // 这一轮在干时又发进来、还没轮到的几句：换 Agent 时带给新的那一段
    queued: () => [...waiting],
    get asleep() { return !!asleep; },
    limit: () => (limitAt ? { at: limitAt, resetAt: resetOf() } : null),
    async start() {
      warming = true;
      try {
        try { await boot({ ...options }); } catch (e) {
          // 要接的那段找不到了或旧目录已不在：新开一段，告诉你，新编号由宿主记下
          if (!options.resume || !BOOT_LOST.test(String(e.message || e)) || phase === 'gone') throw e;
          say(`接不上 ${options.resume}：${e.message}；新开一段`);
          driver.close();
          fresh = '原来那段对话找不到了，新开了一段';
          options.resume = '';
          await boot({ ...options, resume: '', sessionId: '', last: false });
          forgetLost();
        }
      } catch (e) { warming = false; say(`起不来：${e.message || e}`); driver?.close(); setPhase('gone', plain(e.message || e)); throw e; }
      const old = await driver.history().catch(() => []);
      // 起的时候被关掉了：不再往下走
      if (phase === 'gone') { warming = false; throw new Error('对话已经关了'); }
      // 原来那段一句都没说过（开过、没发过话，Codex 这种没发话不落盘的重启后就接不上）：新开就是了，不提「接不上」吓人
      const said = [...(options.earlier || []), ...old].some(x => x?.k === 'me' || x?.k === 'ai');
      const notes = [said ? fresh : '', options.greet].filter(Boolean).map(text => ({ k: 'note', text, at: Date.now() }));
      // 显示和接着记的历史以本地对话记录（平台档案 options.earlier）为准：哪家 Agent 都一样，换过 Agent 也全。
      // Agent 自己的记录（old）只补本地记录最后一条之后、带时间、内容又没有的（在 CatBox 外头接着聊过，比如 Claude 应用）；
      // 没时间的重放（ACP、Codex）不掺进来——它常常重复、顺序也对不上，掺进来会按现在的时间再记一遍（昨晚的话显示成今早）
      const arch = options.earlier || [];
      let base;
      if (options.keepHistory && initial.length) base = initial;
      else if (arch.length) {
        const last = Math.max(...arch.map(x => Number(x.at) || 0));
        const sig = x => `${x.k}|${String(x.text || '').trim()}`, seen = new Set(arch.slice(-40).map(sig));
        // 档案里没答完的提问：新起的进程里没有能回答它的那一头，当答过了，不然一直停在「问你问题」
        base = [...arch.slice(options.keepHistory ? -KEEP : -FILL).map(x => (x?.k === 'ask' && !x.done ? { ...x, done: true } : x)), ...old.filter(x => Number(x.at) > last && !seen.has(sig(x)))];
      } else base = old;
      lead = leadFrom(base, old);
      const next = [...base.slice(-KEEP), ...notes, ...warmQueue].slice(-KEEP);
      const same = items.length === next.length && items.every((x, i) => x.k === next[i].k && x.text === next[i].text && x.n === next[i].n);
      warming = false;
      ready = true;
      warmQueue.length = 0;
      startedAt = Date.now();
      tickAt = Date.now();
      ticker = setInterval(watch, tick);
      ticker.unref?.();
      if (!same) {
        items.splice(0, items.length, ...next);
        broadcast(snapshot());
      } else {
        broadcast({ op: 'warm', warming: false });
      }
      persist(true);
      if (!queue.length) setPhase('idle');
      if (laterTune) {
        const lbl = tuneLabel;
        laterTune = false; laterReload = false; reloadReason = '';
        if (driver?.retune?.({ model: options.model, effort: options.effort })) { tuneLabel = ''; setSwitching(null); }
        else void swapWhenFree('', lbl);
      } else if (laterReload) {
        const r = reloadReason; laterReload = false; reloadReason = '';
        void swapWhenFree(r);
      }
      const initPrompt = options.prompt;
      options.prompt = '';
      if (initPrompt) {
        const text = String(initPrompt).trim();
        if (text) {
          talked = true;
          push({ k: 'me', text, at: Date.now() });
          queue.unshift(text);
        }
      }
      if (queue.length && !swapping) flush();
    },
    // by：'platform' 是平台代发的（执行待办、报错、跨对话），不是用户打的
    send(text, { by = '' } = {}) {
      text = String(text || '').trim();
      if (!text || phase === 'gone') return false;
      recoverTried = 0;
      const msg = { k: 'me', text, at: Date.now(), ...(by ? { by } : {}) };
      talked = true;
      if (limitAt) { limitAt = 0; tellLimit(); }
      push(msg);
      // 平台代发的（定时、报错、执行待办……）不是用户在回答：排着，等用户答完、这一轮完了再送
      if (by === 'platform' && phase === 'ask') { waiting.push(text); queue.push(text); return true; }
      // 在等你回答时直接打字：驱动能拿它当回答的（Claude），就当回答，不另排一条（排着的要等提问答完才送得到）
      if (phase === 'ask' && !swapping && !warming && driver?.answerText?.(text)) return true;
      if (phase === 'run' || phase === 'ask') waiting.push(text);
      if (warming) { warmQueue.push(msg); queue.push(text); setPhase('run'); return true; }
      // 睡着的：这会儿才起，起好了把这句送过去
      if (asleep && !swapping) { queue.push(text); setPhase('run'); void swap(asleep); return true; }
      if (swapping || (driver.kind === 'acp' && (phase === 'run' || phase === 'ask'))) { queue.push(text); return true; }
      toAgent(text);
      return true;
    },
    // 驱动那边已经没有这个提问了（过期的卡片）：收起来，别一直停在等你
    answer(askId, reply) {
      if (driver?.answer(askId, reply)) return true;
      emit({ t: 'asked', id: askId });
      return false;
    },
    // 停下：让它停，等它应答；等不到就收掉，下一句接着原来那段
    interrupt() {
      if (warming) { options.prompt = ''; queue.length = 0; warmQueue.length = 0; setPhase('idle'); return; }
      if (phase !== 'run' && phase !== 'ask') return;
      // 已经在停、又按了一次（隔了一会儿，不是手抖连点）：不再等它应答，当场收掉
      if (stopping && Date.now() - stopAt > 1500) { hard('停不下来，收掉了；再说话接着原来那段'); return; }
      if (!stopping) stopAt = Date.now();
      stopping = true;
      broadcast({ op: 'stopping', stopping: true });
      driver?.interrupt();
      clearTimeout(stopTimer);
      stopTimer = setTimeout(() => { if (stopping && (phase === 'run' || phase === 'ask')) hard('停不下来，收掉了；再说话接着原来那段'); }, stopMs);
      stopTimer.unref?.();
    },
    // 换模型、强度（同一个 Agent 里）：驱动能当场换的当场换（Codex、ACP），不能的在底下重起接着同一段；
    // 在干活或预热时绝不打断当前回复，等这一轮完了再生效，并给前端明确提示。label：对话里说一句换成了什么
    retune({ model = '', effort = '', label = '' } = {}) {
      if (phase === 'gone') return false;
      options.model = model; options.effort = effort;
      tuneLabel = label || model || '';
      const busy = phase === 'run' || phase === 'ask';
      if (warming) {
        laterTune = true;
        if (label) push({ k: 'note', text: `将在就绪后换成 ${label}`, at: Date.now() });
        setSwitching({ label: tuneLabel || '新模型', state: 'wait', reason: 'run' });
        return true;
      }
      // 睡着的：记下就行，下次起的时候就用新的
      if (asleep) {
        if (label) push({ k: 'note', text: `换成 ${label}`, at: Date.now() });
        tuneLabel = ''; setSwitching(null);
        return true;
      }
      if (driver?.retune?.({ model, effort })) {
        if (busy) {
          if (label) push({ k: 'note', text: `将在本轮结束后换成 ${label}`, at: Date.now() });
          setSwitching({ label: tuneLabel || '新模型', state: 'wait', reason: 'run' });
        } else {
          if (label) push({ k: 'note', text: `换成 ${label}`, at: Date.now() });
          tuneLabel = ''; setSwitching(null);
        }
        return true;
      }
      if (busy || swapping) {
        laterTune = true;
        if (label) push({ k: 'note', text: `将在本轮结束后换成 ${label}`, at: Date.now() });
        setSwitching({ label: tuneLabel || '新模型', state: 'wait', reason: 'run' });
      } else {
        if (label) push({ k: 'note', text: `换成 ${label}`, at: Date.now() });
        void swapWhenFree('', tuneLabel);
      }
      return true;
    },
    setSwitching,
    // 无感重载（MCP / 技能热插拔）：干活/等回答/预热中记下，等这一轮完了再重起；
    // 闲着的只把底下的进程收掉，下次说话再起（不替没人用的对话提前起 Agent）
    reload(reason = '配置更新') {
      if (phase === 'gone') return { ok: false, deferred: false };
      const why = String(reason || '配置更新');
      if (warming || swapping || phase === 'run' || phase === 'ask') {
        laterReload = true;
        reloadReason = why;
        return { ok: true, deferred: true };
      }
      if (asleep) { asleep = why; return { ok: true, deferred: false, asleep: true }; }
      if (held) { held = { why }; return { ok: true, deferred: true }; }
      if (bgBusy === NO_BG) { sleep(why); return { ok: true, deferred: false, asleep: true }; }
      // 先问后台：还等着的不收，挂起等空了再重起；问完这段已经又干上活了，等这一轮完了再说
      void bgBusy().catch(() => true).then(busy => {
        if (phase === 'gone' || asleep) return;
        if (busy) return swapWhenFree(why);
        if (warming || swapping || phase === 'run' || phase === 'ask') { laterReload = true; reloadReason = why; return; }
        sleep(why);
      });
      // 多半当场就收了；真在后台等着的会自己挂起，不另报
      return { ok: true, deferred: false, asleep: true };
    },
    // 在对话里说一句（版本太旧这类）
    note(text, at = Date.now()) { if (text && phase !== 'gone') push({ k: 'note', text: String(text), at }); },
    // 重开：直接收掉，页面重新接上原来那段
    restart() { if (phase !== 'gone') hard('重开了'); },
    get stuck() { return stuck; },
    // 关掉：先告诉看着的页面（closed：是我们关的，页面重新接；不是 Agent 自己退出）
    close,
    snapshot,
    listen(fn) { listeners.add(fn); fn(snapshot()); return () => listeners.delete(fn); },
    why() {
      const a = pendingAsks().at(-1);
      if (!a) return '';
      return a.kind === 'question' ? '问你问题' : a.kind === 'plan' ? '等你批计划' : a.kind === 'other' ? `等你看：${a.title || ''}`.slice(0, 60) : `等你批准：${a.title || ''}`.slice(0, 60);
    },
  };
}
