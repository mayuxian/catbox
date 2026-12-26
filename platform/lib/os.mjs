// 跟操作系统打交道的地方都在这里（macOS / Linux / Windows），别的文件不直接写 /bin/zsh、lsof、ps、osascript、process.kill(-pid)。
// 只收各系统真不一样的几件事：跑一行 shell 命令用谁、找命令、补 PATH、收一整棵进程、谁在听某个端口、看某个进程的命令行、系统通知、软链目录、不让电脑睡、数目录多大。
// Windows 上跑 shell 命令用 Git 带的 bash（装 Claude Code / Codex 本来就要 Git），这样 catbox.json、定时任务里写的命令两边一样。
import { execFile, execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { lstat, readdir, stat, statfs, symlink as fsSymlink } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import path from 'node:path';

// 是不是 Windows、PATH 叫什么、找命令、起 .cmd 命令、起 Python：跟模板共用的那一份在 portable.mjs（模板和技能拷一份走）
import { IS_WIN, IS_MAC, pathKey, which, command, python, venvPython, psArgs, ps1File } from './portable.mjs';
export { IS_WIN, IS_MAC, pathKey, command, python, venvPython, psArgs, ps1File };

export const pathOf = (env = process.env) => String(env[pathKey(env)] || '');

// 常见的命令安装位置：从图形程序或计划任务里起来时 PATH 往往不全
export function binDirs({ home = homedir(), env = process.env } = {}) {
  if (!IS_WIN) return { front: [path.join(home, '.local/bin'), '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin'], back: ['/usr/bin', '/bin', '/usr/sbin', '/sbin'] };
  const pf = env.ProgramFiles || 'C:\\Program Files', local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return {
    front: [path.join(home, '.local', 'bin'), path.join(roaming, 'npm'), path.join(pf, 'nodejs'), path.join(pf, 'Git', 'cmd')],
    back: [path.join(pf, 'Git', 'usr', 'bin'), path.join(local, 'Microsoft', 'WindowsApps'), path.join(local, 'Microsoft', 'WinGet', 'Links')],
  };
}

// 补好 PATH 的环境（不改传进来的那份）：常见位置在前、系统目录在后，去重
export function withPath(env = process.env, { home = homedir(), first = [] } = {}) {
  const key = pathKey(env), { front, back } = binDirs({ home, env });
  const out = { ...env };
  if (IS_WIN) for (const k of Object.keys(out)) if (k !== key && k.toUpperCase() === 'PATH') delete out[k];
  out[key] = [...new Set([...first, ...front, ...pathOf(env).split(path.delimiter), ...back].filter(Boolean))].join(path.delimiter);
  return out;
}

// 按 PATH 找命令，找到给完整路径，没有给 ''（就是 portable.mjs 的 which）
export const findCommand = which;

// Windows 的 Git bash（不在 PATH 里也找得到）：
// 优先用 Git\usr\bin\bash.exe 本体，不用转发壳 Git\bin\bash.exe（detached 启动时转发壳会提前退出，导致 PID 失真、提前读不到退出码文件）
let bashCache;
export function gitBash(env = process.env) {
  if (!IS_WIN) return '';
  if (bashCache !== undefined) return bashCache;
  const realBash = f => {
    if (!f) return '';
    if (/[\\/]bin[\\/]bash\.exe$/i.test(f) && !/[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(f)) {
      const u = path.join(path.dirname(path.dirname(f)), 'usr', 'bin', 'bash.exe');
      if (existsSync(u)) return u;
    }
    return existsSync(f) ? f : '';
  };
  const pf = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean);
  const listed = [
    env.CLAUDE_CODE_GIT_BASH_PATH,
    ...pf.map(p => path.join(p, 'Git', 'usr', 'bin', 'bash.exe')),
    ...pf.map(p => path.join(p, 'Git', 'bin', 'bash.exe')),
  ].filter(Boolean);
  const viaGit = (() => { const g = findCommand('git', env); return g ? [path.join(path.dirname(path.dirname(g)), 'usr', 'bin', 'bash.exe'), path.join(path.dirname(path.dirname(g)), 'bin', 'bash.exe')] : []; })();
  bashCache = [...listed, ...viaGit].map(realBash).find(Boolean) || '';
  return bashCache;
}

// 跑一行 shell 命令用的 [程序, ...参数]（后面接命令本身）：mac/Linux 用登录 zsh/bash；Windows 用 Git bash，没装 Git 退到 cmd
export function shellArgv({ login = true, env = process.env } = {}) {
  if (IS_WIN) { const b = gitBash(env); return b ? [b, login ? '-lc' : '-c'] : [env.ComSpec || 'cmd.exe', '/d', '/s', '/c']; }
  const sh = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash';
  return [sh, login ? '-lc' : '-c'];
}
// 交互用的 shell（终端方式）
export function interactiveShell() { return IS_WIN ? [gitBash() || 'cmd.exe'] : [existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash', '-l']; }

// cmd.exe 的参数转义（npm 装的 .cmd 只能经 cmd 起）
const cmdQuote = s => {
  s = String(s);
  if (!/[\s"^&|<>%!()]/.test(s) && s) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`.replace(/[\^&|<>%!()]/g, '^$&');
};
// 起一个命令：Windows 上先找全路径，是 .cmd/.bat 的经 cmd 起；不弹黑窗。group：要能整组收（mac 上单独一个进程组）
export function spawnCommand(bin, args = [], opts = {}) {
  const { group = false, ...rest } = opts;
  if (!IS_WIN) return spawn(bin, args, { ...rest, detached: group || !!rest.detached });
  const env = rest.env || process.env;
  const full = findCommand(bin, env) || bin;
  // Windows 上不用 detached：那样起的进程没有控制台，它再起的命令行程序（bash 下面的 node、ffmpeg……）会各弹一个黑窗口，windowsHide 管不到孙进程。
  // 不 detached 时 windowsHide 给它一个看不见的控制台，子孙都继承。代价：平台重启时它起的服务跟着停，ensure 会再拉起来
  const o = { ...rest, windowsHide: true, detached: false };
  if (/\.(cmd|bat)$/i.test(full)) {
    const line = [cmdQuote(full), ...args.map(cmdQuote)].join(' ');
    return spawn(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...o, windowsVerbatimArguments: true });
  }
  return spawn(full, args, o);
}
// 子进程的输出接在日志文件后面用的文件句柄。Windows 上不能用追加方式打开：Git 带的 bash 拿到只能追加的句柄，一写就退出（退出码 1、什么也不写），
// 服务、定时任务、临时进程全起不来；改用读写方式打开、读到末尾，句柄位置停在最后，子进程接着往后写
export function openLog(file) {
  if (!IS_WIN) return openSync(file, 'a');
  const fd = openSync(file, existsSync(file) ? 'r+' : 'w+');
  const buf = Buffer.alloc(1 << 20);
  while (readSync(fd, buf, 0, buf.length, null) > 0);
  return fd;
}
// 用 node 起一个跟本进程完全脱开的脚本（要重启服务的、自己就是服务的）：本进程连同子进程整棵被收掉时它还在。输出记进 log。
// Windows 上 taskkill /T 按父子关系收，detached 起的也逃不掉，而且没有控制台、它再起的命令行程序都会弹黑窗口；
// 经 PowerShell 的 Start-Process -WindowStyle Hidden 起：不在本进程的树里，带一个看不见的控制台，下面的进程都继承它；错误输出另记在 <名>.err.log
export function spawnAway(args, { cwd, env = process.env, log }) {
  if (IS_WIN) {
    const q = v => `'${String(v).replace(/'/g, "''")}'`;
    const line = args.map(a => `"${a}"`).join(' ');
    const ps = `Start-Process -WindowStyle Hidden -FilePath ${q(process.execPath)} -ArgumentList ${q(line)} -WorkingDirectory ${q(cwd)} -RedirectStandardOutput ${q(log)} -RedirectStandardError ${q(log.replace(/\.log$/, '.err.log'))}`;
    execFileSync('powershell.exe', psArgs(ps), { env, stdio: 'ignore', windowsHide: true });
    return;
  }
  const fd = openLog(log);
  try { spawn(process.execPath, args, { cwd, env, detached: true, stdio: ['ignore', fd, fd] }).unref(); } finally { closeSync(fd); }
}
// 跑一行 shell 命令（服务、定时任务、测试命令）
export function spawnShell(command, opts = {}) {
  const [file, ...pre] = shellArgv({ env: opts.env });
  return spawnCommand(file, [...pre, command], opts);
}
// 跑一行 shell 命令拿输出（execFile 的样子）
export function execShell(command, opts, cb) {
  const [file, ...pre] = shellArgv({ env: opts?.env });
  return execFile(file, [...pre, command], { windowsHide: true, ...opts }, cb);
}

// 系统自带的服务程序（macOS 的 /System、/usr/libexec、/usr/sbin…，Windows 的 C:\Windows）：工作目录碰巧在临时目录也不是我们起的；/bin、/usr/bin 的 shell 不算（我们甩到后台的命令也从那起）
export const systemProgram = bin => /^\/(?:System|usr\/(?:libexec|sbin)|Library\/Apple|sbin)\//.test(String(bin || '')) || /^[A-Za-z]:\\Windows\\/i.test(String(bin || ''));
// 跑一行命令，跑完把退出码写进文件（经环境变量 CATBOX_CODE 给路径），退出码照原样往外带：平台中途重启了也知道它怎么退的
export function withExitCode(shell, command) {
  if (/^cmd(\.exe)?$/i.test(path.basename(shell[0] || ''))) return ['/v:on', ...shell.slice(1), `(${String(command || '').replace(/\r?\n/g, ' & ')}) & set CATBOX_RC=!ERRORLEVEL!& (echo !CATBOX_RC!) > "%CATBOX_CODE%" & exit !CATBOX_RC!`];
  return [...shell.slice(1), `( ${command}\n) ; rc=$? ; echo $rc > "$CATBOX_CODE" ; exit $rc`];
}
// 这个退出码是出了错，还是被人叫停的（128 + 1 / 2 / 9 / 15：关终端、Ctrl+C、收工时收的）
export const badExit = code => Number.isInteger(code) && code !== 0 && ![129, 130, 137, 143].includes(code);
export const osKey = (p = process.platform) => (p === 'darwin' ? 'mac' : p === 'win32' ? 'win' : 'linux');
// 打开一个桌面应用（Mac 上的 .app 经 open，别的直接起）
export function openApp(file) {
  if (IS_MAC && file.endsWith('.app')) spawn('/usr/bin/open', ['-a', file], { detached: true, stdio: 'ignore' }).unref();
  else spawn(file, [], { detached: true, stdio: 'ignore', windowsHide: !IS_WIN }).unref();
}
export const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// 连同它开的子进程一起收：mac/Linux 收整个进程组（起的时候要 group: true），Windows 用 taskkill /T
export function killTree(pid, signal = 'SIGTERM') {
  pid = Number(pid);
  if (!(pid > 1)) return false;
  if (IS_WIN) {
    // 命令行程序收不到「请关闭」，只能 /F
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); return true; } catch { try { process.kill(pid); return true; } catch { return false; } }
  }
  try { process.kill(-pid, signal); return true; } catch { try { process.kill(pid, signal); return true; } catch { return false; } }
}

// 这一整棵还有没有活着的（killTree 收的那些）：外层 shell 先走了、里面的还在收尾也算活着
export const treeAlive = pid => { if (!IS_WIN) { try { process.kill(-pid, 0); return true; } catch (e) { if (e.code === 'EPERM') return true; } } return alive(pid); };

// 在这个端口上听的进程号
export function portPids(port) {
  return new Promise(resolve => {
    if (IS_WIN) {
      execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, maxBuffer: 8 << 20 }, (e, out) => {
        const pids = new Set();
        for (const line of String(out || '').split(/\r?\n/)) {
          const f = line.trim().split(/\s+/);
          if (f.length >= 5 && /LISTEN/i.test(f[3]) && new RegExp(`:${port}$`).test(f[1])) pids.add(Number(f[4]));
        }
        resolve([...pids].filter(p => p > 1 && p !== process.pid));
      });
      return;
    }
    execFile(LSOF(), ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], (e, out) => resolve(String(out || '').split('\n').map(Number).filter(p => p > 1 && p !== process.pid)));
  });
}

