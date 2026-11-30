import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execPath } from 'node:process';
import { Readable } from 'node:stream';
import { after, test } from 'node:test';

const temp = await mkdtemp(join(tmpdir(), 'studio-test-'));
Object.assign(process.env, {
  STUDIO_DATA_DIR: temp, DAILY_LIMIT: '1', PORT: '4545',
  YOUTUBE_API_KEY: 'fixture-key', GEMINI_API_KEY: 'fixture-key',
  YOUTUBE_OWNED_VIDEO_IDS: 'abcdefghijk', YOUTUBE_AUTHOR_CHANNEL_1: 'UC_author',
});
const { createStudioServer } = await import('../src/server.mjs');
let browserWork;
const server = createStudioServer({
  demo: { async run(config) { browserWork = config; }, async close() {} },
  async openManual() {},
});
const { videoId, validDraft } = await import('../src/platform.mjs');
const base = 'http://127.0.0.1:4545';
const liveDraft = '질문의 방향을 먼저 보라는 이야기가 와닿아요. 운명원 연애 사주에서는 어떤 질문으로 관계를 돌아보는지도 궁금해요.';
const quote = '답장 속도보다 질문의 방향을 먼저 보세요.';
const originalFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = originalFetch;
  await rm(temp, { recursive: true, force: true });
});

function request(path, value, origin = base, app = server) {
  // Use the production HTTP handler without binding a network port.
  return new Promise(resolve => {
    const req = Readable.from(value === undefined ? [] : [Buffer.from(JSON.stringify(value))]);
    req.method = value === undefined ? 'GET' : 'POST';
    req.url = path;
    req.headers = { host: '127.0.0.1:4545', origin, 'content-type': 'application/json' };
    const res = {
      setHeader() {},
      writeHead(status) { this.status = status; },
      end(body) {
        const text = body.toString();
        const data = path.startsWith('/api/') || this.status >= 400 ? JSON.parse(text) : body;
        resolve({ status: this.status, data });
      },
    };
    app.emit('request', req, res);
  });
}

test('영상 링크 정규화 및 댓글 형식 검증', () => {
  for (const value of ['https://www.youtube.com/watch?v=abcdefghijk', 'https://youtu.be/abcdefghijk', 'https://www.youtube.com/shorts/abcdefghijk']) {
    assert.equal(videoId(value), 'abcdefghijk');
  }
  assert.throws(() => videoId('https://youtube.com.invalid/watch?v=abcdefghijk'));
  assert.throws(() => validDraft('짧은 운명원 댓글'));
  assert.throws(() => validDraft(liveDraft + ' #홍보'));
  assert.throws(() => validDraft(liveDraft + ' example.com'));
  assert.throws(() => validDraft(liveDraft + ' 운명원에서 상담받아 봤어요.'));
  assert.equal(validDraft(liveDraft), liveDraft);
});

test('시연 화면, 근거 경로, 진행 상태, 중복·일일 한도', async () => {
  assert.match((await request('/')).data.toString(), /댓글 작업실/);
  const list = (await request('/api/videos?mode=demo')).data;
  assert.equal(list.length, 4);
  const first = (await request('/api/analyze', { id: list[0].id })).data;
  const second = (await request('/api/analyze', { id: list[1].id })).data;
  assert.equal(first.evidence.time, '02:14');
  assert.equal(second.evidence.label, '시연 영상 설명');
  assert.notEqual(first.draft, second.draft);
  const failed = await request('/api/jobs', { video: first.id, profile: '유튜브1', draft: first.draft });
  const png = Buffer.from('fixture image');
  browserWork.onFailure(new Error('입력이 중단되었습니다.'), png);
  const failedRecord = (await request('/api/jobs/' + failed.data.id)).data;
  assert.equal(failedRecord.state, 'failed');
  assert.equal(failedRecord.detail, '입력이 중단되었습니다.');
  assert.deepEqual((await request(failedRecord.link)).data, png);
  const reserved = await request('/api/jobs', { video: first.id, profile: '유튜브1', draft: first.draft });
  assert.equal(reserved.status, 200);
  assert.equal(reserved.data.state, 'opening');
  assert.match(browserWork.url, /\/demo\?job=/);
  assert.equal(browserWork.draft, first.draft);
  const job = '/api/jobs/' + reserved.data.id;
  assert.equal((await request(job + '/typing', {}, 'https://example.com')).status, 403);
  assert.equal((await request(job + '/typing', {})).data.state, 'typing');
  assert.equal((await request(job + '/complete', { draft: second.draft })).status, 422);
  assert.equal((await request(job + '/complete', { draft: first.draft })).data.state, 'verified');
  const duplicate = await request('/api/jobs', { video: first.id, profile: '유튜브2', draft: first.draft });
  assert.match(duplicate.data.error, /이미/);
  const limited = await request('/api/jobs', { video: second.id, profile: '유튜브1', draft: second.draft });
  assert.match(limited.data.error, /한도/);
  const { count, jobs } = (await request('/api/activity?mode=demo')).data;
  assert.equal(count, 1);
  assert.equal(jobs[0].profile, '유튜브1');
  assert.equal(jobs[0].state, 'verified');
});

