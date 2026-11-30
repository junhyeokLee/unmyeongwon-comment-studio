import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { demoDriver } from '../src/chrome.mjs';

const fixture = String.raw`#!/usr/bin/env node
const { createReadStream, writeSync } = require('node:fs');
const stream = createReadStream(null, { fd: 3, autoClose: false, encoding: 'utf8' });
let incoming = '';
let url;
let value = '';
let posted = false;
let focus = false;
const screenshot = Buffer.from('captured fixture').toString('base64');

function execute({ method, params, sessionId }) {
  switch (method) {
    case 'Browser.getVersion': return { product: 'fixture' };
    case 'Browser.close': setImmediate(() => process.exit(0)); return {};
    case 'Target.getTargets': return { targetInfos: [{ type: 'page', targetId: 'test-tab', url: 'about:blank' }] };
    case 'Target.attachToTarget': return { sessionId: 'test-session' };
    case 'Target.activateTarget': return {};
    case 'Page.navigate': url = params.url; return {};
    case 'Runtime.evaluate': {
      if (sessionId !== 'test-session') throw new Error('Target session missing');
      const code = params.expression;
      if (code === 'location.href') return { result: { value: url } };
      if (code.includes('getBoundingClientRect')) {
        return { result: { value: { x: code.includes('#demo-submit') ? 40 : 20, y: 20 } } };
      }
      if (code.includes('dataset.ready')) return { result: { value: code.includes(url) } };
      if (code.includes('#demo-result')) return { result: { value: posted } };
      return { result: { value: code.includes(JSON.stringify(value)) } };
    }
    case 'Input.insertText':
      if (!focus) throw new Error('Input is not focused');
      if (params.text === '실') throw new Error('fixture insertion failed');
      value += params.text; return {};
    case 'Input.dispatchMouseEvent':
      if (params.type === 'mouseReleased') {
        if (params.x === 20) focus = true;
        if (params.x === 40) posted = true;
      }
      return {};
    case 'Page.captureScreenshot': return { data: screenshot };
    default: throw new Error(method);
  }
}

stream.on('data', chunk => {
  incoming += chunk;
  let end;
  while ((end = incoming.indexOf('\0')) >= 0) {
    const command = JSON.parse(incoming.slice(0, end));
    incoming = incoming.slice(end + 1);
    let response;
    try { response = { id: command.id, result: execute(command) }; }
    catch (error) { response = { id: command.id, error: { message: error.message } }; }
    const data = JSON.stringify(response) + '\0';
    writeSync(4, data.slice(0, 9));
    writeSync(4, data.slice(9));
  }
});
`;

test('크롬 파이프 요청, 한글 입력, 클릭 및 실패 캡처', async () => {
  const previous = process.env.CHROME_EXECUTABLE;
  const dir = await mkdtemp(join(tmpdir(), 'studio-chrome-fixture-'));
  const file = join(dir, 'chrome.cjs');
  await writeFile(file, fixture);
  await chmod(file, 0o700);
  process.env.CHROME_EXECUTABLE = file;
  const stageLog = [];
  const driver = demoDriver({ headless: true, async onFrame(stage) { stageLog.push(stage); } });
  const url = 'http://127.0.0.1:4545/demo?job=id';
  try {
    await driver.run({ directory: join(dir, 'first'), url, draft: '한글 입력', onFailure(error) { throw error; } });
    assert.equal(stageLog[0], 'open');
    assert.equal(stageLog.at(-1), 'complete');
    assert.ok(stageLog.includes('input'));

    let reported;
    await driver.run({ directory: join(dir, 'second'), url, draft: '실패 예시', onFailure(error, screenshot) { reported = { error, screenshot }; } });
    assert.match(reported.error.message, /insertion failed/);
    assert.equal(reported.screenshot.toString(), 'captured fixture');
  } finally {
    await driver.close();
    if (previous === undefined) delete process.env.CHROME_EXECUTABLE;
    else process.env.CHROME_EXECUTABLE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
