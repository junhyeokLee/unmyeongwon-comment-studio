import { setTimeout as delay } from 'node:timers/promises';
import { launchChrome } from './chrome.mjs';

const origin = 'https://www.youtube.com';
const videoPattern = /^[A-Za-z0-9_-]{11}$/;
const commentPattern = /^[\w.-]{8,150}$/;
const handlePattern = /^@[\p{L}\p{M}\p{N}_.·-]{3,30}$/u;
const accountButton = 'ytd-masthead #avatar-btn';
const accountMenu = 'ytd-multi-page-menu-renderer[menu-style="multi-page-menu-style-type-account"]';
const handleLabel = 'ytd-active-account-header-renderer #channel-handle';
const commentSection = 'ytd-comments#comments';
const composer = commentSection + ' ytd-comments-header-renderer ytd-comment-simplebox-renderer';
const placeholder = composer + ' #simplebox-placeholder';
const editor = composer + ' #contenteditable-root[contenteditable="true"]';
const submit = composer + ' #submit-button button';
const characters = new Intl.Segmenter('ko', { granularity: 'grapheme' });

function watchUrl(videoId) {
  if (typeof videoId !== 'string' || !videoPattern.test(videoId)) throw new Error('시연 영상 ID를 확인하세요.');
  return origin + '/watch?v=' + videoId;
}

function proofLink(link, videoId) {
  const url = new URL(link);
  const id = url.searchParams.get('lc');
  if (url.origin !== origin || url.username || url.password || url.pathname !== '/watch' ||
      url.searchParams.get('v') !== videoId || !id || !commentPattern.test(id)) {
    throw new Error('확인된 댓글 링크가 대상 영상과 일치하지 않습니다.');
  }
  return { id, href: watchUrl(videoId) + '&lc=' + encodeURIComponent(id) };
}

// All page operations guard the intended watch page before they inspect or touch a control.
function view(videoId, operation, ...args) {
  return `(() => {
    const url = new URL(location.href);
    if (url.origin !== ${JSON.stringify(origin)} || url.pathname !== '/watch' ||
        url.searchParams.get('v') !== ${JSON.stringify(videoId)}) return null;
    const visible = element => !!element?.getClientRects().length &&
      getComputedStyle(element).visibility === 'visible' && getComputedStyle(element).display !== 'none';
    return (${operation.toString()})(visible, ...${JSON.stringify(args)});
  })()`;
}

async function requireView(page, viewExpression, errorMessage, timeout) {
  try { await page.waitFor(viewExpression, timeout); }
  catch (error) { throw new Error(errorMessage, { cause: error }); }
}

async function confirmAccount(page, videoId, expectedHandle) {
  const hasAvatar = view(videoId, (visible, selector) => visible(document.querySelector(selector)), accountButton);
  await requireView(page, hasAvatar, '시연 영상에서 로그인된 크롬 프로필을 확인할 수 없습니다.');
  await page.click(accountButton, { guard: hasAvatar });
  const hasAccount = view(videoId, (visible, selector) => visible(document.querySelector(selector)), handleLabel);
  try {
    await requireView(page, hasAccount, '유튜브 계정 메뉴에 채널 핸들이 보이지 않습니다.');
    const handle = await page.evaluate(view(videoId, (visible, selector) => {
      const label = document.querySelector(selector);
      return visible(label) ? label.textContent.trim().normalize('NFC').toLowerCase() : null;
    }, handleLabel));
    if (handle !== expectedHandle) throw new Error('현재 유튜브 계정이 이 시연에 승인된 채널과 다릅니다.');
  } finally {
    await page.escape().catch(() => {});
  }
  await requireView(page, view(videoId, (visible, selector, menu) =>
    !visible(document.querySelector(selector)) && !visible(document.querySelector(menu)),
  handleLabel, accountMenu), '채널 계정 메뉴가 아직 열려 있습니다.', 3000);
}

async function captureCommentArea(page, videoId) {
  // Clip the visible comment area. Exclude account menus, the page header and sign-in screens.
  const clip = await page.evaluate(view(videoId, (visible, avatar, account, menu, section) => {
    if (!visible(document.querySelector(avatar)) || visible(document.querySelector(account)) ||
        visible(document.querySelector(menu)) || document.querySelector('dialog[open]')) return null;
    const comments = document.querySelector(section);
    if (!visible(comments)) return null;
    const bounds = comments.getBoundingClientRect();
    const left = Math.max(0, bounds.left);
    const top = Math.max(64, bounds.top);
    const right = Math.min(innerWidth, bounds.right);
    const bottom = Math.min(innerHeight, bounds.bottom, top + 480);
    if (right <= left || bottom <= top) return null;
    return { x: left + scrollX, y: top + scrollY, width: right - left, height: bottom - top, scale: 1 };
  }, accountButton, handleLabel, accountMenu, commentSection));
  return clip ? page.shot({ clip }) : null;
}

