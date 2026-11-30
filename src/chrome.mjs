import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export function chromeExecutable() {
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  return process.env.CHROME_EXECUTABLE || (process.platform === 'darwin' ? macChrome : process.platform === 'win32' ? 'chrome.exe' : 'google-chrome');
}

// Chrome DevTools uses null-terminated JSON over two inherited pipes.
function pipeClient(child) {
  const input = child.stdio[3];
  const output = child.stdio[4];
  const closed = once(child, 'close').catch(() => {});
  const pending = new Map();
  let id = 0;
  let buffer = '';
  let finished = false;

  function finish(error) {
    finished = true;
    for (const request of pending.values()) request.reject(error);
  }
  child.on('error', finish);
  output.on('error', finish);
  input.on('error', finish);
  child.on('close', () => finish(new Error('크롬 프로필이 닫혔습니다.')));
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const message = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let response;
      try { response = JSON.parse(message); } catch { continue; }
      const request = pending.get(response.id);
      if (!request) continue;
      if (response.error) request.reject(new Error(response.error.message));
      else request.resolve(response.result);
    }
  });
  return {
    get finished() { return finished; },
    closed,
    send(method, params = {}, sessionId, timeout = 5000) {
      if (finished) return Promise.reject(new Error('크롬에 연결할 수 없습니다.'));
      const next = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(next);
          reject(new Error(`크롬 응답 시간 초과 (${method})`));
        }, timeout);
        pending.set(next, {
          resolve(value) { clearTimeout(timer); pending.delete(next); resolve(value); },
          reject(error) { clearTimeout(timer); pending.delete(next); reject(error); },
        });
        input.write(JSON.stringify({ id: next, method, params, sessionId }) + '\0', error => {
          if (error) pending.get(next)?.reject(error);
        });
      });
    },
  };
}

function pageFor(client, targetId, sessionId) {
  const send = (method, params) => client.send(method, params, sessionId);
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || '크롬 페이지를 읽을 수 없습니다.');
    return result.result.value;
  }
  async function click(selector, { guard } = {}) {
    const point = await evaluate(`(() => {
      if (${guard ? `!(${guard})` : 'false'}) return null;
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element || element.disabled || !element.getClientRects().length) return null;
      element.scrollIntoView({ block: 'nearest' });
      const { x, y, width, height } = element.getBoundingClientRect();
      const point = { x: x + width / 2, y: y + height / 2 };
      if (!${Boolean(guard)}) return point;
      const hit = document.elementFromPoint(point.x, point.y);
      return element.contains(hit) ? point : null;
    })()`);
    if (!point) throw new Error(`페이지 요소를 사용할 수 없습니다 (${selector}).`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
  }
  async function waitFor(expression, timeout = 10000) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      try {
        if (await evaluate(expression)) return;
      } catch (error) {
        if (!/context (was destroyed|with specified id)|find context/i.test(error.message)) throw error;
      }
      await delay(90);
    }
    throw new Error('크롬 화면에서 예상한 결과가 표시되지 않았습니다.');
  }
  return {
    evaluate, waitFor, click,
    navigate: (url) => send('Page.navigate', { url }),
    activate: () => client.send('Target.activateTarget', { targetId }),
    insert: (text) => send('Input.insertText', { text }),
    async escape() {
      for (const type of ['rawKeyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }
    },
    async shot({ format = 'png', clip } = {}) {
      const { data } = await send('Page.captureScreenshot', {
        format, ...(format === 'jpeg' ? { quality: 88 } : {}), ...(clip ? { clip, captureBeyondViewport: false } : {}),
      });
      return Buffer.from(data, 'base64');
    },
  };
}

export async function launchChrome({ directory, headless = false }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const child = spawn(chromeExecutable(), [
    `--user-data-dir=${directory}`, '--remote-debugging-pipe', '--lang=ko',
    '--no-first-run', '--no-default-browser-check', '--window-size=1440,900',
    ...(headless ? ['--headless', '--mute-audio', '--disable-dev-shm-usage'] : []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', process.env.STUDIO_CHROME_DEBUG === '1' ? 'inherit' : 'ignore', 'pipe', 'pipe'] });
  const client = pipeClient(child);
  // Cold startup on a CI runner is slower than subsequent DevTools requests.
  try { await client.send('Browser.getVersion', {}, undefined, 30000); }
  catch (error) { child.kill(); throw new Error('자동 입력용 크롬 프로필을 열 수 없습니다. Chrome 설치 상태와 열려 있는 시연 창을 확인하세요.', { cause: error }); }
  let initial;
  try {
    const { targetInfos } = await client.send('Target.getTargets');
    initial = targetInfos.find(target => target.type === 'page' && target.url === 'about:blank')?.targetId;
  } catch (error) { child.kill(); throw error; }
  return {
    get finished() { return client.finished; },
    async tab() {
      if (client.finished) throw new Error('크롬 창이 닫혔습니다.');
      const targetId = initial;
      initial = undefined;
      const target = targetId || (await client.send('Target.createTarget', { url: 'about:blank' })).targetId;
      const { sessionId } = await client.send('Target.attachToTarget', { targetId: target, flatten: true });
      return pageFor(client, target, sessionId);
    },
    async close() {
      await client.send('Browser.close').catch(() => {});
      child.kill();
      await client.closed;
    },
  };
}

export function demoDriver({ headless = false, onFrame } = {}) {
  const profiles = new Map();
  const graphemes = new Intl.Segmenter('ko', { granularity: 'grapheme' });
  return {
    async run({ directory, url, draft, onFailure }) {
      let ready = profiles.get(directory);
      if (ready && (await ready.catch(() => null))?.finished) ready = undefined;
      if (!ready) {
        ready = launchChrome({ directory, headless });
        profiles.set(directory, ready);
      }
      let page;
      try {
        let browser;
        try { browser = await ready; } catch (error) { profiles.delete(directory); throw error; }
        page = await browser.tab();
        await page.navigate(url);
        const pageURL = JSON.stringify(url);
        await page.waitFor(`location.href === ${pageURL} && document.body?.dataset.ready === 'true'`);
        await page.activate();
        await page.click('#demo-draft');
        if (onFrame) await onFrame('open', page);
        const characters = [...graphemes.segment(draft)];
        for (const [index, { segment }] of characters.entries()) {
          await page.insert(segment);
          if (onFrame && (index % 3 === 0 || index === characters.length - 1)) await onFrame('input', page);
          else await delay(31);
        }
        await page.waitFor(`document.querySelector('#demo-draft').value === ${JSON.stringify(draft)} && !document.querySelector('#demo-submit').disabled`);
        await page.click('#demo-submit');
        await page.waitFor("document.querySelector('#demo-result')?.hidden === false");
        if (onFrame) await onFrame('complete', page);
      } catch (error) {
        const actualUrl = await page?.evaluate('location.href').catch(() => null);
        const screenshot = actualUrl === url ? await page.shot().catch(() => null) : null;
        await onFailure(error, screenshot);
      }
    },
    async close() {
      await Promise.allSettled([...profiles.values()].map(async promise => (await promise).close()));
    },
  };
}
