import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const data = await mkdtemp(join(tmpdir(), 'studio-automatic-test-'));
const target = 'abcdefghijk';
const origin = 'http://127.0.0.1:4545';
const quote = '연락의 횟수보다 질문의 방향을 확인하세요.';
const draft = '질문의 방향을 보라는 제안이 인상적이에요. 연애에서 제가 중요하게 보는 게 무엇인지 운명원 연애 사주에서도 궁금해요.';
Object.assign(process.env, {
  STUDIO_DATA_DIR: data, PORT: '4545', DAILY_LIMIT: '1',
  YOUTUBE_API_KEY: 'fixture-key', GEMINI_API_KEY: 'fixture-key',
  YOUTUBE_OWNED_VIDEO_IDS: target, YOUTUBE_AUTHOR_CHANNEL_1: 'channel-id',
  YOUTUBE_AUTOMATION_AUTHORIZED: '1', YOUTUBE_AUTOMATION_VIDEO_ID: target, YOUTUBE_AUTOMATION_CHANNEL_HANDLE: '@studio_test',
});

const { createStudioServer } = await import('../src/server.mjs');
const originalFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = originalFetch;
  await rm(data, { recursive: true, force: true });
});
globalThis.fetch = async (input) => {
  const url = new URL(input);
  if (url.pathname.endsWith('/videos')) return Response.json({ items: [{ id: target,
    snippet: { title: '연락을 이어가는 법', channelTitle: '샘플 채널', publishedAt: '2026-11-30T09:00:00Z', description: quote },
    statistics: { viewCount: '3000' },
  }] });
  if (url.pathname.endsWith('/commentThreads')) return Response.json({ items: [] });
  if (url.pathname.endsWith('/search')) return Response.json({ items: [] });
  if (url.pathname.endsWith(':generateContent')) {
    const output = { dilemma: '어떤 행동이 연락을 이어가려는 마음을 보여줄까요?', sourceId: 'description', quote, anchor: '질문의 방향', draft };
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(output) }] } }] });
  }
  if (url.pathname.endsWith('/comments')) return Response.json({ items: [{ snippet: {
    videoId: target, authorChannelId: { value: 'channel-id' },
    textOriginal: draft, publishedAt: new Date().toISOString(),
  } }] });
  throw new Error('Unexpected test request');
};

function request(server, path, value) {
  return new Promise(resolve => {
    const req = Readable.from(value === undefined ? [] : [Buffer.from(JSON.stringify(value))]);
    req.method = value === undefined ? 'GET' : 'POST';
    req.url = path;
    req.headers = { host: '127.0.0.1:4545', origin, 'content-type': 'application/json' };
    server.emit('request', req, {
      setHeader() {},
      writeHead(status) { this.status = status; },
      end(body) { resolve({ status: this.status, data: path.startsWith('/api/') ? JSON.parse(body) : body }); },
    });
  });
}

async function waitForState(get, id, state) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const { data: job } = await get(`/api/jobs/${id}`);
    if (job.state === state) return job;
    await delay(10);
  }
  assert.fail(`작업 상태가 ${state}로 전환되지 않았습니다.`);
}

test('승인 영상만 시작하며 클릭 뒤 확인 실패 시 작업을 잠근다', async () => {
  let scenario = 'before';
  let opened = false;
  let clicks = 0;
  const image = Buffer.from('local-test-capture');
  const link = `https://www.youtube.com/watch?v=${target}&lc=fixture_comment`;
  const server = createStudioServer({
    async findComment(video, profile, body, notBefore) {
      assert.deepEqual([video, profile, body], [target, '유튜브1', draft]);
      assert.ok(Number.isFinite(Date.parse(notBefore)));
      return link;
    },
    automatic: {
      async openProfile({ directory, videoId }) {
        assert.ok(directory.endsWith(join('chrome', 'approved', '1')));
        assert.equal(videoId, target);
        opened = true;
      },
      async run(context) {
        assert.equal(context.expectedHandle, '@studio_test');
        assert.equal(context.expectedChannelId, 'channel-id');
        context.onTyping();
        const error = Object.assign(new Error('시연 도중 확인에 실패했습니다.'), { capture: image });
        if (scenario === 'before') throw error;
        context.onPublishAttempt();
        clicks++;
        assert.equal(await context.findPublished(), link);
        // Even with an API match, a missing visible comment must not report completion.
        throw error;
      },
      async close() {},
    },
    async openManual() { assert.fail('잠금이 풀려 별도의 수동 게시가 시작되었습니다.'); },
  });
  const get = (path, body) => request(server, path, body);
  assert.equal((await get('/api/settings')).data.youtubeAutomatic, true);
  assert.equal((await get('/api/videos?mode=new')).data[0].id, target);
  assert.equal((await get('/api/profile/setup', { profile: '유튜브2' })).status, 403);
  assert.equal((await get('/api/profile/setup', { profile: '유튜브1' })).status, 200);
  assert.equal(opened, true);

  const analyzed = await get('/api/analyze', { id: target });
  assert.equal(analyzed.data.automaticAllowed, true);
  const input = { video: target, profile: '유튜브1', draft, analysisId: analyzed.data.analysisId, delivery: 'automatic' };
  assert.equal((await get('/api/jobs', { ...input, video: 'lmnopqrstuv' })).status, 403);
  const candidate = await get('/api/analyze', { id: target, draftOnly: true });
  assert.equal(candidate.data.automaticAllowed, false);
  assert.equal((await get('/api/jobs', { ...input, analysisId: candidate.data.analysisId })).status, 400);

  const failedStart = await get('/api/jobs', input);
  const failed = await waitForState(get, failedStart.data.id, 'failed');
  assert.equal(failed.attempted_at, null);
  assert.equal(clicks, 0);
  assert.deepEqual((await get(failed.link)).data, image);

  scenario = 'after';
  const approvedStart = await get('/api/jobs', input);
  const locked = await waitForState(get, approvedStart.data.id, 'review');
  assert.equal(locked.delivery, 'automatic');
  assert.ok(locked.attempted_at);
  assert.equal(clicks, 1);
  assert.deepEqual((await get(locked.link)).data, image);
  assert.equal((await get('/api/activity?mode=manual')).data.count, 1);
  assert.equal((await get('/api/jobs', input)).status, 409);
  assert.equal((await get('/api/jobs', { ...input, delivery: 'manual' })).status, 409);
  assert.equal((await get(`/api/jobs/${locked.id}/release`, { confirm: true })).status, 409);
  const confirmed = await get(`/api/jobs/${locked.id}/verify`, { link });
  assert.equal(confirmed.data.state, 'verified');
  assert.equal(confirmed.data.link, link);
  assert.equal(clicks, 1);
});
