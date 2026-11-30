import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { UserError, validDraft, VIDEO_ID } from './platform.mjs';

const scope = 'https://www.googleapis.com/auth/youtube.force-ssl';
const authorizationEndpoint = 'https://accounts.google.com/o/oauth2/v2/auth';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const youtubeEndpoint = 'https://www.googleapis.com/youtube/v3/';
const pendingLifetimeMs = 5 * 60_000;
const maximumSessionMs = 25 * 60_000;
const requestTimeoutMs = 15_000;
const commentIdPattern = /^[\w.-]{8,150}$/;

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanHandle(value) {
  const handle = clean(value).normalize('NFC');
  return /^@[\p{L}\p{M}\p{N}_.\-\u00B7]{1,60}$/u.test(handle) ? handle : null;
}

function loopbackOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('YouTube OAuth에는 로컬 루프백 주소가 필요합니다.'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new TypeError('YouTube OAuth에는 로컬 루프백 주소가 필요합니다.');
  }
  // Google documents the root URI without a path for Desktop app clients.
  return url.origin;
}

function stateMatches(actual, expected) {
  const received = Buffer.from(actual);
  const generated = Buffer.from(expected);
  return received.length === generated.length && timingSafeEqual(received, generated);
}

function postError(message, status, details) {
  return Object.assign(new UserError(message, status), details);
}

function uncertainPost(receipt) {
  return postError('유튜브의 게시 결과를 확정할 수 없습니다. 다시 게시하기 전에 댓글을 직접 확인하세요.', 502, {
    postUncertain: true,
    ...(receipt && { receipt }),
  });
}

function rejectedPost(status, result) {
  const reason = result?.error?.errors?.[0]?.reason;
  const errorStatus = result?.error?.status;
  const messages = {
    channelOrVideoIdMissing: '유튜브가 대상 영상 또는 채널 정보를 거절했습니다.',
    commentTextRequired: '유튜브가 댓글 내용을 확인하지 못했습니다.',
    commentTextTooLong: '유튜브에서 허용하는 댓글 길이를 초과했습니다.',
    invalidCommentThreadMetadata: '유튜브가 댓글 요청 형식을 거절했습니다.',
    commentsDisabled: '대상 영상에서 댓글이 비활성화되어 있습니다.',
    forbidden: '현재 유튜브 채널에 댓글을 게시할 권한이 없습니다.',
    insufficientPermissions: '현재 유튜브 권한으로는 댓글을 게시할 수 없습니다.',
    ineligibleAccount: '현재 유튜브 계정은 댓글을 게시할 수 없습니다.',
    channelNotFound: '게시 대상 채널을 찾을 수 없습니다.',
    videoNotFound: '게시 대상 영상을 찾을 수 없습니다.',
    authError: '유튜브 인증이 만료됐습니다. 다시 연결하세요.',
    quotaExceeded: 'YouTube API 사용 한도에 도달했습니다.',
    dailyLimitExceeded: 'YouTube API 사용 한도에 도달했습니다.',
    rateLimitExceeded: 'YouTube API 사용 한도에 도달했습니다.',
    userRateLimitExceeded: 'YouTube API 사용 한도에 도달했습니다.',
  };
  if (status < 400 || status >= 500) return null;
  const message = Object.hasOwn(messages, reason) ? messages[reason]
    : status === 401 && errorStatus === 'UNAUTHENTICATED' ? messages.authError
    : status === 403 && errorStatus === 'PERMISSION_DENIED' ? messages.forbidden
    : status === 429 && errorStatus === 'RESOURCE_EXHAUSTED' ? messages.quotaExceeded
    : null;
  return message ? postError(message, status, { postRejected: true }) : null;
}

