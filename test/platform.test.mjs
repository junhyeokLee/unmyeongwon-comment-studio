import assert from 'node:assert/strict';
import { test } from 'node:test';

const video = 'abcdefghijk';
const otherVideo = 'zyxwvutsrqp';
const channel = 'UC_fixture';
const firstAnchor = '이야기하는 습관';
const secondAnchor = '솔직한 대화';
const textFor = (anchor) => `영상에서 강조한 ${anchor}을 생각하게 되네요. 운명원 연애 사주가 제 고민을 정리하는 데 어떻게 도움이 될지 궁금해요.`;

Object.assign(process.env, {
  YOUTUBE_API_KEY: 'fixture-key',
  GEMINI_API_KEY: 'fixture-key',
  YOUTUBE_OWNED_VIDEO_IDS: `${video},${otherVideo}`,
  YOUTUBE_AUTHOR_CHANNEL_1: channel,
});
const { confirmComment, readAnalysis, validateAnchor } = await import('../src/platform.mjs');

function analysisFetch(context, selectEvidence) {
  context.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/videos')) {
      return Response.json({ items: [{
        id: url.searchParams.get('id'),
        snippet: {
          title: '연애 고민의 방향',
          channelTitle: '테스트 채널',
          publishedAt: '2026-11-30T09:00:00Z',
          description: `연애에서 ${firstAnchor}이 왜 중요한지 알아봅니다.`,
        },
      }] });
    }
    if (url.pathname.endsWith('/commentThreads')) return Response.json({ items: [] });
    assert.ok(url.pathname.endsWith(':generateContent'));
    const request = JSON.parse(options.body);
    const { sources } = JSON.parse(request.contents[0].parts[0].text);
    const { source, anchor } = selectEvidence(sources);
    const answer = { dilemma: '연애에서 대화는 왜 어려울까?', sourceId: source.id, quote: source.text, anchor, draft: textFor(anchor) };
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] });
  });
}

test('같은 영상의 여러 초안은 각자의 근거 검증 정보를 유지한다', async (context) => {
  analysisFetch(context, ([source]) => ({ source, anchor: source.text.includes(firstAnchor) ? firstAnchor : secondAnchor }));
  const first = await readAnalysis(video, `00:02:14 연애에서 ${firstAnchor}이 중요한 이유입니다.`);
  const second = await readAnalysis(video, `00:04:12 연애에서 ${secondAnchor}가 중요한 이유입니다.`);

  assert.notEqual(first.analysisId, second.analysisId);
  assert.equal(first.manualAllowed, true);
  assert.doesNotThrow(() => validateAnchor(video, first.draft, first.analysisId));
  assert.doesNotThrow(() => validateAnchor(video, second.draft, second.analysisId));
  assert.throws(() => validateAnchor(video, first.draft, second.analysisId), /근거 구절/);
  assert.throws(() => validateAnchor(otherVideo, first.draft, first.analysisId), /이 영상/);
  assert.throws(() => validateAnchor(video, first.draft), /없거나 만료/);
});

test('급상승 후보는 승인 영상이어도 게시에 사용할 수 없고 만료된 초안은 거부된다', async (context) => {
  let now = Date.now();
  context.mock.method(Date, 'now', () => now);
  analysisFetch(context, sources => ({ source: sources.find(item => item.id === 'description'), anchor: firstAnchor }));
  const draftOnly = await readAnalysis(video, '', { draftOnly: true });
  const normal = await readAnalysis(video, '');

  assert.equal(draftOnly.manualAllowed, false);
  assert.throws(() => validateAnchor(video, draftOnly.draft, draftOnly.analysisId), /초안 작성까지만/);
  assert.doesNotThrow(() => validateAnchor(video, normal.draft, normal.analysisId));

  now += 61 * 60_000;
  assert.throws(() => validateAnchor(video, normal.draft, normal.analysisId), /만료/);

  const demo = await readAnalysis('sample-a');
  assert.equal(demo.sample, true);
  assert.ok(!('analysisId' in demo));
});

test('SRT와 VTT 큐 둘째 줄에도 해당 큐의 시작 시간을 유지한다', async (context) => {
  analysisFetch(context, (sources) => {
    assert.equal(sources[0].time, '00:02:14');
    assert.equal(sources[1].time, '00:02:14');
    assert.equal(sources[2].time, '00:04:12');
    return { source: sources[1], anchor: firstAnchor };
  });
  const captions = (separator) => [
    `00:02:14${separator}500 --> 00:02:17${separator}000`,
    '이것은 첫 번째 줄입니다.',
    `연애에서는 ${firstAnchor}이 중요합니다.`,
    '',
    `00:04:12${separator}000 --> 00:04:17${separator}000`,
    '다음 큐입니다.',
  ];
  for (const transcript of [['1', ...captions(',')], ['WEBVTT', '', ...captions('.')]]) {
    const analysis = await readAnalysis(video, transcript.join('\n'));
    assert.equal(analysis.evidence.time, '00:02:14');
  }
});

test('댓글 확인은 기존 댓글과 누락된 게시 시간을 거부하고 예약과 같은 초는 허용한다', async (context) => {
  const draft = textFor(firstAnchor);
  const reserved = '2026-11-30T09:00:00.937+09:00';
  const commentId = 'comment-id_123';
  let publishedAt = '2026-11-29T23:59:59.900Z';
  context.mock.method(globalThis, 'fetch', async () => Response.json({ items: [{
    snippet: { videoId: video, authorChannelId: { value: channel }, textOriginal: draft, publishedAt },
  }] }));

  await assert.rejects(confirmComment(commentId, video, '유튜브1', draft, reserved), /게시 시간/);
  publishedAt = undefined;
  await assert.rejects(confirmComment(commentId, video, '유튜브1', draft, reserved), /게시 시간/);
  publishedAt = '2026-11-30T00:00:00Z';
  await assert.rejects(confirmComment(commentId, video, '유튜브1', draft, 'invalid'), /예약 시간/);
  assert.equal(await confirmComment(commentId, video, '유튜브1', draft, reserved), `https://www.youtube.com/watch?v=${video}&lc=${commentId}`);
});
