// 平台的对话服务（对话页和终端；任何命令行 Agent 都能用，Agent 操作电脑的权限也不能缺）：
// 一条一个会话（哪一条在哪个目录、开起来打什么命令由用的一方的 resolve 定），终端方式的会话是那个目录里的一个登录 shell，跑在伪终端里（pty-bridge.py）；
// 命令行 Agent（claude、codex、agy……）原样在里面以交互模式运行。
// 网页（term.html，xterm.js）只是窗口：关掉页面、切到别的页，会话照跑；再接上时补上最近的屏幕内容；几个窗口可以接同一个会话。
// 单独一个进程：和主服务互不拖累（重启主服务不打断对话）。只听 127.0.0.1，要口令（运行目录 term.json，只有本人读得到）。
// 这个进程要由CatBox应用带起来（scripts/start.sh）：macOS 的“辅助功能”“屏幕录制”权限是按“谁带起来的”算的，
// 从别的程序里起它，里面的 Agent 操作电脑的权限就算到那个程序头上（实测）。
import { agentPath, lockEnv } from '../agent/proc.mjs';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { readJson, writeJson } from '../agent/jsonfile.mjs';
import { hasPty, interactiveShell, toJpeg, withPath } from '../os.mjs';
import { createAgentHost } from '../agent/host.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FILES = { '/term': ['term.html', 'text/html; charset=utf-8'], '/chat': ['../agent/chat.html', 'text/html; charset=utf-8'], '/chat.js': ['../agent/chat.js', 'text/javascript; charset=utf-8'], '/chat.css': ['../agent/chat.css', 'text/css; charset=utf-8'], '/term.js': ['term.js', 'text/javascript; charset=utf-8'], '/term.css': ['term.css', 'text/css; charset=utf-8'], '/vendor/xterm.js': ['vendor/xterm.js', 'text/javascript; charset=utf-8'], '/vendor/xterm.css': ['vendor/xterm.css', 'text/css; charset=utf-8'] };
// 每个会话留最近这么多输出，窗口重新接上时补屏
const KEEP = 400000;
// 会话是点开才开的，开了就一直留着它的命令行进程（每次重新接都要把几百兆的对话重读一遍，慢）。
// 只有没有窗口接着、这么久没有输出也没有按键的才关（项目多了，会话不能一直全开着）：
// 没人看着、闲满这么久就收，且最多留 3 个闲着热着（见 lib/agent/host.mjs，后台还等着东西的不收）；再点开，从对话记录里接上，不丢东西。
export const IDLE_MS = 10 * 60000;
// 终端自己报的焦点（ESC [ I / ESC [ O）和鼠标（SGR 格式 ESC [ < 键;列;行 M/m，键码带 32 是移动）。
// 一段输入分三种：有按键（keys）；只有这些报告、里头有焦点或点击滚轮（report）；只有鼠标移动（move）
const REPORT = /\x1b\[(?:[IO]|<(\d+);\d+;\d+[Mm])/g;
const inputKind = text => { let click = false; const rest = text.replace(REPORT, (_, code) => { if (!(Number(code) & 32)) click = true; return ''; }); return rest ? 'keys' : click ? 'report' : 'move'; };
// Claude 收到焦点一秒后看剪贴板，有图就在底下提示一行、八秒后收掉，两次都重画；这段时间的输出不算有新东西
const CALM_MS = 12000, IDLE_AFTER_MS = 8000;
// 附件上限：边收边写盘，不整个读进内存；手机拍的视频也放得下
export const UPLOAD_MAX = 2 * 1024 ** 3;
const VOICE_MAX = 15 << 20;
const IMAGE_MIME = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const MIME_EXT = { ...IMAGE_MIME, 'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md', 'text/csv': '.csv', 'application/json': '.json', 'text/html': '.html', 'application/zip': '.zip', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/wav': '.wav', 'audio/webm': '.webm', 'video/mp4': '.mp4', 'video/quicktime': '.mov' };

function findWhisperModel() {
  const dirs = [path.resolve(here, '../../../tools/whisper-ggml'), path.join(homedir(), 'CatBox/tools/whisper-ggml'), path.join(homedir(), '.catbox/tools/whisper-ggml')];
  for (const d of dirs) {
    const pref = path.join(d, 'ggml-large-v3-turbo-q5_0.bin');
    if (existsSync(pref)) return pref;
  }
  return '';
}
function runFile(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => execFile(cmd, args, { env: sessionEnv(process.env), timeout: 60000, maxBuffer: 8 << 20, windowsHide: true, ...opts }, (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message || '').trim() || err.message)) : resolve(String(stdout || '')))));
}
async function defaultTranscribe(bytes, mime = '') {
  const model = findWhisperModel();
  if (!model) throw Object.assign(new Error('没找到本机语音模型（whisper-ggml）'), { userMessage: true });
  const tag = randomBytes(6).toString('hex');
  const ext = /mp4|m4a/.test(mime) ? '.m4a' : /ogg/.test(mime) ? '.ogg' : /wav/.test(mime) ? '.wav' : '.webm';
  const raw = path.join(tmpdir(), `catbox-voice-${tag}${ext}`), wav = path.join(tmpdir(), `catbox-voice-${tag}-16k.wav`);
  await writeFile(raw, bytes);
  try {
    try {
      await runFile('ffmpeg', ['-y', '-i', raw, '-ar', '16000', '-ac', '1', '-f', 'wav', wav]);
    } catch (e) {
      console.error(`语音转码失败：${e?.message || e}`);
      throw Object.assign(new Error(/ENOENT/i.test(String(e?.message || '')) ? '没装 ffmpeg，转不了语音' : '音频格式不对，转不了文字'), { userMessage: true });
    }
    try {
      const out = await runFile('whisper-cli', ['-m', model, '-l', 'zh', '-nt', '-np', '--prompt', '以下是中文和英文混合的日常工作对话。', '-f', wav]);
      return out.split('\n').map(s => s.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    } catch (e) {
      console.error(`语音识别失败：${e?.message || e}`);
      throw Object.assign(new Error(/ENOENT/i.test(String(e?.message || '')) ? '没装 whisper-cli，转不了语音' : '语音识别失败，请重试'), { userMessage: true });
    }
  } finally {
    await rm(raw, { force: true }).catch(() => {});
    await rm(wav, { force: true }).catch(() => {});
  }
}

// 会话里的环境：别把起这个服务的那个 Agent 的会话变量带进去；PATH 补上常见位置（从图形程序里起来时没有 Homebrew）。
const INSTANCE_ENV = /^CATBOX_(HOME|DATA|CHATS|SKILLS|TEMPLATES|TOOLS|PORT|CHAT_PORT|SITE_PORT|STAGING|PROCS|SITE|START_OUT|API|LOCK_API|FAKE_BIN)$/;
const apiOf = base => `http://127.0.0.1:${base.CATBOX_PORT || 4500}`;
export function sessionEnv(base, extra) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^(CLAUDE|ANTHROPIC)_/.test(k) || ['CLAUDECODE', 'AI_AGENT', 'BAGGAGE', 'CLAUDE_PID', 'ELECTRON_RUN_AS_NODE'].includes(k) || INSTANCE_ENV.test(k)) continue;
    env[k] = v;
  }
  return { ...withPath(env, { first: agentPath(base) }), CATBOX_API: apiOf(base), ...lockEnv(base), TERM: 'xterm-256color', LANG: env.LANG || 'zh_CN.UTF-8', LC_CTYPE: env.LC_CTYPE || 'zh_CN.UTF-8', ...extra };
}