export function createYouTubeOAuth({
  origin,
  clientId,
  clientSecret,
  expectedChannelId,
  expectedHandle,
  allowedVideoId,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  const redirectUri = loopbackOrigin(origin);
  const client = clean(clientId);
  const secret = clean(clientSecret);
  const channelId = clean(expectedChannelId);
  const handle = cleanHandle(expectedHandle);
  const video = clean(allowedVideoId);
  const configured = /^[\w-]+\.apps\.googleusercontent\.com$/.test(client) &&
    /^UC[\w-]{2,126}$/.test(channelId) && VIDEO_ID.test(video) &&
    (!clean(expectedHandle) || Boolean(handle));
  let pending;
  let session;
  let revision = 0;
  let publishing = false;

  function requireConfiguration() {
    if (!configured) throw new UserError('유튜브 테스트 영상과 OAuth 앱, 작성 채널을 설정하세요.', 503);
  }

  function currentSession() {
    if (session && session.expiresAt <= now()) session = undefined;
    return session;
  }

  function status() {
    const active = currentSession();
    return {
      configured,
      connected: Boolean(active),
      handle: active?.handle ?? null,
      channelId: active?.channelId ?? null,
      expiresAt: active ? new Date(active.expiresAt).toISOString() : null,
    };
  }

  function begin() {
    requireConfiguration();
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    pending = { state, verifier, expiresAt: now() + pendingLifetimeMs, revision: ++revision };
    const url = new URL(authorizationEndpoint);
    url.search = new URLSearchParams({
      client_id: client, redirect_uri: redirectUri, response_type: 'code',
      scope, state, code_challenge: challenge, code_challenge_method: 'S256',
      access_type: 'online', prompt: 'select_account',
    });
    return url.href;
  }

  async function verifyChannel(token) {
    const url = new URL('channels', youtubeEndpoint);
    url.search = new URLSearchParams({ mine: 'true', part: 'id,snippet' });
    let response;
    let result;
    try {
      response = await fetchImpl(url, {
        headers: { Authorization: 'Bearer ' + token }, redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      result = await response.json();
    } catch {
      throw new UserError('유튜브 작성 채널을 확인하지 못했습니다. 잠시 뒤 다시 확인하세요.', 502);
    }
    if (!response.ok) {
      const expired = response.status === 401;
      throw new UserError(expired ? '유튜브 인증이 만료됐습니다. 다시 연결하세요.' : '유튜브 작성 채널을 확인하지 못했습니다.', expired ? 401 : 502);
    }
    const channels = result?.items;
    const found = Array.isArray(channels) && channels.length === 1 && !result.nextPageToken ? channels[0] : null;
    const actualHandle = cleanHandle(found?.snippet?.customUrl);
    if (found?.id !== channelId || (handle && actualHandle && handle.toLowerCase() !== actualHandle.toLowerCase())) {
      throw new UserError('승인한 테스트 작성 채널과 현재 로그인한 채널이 다릅니다.', 403);
    }
    return { channelId, handle: actualHandle ?? handle };
  }

  async function complete(searchParams) {
    requireConfiguration();
    const { state, expiresAt } = pending || {};
    if (!pending || expiresAt <= now()) {
      pending = undefined;
      throw new UserError('유튜브 연결 요청이 없거나 만료됐습니다. 다시 연결하세요.');
    }
    const returnedStates = searchParams instanceof URLSearchParams ? searchParams.getAll('state') : [];
    if (returnedStates.length !== 1 || !stateMatches(returnedStates[0], state)) {
      throw new UserError('유튜브 연결 요청을 확인하지 못했습니다.');
    }
    const attempt = pending;
    // Consume a valid callback before making any network request.
    pending = undefined;
    if (searchParams.has('error')) throw new UserError('유튜브 연결이 취소됐거나 Google에서 승인하지 않았습니다.');
    const codes = searchParams.getAll('code');
    if (codes.length !== 1 || !codes[0] || codes[0].length > 4096) {
      throw new UserError('유튜브 연결용 승인 코드가 누락됐습니다. 다시 연결하세요.');
    }
    const body = new URLSearchParams({
      client_id: client, code: codes[0], code_verifier: attempt.verifier,
      grant_type: 'authorization_code', redirect_uri: redirectUri,
      ...(secret && { client_secret: secret }),
    });
    let response;
    let token;
    try {
      response = await fetchImpl(tokenEndpoint, {
        method: 'POST', body, redirect: 'error',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
      token = await response.json();
    } catch {
      throw new UserError('Google 인증 응답을 받지 못했습니다. 다시 연결하세요.', 502);
    }
    if (!response.ok) throw new UserError('Google이 연결 요청을 거절했습니다. OAuth 앱 설정을 확인하세요.', 401);
    const durationSeconds = Number(token?.expires_in);
    if (typeof token?.access_token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(token.access_token) ||
        clean(token.token_type).toLowerCase() !== 'bearer' || clean(token.scope) !== scope ||
        !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      throw new UserError('필요한 유튜브 권한 또는 토큰 정보를 확인하지 못했습니다. 다시 연결하세요.', 403);
    }
    const activeExpiresAt = now() + Math.min(durationSeconds * 1000, maximumSessionMs);
    if (attempt.revision !== revision) {
      throw new UserError('유튜브 연결이 변경됐습니다. 다시 확인하세요.', 409);
    }
    const verified = await verifyChannel(token.access_token);
    if (attempt.revision !== revision || activeExpiresAt <= now()) {
      throw new UserError('유튜브 연결이 변경됐거나 만료됐습니다. 다시 확인하세요.', 409);
    }
    session = { ...verified, accessToken: token.access_token, expiresAt: activeExpiresAt };
    return status();
  }

  function disconnect() {
    revision += 1;
    pending = undefined;
    session = undefined;
    return status();
  }

  async function publish({ videoId, draft, onPublishAttempt } = {}) {
    requireConfiguration();
    if (videoId !== video) throw new UserError('승인한 유튜브 테스트 영상에만 자동 게시할 수 있습니다.', 403);
    const text = validDraft(draft);
    if (typeof onPublishAttempt !== 'function') throw new UserError('게시 작업 기록을 확인할 수 없습니다.', 500);
    const active = currentSession();
    if (!active) throw new UserError('승인한 유튜브 작성 채널을 먼저 연결하세요.', 401);
    if (publishing) throw new UserError('다른 게시 작업이 진행 중입니다.', 409);
    publishing = true;
    try {
      try {
        await verifyChannel(active.accessToken);
      } catch (error) {
        if (session === active && (error.status === 401 || error.status === 403)) session = undefined;
        throw error;
      }
      if (currentSession() !== active) throw new UserError('유튜브 연결이 변경됐거나 만료됐습니다.', 409);
      const url = new URL('commentThreads?part=snippet', youtubeEndpoint);
      const body = JSON.stringify({
        snippet: {
          channelId, videoId, topLevelComment: { snippet: { textOriginal: text } },
        },
      });
      onPublishAttempt();
      let response;
      let result;
      try {
        response = await fetchImpl(url, {
          method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs),
          headers: { Authorization: 'Bearer ' + active.accessToken, 'Content-Type': 'application/json' },
        });
        result = await response.json();
      } catch {
        throw uncertainPost();
      }
      if (!response.ok) {
        if (response.status === 401 && session === active) session = undefined;
        throw rejectedPost(response.status, result) || uncertainPost();
      }
      const thread = result?.snippet;
      const comment = thread?.topLevelComment;
      const id = comment?.id;
      if (thread?.videoId !== videoId || typeof id !== 'string' || !commentIdPattern.test(id)) throw uncertainPost();
      const receipt = { id, link: 'https://www.youtube.com/watch?v=' + videoId + '&lc=' + encodeURIComponent(id) };
      if (thread.channelId !== channelId || comment.snippet?.authorChannelId?.value !== channelId) throw uncertainPost(receipt);
      return receipt;
    } finally {
      publishing = false;
    }
  }

  return { redirectUri, status, begin, complete, disconnect, publish };
}
