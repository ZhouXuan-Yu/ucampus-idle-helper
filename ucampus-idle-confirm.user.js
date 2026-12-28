// ==UserScript==
// @name         U校园无操作提示自动确认（简洁版）
// @namespace    local.ucampus.helper
// @version      1.4.2
// @description  U校园AI版（U校园5.0 / Unipus）篡改猴脚本。自动确认「长时间未操作」空闲弹窗，支持双窗口挂机监控、必修学习时长读取和失联提醒。
// @description:en A Tampermonkey userscript for Unipus UCampus AI / 5.0. Dismiss inactivity prompts, monitor multiple lesson windows, and view study time displayed by the platform.
// @homepageURL  https://github.com/ZhouXuan-Yu/ucampus-idle-helper
// @supportURL   https://github.com/ZhouXuan-Yu/ucampus-idle-helper/issues
// @match        https://uai.unipus.cn/*
// @match        https://ucontent.unipus.cn/*
// @run-at       document-idle
// @grant        none
// @license      GPL-3.0-only
// ==/UserScript==

(() => {
  'use strict';

  if (!document.body || document.getElementById('uc-idle-helper')) return;

  const buttonSelector = 'button,[role="button"],input[type="button"],input[type="submit"],a,.el-button,.ant-btn,.layui-layer-btn0';
  const dialogSelector = 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],.el-dialog,.ant-modal,.layui-layer';
  // 已公开的 U 校园按钮特征。每次确认仍需匹配所在弹窗的空闲提示。
  // https://greasyfork.org/zh-CN/scripts/541003-u校园自动挂机脚本/code
  // https://greasyfork.org/be/scripts/582199-u校园ai版自动挂时长-2026年6月/code
  const maskConfirm = 'button[id^="_mask_notice_id_"]';
  const cloudConfirm = 'button.system-info-cloud-ok-button';
  const siteConfirm = maskConfirm + ',' + cloudConfirm;
  const heartbeatInterval = 12000;
  const heartbeatTimeout = 90000;
  const movementInterval = 45000;
  const movementTimeout = 115000;
  const leaveGrace = 6000;
  const recordPrefix = 'uc-idle-monitor:v1:';

  const host = document.createElement('div');
  host.id = 'uc-idle-helper';
  host.style.cssText = 'position:fixed;right:12px;top:12px;z-index:2147483647';
  const ui = host.attachShadow({ mode: 'open' });
  ui.innerHTML = [
    '<style>',
    'section{background:white;color:#24334b;border:1px solid #aab8cc;border-radius:8px;padding:10px;font:13px/1.6 system-ui;box-shadow:0 2px 10px #0002}',
    'button{margin-left:8px;cursor:pointer}small{display:block}',
    '</style>',
    '<section><button type="button" id="confirm">自动确认：开</button>',
    '<button type="button" id="movement">移动事件：开</button>',
    '<button type="button" id="monitor">打开监控窗</button>',
    '<small role="status" id="result">已处理：0 次</small>',
    '<small id="rounds">已发送移动事件：0 轮</small>',
    '<small id="monitor-note" role="status"></small></section>',
  ].join('');
  document.body.append(host);

  const toggle = ui.querySelector('#confirm');
  const movement = ui.querySelector('#movement');
  const result = ui.querySelector('#result');
  const rounds = ui.querySelector('#rounds');
  const monitorNote = ui.querySelector('#monitor-note');

  const record = startRecord();
  let enabled = record.confirmEnabled;
  let movementEnabled = record.movementEnabled;
  let movementTimer;
  let lastMovementAt = 0;
  let pageOpen = true;
  let storageAvailable = true;
  let monitorWindow;
  let monitorUrl;
  let lastClick = -Infinity;
  let checking = false;
  let scanQueued = false;
  const attempted = new Set();

  const normalize = text => (text || '').replace(/\s+/g, '');
  const idleText = text => /长时间(?:(?:未|没有)(?:进行)?|无)操作/.test(text) && /继续(?:使用|学习)/.test(text);

  function isVisible(element) {
    if (!element.isConnected || element.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    if (typeof element.checkVisibility === 'function') {
      return element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    }
    const style = getComputedStyle(element);
    return element.getClientRects().length > 0 && style.visibility === 'visible' && style.opacity !== '0';
  }

  function isConfirmation(button) {
    if (typeof button.click !== 'function') return false;
    const text = button instanceof HTMLInputElement ? button.value : button.innerText;
    const label = normalize(text) || normalize(button.getAttribute('aria-label'));
    return (label === '确定' ||
      (label === '确认' && button.matches(maskConfirm)) ||
      (label === '我知道了' && button.matches(cloudConfirm))) && isVisible(button);
  }

  function isIdleDialog(box) {
    return isVisible(box) && idleText(normalize(box.innerText));
  }

  function findIdleDialog(button, confirmations) {
    const boundary = button.closest(dialogSelector);
    if (boundary && confirmations.some(other => other !== button && boundary.contains(other))) return null;
    if (boundary && normalize(boundary.innerText).length <= 240 && isIdleDialog(boundary)) {
      return boundary;
    }

    let box = button.parentElement;
    for (let depth = 0; box && box !== boundary && box !== document.body && depth < 6; depth++, box = box.parentElement) {
      const text = normalize(box.innerText);
      if (text.length > 240) break;
      if (idleText(text) && isVisible(box)) {
        if (box.querySelector(dialogSelector)) return null;
        const hasOtherConfirmation = confirmations.some(other => other !== button && box.contains(other));
        return hasOtherConfirmation ? null : box;
      }
    }
    return null;
  }

  function showCount() {
    result.textContent = '已处理：' + record.confirmations + ' 次';
    if (enabled && attempted.size) {
      result.textContent += '。弹窗仍在，可手动确认或暂停后重新开启。';
    }
  }

  function scan() {
    if (!pageOpen || checking) return;

    const previousFailures = attempted.size;
    for (const box of attempted) {
      if (!isIdleDialog(box)) attempted.delete(box);
    }
    if (attempted.size !== previousFailures) {
      showCount();
      publishStatus();
    }
    if (!enabled || performance.now() - lastClick < 5000) return;

    const confirmations = [...document.querySelectorAll(buttonSelector)]
      .filter(isConfirmation)
      .sort((a, b) => Number(b.matches(siteConfirm)) - Number(a.matches(siteConfirm)));
    for (const button of confirmations) {
      if (button.matches(':disabled') || button.closest('[aria-disabled="true"]')) continue;
      const box = findIdleDialog(button, confirmations);
      if (!box || attempted.has(box)) continue;

      lastClick = performance.now();
      checking = true;
      button.click();
      setTimeout(() => {
        checking = false;
        if (!isIdleDialog(box)) {
          record.confirmations++;
        } else {
          attempted.add(box);
        }
        showCount();
        publishStatus();
      }, 1500);
      return;
    }
  }

  toggle.addEventListener('click', () => {
    enabled = !enabled;
    toggle.textContent = enabled ? '自动确认：开' : '自动确认：关';
    if (enabled) {
      attempted.clear();
      scan();
    }
    showCount();
    publishStatus();
  });

  function sendMovement() {
    if (!pageOpen || !movementEnabled) return;
    const target = document.querySelector('#main-content, main, [role="main"]') || document.body;
    const point = {
      bubbles: true,
      composed: true,
      clientX: Math.floor(window.innerWidth / 2) + record.movements % 2,
      clientY: Math.floor(window.innerHeight / 2),
    };
    target.dispatchEvent(new PointerEvent('pointermove', { ...point, pointerType: 'mouse', isPrimary: true }));
    target.dispatchEvent(new MouseEvent('mousemove', { ...point, view: window }));
    lastMovementAt = Date.now();
    record.movements++;
    showRounds();
    publishStatus();
  }

  function showRounds() {
    rounds.textContent = '已发送移动事件：' + record.movements + ' 轮';
  }

  function restartMovement() {
    clearInterval(movementTimer);
    if (movementEnabled) {
      sendMovement();
      movementTimer = setInterval(sendMovement, movementInterval);
    }
  }

  movement.addEventListener('click', () => {
    movementEnabled = !movementEnabled;
    movement.textContent = movementEnabled ? '移动事件：开' : '移动事件：关';
    restartMovement();
    publishStatus();
  });

  const observer = new MutationObserver(() => {
    if (scanQueued) return;
    scanQueued = true;
    setTimeout(() => {
      scanQueued = false;
      scan();
    }, 300);
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'id', 'style', 'hidden', 'inert', 'open', 'disabled', 'aria-disabled',
      'aria-hidden', 'aria-label', 'aria-modal', 'role', 'value'],
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      scan();
      if (Date.now() - lastMovementAt >= movementInterval) restartMovement();
    }
    publishStatus();
  });
  window.addEventListener('pagehide', () => {
    pageOpen = false;
    clearInterval(movementTimer);
    publishStatus();
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    pageOpen = true;
    restartMovement();
    scan();
    publishStatus();
  });

  toggle.textContent = enabled ? '自动确认：开' : '自动确认：关';
  movement.textContent = movementEnabled ? '移动事件：开' : '移动事件：关';
  showCount();
  showRounds();
  ui.querySelector('#monitor').addEventListener('click', openMonitor);
  setInterval(scan, 3000);
  setInterval(() => {
    if (pageOpen) publishStatus(true);
  }, heartbeatInterval);
  scan();
  restartMovement();
  publishStatus(true);

  function parseRecord(value) {
    try {
      const item = JSON.parse(value);
      return Number.isFinite(item?.updatedAt) && typeof item.id === 'string' ? item : null;
    } catch {
      return null;
    }
  }

  function startRecord() {
    const now = Date.now();
    const course = new URL(location.href).searchParams.get('courseResourceId') || location.pathname;
    const sessionKey = recordPrefix + course;
    let previous;
    let id = crypto.randomUUID();
    try {
      const savedId = sessionStorage.getItem(sessionKey);
      previous = parseRecord(localStorage.getItem(recordPrefix + savedId));
      const reload = performance.getEntriesByType('navigation')[0]?.type === 'reload';
      if (previous && (reload || !previous.open || now - previous.updatedAt > heartbeatTimeout)) {
        id = previous.id;
      } else {
        previous = null;
      }
      sessionStorage.setItem(sessionKey, id);
    } catch {
      previous = null;
    }

    return {
      id,
      startedAt: previous?.startedAt ?? now,
      updatedAt: now,
      runningMs: previous?.runningMs ?? 0,
      confirmations: previous?.confirmations ?? 0,
      movements: previous?.movements ?? 0,
      lastGapAt: previous?.lastGapAt ?? 0,
      confirmEnabled: previous?.confirmEnabled ?? true,
      movementEnabled: previous?.movementEnabled ?? true,
      platform: null,
    };
  }

  // 仅读取页面可见且明确标注的学习时长。
  function readPlatformDuration() {
    const durationLabel = /^(?:(?:本)?(?:教材|教程|课程)|有效|累计|已记录)?学习时长$/;
    const durationValue = /^(?:\d{1,4}:\d{2}(?::\d{2})?|(?:\d+(?:\.\d+)?(?:小时|分钟|秒|分|h|min|s))+)$/i;
    const matches = new Set();

    // U 校园 5.0 学习记录的汇总卡和明细表都使用「必修学习时长」。
    // 按汇总卡的标题、数值结构读取，避开表头和每个单元的明细。
    for (const label of document.querySelectorAll('[class*="courses-studyrecord_courseRecordProgressName__"]')) {
      const value = label.nextElementSibling;
      if (normalize(label.innerText) !== '必修学习时长' || !isVisible(label) ||
        !value?.matches('[class*="courses-studyrecord_courseRecordProgressTotal__"]') || !isVisible(value)) continue;
      const time = normalize(value.innerText);
      if (durationValue.test(time)) matches.add(time);
    }
    if (matches.size) return matches.size === 1 ? matches.values().next().value : null;

    for (const element of document.querySelectorAll('dt,th,p,span,.ant-statistic-title,.ant-descriptions-item-label')) {
      const text = normalize(element.textContent);
      if (!text.includes('学习时长') || text.length > 52 || !isVisible(element)) continue;
      const label = text.match(/^(.*?学习时长)(?:[（(](小时|分钟|秒)[）)])?(?:[：:](.*))?$/);
      if (!label || !durationLabel.test(label[1])) continue;
      const next = element.nextElementSibling;
      const adjacent = next && isVisible(next) ? normalize(next.innerText) : '';
      let value = label[3] || adjacent;
      if (label[2] && /^\d+(?:\.\d+)?$/.test(value)) value += label[2];
      if (durationValue.test(value)) matches.add(value);
    }
    return matches.size === 1 ? matches.values().next().value : null;
  }

  function publishStatus(readDuration = false) {
    const now = Date.now();
    const gap = now - record.updatedAt;
    if (record.working && gap >= heartbeatTimeout) {
      record.lastGapAt = now;
    } else if (record.working && gap > 0) {
      record.runningMs += gap;
    }
    record.title = document.title || 'U 校园课程';
    record.updatedAt = now;
    record.open = pageOpen;
    record.confirmEnabled = enabled;
    record.movementEnabled = movementEnabled;
    record.lastMovementAt = lastMovementAt;
    record.blocked = enabled && attempted.size > 0;
    const movementRecent = !movementEnabled || now - (lastMovementAt || record.startedAt) < movementTimeout;
    record.working = pageOpen && !record.blocked && movementRecent && (enabled || movementEnabled);
    if (readDuration) record.platform = readPlatformDuration();

    try {
      localStorage.setItem(recordPrefix + record.id, JSON.stringify(record));
      storageAvailable = true;
    } catch {
      storageAvailable = false;
    }
    if (!storageAvailable && monitorWindow && !monitorWindow.closed) {
      monitorWindow.postMessage({ type: recordPrefix + 'status', record }, location.origin);
    }
  }

  function openMonitor() {
    if (monitorWindow && !monitorWindow.closed) {
      monitorWindow.focus();
      return;
    }
    if (monitorUrl) URL.revokeObjectURL(monitorUrl);
    const options = JSON.stringify({
      heartbeatInterval, heartbeatTimeout, movementTimeout, leaveGrace, recordPrefix,
      initialRecord: record, initialStorageAvailable: storageAvailable,
    }).replace(/</g, '\\u003c');
    const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>U 校园窗口监控</title>' +
      '<body><main><h1>U 校园窗口监控</h1><p>监控正在初始化。如果此提示持续显示，请检查浏览器是否允许执行监控页脚本。</p></main>' +
      '<script>(' + mountMonitor.toString() + ')(window,' + options + ');</' + 'script></body></html>';
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    const popup = window.open(url, '_blank', 'popup,width=870,height=620');
    if (!popup) {
      URL.revokeObjectURL(url);
      monitorNote.textContent = '浏览器拦截了监控窗，请允许此页面打开弹窗后重试。';
      return;
    }
    monitorWindow = popup;
    monitorUrl = url;
    monitorNote.textContent = '';
  }

  // 监控页的脚本独立运行，打开它的教程窗口关闭后，监控仍可接收其他同站点窗口的数据。
  function mountMonitor(popup, options) {
    const { heartbeatInterval, heartbeatTimeout, movementTimeout, leaveGrace, recordPrefix, initialRecord } = options;
    const doc = popup.document;
    doc.title = 'U 校园窗口监控';
    doc.documentElement.lang = 'zh-CN';
    const style = doc.createElement('style');
    style.textContent = [
      ':root{color-scheme:light;font:14px/1.55 Inter,"Microsoft YaHei",system-ui,sans-serif;color:#192b36;background:#f2f6f6}',
      '*{box-sizing:border-box}body{margin:0}main{max-width:920px;margin:auto;padding:24px}',
      'header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}',
      'h1{font-size:23px;margin:0}h2{font-size:16px;margin:0}p{margin:0 0 14px;color:#485b65}',
      'button{font:inherit;color:#174c48;background:#fff;border:1px solid #628581;border-radius:7px;padding:7px 12px;cursor:pointer}',
      'article{background:#fff;border:1px solid #ccdada;border-radius:12px;padding:16px;margin:12px 0}',
      'article[data-level="alert"]{border-color:#b64132}article header{align-items:start;margin-bottom:10px}',
      '.state{font-weight:700;color:#52616a}.state[data-level="ok"]{color:#136455}.state[data-level="wait"]{color:#8a5100}.state[data-level="alert"]{color:#9b2e23}',
      'dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin:0 0 12px}',
      'dl div{background:#f4f7f7;border-radius:7px;padding:8px 10px}dt{color:#465a62}dd{margin:3px 0 0;font-weight:650;font-variant-numeric:tabular-nums}',
      'article p{margin:0;font-size:13px}.notes{font-size:13px;margin-top:15px}',
    ].join('');
    doc.head.append(style);
    const main = doc.createElement('main');
    main.innerHTML = [
      '<header><h1>U 校园窗口监控</h1><button type="button" id="sound">开启声音提醒</button></header>',
      '<p id="monitor-summary" role="status"></p><p id="sound-note" role="status"></p>',
      '<section id="course-status" aria-label="教程窗口"></section>',
      '<p class="notes">挂机时间从本次页面会话开始。本地正常运行按脚本心跳累计。平台学习时长取自教程页面可见字段。</p>',
    ].join('');
    doc.body.replaceChildren(main);
    const list = main.querySelector('#course-status');
    const summary = main.querySelector('#monitor-summary');
    const sound = main.querySelector('#sound');
    const soundNote = main.querySelector('#sound-note');
    const records = new Map([[initialRecord.id, initialRecord]]);
    let storageAvailable = options.initialStorageAvailable;
    let audio;
    let alerted = new Set();

    function formatDuration(ms) {
      const seconds = Math.max(0, Math.floor(ms / 1000));
      return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(part => String(part).padStart(2, '0')).join(':');
    }

    function monitorStatus(item, now) {
      const age = now - item.updatedAt;
      if (!item.open) return age < leaveGrace ? ['页面正在离开', 'wait'] : ['页面已关闭或离开', 'alert'];
      if (age >= heartbeatTimeout) return ['页面已失联', 'alert'];
      if (item.blocked) return ['弹窗仍在，待手动确认', 'alert'];
      if (!item.confirmEnabled && !item.movementEnabled) return ['已手动暂停', 'muted'];
      if (item.movementEnabled && now - (item.lastMovementAt || item.startedAt) >= movementTimeout) {
        return ['移动事件已中断', 'alert'];
      }
      if (age > heartbeatInterval * 3) return ['心跳延迟', 'wait'];
      return ['运行中', 'ok'];
    }

    function readRecords(now) {
      try {
        const store = popup.localStorage;
        for (let index = 0; index < store.length; index++) {
          const key = store.key(index);
          if (!key?.startsWith(recordPrefix)) continue;
          let item;
          try {
            item = JSON.parse(store.getItem(key));
          } catch {
            continue;
          }
          if (!Number.isFinite(item?.updatedAt) || typeof item.id !== 'string') continue;
          if (records.has(item.id) || now - item.updatedAt <= 300000) records.set(item.id, item);
        }
        return true;
      } catch {
        return false;
      }
    }

    function chime() {
      if (audio?.state !== 'running') return;
      const start = audio.currentTime;
      [660, 880].forEach((frequency, index) => {
        const tone = audio.createOscillator();
        const volume = audio.createGain();
        const at = start + index * 0.2;
        tone.frequency.value = frequency;
        volume.gain.setValueAtTime(0.12, at);
        volume.gain.exponentialRampToValueAtTime(0.001, at + 0.17);
        tone.connect(volume);
        volume.connect(audio.destination);
        tone.start(at);
        tone.stop(at + 0.18);
      });
    }

    sound.addEventListener('click', async () => {
      if (audio?.state === 'running') {
        await audio.suspend();
        sound.textContent = '开启声音提醒';
        soundNote.textContent = '';
        return;
      }
      try {
        audio ??= new popup.AudioContext();
        await audio.resume();
        chime();
        sound.textContent = '关闭声音提醒';
        soundNote.textContent = '检测到新异常时会播放提示音。';
      } catch {
        soundNote.textContent = '声音提醒不可用，异常会显示在窗口标题和状态栏。';
      }
    });

    function render() {
      const now = popup.Date.now();
      const shared = readRecords(now) && storageAvailable;
      const warnings = new Set();
      const cards = [...records.values()].sort((a, b) => a.startedAt - b.startedAt).map(item => {
        const [status, level] = monitorStatus(item, now);
        if (level === 'alert') warnings.add(item.id + ':' + status);
        if (item.lastGapAt && now - item.lastGapAt < 30000) {
          warnings.add(item.id + ':已从长时间中断恢复');
        }
        const end = item.open && now - item.updatedAt < heartbeatTimeout ? now : item.updatedAt;
        return renderCourse(doc, item, status, level, end);
      });
      list.replaceChildren(...cards);
      const message = (shared ? '监控到 ' + cards.length + ' 个同站点窗口' : '浏览器存储不可用，仅显示当前窗口') +
        (warnings.size ? ' · 有异常记录' : '');
      if (summary.textContent !== message) summary.textContent = message;
      doc.title = warnings.size ? '有异常 · U 校园窗口监控' : 'U 校园窗口监控';
      if ([...warnings].some(key => !alerted.has(key))) chime();
      alerted = warnings;
    }

    popup.addEventListener('message', event => {
      if (event.source !== popup.opener || event.origin !== popup.location.origin ||
        event.data?.type !== recordPrefix + 'status' || event.data.record?.id !== initialRecord.id) return;
      storageAvailable = false;
      records.set(initialRecord.id, event.data.record);
      render();
    });
    popup.addEventListener('storage', event => {
      if (event.key?.startsWith(recordPrefix)) render();
    });
    popup.setInterval(render, 2000);
    render();

    function renderCourse(doc, item, status, level, end) {
      const card = doc.createElement('article');
      card.dataset.level = level;
      card.innerHTML = [
        '<header><h2></h2><span class="state"></span></header>',
        '<dl><div><dt>挂机时间</dt><dd></dd></div><div><dt>本地正常运行</dt><dd></dd></div>',
        '<div><dt>平台学习时长</dt><dd></dd></div></dl><p></p>',
      ].join('');
      card.querySelector('h2').textContent = item.title;
      const badge = card.querySelector('.state');
      badge.textContent = status;
      badge.dataset.level = level;
      const cells = card.querySelectorAll('dd');
      cells[0].textContent = formatDuration(end - item.startedAt);
      cells[1].textContent = formatDuration(item.runningMs);
      cells[2].textContent = item.platform || '当前页未显示';
      const clock = time => new Date(time).toLocaleTimeString('zh-CN', { hour12: false });
      const lastGap = item.lastGapAt ? ' · 最近中断恢复 ' + clock(item.lastGapAt) : '';
      card.querySelector('p').textContent = '已确认 ' + item.confirmations + ' 次 · 移动事件 ' + item.movements +
        ' 轮 · 最后心跳 ' + clock(item.updatedAt) + lastGap;
      return card;
    }
  }
})();
