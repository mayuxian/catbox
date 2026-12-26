// CatBox 的对话服务进程：平台的对话服务（platform/term/service.mjs）配上 CatBox 的规矩——
// 编号是项目编号（core/tree.mjs），一段在哪个目录、用哪个 Agent、接哪段去问主服务（/api/talk/resolve），底下新开了一段报给主服务记下。
// 单独一个进程（4501，只听本机）：重启主服务不打断对话。Agent 操作电脑的权限按“谁带起来的”算，所以它要由平常用的那个程序带起来（scripts/start.sh）。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { createTerm as createService } from './lib/term/service.mjs';
import { idOk } from './core/tree.mjs';
import { holdsBack } from './lib/start-plan.mjs';
import { defaultChats, homeDir, personalDir } from './server.mjs';
import { assertIsolated, prodDirs } from './lib/isolate.mjs';
import { HISTORY } from './core/personal.mjs';

// 收闲着的对话之前问主服务：后台还等着东西（后台命令、Monitor、回来时间）的不收，只等别的对话回话的照收；问不到当它在等
export const waitingProbe = main => async id => { try { const r = await fetch(`${main}/api/chat/waiting?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10000) }); if (!r.ok) return true; return holdsBack((await r.json()).items); } catch { return true; } };

export function createChat({ mainPort = Number(process.env.CATBOX_PORT || 4500), ...opts } = {}) {
  const main = `http://127.0.0.1:${mainPort}`;
  const resolve = async id => { try { const r = await fetch(`${main}/api/chat/resolve?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(30000) }); return r.ok ? await r.json() : null; } catch { return null; } };
  const onNative = (id, agent, native, cwd) => fetch(`${main}/api/chat/native`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Catbox': '1' }, body: JSON.stringify({ id, agent, native, cwd }), signal: AbortSignal.timeout(10000) }).catch(() => {});
  // 贴进来的图和文件统一存进平台运行目录的 uploads/<项目>/（定期自动清理），不污染项目目录
  const uploadDir = (_cwd, id) => path.join(homeDir(), 'uploads', String(id || 'misc').replace(/[^\p{L}\p{N}_.-]+/gu, '_'));
  // 平台自己的对话档案：记在对话自己目录的 .catbox/history/<YYYY-MM>/；对话已经没了的放个人数据目录的 history/<编号>/（见 lib/agent/archive.mjs）
  // 一段对话因为额度用完停下：马上告诉主服务（core/limits.mjs），不用等它下一回来看
  const onLimit = (id, limit) => fetch(`${main}/api/limits/hit`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Catbox': '1' }, body: JSON.stringify({ id, ...limit }), signal: AbortSignal.timeout(10000) }).catch(() => {});
  const quotaTurn = async (id, stage) => {
    const r = await fetch(main + '/api/limits/turn', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Catbox': '1' },
      body: JSON.stringify({ id, stage }), signal: AbortSignal.timeout(60000) });
    if (r.status === 404) return {}; // 旧版主服务
    if (r.ok || r.status === 409) return r.json();
    throw new Error('用量检查失败');
  };
  const stillWaiting = waitingProbe(main);
  return createService({ idOk, resolve, onNative, onLimit, quotaTurn, uploadDir, stillWaiting, archiveDir: path.join(personalDir(), HISTORY), ...opts });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  // 从图形程序、计划任务里起来时 PATH 不全：补上常见位置（Homebrew、npm 全局、Git 自带的工具……）
  { const { pathKey, withPath } = await import('./lib/os.mjs'); process.env[pathKey()] = withPath(process.env)[pathKey()]; }
  const { killAll, reapStale, usePidBook } = await import('./lib/agent/proc.mjs');
  (await import('./lib/stamp.mjs')).stampConsole();
  if (process.env.CATBOX_STAGING) assertIsolated({ prod: prodDirs(path.dirname(fileURLToPath(import.meta.url))), home: homeDir(), dataDir: personalDir(), chatsDir: defaultChats() });
  const run = path.join(homeDir(), 'run');
  // 上次意外退出留下的 Agent 进程先收掉；这次起的都记一笔，退出时连子进程一起收
  const pids = path.join(run, 'agent-pids.json');
  const reaped = reapStale(pids);
  if (reaped) console.log(`收掉上次留下的 Agent 进程 ${reaped} 个`);
  usePidBook(pids);
  let chat = null, shuttingDown = false;
  process.on('exit', killAll);
  const bye = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // 收掉各段时存的最后几句写完再退（最多等 2 秒）
    try { chat?.agents?.shutdown(); await chat?.agents?.flush(); } catch {}
    killAll();
    process.exit(0);
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, bye);
  chat = await createChat({ port: Number(process.env.CATBOX_CHAT_PORT || 4501), runtimeDir: run, onQuit: bye });
  console.log(`对话服务：127.0.0.1:${chat.port}`);
  // 上回停的时候正在干活的那几段：告诉主服务挨个打开，打开时自动接着做（主服务可能还没起来，多试一会儿）
  const cut = chat.agents?.pendingInterrupted?.() || [];
  if (cut.length) void (async () => {
    const main = `http://127.0.0.1:${Number(process.env.CATBOX_PORT || 4500)}`;
    for (let i = 0; i < 60; i++) {
      const r = await fetch(`${main}/api/chat/resume`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Catbox': '1' }, body: JSON.stringify({ ids: cut }), signal: AbortSignal.timeout(10000) }).catch(() => null);
      if (r?.ok) return;
      await new Promise(res => setTimeout(res, 2000));
    }
  })();
}
