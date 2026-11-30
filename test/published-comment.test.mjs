import assert from 'node:assert/strict';
import { test } from 'node:test';

const video = 'abcdefghijk';
const otherVideo = 'zyxwvutsrqp';
const channel = 'UC_fixture';
const profile = '유튜브1';
const draft = '영상의 대화 장면이 기억에 남네요. 운명원 연애 사주도 궁금해요.';
const reserved = '2026-11-30T09:00:00.937+09:00';
const posted = '2026-11-30T00:00:00Z';

Object.assign(process.env, {
  YOUTUBE_API_KEY: 'fixture-key',
  YOUTUBE_AUTHOR_CHANNEL_1: channel,
  YOUTUBE_AUTHOR_CHANNEL_2: '',
});
const { confirmComment, findPublishedComment } = await import('../src/platform.mjs');

function thread(id, { threadVideo = video, isPublic = true, snippet = {} } = {}) {
  return { snippet: {
    videoId: threadVideo,
    isPublic,
    topLevelComment: { id, snippet: {
      authorChannelId: { value: channel },
      textDisplay: draft,
      publishedAt: posted,
      ...snippet,
    } },
  } };
}

function mockPages(context, pages) {
  const requestedTokens = [];
  context.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(url.pathname, '/youtube/v3/commentThreads');
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(url.searchParams.get('part'), 'snippet');
    assert.equal(url.searchParams.get('videoId'), video);
    assert.equal(url.searchParams.get('order'), 'time');
    assert.equal(url.searchParams.get('textFormat'), 'plainText');
    const token = url.searchParams.get('pageToken');
    requestedTokens.push(token);
    assert.ok(pages.has(token));
    return Response.json(pages.get(token));
  });
  return requestedTokens;
}

test('공개 영상의 최상위 댓글 중 작성자, 원문과 예약 시각이 같은 한 건을 반환한다', async (context) => {
  const match = thread('comment-match_01', { snippet: { textDisplay: ` ${draft.normalize('NFD')} ` } });
  const tokens = mockPages(context, new Map([
    [null, { items: [
      thread('comment-old_01', { snippet: { publishedAt: '2026-11-29T23:59:59.900Z' } }),
      thread('comment-time_01', { snippet: { publishedAt: null } }),
      thread('comment-author_01', { snippet: { authorChannelId: { value: 'UC_other' } } }),
      thread('comment-body_01', { snippet: { textOriginal: '다른 댓글' } }),
      thread('comment-video_01', { threadVideo: otherVideo }),
      thread('comment-video_02', { snippet: { videoId: otherVideo } }),
      thread('comment-private_01', { isPublic: false }),
      thread('comment-reply_01', { snippet: { parentId: 'reply-parent' } }),
      match,
    ], nextPageToken: 'older-page' }],
    ['older-page', { items: [match] }],
  ]));
  const link = await findPublishedComment(video, profile, draft, reserved);
  assert.equal(link, `https://www.youtube.com/watch?v=${video}&lc=comment-match_01`);
  assert.deepEqual(tokens, [null, 'older-page']);
});

test('댓글이 없으면 null을 반환하고 입력이 틀리면 조회하기 전에 거부한다', async (context) => {
  const tokens = mockPages(context, new Map([[null, { items: [] }]]));
  await assert.rejects(findPublishedComment('bad-id', profile, draft, reserved), /영상 ID/);
  await assert.rejects(findPublishedComment(video, '유튜브2', draft, reserved), /작성자 채널 ID/);
  await assert.rejects(findPublishedComment(video, profile, draft, 'invalid'), /예약 시간/);
  assert.deepEqual(tokens, []);
  assert.equal(await findPublishedComment(video, profile, draft, reserved), null);
});

test('다른 페이지에서 동일한 작성 결과가 발견되면 댓글을 임의로 선택하지 않는다', async (context) => {
  mockPages(context, new Map([
    [null, { items: [thread('comment-first_01')], nextPageToken: 'another-page' }],
    ['another-page', { items: [thread('comment-second_01')] }],
  ]));
  await assert.rejects(findPublishedComment(video, profile, draft, reserved), {
    status: 409,
    message: /여러 개/,
  });
});

test('조회 한도 뒤에 페이지가 더 있으면 현재 일치 항목만으로 게시를 확정하지 않는다', async (context) => {
  const tokens = mockPages(context, new Map([
    [null, { items: [thread('comment-first_01')], nextPageToken: 'second-page' }],
    ['second-page', { items: [], nextPageToken: 'third-page' }],
    ['third-page', { items: [], nextPageToken: 'fourth-page' }],
  ]));
  await assert.rejects(findPublishedComment(video, profile, draft, reserved), {
    status: 409,
    message: /확정할 수 없습니다/,
  });
  assert.deepEqual(tokens, [null, 'second-page', 'third-page']);
});

test('댓글 응답에 영상 ID가 없으면 영상 목록에서 영수증의 정확한 댓글을 확인한다', async (context) => {
  const id = 'comment-receipt_01';
  const calls = [];
  let standalone = thread(id).snippet.topLevelComment;
  context.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(options.method ?? 'GET', 'GET');
    calls.push(url.pathname);
    if (url.pathname === '/youtube/v3/comments') {
      assert.equal(url.searchParams.get('id'), id);
      return standalone ? Response.json({ items: [standalone] }) : Response.json({}, { status: 404 });
    }
    assert.equal(url.pathname, '/youtube/v3/commentThreads');
    assert.equal(url.searchParams.get('videoId'), video);
    return Response.json({ items: [
      thread('comment-copy_01'),
      thread(id, { snippet: { textDisplay: draft.normalize('NFD') } }),
    ] });
  });

  const link = `https://www.youtube.com/watch?v=${video}&lc=${id}`;
  assert.equal(await confirmComment(id, video, profile, draft, reserved), link);
  standalone.snippet.videoId = video;
  standalone.snippet.textDisplay = '다른 표시 형식';
  assert.equal(await confirmComment(id, video, profile, draft, reserved), link);
  standalone = null;
  assert.equal(await confirmComment(id, video, profile, draft, reserved), link);
  assert.deepEqual(calls, Array.from({ length: 3 }).flatMap(() => [
    '/youtube/v3/comments', '/youtube/v3/commentThreads',
  ]));
});

test('영상 스레드 확인에서 다른 ID, 작성자 또는 게시 시각은 영수증으로 채택하지 않는다', async (context) => {
  const id = 'comment-receipt_01';
  context.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname === '/youtube/v3/comments') return Response.json({ items: [] });
    return Response.json({ items: [
      thread('comment-copy_01'),
      thread(id, { snippet: { authorChannelId: { value: 'UC_other' } } }),
      thread(id, { snippet: { publishedAt: '2026-11-29T23:59:59Z' } }),
      thread(id, { threadVideo: otherVideo }),
      thread(id, { isPublic: false }),
    ] });
  });
  await assert.rejects(confirmComment(id, video, profile, draft, reserved), {
    status: 422,
    message: /기록과 일치하지 않습니다/,
  });
});