// 用的一方交进来：idOk 认一条的编号；resolve(id) 回这一条在哪个目录、开起来打什么命令；onNative 对话里新开了一段时报一声；uploadDir(cwd) 贴进来的文件存哪（回空存运行目录）
// 运行目录里记着的那个对话服务还在不在、认不认这把口令（1.5 秒没回就当不在）
async function alive({ port, token }) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}
export async function createTerm({ port = 4359, runtimeDir, archiveDir = '', shell = interactiveShell(), bridge = path.join(here, 'pty-bridge.py'), python = '/usr/bin/python3', idOk = id => typeof id === 'string' && /^[^\/\\\x00-\x1f]{1,200}$/.test(id), resolve = async () => null, onNative = () => {}, onLimit = () => {}, quotaTurn, uploadDir = () => '', idleMs = IDLE_MS, stillWaiting = async () => false, drivers, agentTune, transcribe = defaultTranscribe, onQuit = null } = {}) {
  await mkdir(runtimeDir, { recursive: true });
  // 口令重启也不换（网页里记着的还能用）；文件只有本人读得到
  const file = path.join(runtimeDir, 'term.json');
  const saved = await readJson(file, {});
  const token = /^[0-9a-f]{32,}$/.test(saved.token || '') ? saved.token : randomBytes(24).toString('hex');
  const sessions = new Map(), fails = new Map();
  // 对话（不是终端）的会话：见 platform/agent/host.mjs。一条要么是终端、要么是对话
  const agents = createAgentHost({ runtimeDir, archiveDir, onNative, onLimit, quotaTurn, stillWaiting, ...(drivers ? { drivers } : {}), ...(agentTune ? { tune: agentTune } : {}) });
  const ptyOpen = id => { const s = sessions.get(id); return !!s && !s.exited; };

  // 会话里直接跑那条命令（登录 shell 的 -c），不先开 shell 再替人打：用户不该看到 shell 的存在，
  // 替人打的话命令一结束就露出 shell 提示符，页面上的鼠标位置码还会混进命令里。命令结束会话就结束，页面自己再接（见 /api/open）。
  function open(id, cwd, command, cols = 100, rows = 30) {
    const child = spawn(python, [bridge, String(cols), String(rows), ...shell, '-c', command], { cwd, env: sessionEnv(process.env, { CATBOX_EDIT_ID: id, CATBOX_EDIT_DIR: cwd }), stdio: ['pipe', 'pipe', 'ignore', 'pipe'] });
    const s = { id, cwd, child, chunks: [], size: 0, clients: new Set(), cols, rows, exited: false, startedAt: Date.now(), activeAt: Date.now(), outAt: 0, quiet: Date.now() + 20000, calm: 0 };
    // outAt：最近一次“有新东西”的时间，剪辑页左栏的黄点按它亮（黄点表示有新东西，不是会话开着）。
    // 刚开会话（接上对话时整段重画）、窗口改大小（程序整屏重画）、终端只报了焦点或鼠标（切到这一页、点一下、滚一下，程序跟着重画）之后几秒的输出不算新东西。
    const out = data => {
      s.activeAt = Date.now();
      if (Date.now() > s.quiet && Date.now() > s.calm) s.outAt = Date.now();
      s.chunks.push(data); s.size += data.length;
      while (s.size > KEEP && s.chunks.length > 1) s.size -= s.chunks.shift().length;
      for (const res of s.clients) res.write(`data: ${data.toString('base64')}\n\n`);
    };
    child.stdout.on('data', out);
    // 跑的那条命令接上这一条的对话：找得到做这个视频的那段 Claude 对话就是 claude --resume 它的编号；找不到、又是正在剪的，
    // 就是设置里选的那个 Agent，先试“接着这个目录里上一次的聊”，没聊过（它报错退出）就新开。对话记录由各家命令行自己存在本机。
    let ended = false;
    const onEnd = () => {
      if (ended) return;
      ended = true;
      s.exited = true;
      // 起来没多久就结束的记一笔：连着几次就是起不来，别一直重开（见 /api/open）
      if (!s.closing && Date.now() - s.startedAt < 15000) fails.set(id, [...(fails.get(id) || []).filter(t => Date.now() - t < 120000), Date.now()]);
      for (const res of s.clients) res.write('event: gone\ndata: 1\n\n');
    };
    child.on('error', onEnd);
    child.on('exit', onEnd);
    for (const pipe of [child.stdin, child.stdio[3]]) pipe.on('error', () => {});
    sessions.set(id, s);
    return s;
  }
  // 改了大小告诉每个接着的窗口（电脑和手机同时接着一个会话、大小不同）：别的窗口下次有人在那边打字时再把大小要回去，见 term.js
  const resize = (s, cols, rows) => {
    s.quiet = Math.max(s.quiet, Date.now() + 3000); s.cols = cols; s.rows = rows;
    if (!s.exited) s.child.stdio[3].write(`resize ${cols} ${rows}\n`);
    for (const res of s.clients) res.write(`event: size\ndata: ${cols},${rows}\n\n`);
  };
  const type = (s, data) => {
    s.activeAt = Date.now();
    // 切到这一页、点一下、滚一下，程序跟着重画，不是 Agent 在干活。只在它本来闲着时压；Agent 正出着字就不压，不然一直滚着会把它真在干活也压掉。
    // 一打字就不压了：刚打进去的话 Agent 马上回的字要算
    const kind = inputKind(data.toString('latin1'));
    if (kind === 'keys') s.calm = 0;
    else if (kind === 'report' && Date.now() - s.outAt > IDLE_AFTER_MS) s.calm = Date.now() + CALM_MS;
    if (!s.exited) s.child.stdin.write(data);
  };
  // 收掉一个会话：关掉桥的输入，桥自己把那个终端上的进程都带走（见 pty-bridge.py 的 sweep）；五秒还没退就强行结束
  function close(id) {
    const s = sessions.get(id); if (!s) return;
    s.closing = true;
    if (!s.exited) { s.child.stdin.end(); const hard = setTimeout(() => { if (!s.exited) s.child.kill('SIGKILL'); }, 5000); hard.unref(); }
    for (const res of s.clients) res.end();
    sessions.delete(id);
  }

  const sweep = setInterval(() => {
    void (async () => {
      for (const s of [...sessions.values()]) {
        if (s.exited) { close(s.id); continue; }
        if (!s.clients.size && Date.now() - s.activeAt > idleMs) {
          if (await stillWaiting(s.id).catch(() => true)) continue;
          if (sessions.get(s.id) === s && !s.clients.size) close(s.id);
        }
      }
      await agents.sweep(idleMs);
    })();
  }, 60000);
  sweep.unref();
  const tokenOk = value => { const a = Buffer.from(String(value || '')), b = Buffer.from(token); return a.length === b.length && timingSafeEqual(a, b); };
  const readBody = (req, max) => new Promise((resolve, reject) => {
    const parts = []; let size = 0, failed = false;
    req.on('data', d => {
      if (failed) return;
      size += d.length;
      if (size > max) { failed = true; req.pause(); reject(Object.assign(new Error('请求太大'), { status: 413 })); }
      else parts.push(d);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(parts)); });
    req.on('error', e => { if (!failed) { failed = true; reject(e); } });
  });
  const readJsonBody = async (req, max) => {
    const raw = (await readBody(req, max)).toString('utf8');
    let j;
    try { j = raw ? JSON.parse(raw) : {}; }
    catch { throw Object.assign(new Error('请求格式不正确'), { status: 400 }); }
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  };

  // 贴图、拖文件、选文件（图片、PDF、文档等任意文件）：存进 uploadDir 给的目录，没给的存进运行目录
  async function saveUpload(req, cwd, id) {
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    let orig = '';
    try { orig = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { orig = ''; }
    const base = path.basename(orig).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '');
    let ext = path.extname(base).toLowerCase();
    if (!/^\.[a-z0-9]{1,10}$/.test(ext)) ext = MIME_EXT[mime] || '';
    // 太大的：说清楚（回 413 带原因），先把传过来的收完再回，浏览器才拿得到这句话
    const tooBig = async drain => { if (drain) { req.resume(); if (!req.readableEnded) await once(req, 'end').catch(() => {}); } throw Object.assign(new Error('文件太大（最多 2 GB）'), { status: 413 }); };
    // 一开头就说了有多大的：不收，当场回（页面上传前自己也会先挡）
    if (Number(req.headers['content-length'] || 0) > UPLOAD_MAX) await tooBig(false);
    const dir = uploadDir(cwd, id) || path.join(runtimeDir, 'term-files');
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    // 名字太长的截主干、留扩展名；按字节截（Linux 一个文件名最多 255 字节，一个汉字 3 字节）
    let stem = base ? base.slice(0, base.length - (path.extname(base).length)) : '文件';
    stem = [...stem].slice(0, 150).join('');
    while (Buffer.byteLength(stem) > 150) stem = [...stem].slice(0, -1).join('');
    const fileName = `${stamp}-${randomBytes(2).toString('hex')}-${stem || '文件'}${ext}`;
    const saved = path.join(dir, fileName);
    let size = 0, over = false;
    const keep = async function* (from) {
      for await (const chunk of from) {
        size += chunk.length;
        if (over || size > UPLOAD_MAX) { over = true; continue; } // 超了接着收完（丢掉不存），浏览器才拿得到 413 这句话
        yield chunk;
      }
    };
    // 写不进去（磁盘满、没权限）、对方半路断了：半截的删掉，回一句看得懂的
    try { await pipeline(req, keep, createWriteStream(saved, { mode: 0o600 })); } catch (e) {
      await rm(saved, { force: true }).catch(() => {});
      console.error(`附件没存上：${e.message}`);
      throw Object.assign(new Error('文件没存上，看看磁盘是不是满了'), { status: 500 });
    }
    if (over) { await rm(saved, { force: true }); await tooBig(false); }
    // HEIC 照片（iPhone、Mac「照片」拖出来的）：Agent 看不了，转一份 JPEG 交出去，原图留着
    if (/^\.hei[cf]$/.test(ext) || /^image\/hei[cf]/.test(mime)) {
      const jpg = saved.replace(/\.[^./]*$/, '') + '.jpg';
      if (await toJpeg(saved, jpg)) return { file: jpg, name: orig || path.basename(jpg), kind: 'image' };
    }
    const kind = IMAGE_MIME[mime] || /\.(png|jpe?g|gif|webp)$/i.test(ext) ? 'image' : (mime === 'application/pdf' || ext === '.pdf') ? 'pdf' : 'file';
    return { file: saved, name: orig || path.basename(saved), kind };
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, value, type = 'application/json; charset=utf-8') => {
      const body = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
      // 只让同源（含配对后的手机 HTTPS）或本机页面把它放进框里
      // 请求还没收完就回了（太大的当场拒）：回完断开这条连接，不留着等对方传完
      const early = !req.readableEnded && Number(req.headers['content-length'] || 0) > 0;
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store', 'Content-Security-Policy': "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*", 'X-Content-Type-Options': 'nosniff', ...(early ? { Connection: 'close' } : {}) });
      if (early) res.once('finish', () => req.socket?.destroySoon?.());
      res.end(body);
    };
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); } catch { return send(400, { error: '请求格式不正确' }); }
    try {
      // 只认本机地址（挡住别的网站借域名解析绕进来）；改东西的请求只认自己这个来源发的
      const actual = server.address().port;
      if (!new RegExp(`^(127\\.0\\.0\\.1|localhost):${actual}$`).test(req.headers.host || '')) return send(403, { error: '只接受本机访问' });
      const origin = req.headers.origin;
      if (req.method !== 'GET' && origin && ![`http://127.0.0.1:${actual}`, `http://localhost:${actual}`].includes(origin)) return send(403, { error: '来源不对' });
      // 进门：CatBox的服务带着口令把页面跳过来，这里记一个只有服务端读得到的 Cookie，再跳到干净的地址
      if (req.method === 'GET' && url.pathname === '/enter') {
        if (!tokenOk(url.searchParams.get('t'))) return send(403, { error: '口令不对' });
        const next = new URLSearchParams(); for (const k of ['id', 'tone']) if (url.searchParams.has(k)) next.set(k, url.searchParams.get(k));
        res.writeHead(302, { Location: `${url.searchParams.get('page') === 'chat' ? 'chat' : 'term'}?${next}`, 'Set-Cookie': `catbox_term=${token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict`, 'Cache-Control': 'no-store' });
        return res.end();
      }
      const cookie = /(?:^|;\s*)catbox_term=([0-9a-f]+)/.exec(req.headers.cookie || '')?.[1];
      const bearer = /^Bearer ([0-9a-f]+)$/.exec(req.headers.authorization || '')?.[1];
      if (!tokenOk(cookie) && !tokenOk(bearer)) { res.setHeader('X-Catbox-Auth', 'bad'); return send(403, { error: '请从 CatBox 的页面打开' }); }

      // 终端页和对话页按这一条现在用哪个互相跳（剪辑页、手机都只管打开，不用知道）
      if (req.method === 'GET' && (url.pathname === '/term' || url.pathname === '/chat') && idOk(url.searchParams.get('id') ?? '')) {
        const want = await agents.modeOf(url.searchParams.get('id'), ptyOpen(url.searchParams.get('id')));
        if (`/${want === 'chat' ? 'chat' : 'term'}` !== url.pathname) { res.writeHead(302, { Location: `${want === 'chat' ? 'chat' : 'term'}${url.search}`, 'Cache-Control': 'no-store' }); return res.end(); }
      }
      if (req.method === 'GET' && FILES[url.pathname]) { const [name, type] = FILES[url.pathname]; return send(200, await readFile(path.join(here, name)), type); }
      // 收工时先请它自己退（记下正在干活的对话、收掉 Agent）：Windows 上从外面只能硬杀，它自己的收尾就跑不到。只认口令，不认网页 Cookie
      if (req.method === 'POST' && url.pathname === '/api/quit') {
        if (!tokenOk(bearer) || !onQuit) return send(403, { error: '不行' });
        send(200, { ok: true });
        setTimeout(() => onQuit(), 50);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/sessions') return send(200, { sessions: [...[...sessions.values()].filter(s => !s.exited).map(s => ({ id: s.id, kind: 'term', startedAt: s.startedAt, outAt: s.outAt })), ...agents.list()] });
      if (req.method === 'POST' && url.pathname === '/api/reload') {
        const j = await readJsonBody(req, 4096);
        const targetId = String(j.id ?? url.searchParams.get('id') ?? '');
        const reason = String(j.reason || '').slice(0, 120);
        if (targetId) {
          if (!idOk(targetId)) return send(400, { error: '编号不对' });
          return send(200, { ok: true, ...agents.reload(targetId, reason) });
        }
        return send(200, { ok: true, ...agents.reloadAll({ agent: String(j.agent || ''), reason }) });
      }

      const id = url.searchParams.get('id') ?? '';
      if (!idOk(id)) return send(400, { error: '编号不对' });
      if (req.method === 'POST' && url.pathname === '/api/open') {
        const size = await readJsonBody(req, 2000);
        const cols = Math.max(20, Math.min(500, Number(size.cols) || 100)), rows = Math.max(5, Math.min(200, Number(size.rows) || 30));
        const chat = await agents.modeOf(id, ptyOpen(id)) === 'chat';
        // 已经开着的就是它
        const had = chat ? agents.get(id) : sessions.get(id);
        // 终端页来开、这一条却是对话：叫它跳到对话页（终端页开着时别人换成了对话）
        if (chat && size.page === 'term') return send(409, { chat: true });
        if (chat && had && had.phase !== 'gone') return send(200, { id, kind: 'chat', startedAt: had.startedAt, warming: !!had.warming, cached: had.cachedCount || 0 });
        if (!chat && had && !had.exited) return send(200, { id, kind: 'term', startedAt: had.startedAt });
        // 两分钟里起来就结束了三次：不再自己重开，页面上让人点「再试一次」（retry）
        if (size.retry) fails.delete(id);
        if ((fails.get(id) || []).filter(t => Date.now() - t < 120000).length >= 3) return send(503, { stuck: true });
        const where = await resolve(id);
        if (!where) return send(404, { error: '清单里没有这一条' });
        // 这段对话刚刚还在 Claude 应用里聊着：同一段对话不能两边同时聊，等人点「接过来」（take）再接
        if (where.busy && !size.take) return send(409, { busy: true });
        // 对话方式：设置里选的 Agent 能用对话方式就开对话；不能的（自己加的命令）这一条换回终端
        if (chat && where.spec?.agent) {
          if (!agents.canChat(where.spec.agent)) await agents.setMode(id, 'term');
          else {
            if (ptyOpen(id)) close(id);
            try { const s = await agents.open(id, where, { background: !!size.bg }); return send(200, { id, kind: 'chat', startedAt: s.startedAt, warming: !!s.warming, cached: s.cachedCount || 0 }); }
            catch (e) { fails.set(id, [...(fails.get(id) || []).filter(t => Date.now() - t < 120000), Date.now()]); return send(502, { error: String(e?.message || e).slice(0, 300) }); }
          }
          if (size.page === 'chat') return send(409, { term: true });
        }
        // 这一条没法用对话方式（清单只给了终端命令）：记成终端，对话页来开的回终端页
        if (chat && !where.spec?.agent && (where.command || where.take)) { await agents.setMode(id, 'term'); if (size.page === 'chat') return send(409, { term: true }); }
        if (chat && agents.get(id)) agents.close(id);
        let command = where.busy ? where.take : where.command;
        // 没有可接的对话（剪辑页这时显示「复活」）：不开光秃秃的 shell
        if (!command) return send(409, { revive: true });
        // 终端方式靠伪终端（pty-bridge.py），Windows 上没有：只能用对话方式
        if (!hasPty()) return send(501, { error: '这台电脑上没有终端方式，请在设置里选一个能对话的 Agent' });
        // 等着查目录、换方式的时候别的窗口先开好了：接那一个，不起第二个
        const other = sessions.get(id);
        if (other && !other.exited) return send(200, { id, kind: 'term', startedAt: other.startedAt });
        const s = open(id, where.cwd, command, cols, rows);
        return send(200, { id: s.id, kind: 'term', startedAt: s.startedAt });
      }
      if (req.method === 'POST' && url.pathname === '/api/mode') {
        const j = await readJsonBody(req, 2000);
        const mode = j.mode === 'term' && hasPty() ? 'term' : 'chat';
        await agents.setMode(id, mode);
        if (mode !== 'term') close(id);
        return send(200, { mode });
      }
      if (req.method === 'POST' && url.pathname === '/api/close') {
        let clearCache = false, whenFree = false, whenIdle = false, dry = false, silent = false, label = '';
        try { const j = JSON.parse((await readBody(req, 2000)).toString() || '{}'); clearCache = !!j.clearCache; whenFree = !!j.whenFree; whenIdle = !!j.whenIdle; dry = !!j.dry; silent = dry && !!j.silent; label = String(j.label || ''); } catch { /* 可选参数 */ }
        // 平台自己要收（换 Agent、换模型重开）：正在干活（whenIdle）或后台还等着东西就先不收，不打断当前对话和后台任务
        const reason = whenFree ? await agents.holdForBackground(id, { idle: whenIdle, label, silent }) : false;
        if (reason) return send(200, { held: true, reason });
        if (dry) return send(200, { held: false });
        close(id); agents.close(id, { clear: clearCache });
        if (clearCache) await agents.clearCache(id);
        return send(200, {});
      }
      if (req.method === 'POST' && url.pathname === '/api/voice') {
        try { const bytes = await readBody(req, VOICE_MAX); const text = await transcribe(bytes, String(req.headers['content-type'] || '')); return send(200, { text }); }
        catch (e) {
          if (e?.status === 413) return send(413, { error: '请求太大' });
          if (e?.userMessage) return send(500, { error: String(e.message).slice(0, 200) });
          console.error(`语音转文字失败：${e?.message || e}`);
          return send(500, { error: '语音转文字失败，请重试' });
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/agent/note') {
        if (!tokenOk(bearer)) return send(403, { error: '只允许平台写入运行记录' });
        const body = await readJsonBody(req, 4096);
        const text = String(body.text || '').trim().slice(0, 800);
        const where = await resolve(id);
        if (!where?.cwd || !text) return send(400, { error: '没有这个对话或记录为空' });
        await agents.platformNote(id, text, where.cwd);
        return send(200, { ok: true });
      }
      if (await agents.handle({ req, res, url, id, send, readBody })) return;
      if (req.method === 'POST' && url.pathname === '/api/file' && agents.get(id) && !sessions.get(id)) return send(200, await saveUpload(req, agents.get(id).cwd, id));
      const s = sessions.get(id);
      if (!s) return send(404, { error: '这一条还没有会话' });
      if (req.method === 'GET' && url.pathname === '/api/out') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        // 补屏单独标出来（replay）：里面有程序当时问终端的话（“你是什么终端”之类），页面重放时不能再答一遍，不然答案会被当成键盘输入打进去
        if (s.size) res.write(`event: replay\ndata: ${Buffer.concat(s.chunks).toString('base64')}\n\n`);
        if (s.exited) res.write('event: gone\ndata: 1\n\n');
        s.clients.add(res);
        const beat = setInterval(() => res.write(': 在\n\n'), 20000);
        req.on('close', () => { clearInterval(beat); s.clients.delete(res); s.activeAt = Date.now(); });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/in') { type(s, await readBody(req, 1 << 20)); return send(200, {}); }
      if (req.method === 'POST' && url.pathname === '/api/resize') {
        const j = await readJsonBody(req, 2000);
        const cols = Math.max(20, Math.min(500, Number(j.cols) || 0)), rows = Math.max(5, Math.min(200, Number(j.rows) || 0));
        // 新接上的窗口大小没变时，程序不会重画；先差一行再改回来，逼它把整屏重画一遍
        if (j.redraw && cols === s.cols && rows === s.rows) { resize(s, cols, Math.max(5, rows - 1)); setTimeout(() => resize(s, cols, rows), 60); } else resize(s, cols, rows);
        return send(200, {});
      }
      // 往终端里贴图、拖文件：会话在某个视频项目的目录里就存进它的 drafts/，别的存进运行目录；把路径打进终端（命令行 Agent 不收附件，认路径）
      if (req.method === 'POST' && url.pathname === '/api/file') {
        const got = await saveUpload(req, s.cwd, id);
        if (got.file) type(s, `'${got.file.replace(/'/g, "'\\''")}' `);
        return send(got.file ? 200 : 400, got);
      }
      return send(404, { error: '没有这个页面' });
    } catch (e) { return send(e?.status || 500, { error: String(e?.message || e).slice(0, 200) }); }
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  // 运行目录里记着的是别的、还活着的对话服务（另一个进程没带自己的数据目录、用了同一个运行目录）：不覆盖。
  // 覆盖了，主服务就会转发到这里，这里一收掉、端口又被别的实例占上，主服务拿着口令去敲别人家的门，所有对话一起打不开
  const mine = server.address().port, cur = await readJson(file, {});
  if (cur?.port && cur.port !== mine && cur.token && await alive(cur)) console.error(`${new Date().toISOString()} 运行目录 ${runtimeDir} 已有对话服务在 127.0.0.1:${cur.port}，这一份（${mine}）不登记`);
  // boot：每次启动都换，主服务靠它知道对话服务重启过（口令不换）
  else await writeJson(file, { port: mine, token, boot: randomBytes(8).toString('hex') });
  return { server, token, port: server.address().port, sessions, agents, close: () => { clearInterval(sweep); for (const k of [...sessions.keys()]) close(k); agents.closeAll(); const done = new Promise(r => server.close(r)); server.closeAllConnections?.(); return done; } };
}

