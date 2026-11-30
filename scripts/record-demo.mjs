import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const output = resolve(process.argv[2] || 'artifacts');
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const port = Number(process.env.DEMO_RECORD_PORT || 4548);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('DEMO_RECORD_PORT를 확인하세요.');
if (spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status !== 0) {
  throw new Error('시연 영상을 내보내려면 FFmpeg가 필요합니다.');
}
const temp = await mkdtemp(join(tmpdir(), 'unmyeongwon-capture-'));
process.env.PORT = String(port);
process.env.STUDIO_DATA_DIR = join(temp, 'runtime');
process.env.YOUTUBE_API_KEY = '';
process.env.GEMINI_API_KEY = '';
process.env.DAILY_LIMIT = '10';
const origin = `http://127.0.0.1:${port}`;
const frames = [];
let seconds = 0;

const { launchChrome, demoDriver } = await import('../src/chrome.mjs');
const { createStudioServer } = await import('../src/server.mjs');

async function capture(page, duration, caption) {
  const name = `frame-${String(frames.length).padStart(3, '0')}.jpg`;
  if (caption) {
    await page.evaluate(`(() => {
      let subtitle = document.querySelector('.record-caption');
      if (!subtitle) {
        subtitle = document.createElement('div');
        subtitle.className = 'record-caption';
        document.body.append(subtitle);
      }
      subtitle.textContent = ${JSON.stringify(caption)};
    })()`);
  }
  await writeFile(join(temp, name), await page.shot({ format: 'jpeg' }));
  frames.push({ name, duration });
  seconds += duration;
}

let finishCapture;
const captured = new Promise(resolveCapture => { finishCapture = resolveCapture; });
const driver = demoDriver({
  headless: true,
  async onFrame(stage, page) {
    const visible = {
      open: [7, '선택한 유튜브1 프로필에 로컬 댓글 입력 화면이 열립니다.'],
      input: [0.14],
      complete: [15, '게시 후 입력한 댓글을 로컬 시연 화면에서 확인합니다.'],
    };
    await capture(page, ...visible[stage]);
    if (stage === 'complete') finishCapture();
  },
});
const server = createStudioServer({ demo: driver });
let browser;

try {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  browser = await launchChrome({ directory: join(temp, 'recorder-chrome'), headless: true });
  const page = await browser.tab();
  await page.navigate(origin + '/');
  await page.waitFor("document.querySelector('#load') && document.title.includes('운명원')");
  await capture(page, 13, '운명원 댓글 스튜디오의 영상 불러오기, 영상 선택, 댓글 달기 순서입니다.');
  await page.click('#load');
  await page.waitFor("document.querySelectorAll('.video-row').length === 4");
  await capture(page, 14, '시연 자료에는 썸네일, 제목, 채널, 게시 날짜가 표시됩니다.');

  await page.click('.video-row:nth-child(1)');
  await page.waitFor("document.querySelector('#evidence-time')?.textContent === '02:14'");
  await capture(page, 20, '첫 번째 초안 옆에는 영상 속 고민과 2분 14초 자막 근거가 표시됩니다.');
  await page.click('.video-row:nth-child(2)');
  await page.waitFor("document.querySelector('#evidence-source')?.textContent === '시연 영상 설명'");
  await capture(page, 18, '두 번째는 자막이 없는 예시입니다. 메모장에 먼저 적어 보자는 영상 설명으로 다른 초안을 만들었습니다.');

  await page.click('.video-row:nth-child(1)');
  await page.waitFor("document.querySelector('#publish')?.disabled === false");
  await page.click('#publish');
  await page.waitFor("document.querySelector('#result-link')?.hidden === false && document.querySelector('#publish')?.disabled === false", 55000);
  const captureTimeout = AbortSignal.timeout(6000);
  await Promise.race([captured, once(captureTimeout, 'abort').then(() => { throw new Error('게시 화면을 캡처하지 못했습니다.'); })]);
  if (frames.length < 10) throw new Error('댓글 입력 화면을 충분히 캡처하지 못했습니다.');
  await capture(page, 14, '대시보드에서 시연 완료와 오늘 사용한 작업 수를 확인합니다.');
  await page.evaluate("document.querySelector('#profile').value = '유튜브2';");
  await page.click('#publish');
  await page.waitFor("document.querySelector('#publish-status')?.textContent.includes('이미')");
  await capture(page, 16, '프로필을 바꿔 같은 영상을 다시 시도해도 중복 기록이 차단됩니다.');

  await page.click('[data-mode="live"]');
  await page.waitFor("document.querySelector('#link-form')?.hidden === false");
  await capture(page, Math.max(12, 140 - seconds), '실제 영상은 별도 탭에서 연결합니다. 이 영상에서 보여드린 크롬 입력과 게시는 로컬 시연입니다.');

  const list = frames.map(frame => `file '${frame.name}'\nduration ${frame.duration.toFixed(3)}`).join('\n');
  await writeFile(join(temp, 'capture.ffconcat'), `ffconcat version 1.0\n${list}\nfile '${frames.at(-1).name}'\n`);
  await mkdir(output, { recursive: true });
  const file = join(output, 'unmyeongwon-local-demo.mp4');
  const filters = [
    'fps=25',
    'scale=1600:900:force_original_aspect_ratio=decrease',
    'pad=1600:900:(ow-iw)/2:(oh-ih)/2:color=0xf6f4f7',
  ].join(',');
  const encoded = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '1', '-i', 'capture.ffconcat',
    '-vf', filters, '-c:v', 'libx264', '-crf', '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file,
  ], { cwd: temp, stdio: 'inherit' });
  if (encoded.status !== 0) throw new Error('FFmpeg 출력에 실패했습니다. libx264가 포함되어 있는지 확인하세요.');
  console.log(file);
} catch (error) {
  console.error(`시연 영상을 만들지 못했습니다. ${error.message}`);
  if (process.env.STUDIO_CHROME_DEBUG === '1' && error.cause) console.error(error.cause.message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolveClose => server.close(resolveClose));
  await driver.close();
  await rm(temp, { recursive: true, force: true });
}
