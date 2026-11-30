import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { samples, summary } from './samples.mjs';
import { chromeExecutable, demoDriver } from './chrome.mjs';
import { youtubeBrowser } from './youtube-browser.mjs';
import { createYouTubeOAuth } from './youtube-oauth.mjs';
import {
  UserError, VIDEO_ID, authorFor, authorizedVideos, confirmComment, findPublishedComment, listVideos,
  readAnalysis, readVideo, settings, validDraft, validateAnchor, videoId,
} from './platform.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const data = resolve(process.env.STUDIO_DATA_DIR || resolve(project, '.runtime'));
mkdirSync(data, { recursive: true, mode: 0o700 });
const port = Number(process.env.PORT || 4545);
const limit = Number(process.env.DAILY_LIMIT || 10);
if (!Number.isInteger(port) || port < 1024 || port > 65535 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
  throw new Error('PORT 또는 DAILY_LIMIT 설정을 확인하세요.');
}
const origin = `http://127.0.0.1:${port}`;
const automationProfile = '유튜브1';
const automationVideo = process.env.YOUTUBE_AUTOMATION_VIDEO_ID?.trim();
const apiVideo = process.env.YOUTUBE_API_POST_VIDEO_ID?.trim() || automationVideo;
const automationHandle = process.env.YOUTUBE_AUTOMATION_CHANNEL_HANDLE?.trim().normalize('NFC');
const automationEnabled = Boolean(
  process.env.YOUTUBE_AUTOMATION_AUTHORIZED === '1' &&
  /^[\w-]{11}$/.test(automationVideo || '') &&
  /^@[\p{L}\p{M}\p{N}_.·-]{3,30}$/u.test(automationHandle || '') &&
  authorFor(automationProfile) && settings.youtube && settings.ai,
);
const db = new DatabaseSync(resolve(data, 'studio.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 3000;
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, video TEXT NOT NULL, title TEXT NOT NULL, profile TEXT NOT NULL,
    draft TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL, day TEXT NOT NULL,
    created TEXT NOT NULL, updated TEXT NOT NULL, detail TEXT, link TEXT,
    delivery TEXT NOT NULL DEFAULT 'manual', attempted_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_active_job_per_video ON jobs (mode, video)
    WHERE state <> 'failed';
  CREATE UNIQUE INDEX IF NOT EXISTS one_manual_result_per_comment ON jobs (link)
    WHERE mode = 'manual' AND state = 'verified' AND link IS NOT NULL;
`);
db.exec('BEGIN IMMEDIATE');
try {
  const columns = new Set(db.prepare('PRAGMA table_info(jobs)').all().map(column => column.name));
  if (!columns.has('delivery')) {
    db.exec("ALTER TABLE jobs ADD COLUMN delivery TEXT NOT NULL DEFAULT 'manual'");
  }
  if (!columns.has('attempted_at')) db.exec('ALTER TABLE jobs ADD COLUMN attempted_at TEXT');
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}

const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' });
const getJob = (id) => db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
const count = (mode, date = dateFormat.format(new Date())) =>
  db.prepare("SELECT count(*) AS total FROM jobs WHERE mode = ? AND ((state = 'verified' AND day = ?) OR state IN ('opening', 'typing', 'posting', 'manual', 'review'))").get(mode, date).total;

function reserve(video, profile, draft, mode, delivery) {
  const now = new Date();
  const created = now.toISOString();
  const day = dateFormat.format(now);
  const id = randomUUID();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare("SELECT 1 FROM jobs WHERE video = ? AND mode = ? AND state <> 'failed'").get(video.id, mode)) {
      throw new UserError('이 영상에는 이미 완료되었거나 확인 중인 기록이 있습니다.', 409);
    }
    if (count(mode, day) >= limit) throw new UserError('오늘 작업 한도에 도달했습니다.', 409);
    db.prepare('INSERT INTO jobs (id, video, title, profile, draft, mode, state, day, created, updated, delivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, video.id, video.title, profile, draft, mode, 'opening', day, created, created, delivery);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return getJob(id);
}

function update(id, from, state, detail = null, link = null) {
  const now = new Date();
  let result;
  try {
    result = db.prepare(`UPDATE jobs SET state = ?, detail = ?, link = ?, updated = ?,
      day = CASE WHEN ? = 'verified' THEN ? ELSE day END,
      attempted_at = CASE WHEN ? = 'posting' THEN ? ELSE attempted_at END
      WHERE id = ? AND state = ?`)
      .run(state, detail, link, now.toISOString(), state, dateFormat.format(now), state, now.toISOString(), id, from);
  } catch (error) {
    if (error.errcode === 2067 && error.message.includes('jobs.link')) {
      throw new UserError('이미 다른 작업에서 확인한 댓글입니다.', 409);
    }
    throw error;
  }
  if (!result.changes) throw new UserError('작업 상태가 이미 변경되었습니다. 활동 기록을 새로고침하세요.', 409);
  return getJob(id);
}

function profileDirectory(job) {
  return resolve(data, 'chrome', job.mode, String(settings.profiles.indexOf(job.profile) + 1));
}

const approvedDirectory = resolve(data, 'chrome', 'approved', '1');

function saveFailureCapture(id, screenshot) {
  if (!Buffer.isBuffer(screenshot) || screenshot.length > 8 * 1024 * 1024) return null;
  const directory = resolve(data, 'failures');
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(resolve(directory, `${id}.png`), screenshot, { mode: 0o600 });
    return `/captures/${id}.png`;
  } catch (error) {
    console.error(error.message);
    return null;
  }
}

function recoverInterruptedPostingJobs() {
  const now = new Date().toISOString();
  // A disconnected process must never clear a reservation after a click was possible.
  const cutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  db.prepare(`UPDATE jobs SET state = 'review', detail = ?, updated = ?
    WHERE delivery IN ('automatic', 'api') AND state = 'posting' AND updated < ?`)
    .run('작업이 중단됐습니다. 댓글을 다시 게시하기 전에 결과 링크를 확인하세요.', now, cutoff);
  db.prepare(`UPDATE jobs SET state = 'failed', detail = ?, updated = ?
    WHERE delivery IN ('automatic', 'api') AND state IN ('opening', 'typing') AND updated < ?`)
    .run('게시 요청 전에 작업이 중단됐습니다.', now, cutoff);
}

async function runAutomatic(job, browser, findComment) {
  let evidence;
  let attemptedAt;
  try {
    const result = await browser.run({
      directory: approvedDirectory, videoId: job.video, draft: job.draft,
      expectedHandle: automationHandle, expectedChannelId: authorFor(job.profile),
      onTyping: () => update(job.id, 'opening', 'typing', '유튜브 댓글창에 한 글자씩 입력 중'),
      onPublishAttempt: () => {
        attemptedAt = update(job.id, 'typing', 'posting', '유튜브 게시 및 새 댓글 확인 중').attempted_at;
      },
      async findPublished() {
        if (!attemptedAt) throw new Error('댓글 게시 요청 기록을 찾을 수 없습니다.');
        for (let attempt = 0; attempt < 8; attempt++) {
          evidence = await findComment(job.video, job.profile, job.draft, attemptedAt);
          if (evidence) return evidence;
          if (attempt < 7) await delay(1400);
        }
        throw new Error('YouTube API에서 새 댓글이 아직 확인되지 않았습니다.');
      },
    });
    if (!evidence || result.link !== evidence) throw new Error('영상에 표시된 댓글과 API 확인 결과가 일치하지 않습니다.');
    update(job.id, 'posting', 'verified', '유튜브 화면과 API에서 새 댓글 확인', evidence);
  } catch (error) {
    const current = getJob(job.id);
    const reason = error?.message || '유튜브 시연이 중단됐습니다.';
    if (current.state === 'posting') {
      update(job.id, 'posting', 'review', `${reason} 댓글을 다시 게시하기 전에 실제 결과를 확인하세요.`, saveFailureCapture(job.id, error?.capture));
    } else if (current.state === 'opening' || current.state === 'typing') {
      update(job.id, current.state, 'failed', reason, saveFailureCapture(job.id, error?.capture));
    }
  }
}

async function runApiPosting(job, oauth, verifyComment) {
  let receipt;
  let attemptedAt;
  try {
    receipt = await oauth.publish({
      videoId: job.video, draft: job.draft,
      onPublishAttempt() {
        attemptedAt = update(job.id, 'opening', 'posting', 'YouTube 공식 API로 댓글 게시 요청 중').attempted_at;
      },
    });
    if (!attemptedAt) throw new Error('게시 시각을 확인할 수 없습니다.');
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        const link = await verifyComment(receipt.id, job.video, job.profile, job.draft, attemptedAt);
        if (link !== receipt.link) throw new Error('게시 응답의 댓글 링크가 확인 결과와 일치하지 않습니다.');
        update(job.id, 'posting', 'verified', 'YouTube 공식 API에서 실제 댓글 확인', link);
        return;
      } catch (error) {
        // A newly posted comment can take a moment to appear in public reads.
        if (attempt === 5 || ![404, 422].includes(error.status)) throw error;
        await delay(1000);
      }
    }
  } catch (error) {
    const current = getJob(job.id);
    const reason = error?.message || 'YouTube 공식 API 요청을 완료하지 못했습니다.';
    if (current.state === 'opening' || (current.state === 'posting' && error.postRejected === true)) {
      update(job.id, current.state, 'failed', reason);
    } else if (current.state === 'posting') {
      // Preserve the reservation when a request may already have created a comment.
      update(job.id, 'posting', 'review', `${reason} 실제 결과를 확인해 주세요.`, receipt?.link ?? error?.receipt?.link);
    }
  }
}

function openChrome(job, page) {
  const directory = profileDirectory(job);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return new Promise((accept, reject) => {
    let child;
    try {
      child = spawn(chromeExecutable(), [
        `--user-data-dir=${directory}`, '--lang=ko', '--no-first-run',
        '--no-default-browser-check', '--new-window', page,
      ], { detached: true, stdio: 'ignore' });
    } catch (error) { reject(error); return; }
    // A launched process can fail before opening a window. Chrome can also exit
    // normally after forwarding the request to an already open profile window.
    const startup = setTimeout(onSuccess, 650);
    function onSuccess() {
      clearTimeout(startup);
      child.unref();
      accept();
    }
    child.once('error', error => {
      clearTimeout(startup);
      reject(error);
    });
    child.once('exit', code => {
      clearTimeout(startup);
      if (code === 0) onSuccess();
      else reject(new Error(`크롬이 시작 중에 종료되었습니다 (${code ?? 'signal'}).`));
    });
  });
}

const pages = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/demo', ['demo.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/demo.js', ['demo.js', 'text/javascript; charset=utf-8']],
  ['/icons.svg', ['icons.svg', 'image/svg+xml']],
]);
const files = new Map([...pages].map(([url, [file, mime]]) => [url, [readFileSync(resolve(project, 'public', file)), mime]]));

function send(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

async function body(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new UserError('JSON 요청만 받을 수 있습니다.', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 90000) throw new UserError('입력 길이가 너무 깁니다.', 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Fall through to the same response for invalid input. */ }
  throw new UserError('올바르지 않은 입력입니다.');
}

async function handle(request, url, operations) {
  const { demo, openManual, automatic, findComment, youtubeOAuth, apiPostingEnabled, verifyApiComment } = operations;
  const path = url.pathname;
  const mode = url.searchParams.get('mode') || 'demo';
  if (request.method === 'GET' && path === '/api/settings') {
    return { ...settings, limit, youtubeAutomatic: automationEnabled, youtubeApiPosting: apiPostingEnabled };
  }
  if (request.method === 'GET' && path === '/api/youtube/oauth/status') {
    return apiPostingEnabled ? youtubeOAuth.status() : { connected: false };
  }
  if (request.method === 'GET' && path === '/api/videos') {
    if (!['demo', 'new', 'rising'].includes(mode)) throw new UserError('영상 목록 유형을 확인하세요.');
    const videos = await listVideos(mode);
    const preferredVideo = automationEnabled ? automationVideo : apiPostingEnabled ? apiVideo : null;
    if (mode !== 'new' || !preferredVideo) return videos;
    const testVideo = videos.find(video => video.id === preferredVideo) || summary(await readVideo(preferredVideo));
    return [testVideo, ...videos.filter(video => video.id !== preferredVideo)];
  }
  if (request.method === 'GET' && path === '/api/video') {
    const video = await readVideo(videoId(url.searchParams.get('input')));
    return summary(video);
  }
  if (request.method === 'GET' && path === '/api/activity') {
    if (!['demo', 'manual'].includes(mode)) throw new UserError('작업 유형을 확인하세요.');
    if (mode === 'manual') recoverInterruptedPostingJobs();
    return { limit, count: count(mode), jobs: db.prepare('SELECT * FROM jobs WHERE mode = ? ORDER BY created DESC LIMIT 30').all(mode) };
  }
  if (request.method === 'POST' && path === '/api/analyze') {
    const input = await body(request);
    if (typeof input.id !== 'string') throw new UserError('영상을 먼저 선택하세요.');
    const draftOnly = input.draftOnly === true;
    const analysis = await readAnalysis(input.id, input.transcript, { draftOnly });
    return {
      ...analysis,
      automaticAllowed: automationEnabled && input.id === automationVideo && !draftOnly,
      apiPostingAllowed: apiPostingEnabled && input.id === apiVideo && !draftOnly,
    };
  }
  if (request.method === 'POST' && path === '/api/profile/setup') {
    const input = await body(request);
    if (!automationEnabled || input.profile !== automationProfile) throw new UserError('자동 게시 승인 영상과 유튜브1 설정을 먼저 확인하세요.', 403);
    if (operations.automaticBusy) throw new UserError('유튜브1에서 이미 작업 중입니다.', 409);
    operations.automaticBusy = true;
    try { await automatic.openProfile({ directory: approvedDirectory, videoId: automationVideo }); }
    finally { operations.automaticBusy = false; }
    return { message: '전용 크롬 창에서 유튜브1 계정으로 로그인하세요.' };
  }
  if (request.method === 'POST' && path === '/api/jobs') {
    const input = await body(request);
    if (!settings.profiles.includes(input.profile)) throw new UserError('크롬 프로필을 선택하세요.');
    if (input.delivery !== undefined && !['manual', 'automatic', 'api'].includes(input.delivery)) throw new UserError('댓글 작성 방식을 확인하세요.');
    const draft = validDraft(input.draft);
    let video = samples.find(item => item.id === input.video);
    const jobMode = video ? 'demo' : 'manual';
    const delivery = ['automatic', 'api'].includes(input.delivery) ? input.delivery : video ? 'demo' : 'manual';
    if (delivery === 'automatic' && (!automationEnabled || input.video !== automationVideo || input.profile !== automationProfile)) {
      throw new UserError('실제 자동 게시는 승인된 테스트 영상과 유튜브1 프로필에서만 진행할 수 있습니다.', 403);
    }
    if (delivery === 'api') {
      if (!apiPostingEnabled || input.video !== apiVideo || input.profile !== automationProfile || video) {
        throw new UserError('공식 API 게시는 설정된 본인 소유 테스트 영상과 유튜브1에서만 가능합니다.', 403);
      }
      if (input.confirmApi !== true) throw new UserError('게시할 채널, 영상, 댓글을 확인하세요.', 400);
      if (!youtubeOAuth.status().connected) throw new UserError('공식 API 게시 전에 유튜브1 계정을 연결하세요.', 403);
    }
    if (!video) {
      const id = videoId(input.video);
      if (delivery === 'manual' && !authorizedVideos.has(id)) throw new UserError('수동 게시는 설정에 등록한 운영자 소유 영상에서만 진행할 수 있습니다.', 403);
      if (!authorFor(input.profile)) throw new UserError('게시할 프로필의 작성자 채널 ID를 설정하세요.');
      validateAnchor(id, draft, input.analysisId);
      video = await readVideo(id);
      if (delivery === 'api' && video.channelId !== authorFor(input.profile)) {
        throw new UserError('테스트 영상의 소유 채널이 유튜브1과 일치하지 않습니다.', 403);
      }
      recoverInterruptedPostingJobs();
    }
    if (delivery === 'automatic' && operations.automaticBusy) throw new UserError('유튜브1에서 이미 작업 중입니다.', 409);
    const job = reserve(video, input.profile, draft, jobMode, delivery);
    if (delivery === 'automatic') {
      operations.automaticBusy = true;
      void runAutomatic(job, automatic, findComment)
        .catch(error => console.error(error.message))
        .finally(() => { operations.automaticBusy = false; });
      return job;
    }
    if (delivery === 'api') {
      void runApiPosting(job, youtubeOAuth, verifyApiComment).catch(error => console.error(error.message));
      return job;
    }
    if (jobMode === 'manual') {
      try { await openManual(job, `https://www.youtube.com/watch?v=${video.id}`); }
      catch { return update(job.id, 'opening', 'failed', '크롬을 열 수 없습니다. Chrome 설치 또는 CHROME_EXECUTABLE 설정을 확인하세요.'); }
      return update(job.id, 'opening', 'manual', '크롬에서 댓글을 직접 게시한 다음 댓글 링크를 확인하세요.');
    }
    function onFailure(error, screenshot) {
      const current = getJob(job.id);
      if (!['opening', 'typing'].includes(current.state)) return;
      update(job.id, current.state, 'failed', error.message || '크롬 자동 입력이 중단되었습니다.', saveFailureCapture(job.id, screenshot));
    }
    void demo.run({ directory: profileDirectory(job), url: `${origin}/demo?job=${job.id}`, draft, onFailure })
      .catch(error => onFailure(error, null));
    return getJob(job.id);
  }
  const route = path.match(/^\/api\/jobs\/([a-f0-9-]{36})(?:\/(typing|complete|verify|release))?$/);
  if (route) {
    const [, id, action] = route;
    const job = getJob(id);
    if (!job) throw new UserError('작업 기록을 찾을 수 없습니다.', 404);
    if (request.method === 'GET' && !action) return job;
    if (request.method !== 'POST' || !action) throw new UserError('지원하지 않는 작업입니다.', 405);
    const input = await body(request);
    if (job.mode === 'demo' && action === 'typing') return update(id, 'opening', 'typing', '시연 프로필에서 한 글자씩 입력 중');
    if (job.mode === 'demo' && action === 'complete') {
      if (input.draft !== job.draft) throw new UserError('입력된 댓글이 초안과 일치하지 않습니다.', 422);
      return update(id, 'typing', 'verified', '로컬 시연 댓글 확인', `/demo?job=${id}`);
    }
    if (job.mode === 'manual' && action === 'verify' && ['manual', 'review'].includes(job.state)) {
      let link;
      try { link = new URL(input.link); } catch { throw new UserError('게시한 댓글의 공유 링크를 입력하세요.'); }
      if (videoId(link.href) !== job.video) throw new UserError('이 작업의 영상과 댓글 링크가 일치하지 않습니다.', 422);
      const notBefore = job.state === 'review' ? job.attempted_at : job.created;
      const verified = await confirmComment(link.searchParams.get('lc') || '', job.video, job.profile, job.draft, notBefore);
      return update(id, job.state, 'verified', '영상·작성자·댓글 내용·게시 시각 확인', verified);
    }
    if (action === 'release' && input.confirm === true) {
      if (job.mode === 'manual' && job.delivery === 'manual' && (job.state === 'manual' || job.state === 'opening')) {
        return update(id, job.state, 'failed', '운영자가 미게시를 확인해 작업을 종료했습니다.');
      }
      if (job.mode === 'demo' && (job.state === 'opening' || job.state === 'typing')) {
        return update(id, job.state, 'failed', '운영자가 로컬 시연을 종료했습니다.');
      }
    }
    throw new UserError('현재 작업 상태에서 실행할 수 없습니다.', 409);
  }
  throw new UserError('요청한 페이지를 찾을 수 없습니다.', 404);
}

