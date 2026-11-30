import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { youtubeBrowser } from '../src/youtube-browser.mjs';

const videoId = 'abcdefghijk';
const watch = 'https://www.youtube.com/watch?v=' + videoId;
const commentId = 'UgxTest-comment';
const published = watch + '&lc=' + commentId;
const directory = '/tmp/approved-profile';
const expectedHandle = '@sample-channel';
const draft = '가👩‍💻나';

function fakeChrome({ handle = expectedHandle, replacementHandle, redirect = false, proofVisible = true, loseFocus = false } = {}) {
  const events = [];
  let location = { href: 'about:blank' };
  let accountOpen = false;
  let accountChecks = 0;
  let opened = false;
  let didPost = false;
  let proof = false;
  let activeElement = null;
  const clip = { left: 40, top: 200, right: 800, bottom: 900 };

  function domElement({ textContent = '', isVisible = () => true, href = '', scrollIntoView = () => {} } = {}) {
    return {
      textContent,
      href,
      scrollIntoView,
      disabled: false,
      getAttribute: () => null,
      getClientRects: () => isVisible() ? [{}] : [],
      contains: () => false,
      getBoundingClientRect: () => clip,
    };
  }

  const editor = domElement({ isVisible: () => opened && !proof });
  const avatar = domElement();
  const menu = domElement({ isVisible: () => accountOpen });
  const label = domElement({ isVisible: () => accountOpen });
  const placeholder = domElement({ isVisible: () => !opened && !proof });
  const section = domElement();
  const button = domElement({ isVisible: () => opened && !proof });
  const author = domElement({ href: 'https://www.youtube.com/' + expectedHandle });
  const time = domElement({ href: published });
  const content = domElement({ textContent: draft });
  const comment = {
    querySelector(selector) {
      return selector === '#content-text' ? content : selector === 'a#author-text' ? author : time;
    },
    scrollIntoView() { events.push('rendered'); },
  };
  const document = {
    get activeElement() { return activeElement; },
    querySelector(selector) {
      if (selector.endsWith('#avatar-btn')) return avatar;
      if (selector.endsWith('#channel-handle')) {
        label.textContent = accountChecks > 1 && replacementHandle ? replacementHandle : handle;
        return label;
      }
      if (selector.startsWith('ytd-multi-page-menu-renderer')) return menu;
      if (selector === 'ytd-comments#comments') return section;
      if (selector.endsWith('#simplebox-placeholder')) return placeholder;
      if (selector.includes('#contenteditable-root')) return editor;
      if (selector.endsWith('#submit-button button')) return button;
      return null;
    },
    querySelectorAll: () => proof && proofVisible ? [{ querySelector: () => comment }] : [],
  };
  const page = {
    async navigate(url) {
      events.push(['navigate', url]);
      location = { href: redirect ? 'https://accounts.google.com/signin' : url };
      proof = url === published && didPost;
    },
    async activate() { events.push('activate'); },
    async evaluate(expression) {
      return runInNewContext(expression, {
        location, URL, document, innerWidth: 1024, innerHeight: 768, scrollX: 0, scrollY: 520,
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
      });
    },
    async waitFor(expression) {
      if (!await page.evaluate(expression)) throw new Error('fixture condition did not match');
    },
    async click(selector, { guard }) {
      assert.ok(await page.evaluate(guard), 'clicked only after an in-page guard');
      if (selector.endsWith('#avatar-btn')) { accountOpen = true; accountChecks++; events.push('account-open'); }
      else if (selector.endsWith('#simplebox-placeholder')) { opened = true; events.push('open-composer'); }
      else if (selector.includes('#contenteditable-root')) { activeElement = editor; events.push('focus-editor'); }
      else if (selector.endsWith('#submit-button button')) { didPost = true; events.push('post'); }
      else assert.fail('unexpected click ' + selector);
    },
    async escape() { events.push('account-closed'); accountOpen = false; },
    async insert(grapheme) {
      events.push(['insert', grapheme]);
      editor.textContent += grapheme;
      if (loseFocus) activeElement = null;
    },
    async shot({ clip: bounds }) { events.push(['clip', bounds]); return Buffer.from('fixture capture'); },
  };
  const instance = {
    finished: false,
    async tab() { return page; },
    async close() { events.push('close'); instance.finished = true; },
  };
  const adapter = youtubeBrowser({
    async launch(options) { events.push(['launch', options]); return instance; },
    async wait() {},
  });
  const args = {
    directory, videoId, expectedHandle, draft,
    async onTyping() { events.push('typing'); },
    async onPublishAttempt() { events.push('attempt'); },
    async findPublished() { events.push('proof-api'); return published; },
  };
  return { adapter, events, args };
}

