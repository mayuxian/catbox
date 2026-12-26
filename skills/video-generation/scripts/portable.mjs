// 由 platform/lib/portable.mjs 同步来的拷贝，别在这里改：改源头后跑 node platform/bin/portable-sync.mjs
// 跨系统兼容层（macOS / Linux / Windows）：各系统真不一样、平台和模板都会碰到的几件事只写在这里，别处不直接判断 win32。
// 不 import 任何本仓库的文件：模板和技能拷一份进自己目录（node platform/bin/portable-sync.mjs，清单在同目录 portable.json），
// 导成独立仓库也能用；拷贝跟这份不一样，平台测试（test/portable.test.mjs）会拦下。平台自己经 lib/os.mjs 用它。
// 收的几件事：是不是 Windows、PATH 叫什么、找命令、起命令（npm 这类 .cmd 要经 cmd.exe）、起 Python 用哪个命令、虚拟环境里的 python 在哪。
import { lstatSync, statSync } from 'node:fs';
import path from 'node:path';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';

// 环境变量里 PATH 那一项的名字（Windows 上常是 Path，且不分大小写）
export const pathKey = (env = process.env) => (IS_WIN ? Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'Path' : 'PATH');

// 按 PATH 找命令，找到给完整路径，没有给 ''。Windows 上照 PATHEXT 补 .exe / .cmd 等；
// winget 装的命令是「应用执行别名」（重解析点），stat 读不了、lstat 看得见
export function which(bin, env = process.env) {
  if (!bin) return '';
  const isFile = f => { try { return statSync(f).isFile(); } catch { try { return IS_WIN && !lstatSync(f).isDirectory(); } catch { return false; } } };
  const exts = IS_WIN && !path.extname(bin) ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(e => e.toLowerCase()) : [''];
  if (bin.includes('/') || (IS_WIN && bin.includes('\\'))) return exts.map(e => bin + e).find(isFile) || '';
  for (const dir of String(env[pathKey(env)] || '').split(path.delimiter).filter(Boolean)) {
    const hit = exts.map(e => path.join(dir, bin + e)).find(isFile);
    if (hit) return hit;
  }
  return '';
}

// 起一个命令用的 [程序, 参数]，交给 spawn / execFile（不要再加 shell: true）。
// Windows 上 npm、npx 等是 .cmd 批处理，Node 不经 cmd.exe 起不来（报 EINVAL / ENOENT）：换成 cmd.exe /d /c <命令> <参数>。
// 经 cmd.exe 时参数里的 & | < > ^ % " 会被它解释，带这些字的参数直接报错，别指望转义。
const BATCH = /^(npm|npx|pnpm|yarn|corepack)$/i;
export function command(bin, args = [], env = process.env) {
  if (!IS_WIN) return [bin, args];
  const found = which(bin, env);
  const batch = /\.(cmd|bat)$/i.test(found || bin) || (!found && BATCH.test(bin));
  if (!batch) return [found || bin, args];
  const bad = args.find(a => /[&|<>^%"\r\n]/.test(String(a)));
  if (bad != null) throw new Error(`经 cmd.exe 起 ${bin} 时参数不能带 & | < > ^ % "：${bad}`);
  return [env.ComSpec || 'cmd.exe', ['/d', '/c', bin, ...args]];
}

// 起 Python 用的 [程序, 前置参数]（后面接脚本和参数）。override 是使用者指定的命令（如某个环境变量的值，按空格拆）。
// Windows 上没有 python3：有 py 启动器用 py -3，再找 python（WindowsApps 里那个是去应用商店的空壳，不算）；别的系统用 python3
export function python({ override = '', env = process.env } = {}) {
  if (override) return override.split(' ').filter(Boolean);
  if (!IS_WIN) return ['python3'];
  if (which('py', env)) return ['py', '-3'];
  const p = which('python', env);
  return [p && !/[\\/]WindowsApps[\\/]/i.test(p) ? p : 'python'];
}

// 某个 Python 虚拟环境（venv 目录）里的 python：Windows 上在 Scripts\python.exe，别的系统在 bin/python
export const venvPython = venvDir => (IS_WIN ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python'));

// PowerShell（Windows 自带的 5.1）统一用 UTF-8：
// - 起命令一律经 -EncodedCommand（脚本转 UTF-16 再 base64）：不经任何一层引号（外面再套一层 PowerShell 也不会把 $变量 先展开掉），中文不过代码页
// - 输出设成 UTF-8：不设的话按系统代码页往外写，读回来的中文是乱码
// - 落成文件的脚本写成 UTF-8 带 BOM、CRLF：5.1 读没 BOM 的脚本按系统代码页，中文会乱
// 进度条也关掉：经 -EncodedCommand 起时它会把进度当成一堆 XML 打到错误输出里
const PS_UTF8 = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'";
export const psArgs = (script, extra = []) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...extra, '-EncodedCommand', Buffer.from(`${PS_UTF8}\n${script}`, 'utf16le').toString('base64')];
// param(...) 必须是脚本第一句：有的话设 UTF-8 那句放在它后面
export const ps1File = script => {
  const head = /^\s*param\((?:[^()]|\([^()]*\))*\)[^\n]*\n/.exec(script)?.[0] || '';
  return `\uFEFF${head}${PS_UTF8}\n${script.slice(head.length)}`.replace(/\r?\n/g, '\r\n');
};