export function createStudioServer({
  demo = demoDriver(), openManual = openChrome, automatic = youtubeBrowser(), findComment = findPublishedComment,
  youtubeOAuth = createYouTubeOAuth({
    origin, clientId: process.env.YOUTUBE_OAUTH_CLIENT_ID, clientSecret: process.env.YOUTUBE_OAUTH_CLIENT_SECRET,
    expectedChannelId: authorFor(automationProfile), expectedHandle: automationHandle, allowedVideoId: apiVideo,
  }),
  verifyApiComment = confirmComment,
} = {}) {
  const apiPostingEnabled = Boolean(youtubeOAuth.status().configured && settings.youtube && settings.ai &&
    VIDEO_ID.test(apiVideo || '') && authorizedVideos.has(apiVideo) && authorFor(automationProfile));
  const operations = { demo, openManual, automatic, findComment, automaticBusy: false, youtubeOAuth, apiPostingEnabled, verifyApiComment };
  const server = createServer(async (request, response) => {
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('content-security-policy', "default-src 'self'; img-src 'self' https://i.ytimg.com https://i9.ytimg.com; script-src 'self'; style-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
    // Restrict local state mutations to requests made by this dashboard.
    if (request.headers.host !== `127.0.0.1:${port}` || !request.url?.startsWith('/') || request.url.startsWith('//') ||
        (request.method !== 'GET' && request.headers.origin !== origin)) {
      send(response, 403, { error: '로컬 대시보드에서 다시 요청하세요.' });
      return;
    }
    try {
      const url = new URL(request.url, origin);
      if (request.method === 'GET' && url.pathname === '/api/youtube/oauth/start') {
        if (!apiPostingEnabled || request.headers['sec-fetch-site'] === 'cross-site') {
          throw new UserError('대시보드에서 공식 API 게시 설정을 확인하세요.', 403);
        }
        const location = youtubeOAuth.begin();
        response.writeHead(303, { location, 'cache-control': 'no-store' });
        response.end();
        return;
      }
      if (request.method === 'GET' && url.pathname === '/' && url.searchParams.has('state') &&
          (url.searchParams.has('code') || url.searchParams.has('error'))) {
        let result = 'failed';
        try {
          if (apiPostingEnabled) {
            await youtubeOAuth.complete(url.searchParams);
            result = 'connected';
          }
        } catch { /* Redirect away from the sensitive callback query on both outcomes. */ }
        response.writeHead(303, { location: `/?youtubeOAuth=${result}`, 'cache-control': 'no-store' });
        response.end();
        return;
      }
      const file = files.get(url.pathname);
      if (file && request.method === 'GET') {
        response.writeHead(200, { 'content-type': file[1], 'cache-control': 'no-cache' });
        response.end(file[0]);
        return;
      }
      const capture = url.pathname.match(/^\/captures\/([a-f0-9-]{36})\.png$/);
      if (capture && request.method === 'GET') {
        const job = getJob(capture[1]);
        const file = resolve(data, 'failures', `${capture[1]}.png`);
        if (!job || !['failed', 'review'].includes(job.state) || job.link !== url.pathname || !existsSync(file)) {
          throw new UserError('실패 화면을 찾을 수 없습니다.', 404);
        }
        response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        response.end(readFileSync(file));
        return;
      }
      send(response, 200, await handle(request, url, operations));
    } catch (error) {
      if (!(error instanceof UserError)) console.error(error.name, error.message);
      send(response, error.status || 500, { error: error.status ? error.message : '로컬 작업 중 오류가 발생했습니다.' });
    }
  });
  server.on('close', () => {
    youtubeOAuth.disconnect?.();
    void Promise.allSettled([demo.close(), automatic.close()]);
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createStudioServer();
  server.on('error', error => {
    const detail = error.code === 'EADDRINUSE' ? '이미 사용 중인 포트입니다. .env의 PORT를 변경하세요.' : error.message;
    console.error(`로컬 서버를 시작할 수 없습니다. ${detail}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => console.log(`운명원 댓글 스튜디오  ${origin}`));
}