test('지정한 크롬 프로필을 재사용하고 한 글자씩 입력 후 한 번만 게시하고 댓글을 확인', async () => {
  const { adapter, events, args } = fakeChrome();
  try {
    await adapter.openProfile({ directory, videoId });
    assert.ok(!events.includes('post'));
    assert.deepEqual(await adapter.run(args), { link: published });
    assert.equal(events.filter(event => event[0] === 'launch').length, 1);
    assert.deepEqual(events.filter(event => event[0] === 'insert'), [
      ['insert', '가'], ['insert', '👩‍💻'], ['insert', '나'],
    ]);
    assert.deepEqual(events.filter(event => ['typing', 'attempt', 'post', 'proof-api', 'rendered'].includes(event)), [
      'typing', 'attempt', 'post', 'proof-api', 'rendered',
    ]);
  } finally { await adapter.close(); }
});

test('승인되지 않은 채널 또는 로그인 페이지에는 입력과 실패 캡처를 하지 않음', async () => {
  for (const settings of [{ handle: '@other-channel' }, { redirect: true }]) {
    const { adapter, events, args } = fakeChrome(settings);
    try {
      await assert.rejects(adapter.run(args), error => {
        assert.match(error.message, /승인된 채널과 다릅니다|로그인된 크롬 프로필을 확인할 수 없습니다/);
        return !error.capture;
      });
      assert.ok(!events.includes('typing'));
      assert.ok(!events.includes('attempt'));
      assert.ok(!events.includes('post'));
    } finally { await adapter.close(); }
  }
});

test('입력 중 계정이 바뀌거나 포커스를 잃으면 게시하지 않음', async () => {
  for (const settings of [{ replacementHandle: '@other-channel' }, { loseFocus: true }]) {
    const { adapter, events, args } = fakeChrome(settings);
    try {
      await assert.rejects(adapter.run(args), /승인된 채널과 다릅니다|포커스가 이동했습니다/);
      assert.ok(events.includes('typing'));
      assert.ok(!events.includes('attempt'));
      assert.ok(!events.includes('post'));
    } finally { await adapter.close(); }
  }
});

test('게시 후 API 링크 또는 브라우저 확인 실패 시 재게시 없이 댓글 영역만 캡처', async () => {
  for (const useWrongLink of [true, false]) {
    const { adapter, events, args } = fakeChrome({ proofVisible: useWrongLink });
    try {
      if (useWrongLink) args.findPublished = async () => 'https://example.com/?lc=' + commentId;
      await assert.rejects(adapter.run(args), error => {
        assert.match(error.message, /대상 영상과 일치하지 않습니다|크롬 화면에 아직 보이지 않습니다/);
        return error.capture?.toString() === 'fixture capture';
      });
      assert.equal(events.filter(event => event === 'post').length, 1);
      assert.ok(!events.some(event => event[0] === 'navigate' && event[1].includes('example.com')));
      const [, clip] = events.find(event => event[0] === 'clip');
      assert.ok(clip.height <= 480);
      assert.ok(clip.y >= 520);
    } finally { await adapter.close(); }
  }
});
