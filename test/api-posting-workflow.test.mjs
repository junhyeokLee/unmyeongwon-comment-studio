import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const target = 'abcdefghijk';
const otherVideo = 'lmnopqrstuv';
const author = 'UCabcdefghijklmnopqrstuv';
const otherChannel = 'UCzyxwvutsrqponmlkjihgfe';
const commentId = 'fixture_api_comment';
const canonicalLink = `https://www.youtube.com/watch?v=${target}&lc=${commentId}`;
const origin = 'http://127.0.0.1:4545';
const quote = '연락의 횟수보다 질문의 방향을 확인하세요.';
const draft = '질문의 방향을 보라는 제안이 인상적이에요. 연애에서 제가 중요하게 보는 게 무엇인지 운명원 연애 사주에서도 궁금해요.';

function request(server, path, input) {
  return new Promise(resolve => {
    const req = Readable.from(input === undefined ? [] : [Buffer.from(JSON.stringify(input))]);
    req.method = input === undefined ? 'GET' : 'POST';
    req.url = path;
    req.headers = { host: '127.0.0.1:4545', origin, 'content-type': 'application/json' };
    server.emit('request', req, {
      setHeader() {},
      writeHead(status) { this.status = status; },
      end(body) { resolve({ status: this.status, data: JSON.parse(body) }); },
    });
  });
}

async function waitForJob(call, id, state) {
  let job;
  for (let attempt = 0; attempt < 50; attempt++) {
    ({ data: job } = await call(`/api/jobs/${id}`));
    if (job.state === state) return job;
    await delay(10);
  }
  assert.fail(`작업 상태가 ${state}(으)로 전환되지 않았습니다. 마지막 상태: ${job?.state}`);
}

async function setup(context, name, { publish, verify }) {
  const data = await mkdtemp(join(tmpdir(), 'studio-api-posting-test-'));
  context.after(() => rm(data, { recursive: true, force: true }));
  Object.assign(process.env, {
    STUDIO_DATA_DIR: data, PORT: '4545', DAILY_LIMIT: '10',
    YOUTUBE_API_KEY: 'fixture-key', GEMINI_API_KEY: 'fixture-key',
    YOUTUBE_OWNED_VIDEO_IDS: `${target},${otherVideo}`,
    YOUTUBE_AUTHOR_CHANNEL_1: author, YOUTUBE_AUTHOR_CHANNEL_2: otherChannel,
    YOUTUBE_API_POST_VIDEO_ID: target, YOUTUBE_AUTOMATION_VIDEO_ID: target,
    YOUTUBE_AUTOMATION_CHANNEL_HANDLE: '@studio_test', YOUTUBE_AUTOMATION_AUTHORIZED: '',
  });
  let owner = author;
  context.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/videos')) return Response.json({ items: [{
      id: url.searchParams.get('id'),
      snippet: {
        title: '연락을 이어가는 법', channelTitle: '테스트 채널', channelId: owner,
        publishedAt: '2026-11-30T09:00:00Z', description: quote,
      },
    }] });
    if (url.pathname.endsWith('/commentThreads')) return Response.json({ items: [] });
    if (url.pathname.endsWith(':generateContent')) {
      const output = { dilemma: '어떤 행동이 연락을 이어가려는 마음을 보여줄까요?', sourceId: 'description', quote, anchor: '질문의 방향', draft };
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(output) }] } }] });
    }
    assert.fail(`예상하지 않은 모의 요청: ${url.pathname}`);
  });

  // Each scenario gets its own database while sharing the route implementation.
  const { createStudioServer } = await import(`../src/server.mjs?api-posting-test=${name}`);
  const server = createStudioServer({
    youtubeOAuth: {
      status() { return { configured: true, connected: true, channelId: author, handle: '@studio_test' }; },
      publish,
      async disconnect() {},
    },
    verifyApiComment: verify,
    async openManual() { assert.fail('중복 작업이 수동 게시 경로를 실행했습니다.'); },
  });
  const call = (path, input) => request(server, path, input);
  const analysis = await call('/api/analyze', { id: target });
  assert.equal(analysis.status, 200);
  assert.ok(analysis.data.analysisId);
  return {
    call,
    input: { video: target, profile: '유튜브1', draft, analysisId: analysis.data.analysisId, delivery: 'api', confirmApi: true },
    setOwner(value) { owner = value; },
  };
}

test('API 게시에는 명시적인 확인, 지정 영상과 실제 소유자, 연결 프로필이 필요하다', async context => {
  const { call, input, setOwner } = await setup(context, 'gates', {
    publish() { assert.fail('자격을 갖추지 못한 작업이 게시를 시도했습니다.'); },
    verify() { assert.fail('게시 전에 댓글 검증을 시도했습니다.'); },
  });
  assert.equal((await call('/api/settings')).data.youtubeApiPosting, true);
  const absentConfirmation = await call('/api/jobs', { ...input, confirmApi: undefined });
  assert.equal(absentConfirmation.status, 400);
  assert.equal((await call('/api/jobs', { ...input, video: otherVideo })).status, 403);
  assert.equal((await call('/api/jobs', { ...input, profile: '유튜브2' })).status, 403);
  setOwner(otherChannel);
  assert.equal((await call('/api/jobs', input)).status, 403);
  assert.deepEqual((await call('/api/activity?mode=manual')).data.jobs, []);
});

test('API 게시 성공은 독립 검증으로 댓글이 확인된 뒤에만 완료된다', async context => {
  let published = 0;
  let verification;
  let completeVerification;
  const pendingVerification = new Promise(resolve => { completeVerification = resolve; });
  const { call, input } = await setup(context, 'success', {
    async publish({ videoId, draft: body, onPublishAttempt }) {
      assert.deepEqual([videoId, body], [target, draft]);
      onPublishAttempt();
      published++;
      return { id: commentId, link: canonicalLink };
    },
    async verify(id, videoId, profile, body, timestamp) {
      verification = { id, videoId, profile, body, timestamp };
      return pendingVerification;
    },
  });

  try {
    const started = await call('/api/jobs', input);
    assert.equal(started.status, 200);
    const posting = await waitForJob(call, started.data.id, 'posting');
    assert.ok(posting.attempted_at);
    assert.equal(posting.link, null);
    completeVerification(canonicalLink);
    const verified = await waitForJob(call, posting.id, 'verified');
    assert.deepEqual(verification, { id: commentId, videoId: target, profile: '유튜브1', body: draft, timestamp: posting.attempted_at });
    assert.equal(verified.link, canonicalLink);
    assert.equal(published, 1);
  } finally {
    completeVerification(canonicalLink);
  }
});

test('게시 시도 후 결과 유실은 확인 대기에 남고 추가 게시를 막는다', async context => {
  let attempts = 0;
  const { call, input } = await setup(context, 'uncertain', {
    async publish({ onPublishAttempt }) {
      onPublishAttempt();
      attempts++;
      throw Object.assign(new Error('게시 응답을 읽지 못했습니다.'), { postUncertain: true });
    },
    verify() { assert.fail('댓글 ID 없는 게시 응답의 자동 검증이 실행되었습니다.'); },
  });
  const started = await call('/api/jobs', input);
  assert.equal(started.status, 200);
  const review = await waitForJob(call, started.data.id, 'review');
  assert.equal(review.delivery, 'api');
  assert.ok(review.attempted_at);
  assert.equal((await call('/api/jobs', input)).status, 409);
  assert.equal((await call('/api/jobs', { ...input, delivery: 'manual' })).status, 409);
  assert.equal((await call(`/api/jobs/${review.id}/release`, { confirm: true })).status, 409);
  assert.equal(attempts, 1);
});