// ps、lsof 照语言环境输出：从图形 App 拉起的进程没有 LANG，中文路径和命令会被转义成 \xe7\x8c\xab、M-gM^L 这样，对不上对话目录。一律按 UTF-8 跑
const utf8 = () => ({ ...process.env, LC_ALL: IS_MAC ? 'en_US.UTF-8' : 'C.UTF-8' });
// 某个进程的命令行（看看还是不是当初起的那个）；没了给 ''
// ps 的 etime（[[天-]时:]分:秒）换成毫秒；认不出回 -1
export const etimeMs = s => {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(s || '').trim());
  return m ? ((((+(m[1] || 0) * 24) + +(m[2] || 0)) * 60 + +m[3]) * 60 + +m[4]) * 1000 : -1;
};
// 进程是什么时候起的（毫秒时间戳）；查不到（不在、Windows）回 0
// Windows 上要起一次 PowerShell 才查得到，按进程号记 10 秒（这么短的时间里号被别人复用的可能可以不管）
const bornCache = new Map();
export function startedAt(pid, now = Date.now()) {
  if (IS_WIN) {
    const n = Number(pid), hit = bornCache.get(n);
    if (hit && Date.now() - hit.at < 10e3) return hit.born;
    let born = 0;
    try { born = Number(execFileSync('powershell', psArgs(`$p = Get-Process -Id ${n} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() }`), { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim()) || 0; } catch { /* 查不到当不知道 */ }
    if (bornCache.size > 500) bornCache.clear();
    if (born) bornCache.set(n, { born, at: Date.now() });   // 查不到的不记：刚起的进程下一次就该查得到
    return born;
  }
  try { const e = etimeMs(execFileSync('ps', ['-o', 'etime=', '-p', String(Number(pid))], { encoding: 'utf8' })); return e < 0 ? 0 : now - e; } catch { return 0; }
}
export function commandOf(pid) {
  try {
    if (IS_WIN) return execFileSync('powershell', psArgs(`(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`), { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim();
    return execFileSync('ps', ['-o', 'command=', '-p', String(Number(pid))], { encoding: 'utf8', env: utf8() }).trim();
  } catch { return ''; }
}

// 全部进程（pid ppid 已跑时长 命令），给「本机别的 Agent 会话」用；Windows 上暂不支持，给 ''
export function processTable() {
  if (IS_WIN) return Promise.resolve('');
  return new Promise(r => execFile('ps', ['-axo', 'pid=,ppid=,etime=,command='], { maxBuffer: 16 << 20, timeout: 5000, env: utf8() }, (e, out) => r(e && !out ? '' : String(out || ''))));
}
// 全部进程，拆好的：{ pid, ppid, pgid, uid, mb（常驻内存）, etime, cmd }；Windows 上经 PowerShell 问 Win32_Process（没有进程组和用户号，给 0）
const WIN_PS_ROWS = "$n=Get-Date; Get-CimInstance Win32_Process | ForEach-Object { $s = if ($_.CreationDate) { [long]($n - $_.CreationDate).TotalSeconds } else { -1 }; $c = if ($_.CommandLine) { $_.CommandLine } else { $_.Name }; \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.WorkingSetSize)`t$s`t$($c -replace '[\\r\\n]+',' ')\" }";
const two = n => String(n).padStart(2, '0');
export const secsToEtime = s => { s = Math.max(0, Math.floor(s)); const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return `${d ? `${d}-` : ''}${d || h ? `${two(h)}:` : ''}${two(m)}:${two(s % 60)}`; };
export function parseWinRows(text) {
  return String(text || '').split(/\r?\n/).map(l => l.split('\t')).filter(f => f.length >= 5 && /^\d+$/.test(f[0]))
    .map(f => ({ pid: +f[0], ppid: +f[1], pgid: 0, uid: 0, mb: Math.round(+f[2] / 1048576), etime: +f[3] < 0 ? '' : secsToEtime(+f[3]), cmd: f.slice(4).join('\t').trim() }));
}
function rowsOnce(timeout) {
  if (IS_WIN) return new Promise(r => execFile('powershell', psArgs(WIN_PS_ROWS), { windowsHide: true, maxBuffer: 32 << 20, timeout }, (e, out) => r(parseWinRows(out))));
  return new Promise(r => execFile('ps', ['-axo', 'pid=,ppid=,pgid=,uid=,rss=,etime=,command='], { maxBuffer: 16 << 20, timeout, env: utf8() }, (e, out) => r(String(out || '').split('\n')
    .map(l => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map(m => ({ pid: +m[1], ppid: +m[2], pgid: +m[3], uid: +m[4], mb: Math.round(+m[5] / 1024), etime: m[6], cmd: m[7] })))));
}
// 空表就是没拿到（总有自己这个进程）：电脑忙时查进程表会超时，再拿一次、多等一会儿；还是空的交回 []，调用方当「不知道」，别当「都没了」
export async function processRows({ once = rowsOnce } = {}) {
  const first = await once(IS_WIN ? 20000 : 5000);
  return first.length ? first : once(IS_WIN ? 45000 : 15000);
}
// 进程表里一路往上的上级、往下的子孙（都不含自己）。Windows 上进程号会复用，父进程号可能绕回来成环：走过的不再走
export function ancestors(rows, pid) {
  const by = new Map(rows.map(r => [r.pid, r])), seen = new Set([pid]), out = [];
  for (let p = by.get(by.get(pid)?.ppid); p && p.pid > 1 && !seen.has(p.pid); p = by.get(p.ppid)) { seen.add(p.pid); out.push(p.pid); }
  return out;
}
export function descendants(rows, pid) {
  const kids = new Map(), seen = new Set([pid]), out = [];
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r.pid); }
  for (const todo = [pid]; todo.length;) for (const k of kids.get(todo.pop()) || []) if (!seen.has(k)) { seen.add(k); out.push(k); todo.push(k); }
  return out;
}
// 本机 TCP 上在听的：Map<端口, [进程号…]>
export function listeners() {
  return new Promise(resolve => {
    const out = new Map(), add = (port, pid) => { if (!(port > 0 && pid > 1)) return; if (!out.has(port)) out.set(port, []); if (!out.get(port).includes(pid)) out.get(port).push(pid); };
    if (IS_WIN) {
      execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, maxBuffer: 8 << 20 }, (e, text) => {
        for (const line of String(text || '').split(/\r?\n/)) { const f = line.trim().split(/\s+/); if (f.length >= 5 && /LISTEN/i.test(f[3])) add(Number(/:(\d+)$/.exec(f[1])?.[1]), Number(f[4])); }
        resolve(out);
      });
      return;
    }
    execFile(LSOF(), ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], { maxBuffer: 16 << 20, timeout: 5000 }, (e, text) => {
      let pid = 0;
      for (const l of String(text || '').split('\n')) { if (l[0] === 'p') pid = +l.slice(1); else if (l[0] === 'n') add(Number(/:(\d+)$/.exec(l)?.[1]), pid); }
      resolve(out);
    });
  });
}
// 本机已经连上的 TCP 连接：[{ pid, local: { host, port }, remote: { host, port } }]（两头都在本机的，两边进程各一条）。Windows 上给 []
export function tcpLinks() {
  if (IS_WIN) return Promise.resolve([]);
  const end = t => { const m = /^\[?(.*?)\]?:(\d+)$/.exec(t || ''); return m ? { host: m[1], port: Number(m[2]) } : null; };
  return new Promise(resolve => execFile(LSOF(), ['-nP', '-iTCP', '-sTCP:ESTABLISHED', '-Fpn'], { maxBuffer: 32 << 20, timeout: 5000 }, (e, text) => {
    const out = [];
    let pid = 0;
    for (const l of String(text || '').split('\n')) {
      if (l[0] === 'p') pid = +l.slice(1);
      else if (l[0] === 'n' && pid) { const [a, b] = l.slice(1).split('->'), local = end(a), remote = end(b); if (local && remote) out.push({ pid, local, remote }); }
    }
    resolve(out);
  }));
}
// 这些进程的工作目录（lsof -Fn 的格式）；Windows 上给 ''
// lsof 在 /usr/sbin：从图形 App 拉起的进程 PATH 里常没有它，一律按绝对路径找
const LSOF = () => (existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof');
export function cwdTable(pids) {
  if (IS_WIN || !pids.length) return Promise.resolve('');
  return new Promise(r => execFile(LSOF(), ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')], { maxBuffer: 16 << 20, timeout: 5000, env: utf8() }, (e, out) => r(e && !out ? '' : String(out || ''))));
}
// 同上，拆成 Map<进程号, 目录>
export async function cwdMap(pids) {
  const out = new Map();
  let pid = 0;
  for (const l of (await cwdTable(pids)).split('\n')) {
    if (l[0] === 'p') pid = +l.slice(1);
    else if (l[0] === 'n' && pid) out.set(pid, l.slice(1));
  }
  return out;
}

// 系统通知（失败不管）
export function notify(title, text) {
  if (IS_MAC) { execFile('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', String(title), String(text)], () => {}); return; }
  if (IS_WIN) {
    const ps = `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; $t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(2); $x = $t.GetElementsByTagName('text'); $x.Item(0).AppendChild($t.CreateTextNode($env:CB_T)) > $null; $x.Item(1).AppendChild($t.CreateTextNode($env:CB_X)) > $null; [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('CatBox').Show([Windows.UI.Notifications.ToastNotification]::new($t))`;
    execFile('powershell', psArgs(ps), { windowsHide: true, env: { ...process.env, CB_T: String(title), CB_X: String(text) } }, () => {});
    return;
  }
  execFile('notify-send', [String(title), String(text)], () => {});
}

// 软链一个目录：Windows 上用目录联接（junction），不用管理员权限
// Windows 的目录连接（junction）只认绝对路径：相对目标要按链接所在目录的真实位置换算——和系统解析相对软链一样；
// 按经过软链的路径换算，对话目录经软链进来时就指错了地方
export function junctionTarget(at, target, real = realpathSync) {
  const dir = path.dirname(at);
  let base = dir; try { base = real(dir); } catch { /* 还不在就照原样 */ }
  return path.resolve(base, target);
}
export function linkDir(target, at) { return IS_WIN ? fsSymlink(junctionTarget(at, target), at, 'junction') : fsSymlink(target, at); }


// 主服务在跑时不让电脑睡（插着电时）：睡着了手机从外面（Tailscale、局域网）连不进来，定时任务也不跑。屏幕照常关。
// mac 用系统自带的 caffeinate -s（只在插电时算数），-w 跟着这个进程，进程一退就放开；
// Windows 起一个藏着窗口的 PowerShell，每 30 秒看一次：插着电就用 SetThreadExecutionState 要求系统别睡，拔了电放开，主服务进程没了它就退（系统随之放开）
const WIN_AWAKE = pid => [
  "Add-Type -Namespace CatBox -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint f);'",
  'Add-Type -AssemblyName System.Windows.Forms',
  `while (Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue) {`,
  "  if ([System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -ne 'Offline') { [void][CatBox.Power]::SetThreadExecutionState(0x80000001) } else { [void][CatBox.Power]::SetThreadExecutionState(0x80000000) }",
  // 等主服务退出（最多 30 秒醒一次续上）：它一退这里立刻跟着退，不用睡满 30 秒
  `  Wait-Process -Id ${Number(pid)} -Timeout 30 -ErrorAction SilentlyContinue`,
  '}',
].join('\n');
export function keepAwake(pid = process.pid, run = spawn, platform = process.platform) {
  try {
    let c = null;
    if (platform === 'darwin') c = run('/usr/bin/caffeinate', ['-s', '-w', String(pid)], { stdio: 'ignore' });
    else if (platform === 'win32') c = run('powershell.exe', psArgs(WIN_AWAKE(pid), ['-WindowStyle', 'Hidden']), { stdio: 'ignore', windowsHide: true });
    else return null;
    c?.on?.('error', () => {}); c?.unref?.();
    return c;
  } catch { return null; }
}

// 终端方式（伪终端，靠 python3 的 pty）能不能用：Windows 上没有
// 照片转 JPEG（iPhone、Mac「照片」导出的 HEIC，Agent 的看图只认 png / jpg / gif / webp）：Mac 用自带的 sips；别的系统没有现成的，回 false 原样交出去
export function toJpeg(src, dest, { platform = process.platform } = {}) {
  if (platform !== 'darwin') return Promise.resolve(false);
  return new Promise(resolve => execFile('/usr/bin/sips', ['-s', 'format', 'jpeg', src, '--out', dest], { timeout: 60000 }, err => resolve(!err && existsSync(dest))));
}
// 打包用的 tar：Windows 上用系统自带的那个（bsdtar）。装了 Git 时 PATH 里排前面的是 GNU tar，它把 C:\… 当成「主机名:路径」去连
export function tarCommand({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  if (platform !== 'win32') return 'tar';
  const sys = path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'tar.exe');
  return exists(sys) ? sys : 'tar';
}
export const hasPty = () => !IS_WIN;

// 这台电脑给人看的名字（手机上换电脑时显示）：macOS 用「电脑名称」，Windows 用计算机名，别的用主机名；CATBOX_COMPUTER 盖过它（一台机器上跑几套时分得开）
let shownName = '';
export function computerName() {
  if (process.env.CATBOX_COMPUTER) return String(process.env.CATBOX_COMPUTER).slice(0, 60);
  if (shownName) return shownName;
  let n = '';
  if (IS_MAC) try { n = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim(); } catch { /* 拿不到用主机名 */ }
  if (!n && IS_WIN) n = String(process.env.COMPUTERNAME || '');
  return (shownName = (n || hostname()).replace(/\.local$/, '').slice(0, 60));
}

// 一个文件或目录占多少字节，数不出来当 0。Mac / Linux 用 du（按占的磁盘块算）；Windows 没有 du，自己一层层数文件大小。
// follow：跟着软链数（默认不跟，软链只算它自己）；数太久（timeout 毫秒）就停，返回已数到的
// signal：停下（du 子进程跟着收；Windows 那边不再往下数）
export async function dirSize(p, { follow = false, timeout = 180000, signal } = {}) {
  if (signal?.aborted) return 0;
  if (!IS_WIN) return new Promise(resolve => execFile('du', [follow ? '-skL' : '-sk', p], { timeout, signal, maxBuffer: 1 << 20 }, (e, out) => resolve(Number(String(out || '').split('\t')[0]) * 1024 || 0)));
  return walkSize(p, { follow, timeout, signal });
}

// 不靠 du 一层层把文件大小加起来（Windows 用；跟软链时同一个目录只数一次，绕圈的软链不会数不完）
export async function walkSize(p, { follow = false, timeout = 180000, signal } = {}) {
  const until = Date.now() + timeout, seen = new Set();
  let total = 0;
  const walk = async at => {
    if (Date.now() > until || signal?.aborted) return;
    let st;
    try { st = follow ? await stat(at) : await lstat(at); } catch { return; }
    if (!st.isDirectory()) { total += st.size; return; }
    if (follow) { const key = `${st.dev}:${st.ino}`; if (seen.has(key)) return; seen.add(key); }
    let names;
    try { names = await readdir(at); } catch { return; }
    for (let i = 0; i < names.length; i += 32) await Promise.all(names.slice(i, i + 32).map(n => walk(path.join(at, n))));
  };
  await walk(p);
  return total;
}

// 桌面外壳装在哪（Mac 的 CatBox.app、Windows 的 CatBox.exe 所在目录；别的系统没有）
// 按要问的那个系统拼路径（在 Windows 上问 Mac 的位置也是 /，反过来也一样）
const pathFor = platform => (platform === 'win32' ? path.win32 : path.posix);
export function desktopAppDir({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const P = pathFor(platform);
  if (platform === 'darwin') return P.join(home, 'Applications', 'CatBox.app');
  if (platform === 'win32') return P.join(env.LOCALAPPDATA || P.join(home, 'AppData', 'Local'), 'Programs', 'CatBox');
  return '';
}

// 常见的下载缓存放在哪（相对用户目录），各系统不一样
export function cacheDirs(platform = process.platform) {
  if (platform === 'darwin') return [['Homebrew 下载缓存', 'Library/Caches/Homebrew'], ['npm 缓存', '.npm/_cacache'], ['pip 缓存', 'Library/Caches/pip'], ['uv 缓存', '.cache/uv'], ['Playwright 浏览器', 'Library/Caches/ms-playwright'], ['Electron 下载缓存', 'Library/Caches/electron']];
  if (platform === 'win32') return [['npm 缓存', 'AppData/Local/npm-cache'], ['pip 缓存', 'AppData/Local/pip/Cache'], ['uv 缓存', 'AppData/Local/uv/cache'], ['Playwright 浏览器', 'AppData/Local/ms-playwright'], ['Electron 下载缓存', 'AppData/Local/electron/Cache']];
  return [['npm 缓存', '.npm/_cacache'], ['pip 缓存', '.cache/pip'], ['uv 缓存', '.cache/uv'], ['Playwright 浏览器', '.cache/ms-playwright'], ['Electron 下载缓存', '.cache/electron']];
}

// 某个目录所在的盘一共多大、还剩多少（查不到给 0）
export async function diskSpace(p) {
  try { const s = await statfs(p); return { total: s.blocks * s.bsize, free: s.bavail * s.bsize }; } catch { return { total: 0, free: 0 }; }
}

// 桌面外壳（Electron）自己的数据目录：app.log、restart.log、登录空间都在这
export function shellDataDir({ home = homedir(), env = process.env, platform = process.platform, name = 'CatBox' } = {}) {
  const P = pathFor(platform);
  if (platform === 'darwin') return P.join(home, 'Library', 'Application Support', name);
  if (platform === 'win32') return P.join(env.APPDATA || P.join(home, 'AppData', 'Roaming'), name);
  return P.join(env.XDG_CONFIG_HOME || P.join(home, '.config'), name);
}

// 系统临时目录（Mac 上 /tmp 和 os.tmpdir() 不是一处，两处都算；Windows 同时保留 8.3 短名和 native 长路径）
const realOf = d => { const out = [d]; for (const fn of [realpathSync, realpathSync.native]) if (fn) try { out.push(fn(d)); } catch {} return out; };
export const tmpRoots = () => [...new Set([...(IS_WIN ? [] : ['/tmp']), tmpdir()].flatMap(realOf))];
// Claude 把后台任务的输出写在临时目录下的 claude*/<对话目录编码>/<会话>/tasks/<编号>.output；以会话记录里写的路径为准，这里只给没写时去找的几处
export const claudeTaskRoots = () => tmpRoots().flatMap(d => [...(process.getuid ? [path.join(d, `claude-${process.getuid()}`)] : []), path.join(d, 'claude')]);
export const isClaudeTaskOutput = real => {
  const norm = IS_WIN ? s => s.toLowerCase() : s => s;
  const r = norm(real);
  return tmpRoots().some(d => {
    const base = norm(d + path.sep);
    if (!r.startsWith(base)) return false;
    return /^claude[^\\/]*[\\/][^\\/]+[\\/][^\\/]+[\\/]tasks[\\/][\w-]+\.output$/.test(real.slice(d.length + 1));
  });
};

// 设备码只在用户的终端里展示，网页不能传入任意命令。
export function openAgentLogin(agent, env) {
  const args = agent === 'muse' ? ['login'] : agent === 'grok' ? ['login', '--oauth'] : null;
  if (!args) throw new Error('未知登录方式');
  const bin = which(agent, env);
  if (!bin) throw new Error('找不到命令 ' + agent);
  let command = 'x-terminal-emulator', argv = ['-e', bin, ...args];
  if (IS_MAC) {
    command = '/usr/bin/osascript';
    argv = ['-e', 'on run argv', '-e', 'tell application "Terminal"', '-e', 'activate',
      '-e', 'do script (quoted form of (item 1 of argv) & " ' + args.join(' ') + '")',
      '-e', 'end tell', '-e', 'end run', bin];
  } else if (IS_WIN) {
    command = 'powershell.exe';
    argv = psArgs("Start-Process -FilePath $env:CATBOX_LOGIN_BIN -ArgumentList '" + args.join(' ') + "'");
    env = { ...env, CATBOX_LOGIN_BIN: bin };
  }
  return new Promise((resolve, reject) => execFile(command, argv, { env, cwd: homedir(), windowsHide: true, timeout: 15000 },
    err => err ? reject(new Error('请在终端运行 ' + agent + ' ' + args.join(' '))) : resolve({ ok: true, agent, started: true })));
}
