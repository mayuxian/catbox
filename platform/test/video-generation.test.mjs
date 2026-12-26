import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { findCommand } from '../lib/os.mjs';
import { generate } from '../../skills/video-generation/scripts/generate.mjs';

test('视频预检不提交，模拟生成只调用一次，检查视频轨后导入，不接受伪造 MP4', {
  skip: !findCommand('ffprobe') || !findCommand('ffmpeg'),
}, async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'video-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'prompt.txt'), '测试片');
  await writeFile(path.join(cwd, '参考.png'), 'ref');
  const args = ['prompt.txt', '参考.png'];
  let calls = 0;
  const invoke = async (bin, argv, dir) => {
    calls++;
    t.after(() => rm(dir, { recursive: true, force: true }));
    assert.equal(bin, 'muse'); assert.ok(argv.includes('--prompt-file'));
    assert.equal(await readFile(path.join(dir, 'ref-1.png'), 'utf8'), 'ref');
    const out = path.join(dir, 'generated_videos');
    await mkdir(out);
    const file = path.join(out, 'result.mp4');
    if (calls === 1) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=64x48:duration=1', '-c:v', 'mpeg4', file]);
    else await writeFile(file, 'no video');
  };
  await generate(['--dry-run', ...args], { cwd, invoke }); assert.equal(calls, 0);
  const got = await generate(['--generate', ...args], { cwd, invoke });
  assert.equal(calls, 1); assert.equal(got.width, 64); assert.equal(got.seconds, 1);
  await assert.rejects(generate(['--generate', ...args], { cwd, invoke }), /不要自动重试/);
  assert.equal(calls, 2); assert.equal((await readdir(path.join(cwd, 'sources'))).length, 1);
});
