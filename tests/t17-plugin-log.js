// 插件日志：断网翻译写 error、刷新不丢、只留最近 500 条、脱敏（不记聊天内容 / 密钥 / 客户名 / 完整电话）、复制带版本信息。
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const code = fs.readFileSync(process.env.SCRIPT || path.join(__dirname, '..', 'whatsapp-assistant.user.js'), 'utf8');
const version = (code.match(/@version\s+(\S+)/) || [])[1] || '';

function assert(cond, msg) {
  if (!cond) { console.log('FAIL', msg); process.exitCode = 1; }
  else console.log('ok', msg);
}

// Tampermonkey 的存储刷新后还在：测试页里用 localStorage 模拟
async function load(page) {
  await page.goto('file://' + path.join(__dirname, 'page.html'));
  await page.evaluate((ver) => {
    window.GM_getValue = (k) => { const v = localStorage.getItem('gm:' + k); return v == null ? undefined : JSON.parse(v); };
    window.GM_setValue = (k, v) => localStorage.setItem('gm:' + k, JSON.stringify(v));
    window.GM_info = { script: { version: ver } };
  }, version);
  await page.addScriptTag({ content: code });
  await page.waitForSelector('#wat-call');
  await page.waitForTimeout(400);
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('pageerror', (e) => console.log('PAGEERR', e.message));
  await load(page);
  await page.evaluate(() => { localStorage.clear(); });
  await load(page);
  const chatName = await page.evaluate(() => { const h = document.querySelector('#main header span[title], #main header span[dir="auto"]'); return h ? (h.getAttribute('title') || h.textContent || '').trim() : ''; });

  // 1. 断网后发一次翻译
  await page.evaluate(() => { window.GM_xmlhttpRequest = (o) => setTimeout(() => o.onerror && o.onerror({ status: 0 }), 5); });
  const secretText = '这台车最低多少钱能卖给我';
  await page.click('#main footer div[contenteditable]');
  await page.keyboard.type(secretText);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
  let logs = await page.evaluate(() => window.__WAT_CALL__.log.read());
  const tErr = logs.find((e) => e.lv === 'error' && e.m === 'translate' && e.ev === 'send-translate');
  assert(!!tErr, 'offline translation writes an error entry ' + JSON.stringify(tErr));
  assert(tErr && tErr.ms >= 0 && tErr.v === version && /Z$/.test(tErr.t) && tErr.stack, 'entry has UTC time, duration, version and stack');
  assert(!JSON.stringify(logs).includes(secretText), 'the Chinese message text is not in the log');

  // 2. 脱敏：密钥、token、完整电话、客户名
  await page.evaluate((name) => {
    window.__WAT_CALL__.log.write('error', 'ai', 'scrub-test', {
      msg: 'key sk-abcdef1234567890 Bearer eyJhbGciOiJIUzI1NiJ9.payload k=secretvalue phone +380 67 650 3011 name ' + (name || 'Семен Шевченко'),
    });
  }, chatName);
  logs = await page.evaluate(() => window.__WAT_CALL__.log.read());
  const sc = logs.find((e) => e.ev === 'scrub-test').msg;
  assert(!/sk-abcdef|eyJhbGci|secretvalue|380 67 650|6503011/.test(sc) && /\*\*\*3011/.test(sc), 'keys, tokens and full phone numbers are masked: ' + sc);
  assert(!chatName || !sc.includes(chatName), 'customer name is masked (' + chatName + ')');

  // 3. 刷新页面后还在
  const before = logs.length;
  await page.reload();
  await load(page);
  const after = await page.evaluate(() => window.__WAT_CALL__.log.read().length);
  assert(after === before && after > 0, 'log survives a page reload (' + before + ' → ' + after + ')');

  // 4. 连续写 600 条，只留最新 500
  await page.evaluate(() => { for (let i = 0; i < 600; i++) window.__WAT_CALL__.log.write('info', 'ui', 'bulk', { msg: 'n' + i }); });
  logs = await page.evaluate(() => window.__WAT_CALL__.log.read());
  assert(logs.length === 500 && logs[499].msg === 'n599' && logs[0].msg === 'n100', 'keeps only the newest 500 (' + logs.length + ', ' + logs[0].msg + '…' + logs[499].msg + ')');

  // 5. 写日志出错不影响主功能
  const survived = await page.evaluate(() => {
    const prev = window.GM_setValue;
    window.GM_setValue = () => { throw new Error('quota'); };
    let ok = true;
    try { window.__WAT_CALL__.log.write('error', 'ui', 'boom', { msg: 'x' }); } catch (e) { ok = false; }
    window.GM_setValue = prev;
    return ok;
  });
  assert(survived, 'a failing log write is swallowed');

  // 6. 设置里的三个按钮
  await page.evaluate(() => { window.__WAT_CALL__.log.clear(); });
  await page.evaluate(() => { window.GM_xmlhttpRequest = (o) => setTimeout(() => o.onerror && o.onerror({ status: 0 }), 5); });
  await page.click('#main footer div[contenteditable]');
  await page.keyboard.type('明天可以发货吗');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
  await page.click('#wat-set');
  await page.click('#wat-settings button.ws-tab >> text=日志');
  await page.click('#wat-log-view');
  const viewText = await page.evaluate(() => document.querySelector('#wat-settings .ws-log').textContent);
  assert(/send-translate/.test(viewText), 'view shows the entries');
  await page.click('#wat-log-copy');
  await page.waitForTimeout(200);
  const copied = await page.evaluate(() => window.__watLastLogCopy || '');
  assert(copied.startsWith('WhatsApp 助手日志') && copied.includes('插件版本：' + version) && /浏览器：(Chrome|Edg|HeadlessChrome)/.test(copied) && /复制时间：\d{4}-\d\d-\d\dT/.test(copied), 'copy has version, browser and time header');
  assert(!copied.includes('明天可以发货吗'), 'copied log has no chat text');
  page.once('dialog', (d) => d.accept());
  await page.click('#wat-log-clear');
  await page.waitForTimeout(200);
  const cleared = await page.evaluate(() => window.__WAT_CALL__.log.read().length);
  assert(cleared <= 1, 'clear empties the log (' + cleared + ' left)');

  console.log('--- sample ---\n' + copied.split('\n').slice(0, 12).join('\n') + '\n--- end sample ---');
  await browser.close();
  if (process.exitCode) process.exit(process.exitCode);
  console.log('t17 passed');
})().catch((e) => { console.error(e); process.exit(1); });
