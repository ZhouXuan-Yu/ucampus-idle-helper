import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const executable = process.argv[2] || process.env.UCAMPUS_TEST_BROWSER;
if (!executable) throw new Error('Usage: node tests/monitor.mjs <Chromium browser executable> [screenshot.png]');
const profile = await mkdtemp(join(process.env.UCAMPUS_TEST_TMP || tmpdir(), 'ucampus-monitor-'));
const script = await readFile(new URL('../ucampus-idle-confirm.user.js', import.meta.url));
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/helper.js') {
    response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
    response.end(script);
    return;
  }
  if (url.pathname !== '/course') {
    response.writeHead(404);
    response.end();
    return;
  }
  const isReading = url.searchParams.get('courseResourceId') === '1';
  const label = isReading ? '读写教程' : '视听说教程';
  const details = isReading ? [
    '<div><div class="courses-studyrecord_courseRecordProgressName__demo"><span>必修学习时长</span></div>',
    '<div class="courses-studyrecord_courseRecordProgressTotal__demo">01:25:00</div></div>',
    '<table><thead><tr><th><div>必修学习时长</div></th></tr></thead><tbody><tr><td>00:45:00</td></tr></tbody></table>',
  ].join('') : '<dl><dt>要求学习时长</dt><dd>60分钟</dd><dt hidden>学习时长</dt><dd hidden>29分钟</dd></dl>';
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end('<!doctype html><meta charset="utf-8"><title>' + label +
    '</title><main><h1>' + label + '</h1>' + details + '</main><script src="/helper.js"></script>');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

