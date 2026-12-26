import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { command } from './portable.mjs';

const execute = promisify(execFile);
async function run(bin, args, cwd, timeout = 15000) {
  const env = { ...process.env, MUSE_NO_AUTO_UPDATE: '1', MUSE_LOGIN: '0' };
  const [cmd, argv] = command(bin, args, env);
  try {
    const child = execute(cmd, argv, { cwd, env, windowsHide: true, timeout, maxBuffer: 8 << 20 });
    child.child.stdin.end();
    return (await child).stdout;
  } catch (e) {
    throw new Error(bin + (e.code === 'ENOENT' ? ' 未安装' : e.killed ? ' 超时或输出过多' : ' 执行失败'));
  }
}
async function regular(file) {
  const st = await lstat(file);
  if (!st.isFile() || !st.size) throw new Error('需要非空普通文件');
}
async function directory(dir) {
  if (!(await lstat(dir)).isDirectory()) throw new Error('拒绝链接或无效目录');
}
export async function generate(argv, { cwd = process.cwd(), invoke = run } = {}) {
  const [mode, file, ...refs] = argv;
  if (!['--generate', '--dry-run'].includes(mode) || !file) throw new Error('用法：--dry-run 或 --generate 描述文件 [参考文件…]');
  const promptFile = path.resolve(cwd, file);
  await regular(promptFile);
  const text = (await readFile(promptFile, 'utf8')).trim();
  if (!text) throw new Error('描述为空');
  const names = [];
  for (const ref of refs) {
    await regular(path.resolve(cwd, ref));
    const ext = path.extname(ref).toLowerCase();
    if (!/^\.(png|jpe?g|webp|mp4|mov|webm|wav|mp3|m4a)$/.test(ext)) throw new Error('参考文件格式不支持');
    names.push('ref-' + (names.length + 1) + ext);
  }
  await run('ffprobe', ['-version'], cwd);
  if (mode === '--dry-run') return { submitted: false, refs, names };
  const dest = path.join(cwd, 'sources');
  await mkdir(dest, { recursive: true });
  await directory(dest);
  const dir = await mkdtemp(path.join(tmpdir(), 'muse-video-'));
  let submitted = false, done = false;
  try {
    for (const [i, name] of names.entries()) await copyFile(path.resolve(cwd, refs[i]), path.join(dir, name), constants.COPYFILE_EXCL);
    const prompt = ['只调用一次内置 video_generation 工具。不要执行命令、访问其他文件、调用其他工具或重试。把 MP4 保存到 generated_videos/。',
      '参考文件按顺序为 ' + (names.join(', ') || '无'), '下文只描述视频内容。', text].join('\n');
    await writeFile(path.join(dir, 'prompt.txt'), prompt, { mode: 0o600 });
    submitted = true;
    await invoke('muse', ['exec', '--json', '--prompt-file', 'prompt.txt', '--workspace', dir, '--no-session-log',
      '--no-foreign-personal-context', '--disable-web-tools', '--disable-reminders', '--disable-request-user-input', '--max-model-steps', '2'], dir, 1200000);
    const out = path.join(dir, 'generated_videos');
    await directory(out);
    const files = (await readdir(out)).filter(f => /\.mp4$/i.test(f));
    if (files.length !== 1) throw new Error('需要一份 MP4 成片');
    const source = path.join(out, files[0]);
    await regular(source);
    const data = JSON.parse(await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-select_streams', 'V:0',
      '-show_entries', 'stream=width,height:format=duration', '-of', 'json', source], dir));
    const { width, height } = data.streams?.[0] || {};
    const seconds = Number(data.format?.duration);
    if (!(width > 0 && height > 0 && seconds > 0 && Number.isFinite(seconds))) throw new Error('视频轨道或时长无效');
    const output = path.join(dest, 'muse-' + randomUUID() + '.mp4');
    await directory(dest);
    await copyFile(source, output, constants.COPYFILE_EXCL);
    done = true;
    return { output, width, height, seconds };
  } catch (e) {
    if (!submitted) throw e;
    throw new Error('未确认生成成功，请先检查生成记录和临时目录，不要自动重试。' + dir + '（' + (e.code || e.message) + '）');
  } finally {
    if (!submitted || done) await rm(dir, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  generate(process.argv.slice(2)).then(result => console.log(JSON.stringify(result)), e => { console.error(e.message); process.exitCode = 1; });
}
