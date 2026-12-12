'use strict';

const http = require('http');
const { allowedTarget, createServer, aliyunUpstreamUrl, makeRequestLog } = require('./server');
const fs = require('fs');
const os = require('os');
const pathLib = require('path');
const logDir = fs.mkdtempSync(pathLib.join(os.tmpdir(), 'relaylog-'));
const { acceptBrowser } = require('./wsutil');

function assert(cond, msg) {
  if (!cond) { console.error('FAIL', msg); process.exitCode = 1; }
  else console.log('ok', msg);
}

function once(server, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request({
      hostname: '127.0.0.1', port: addr.port, method, path, headers: headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.end(body); else req.end();
  });
}

(async () => {
  const ok = allowedTarget('https://api.openai.com/v1/realtime/translations/client_secrets');
  assert(ok && ok.pathname.indexOf('/v1/realtime/') === 0, 'allows realtime client secret url');
  assert(!allowedTarget('http://api.openai.com/v1/realtime/client_secrets'), 'rejects http');
  assert(!allowedTarget('https://evil.example/v1/realtime/client_secrets'), 'rejects other host');
  assert(!allowedTarget('https://api.openai.com/v1/chat/completions'), 'rejects non-realtime path');

  const seen = [];
  const server = createServer({
    openaiKey: 'sk-test',
    relayKey: 'secret',
    forward: async (target, key, body) => {
      seen.push({ href: target.href, key, model: body.session && body.session.model });
      return { status: 200, body: JSON.stringify({ value: 'ek_test' }) };
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const health = await once(server, 'GET', '/health');
    assert(health.status === 200 && JSON.parse(health.body).ok === true, 'health');
    const denied = await once(server, 'POST', '/session', { 'Content-Type': 'application/json' }, '{}');
    assert(denied.status === 401, 'rejects missing relay key');
    const bad = await once(server, 'POST', '/session', {
      'Content-Type': 'application/json', Authorization: 'Bearer secret',
    }, JSON.stringify({ url: 'https://example.com/steal', body: {} }));
    assert(bad.status === 400, 'rejects non-openai url');
    const minted = await once(server, 'POST', '/session', {
      'Content-Type': 'application/json', Authorization: 'Bearer secret',
    }, JSON.stringify({
      url: 'https://api.openai.com/v1/realtime/translations/client_secrets',
      body: { session: { model: 'gpt-realtime-translate' } },
    }));
    assert(minted.status === 200 && JSON.parse(minted.body).value === 'ek_test', 'mints ephemeral token');
    assert(seen.length === 1 && seen[0].key === 'sk-test' && seen[0].model === 'gpt-realtime-translate', 'forwards openai key and body');
  } finally {
    await new Promise((r) => server.close(r));
  }
  assert(aliyunUpstreamUrl('ws-abc', 'qwen3.8-livetranslate-flash-realtime').indexOf('wss://ws-abc.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=') === 0, 'beijing workspace url');
  assert(!aliyunUpstreamUrl('bad host'), 'rejects workspace with spaces');

  const upstream = http.createServer();
  const seenAuth = [];
  const seenMsg = [];
  const upSockets = [];
  upstream.on('upgrade', (req, socket) => {
    upSockets.push(socket);
    seenAuth.push(req.headers.authorization || '');
    const peer = acceptBrowser(req, socket);
    if (!peer) return;
    peer.onFrame((text) => {
      seenMsg.push(text);
      peer.send(JSON.stringify({ type: 'session.created', echo: JSON.parse(text).type }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const relay = createServer({
    logDir: logDir,
    relayKey: 'secret',
    dashscopeKey: 'sk-aliyun',
    aliyunUrl: 'ws://127.0.0.1:' + upstream.address().port + '/api-ws/v1/realtime?model=qwen3.8-livetranslate-flash-realtime',
  });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  try {
    const deniedWs = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + relay.address().port + '/aliyun?k=wrong');
      ws.onopen = () => resolve('open');
      ws.onerror = () => resolve('error');
      ws.onclose = () => resolve('close');
    });
    assert(deniedWs !== 'open', 'aliyun proxy rejects bad relay key');
    const forwarded = await new Promise((resolve, reject) => {
      const ws = new WebSocket('ws://127.0.0.1:' + relay.address().port + '/aliyun?k=secret');
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('aliyun proxy timeout')); }, 3000);
      ws.onmessage = (ev) => { clearTimeout(timer); resolve(JSON.parse(ev.data)); try { ws.close(); } catch (e) {} };
      ws.onopen = () => ws.send(JSON.stringify({ type: 'session.update', session: { output_modalities: ['text'] } }));
      ws.onerror = () => { clearTimeout(timer); try { ws.close(); } catch (e) {} reject(new Error('aliyun proxy failed')); };
    });
    assert(forwarded.type === 'session.created', 'proxies aliyun events');
    assert(seenAuth.indexOf('Bearer sk-aliyun') >= 0, 'upstream sees the server key, not the relay key');
    assert(seenMsg.some((t) => t.indexOf('session.update') >= 0), 'forwards client session.update');

    // HTTP 通道（插件在 WhatsApp 网页里用 GM_xmlhttpRequest 走这条，不受网页安全策略限制）
    const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer secret' };
    const noKey = await once(relay, 'POST', '/aliyun/open', { 'Content-Type': 'application/json' }, '{}');
    assert(noKey.status === 401, 'http channel rejects missing relay key');
    const opened = await once(relay, 'POST', '/aliyun/open', auth, '{}');
    const sid = JSON.parse(opened.body).id;
    assert(opened.status === 200 && /^[0-9a-f]{24}$/.test(sid), 'http channel opens a session');
    const before = seenMsg.length;
    const sent = await once(relay, 'POST', '/aliyun/send?id=' + sid, auth, JSON.stringify([
      JSON.stringify({ type: 'session.update', session: { output_modalities: ['text', 'audio'] } }),
      JSON.stringify({ type: 'input_audio_buffer.append', audio: 'AAAA' }),
    ]));
    assert(sent.status === 200, 'http channel accepts a batch');
    const polled = await once(relay, 'POST', '/aliyun/poll?id=' + sid, auth, '{}');
    const got = JSON.parse(polled.body);
    assert(polled.status === 200 && got.events.length >= 1 && JSON.parse(got.events[0]).type === 'session.created', 'http poll returns upstream events ' + polled.body.slice(0, 120));
    await new Promise((r) => setTimeout(r, 100));
    assert(seenMsg.slice(before).some((t) => t.indexOf('input_audio_buffer.append') >= 0), 'http send reaches upstream in order');
    await once(relay, 'POST', '/aliyun/poll?id=' + sid, auth, '{}'); // 取走剩下的回显
    const t0 = Date.now();
    const pollWait = once(relay, 'POST', '/aliyun/poll?id=' + sid, auth, '{}');
    await new Promise((r) => setTimeout(r, 300));
    await once(relay, 'POST', '/aliyun/send?id=' + sid, auth, JSON.stringify([JSON.stringify({ type: 'ping' })]));
    const waited = JSON.parse((await pollWait).body);
    const took = Date.now() - t0;
    assert(waited.events.length >= 1 && took >= 250 && took < 3000, 'long poll waits, then returns as soon as an event arrives (' + took + 'ms)');
    // send 带 wait：转发完顺便返回事件（插件每路只留一个请求在路上）
    const t1 = Date.now();
    const combo = await once(relay, 'POST', '/aliyun/send?id=' + sid + '&wait=1000', auth, JSON.stringify([JSON.stringify({ type: 'ping' })]));
    const comboBody = JSON.parse(combo.body);
    assert(combo.status === 200 && Array.isArray(comboBody.events) && comboBody.events.length >= 1 && Date.now() - t1 < 1500, 'send with wait returns events in the same request');
    const t2 = Date.now();
    const empty = JSON.parse((await once(relay, 'POST', '/aliyun/send?id=' + sid + '&wait=300', auth, '[]')).body);
    const tookEmpty = Date.now() - t2;
    assert(Array.isArray(empty.events) && empty.events.length === 0 && tookEmpty >= 250 && tookEmpty < 1500, 'send with wait and nothing queued returns after the wait (' + tookEmpty + 'ms)');
    const zero = JSON.parse((await once(relay, 'POST', '/aliyun/send?id=' + sid + '&wait=0', auth, '[]')).body);
    assert(Array.isArray(zero.events), 'wait=0 returns at once');
    const wrongId = await once(relay, 'POST', '/aliyun/poll?id=nope', auth, '{}');
    assert(wrongId.status === 404, 'unknown session is 404');
    const closed = await once(relay, 'POST', '/aliyun/close?id=' + sid, auth, '{}');
    const afterClose = await once(relay, 'POST', '/aliyun/poll?id=' + sid, auth, '{}');
    assert(closed.status === 200 && afterClose.status === 404, 'close removes the session');

    // 请求日志：每个请求一行，不带参数 / 请求体 / 密钥，IP 只留前两段
    await new Promise((r) => setTimeout(r, 200));
    const files = fs.readdirSync(logDir);
    const today = 'relay-' + new Date().toISOString().slice(0, 10) + '.log';
    assert(files.indexOf(today) >= 0, 'log file is named by UTC day ' + files.join(','));
    const lines = fs.readFileSync(pathLib.join(logDir, today), 'utf8').trim().split('\n');
    const okLine = lines.find((l) => / POST \/aliyun\/send 200 /.test(l));
    const badLine = lines.find((l) => / POST \/aliyun\/open 401 /.test(l));
    const wsBad = lines.find((l) => / WS \/aliyun 401 /.test(l));
    assert(okLine && /^\d{4}-\d\d-\d\dT[\d:.]+Z POST \/aliyun\/send 200 \d+ms ip=127\.0\.\*\.\* err=-$/.test(okLine), 'normal request line: ' + okLine);
    assert(badLine && /err=bad relay key$/.test(badLine), 'error request line: ' + badLine);
    assert(wsBad && /ip=127\.0\.\*\.\*/.test(wsBad), 'websocket upgrade is logged: ' + wsBad);
    const all = lines.join('\n');
    assert(!/secret|sk-aliyun|wrong|id=|wait=|input_audio_buffer|AAAA|session\.update/.test(all), 'no keys, query strings or bodies in the log');
    console.log('sample ok line:  ' + okLine + '\nsample bad line: ' + badLine);

    // 只留 7 天：放几份旧文件，清理后 6 天前的还在、7 天前的被删
    const dayAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    ['relay-' + dayAgo(6) + '.log', 'relay-' + dayAgo(7) + '.log', 'relay-' + dayAgo(30) + '.log', 'other.txt'].forEach((n) => fs.writeFileSync(pathLib.join(logDir, n), 'x\n'));
    relay.reqLog.sweep();
    const left = fs.readdirSync(logDir).sort();
    assert(left.indexOf('relay-' + dayAgo(6) + '.log') >= 0 && left.indexOf('relay-' + dayAgo(7) + '.log') < 0 && left.indexOf('relay-' + dayAgo(30) + '.log') < 0 && left.indexOf('other.txt') >= 0, 'keeps 7 days (today + 6), removes older, leaves other files: ' + left.join(','));
    // 换天：用假时钟写到「明天」，自动换新文件
    const tomorrow = new Date(Date.now() + 86400000);
    const fake = makeRequestLog(logDir, { now: () => tomorrow });
    fake.request('GET', '/health', 200, 1, '1.2.*.*', '');
    fake.close();
    await new Promise((r) => setTimeout(r, 100));
    assert(fs.existsSync(pathLib.join(logDir, 'relay-' + tomorrow.toISOString().slice(0, 10) + '.log')), 'a new day goes to a new file');
    const offLog = makeRequestLog('off');
    offLog.request('GET', '/x', 200, 1, '-', '');
    assert(offLog.dir === '', 'LOG_DIR=off disables logging');
  } finally {
    // Node 自带的 http 客户端会保持空闲连接，不关掉的话 server.close 永远等不到
    try { relay.hub.stop(); } catch (e) {}
    upSockets.forEach((s) => { try { s.destroy(); } catch (e) {} });
    [relay, upstream].forEach((s) => { try { s.closeAllConnections(); } catch (e) {} });
    await new Promise((r) => relay.close(r));
    await new Promise((r) => upstream.close(r));
  }
  if (process.exitCode) process.exit(process.exitCode);
  console.log('relay tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