const browser = spawn(executable, [
  '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
  '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
let startupError;
browser.on('error', error => { startupError = error; });

async function until(check, message, timeout = 14000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(120);
  }
  throw new Error(message, { cause: last });
}

let socket;
let call;
try {
  const address = await until(async () => {
    if (startupError) throw startupError;
    const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
    return 'ws://127.0.0.1:' + port + path;
  }, 'Local browser debug connection did not start');
  socket = new WebSocket(address);
  await once(socket, 'open');
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(JSON.stringify(message.error)));
    else request.resolve(message.result);
  });
  call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + ' timed out'));
    }, 5000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  async function attach(targetId) {
    return (await call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  }
  async function evaluate(sessionId, expression, userGesture = false) {
    const value = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture }, sessionId);
    if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception.description);
    return value.result.value;
  }
  const createTab = async courseResourceId => {
    const { targetId } = await call('Target.createTarget', { url: 'http://127.0.0.1:' + server.address().port + '/course?courseResourceId=' + courseResourceId });
    const session = await attach(targetId);
    await until(() => evaluate(session, "!!document.querySelector('#uc-idle-helper')?.shadowRoot.querySelector('#monitor')"), 'Fixture script did not start');
    return { targetId, session };
  };
  const reading = await createTab(1);
  const listening = await createTab(2);
  const ownRecord = "(title) => Object.values(localStorage).map(text => JSON.parse(text)).find(item => item.title === title)";
  await until(() => evaluate(listening.session, "(" + ownRecord + ")('视听说教程')?.movements === 1"), 'Second window did not publish');
  await evaluate(reading.session, "document.querySelector('#uc-idle-helper').shadowRoot.querySelector('#monitor').click()", true);
  const target = await until(async () => {
    const { targetInfos } = await call('Target.getTargets');
    return targetInfos.find(item => item.type === 'page' && item.openerId === reading.targetId);
  }, 'Independent monitor window did not open');
  const monitor = await attach(target.targetId);
  const cardText = "(name) => [...document.querySelectorAll('article')].find(card => card.querySelector('h2')?.textContent === name)?.innerText";
  await until(() => evaluate(monitor, "document.querySelectorAll('article').length === 2"), 'Dashboard did not show both tabs');
  assert.match(await evaluate(monitor, "(" + cardText + ")('读写教程')"), /运行中[\s\S]+挂机时间[\s\S]+本地正常运行[\s\S]+01:25:00/);
  assert.match(await evaluate(monitor, "(" + cardText + ")('视听说教程')"), /当前页未显示/);
  await evaluate(monitor, "document.querySelector('#sound').click()", true);
  await until(() => evaluate(monitor, "document.querySelector('#sound').textContent === '关闭声音提醒'"), 'Audio did not arm');
  console.log('Dashboard aggregated two real tab targets, displayed observed platform data, and armed audio.');

  const readOwn = "(" + ownRecord + ")('视听说教程')";
  await evaluate(listening.session, "const controls = document.querySelector('#uc-idle-helper').shadowRoot; controls.querySelector('#confirm').click(); controls.querySelector('#movement').click()");
  await until(() => evaluate(monitor, "(" + cardText + ")('视听说教程')?.includes('已手动暂停')"), 'Cross-tab pause did not update');
  await call('Page.reload', {}, listening.session);
  await until(() => evaluate(listening.session, "document.querySelector('#uc-idle-helper')?.shadowRoot.querySelector('#confirm').textContent === '自动确认：关'"), 'Paused state did not survive reload');
  assert.equal(await evaluate(monitor, "document.querySelectorAll('article').length"), 2);
  await evaluate(listening.session, "const controls = document.querySelector('#uc-idle-helper').shadowRoot; controls.querySelector('#confirm').click()");
  await until(() => evaluate(monitor, "(" + cardText + ")('视听说教程')?.includes('运行中')"), 'Resumed state did not show on the monitor');
  console.log('Pause and resume propagated, and reloading preserved the paused state without duplicating the card.');

  await evaluate(listening.session, "document.body.insertAdjacentHTML('beforeend','<div role=\"dialog\"><p>长时间未操作，请点确定继续使用。</p><button>确定</button></div>')");
  await until(() => evaluate(monitor, "(" + cardText + ")('视听说教程')?.includes('弹窗仍在')"), 'Failed popup did not become a monitor alert');
  assert.match(await evaluate(monitor, 'document.title'), /有异常/);
  if (process.argv[3]) {
    await call('Emulation.setDeviceMetricsOverride', { width: 900, height: 550, deviceScaleFactor: 1.5, mobile: false }, monitor);
    const screenshot = await call('Page.captureScreenshot', {}, monitor);
    await writeFile(process.argv[3], Buffer.from(screenshot.data, 'base64'));
  }
  await evaluate(listening.session, "document.querySelector('[role=dialog]').remove()");
  await until(() => evaluate(monitor, "(" + cardText + ")('视听说教程')?.includes('运行中')"), 'Manual dismissal did not clear the alert');
  console.log('An undismissed modal raised an alert and manual dismissal cleared it.');

  await evaluate(listening.session, "const item = " + readOwn + "; item.updatedAt = Date.now() - 100000; localStorage.setItem('uc-idle-monitor:v1:' + item.id, JSON.stringify(item))");
  await until(() => evaluate(monitor, "(" + cardText + ")('视听说教程')?.includes('页面已失联')"), 'Stale heartbeat did not become an alert');
  const frozenClock = await evaluate(monitor, "[...document.querySelectorAll('article')].find(x => x.querySelector('h2').textContent === '视听说教程').querySelector('dd').textContent");
  await delay(2200);
  assert.equal(await evaluate(monitor, "[...document.querySelectorAll('article')].find(x => x.querySelector('h2').textContent === '视听说教程').querySelector('dd').textContent"), frozenClock);
  await evaluate(listening.session, "document.dispatchEvent(new Event('visibilitychange'))");
  await until(() => evaluate(monitor, "(" + cardText + ")('视听说教程')?.includes('运行中')"), 'Fresh heartbeat did not dismiss stale alert');
  console.log('Missing heartbeat paused the dashboard clock and fresh heartbeat recovered.');

  await evaluate(listening.session, "{ const item = " + readOwn + "; item.movementEnabled = true; item.lastMovementAt = Date.now() - 120000; localStorage.setItem('uc-idle-monitor:v1:' + item.id, JSON.stringify(item)); }");
  await until(() => evaluate(monitor, "(" + cardText + ")('视听说教程')?.includes('移动事件已中断')"), 'Activity failure was masked by a fresh heartbeat');
  await evaluate(listening.session, "document.dispatchEvent(new Event('visibilitychange'))");
  const gap = await evaluate(listening.session, "(() => { const before = " + readOwn + "; const original = Date.now; Date.now = () => original() + 120000; try { document.dispatchEvent(new Event('visibilitychange')); const after = " + readOwn + "; return { lastGapAt: after.lastGapAt, added: after.runningMs - before.runningMs }; } finally { Date.now = original; document.dispatchEvent(new Event('visibilitychange')); } })()");
  assert.ok(gap.lastGapAt > Date.now(), 'Long gap was not saved as a recovery event');
  assert.ok(gap.added < 1000, 'Long gap was included in local running time');
  console.log('Movement interruptions were distinguished from heartbeat loss, and a two-minute suspension was not counted as running time.');

  await call('Target.closeTarget', { targetId: reading.targetId });
  await until(() => evaluate(monitor, "(" + cardText + ")('读写教程')?.includes('页面已关闭或离开')"), 'Monitor did not detect its opener closing or stopped rendering', 18000);
  await evaluate(listening.session, "document.querySelector('#uc-idle-helper').shadowRoot.querySelector('#confirm').click()");
  await until(() => evaluate(monitor, "(" + cardText + ")('视听说教程')?.includes('已手动暂停')"), 'Monitor no longer followed second window after opener closed');
  console.log('Monitor stayed open after its initiating course closed and continued monitoring the other course.');
} finally {
  if (call && socket.readyState === WebSocket.OPEN) await call('Browser.close').catch(() => {});
  else browser.kill();
  socket?.close();
  server.close();
}