test('실제 영상 흐름의 외부 API 계약과 작성자·댓글 대조 (응답 모의)', async () => {
  let draftCalls = 0;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/videos')) return Response.json({ items: [{ id: 'abcdefghijk',
      snippet: { title: '연락에 숨은 뜻', channelTitle: '테스트 채널', publishedAt: '2026-11-30T09:00:00Z', description: quote },
      statistics: { viewCount: '3000' },
    }] });
    if (url.pathname.endsWith('/commentThreads')) return Response.json({ items: [{ snippet: { topLevelComment: { snippet: { textDisplay: '질문이 중요하군요.' } } } }] });
    if (url.pathname.endsWith(':generateContent')) {
      const sent = JSON.parse(options.body);
      assert.equal(sent.generationConfig.responseMimeType, 'application/json');
      assert.equal(options.headers['x-goog-api-key'], 'fixture-key');
      const context = JSON.parse(sent.contents[0].parts[0].text);
      assert.equal(context.comments.length, 1);
      assert.equal(context.sources[0].time, '00:02:14');
      const answer = { dilemma: '답장 속도와 대화의 방향 중 무엇을 봐야 할까?', sourceId: 'caption-0',
        quote: ++draftCalls === 1 ? '원문에 없는 내용' : quote, anchor: '질문의 방향', draft: liveDraft };
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] });
    }
    if (url.pathname.endsWith('/comments')) {
      const id = url.searchParams.get('id');
      return Response.json({ items: [{ snippet: {
        videoId: 'abcdefghijk', authorChannelId: { value: id === 'comment_bad' ? 'UC_other' : 'UC_author' },
        textOriginal: liveDraft, publishedAt: id === 'comment_old' ? '2020-01-01T00:00:00Z' : new Date().toISOString(),
      } }] });
    }
    throw new Error('Unexpected external request: ' + url.pathname);
  };
  const lookup = await request('/api/video?input=https%3A%2F%2Fyoutu.be%2Fabcdefghijk');
  assert.equal(lookup.data.id, 'abcdefghijk');
  const input = { id: 'abcdefghijk', transcript: `1\n00:02:14,000 --> 00:02:16,000\n${quote}` };
  const analyzed = await request('/api/analyze', input);
  assert.equal(analyzed.status, 200);
  assert.equal(analyzed.data.evidence.time, '00:02:14');
  assert.equal(analyzed.data.commentsState, '인기 댓글 1개 참고');
  assert.equal(draftCalls, 2);
  assert.equal((await request('/api/jobs', { video: '12345678901', profile: '유튜브1', draft: liveDraft })).status, 403);
  const job = { video: 'abcdefghijk', profile: '유튜브1', draft: liveDraft, analysisId: analyzed.data.analysisId };
  assert.ok(job.analysisId);
  const rising = await request('/api/analyze', { ...input, draftOnly: true });
  assert.equal(rising.data.manualAllowed, false);
  assert.notEqual(rising.data.analysisId, job.analysisId);
  const denied = await request('/api/jobs', { ...job, analysisId: rising.data.analysisId });
  assert.ok(denied.status >= 400);
  assert.match(denied.data.error, /초안/);

  // Node exits quickly on Chrome-specific flags, without opening any window.
  const previousExecutable = process.env.CHROME_EXECUTABLE;
  process.env.CHROME_EXECUTABLE = execPath;
  try {
    const realOpener = createStudioServer();
    const launchFailure = await request('/api/jobs', job, base, realOpener);
    assert.equal(launchFailure.data.state, 'failed');
    assert.match(launchFailure.data.detail, /크롬을 열 수 없습니다/);
  } finally {
    if (previousExecutable === undefined) delete process.env.CHROME_EXECUTABLE;
    else process.env.CHROME_EXECUTABLE = previousExecutable;
  }

  const start = await request('/api/jobs', job);
  assert.equal(start.data.state, 'manual');
  assert.equal((await request('/api/activity?mode=manual')).data.count, 1);
  const verify = '/api/jobs/' + start.data.id + '/verify';
  assert.equal((await request(verify, { link: 'https://www.youtube.com/watch?v=abcdefghijk&lc=comment_bad' })).status, 422);
  const old = await request(verify, { link: 'https://www.youtube.com/watch?v=abcdefghijk&lc=comment_old' });
  assert.equal(old.status, 422);
  assert.match(old.data.error, /이전|시각|게시/);
  assert.equal((await request('/api/jobs/' + start.data.id)).data.state, 'manual');
  const completed = await request(verify, { link: 'https://www.youtube.com/watch?v=abcdefghijk&lc=comment_ok' });
  assert.equal(completed.data.state, 'verified');
  assert.match(completed.data.link, /lc=comment_ok/);
});