export function youtubeBrowser({ launch = launchChrome, wait = delay } = {}) {
  const profiles = new Map();
  const active = new Set();

  async function withProfile(directory, operation) {
    if (typeof directory !== 'string' || !directory) throw new Error('전용 크롬 프로필 위치를 확인하세요.');
    if (active.has(directory)) throw new Error('같은 크롬 프로필에서 시연 작업이 진행 중입니다.');
    active.add(directory);
    try {
      let ready = profiles.get(directory);
      if (ready && (await ready).finished) ready = null;
      if (!ready) {
        ready = launch({ directory, headless: false });
        profiles.set(directory, ready);
      }
      let browser;
      try { browser = await ready; } catch (error) { profiles.delete(directory); throw error; }
      return await operation(await browser.tab());
    } finally {
      active.delete(directory);
    }
  }

  return {
    async openProfile({ directory, videoId }) {
      const url = watchUrl(videoId);
      await withProfile(directory, async page => {
        await page.navigate(url);
        await page.activate();
      });
    },

    async run({ directory, videoId, expectedHandle, expectedChannelId, draft, onTyping, onPublishAttempt, findPublished }) {
      const url = watchUrl(videoId);
      const handle = typeof expectedHandle === 'string' ? expectedHandle.normalize('NFC').toLowerCase() : '';
      if (!handlePattern.test(handle)) throw new Error('승인된 유튜브 채널 핸들을 확인하세요.');
      if (typeof draft !== 'string' || !draft.trim() || /[\r\n]/.test(draft)) {
        throw new Error('유튜브에서 게시할 한 줄 댓글 초안을 확인하세요.');
      }
      return withProfile(directory, async page => {
        let accountConfirmed = false;
        try {
          await page.navigate(url);
          await page.activate();
          await confirmAccount(page, videoId, handle);
          accountConfirmed = true;

          const hasComments = view(videoId, (_visible, selector) => !!document.querySelector(selector), commentSection);
          const scrollComments = view(videoId, (_visible, selector) => {
            document.querySelector(selector)?.scrollIntoView({ block: 'start' });
            return true;
          }, commentSection);
          await requireView(page, hasComments, '대상 영상에서 댓글 영역을 찾을 수 없습니다.');
          await page.evaluate(scrollComments);

          const canOpen = view(videoId, (visible, selector) => visible(document.querySelector(selector)), placeholder);
          const emptyEditor = view(videoId, (visible, selector) => {
            const target = document.querySelector(selector);
            return visible(target) && !target.textContent.trim();
          }, editor);
          await requireView(page, `${canOpen} || ${emptyEditor}`, '대상 영상에서 새 댓글 입력칸을 찾을 수 없습니다.');
          if (await page.evaluate(canOpen)) await page.click(placeholder, { guard: canOpen });
          await requireView(page, emptyEditor, '댓글 입력칸이 없거나 다른 초안이 이미 입력되어 있습니다.');
          await onTyping();
          await page.click(editor, { guard: emptyEditor });

          const editorFocused = view(videoId, (visible, selector) => {
            const target = document.querySelector(selector);
            return visible(target) && (target === document.activeElement || target.contains(document.activeElement));
          }, editor);
          for (const { segment } of characters.segment(draft)) {
            if (!await page.evaluate(editorFocused)) throw new Error('유튜브 댓글 입력창에서 포커스가 이동했습니다.');
            await page.insert(segment);
            await wait(36);
          }

          const readyToPost = view(videoId, (visible, field, button, account, menu, text) => {
            const target = document.querySelector(field);
            const action = document.querySelector(button);
            const value = target?.textContent.replaceAll('\u00a0', ' ').normalize('NFC').trim();
            return visible(target) && value === text && visible(action) && !action.disabled &&
              action.getAttribute('aria-disabled') !== 'true' &&
              !visible(document.querySelector(account)) && !visible(document.querySelector(menu));
          }, editor, submit, handleLabel, accountMenu, draft.normalize('NFC').trim());

          // Re-check before the irreversible click in case the operator switched accounts while typing.
          accountConfirmed = false;
          await confirmAccount(page, videoId, handle);
          accountConfirmed = true;
          await requireView(page, readyToPost, '댓글 원문 또는 게시 버튼 상태가 달라 게시하지 않았습니다.');
          await onPublishAttempt();
          await page.click(submit, { guard: readyToPost });

          const proof = proofLink(await findPublished(), videoId);
          await page.navigate(proof.href);
          await requireView(page, hasComments, '게시 링크의 영상에서 댓글 영역을 찾을 수 없습니다.');
          await page.evaluate(scrollComments);
          const matchingComment = view(videoId, (visible, id, handle, channel, text) => {
            const threads = document.querySelectorAll('ytd-comments#comments ytd-comment-thread-renderer');
            const normalize = value => value.replaceAll('\u00a0', ' ').normalize('NFC').trim();
            for (const thread of threads) {
              const parent = thread.querySelector('ytd-comment-view-model, ytd-comment-renderer');
              const content = parent?.querySelector('#content-text');
              const author = parent?.querySelector('a#author-text');
              const time = parent?.querySelector('#published-time-text a, a#published-time-text');
              if (!visible(content) || !visible(author) || !time || normalize(content.textContent) !== text) continue;
              const authorPath = decodeURIComponent(new URL(author.href).pathname).replace(/\/$/, '');
              const commentId = new URL(time.href).searchParams.get('lc');
              if (commentId === id && (authorPath.toLowerCase() === '/' + handle ||
                  (channel && authorPath === '/channel/' + channel))) {
                parent.scrollIntoView({ block: 'center' });
                return true;
              }
            }
            return false;
          }, proof.id, handle, expectedChannelId ?? '', draft.normalize('NFC').trim());
          await requireView(page, matchingComment, 'API에서 확인된 게시 댓글이 크롬 화면에 아직 보이지 않습니다.', 15000);
          return { link: proof.href };
        } catch (failure) {
          const error = failure instanceof Error ? failure : new Error('크롬 시연 중 알 수 없는 오류가 발생했습니다.');
          if (accountConfirmed) {
            const capture = await captureCommentArea(page, videoId).catch(() => null);
            if (capture) error.capture = capture;
          }
          throw error;
        }
      });
    },

    async close() {
      await Promise.allSettled([...profiles.values()].map(async ready => (await ready).close()));
      profiles.clear();
    },
  };
}
