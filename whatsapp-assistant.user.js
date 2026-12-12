// ==UserScript==
// @name         WhatsApp 发送翻译助手（中文→外语）
// @namespace    rely-whatsapp-translator
// @version      1.9.7
// @description  在 WhatsApp 网页版输入中文，自动翻译成英文/其他语言再发送；对方发来的外语自动在原文下方显示中文译文；AI 分析客户级别并给出回复建议；一键生成 PI 形式发票；语音通话可同声传译（默认关闭）。
// @match        https://web.whatsapp.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      translate.googleapis.com
// @connect      edge.microsoft.com
// @connect      api-edge.cognitive.microsofttranslator.com
// @connect      api.deepseek.com
// @connect      api.openai.com
// @connect      *
// @require      https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js
// @require      https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js
// @run-at       document-start
// @inject-into  page
// @updateURL    https://raw.githubusercontent.com/wangsiyuan4124-cloud/whatsapp-assistant/main/whatsapp-assistant.user.js
// @downloadURL  https://raw.githubusercontent.com/wangsiyuan4124-cloud/whatsapp-assistant/main/whatsapp-assistant.user.js
// ==/UserScript==

(function () {
  'use strict';

  /* ---------------- 通话同传：尽早钩住 WebRTC（功能关闭时不改音轨） ---------------- */
  let rtcApi = null;
  function pageWin() {
    try {
      if (typeof unsafeWindow !== 'undefined' && unsafeWindow) return unsafeWindow;
    } catch (e) { /* 沙箱里没有 unsafeWindow */ }
    return (typeof window !== 'undefined') ? window : globalThis;
  }
  function installRtcHook() {
    const root = pageWin();
    if (!root) return;
    try {
      if (root.__watRtcHookV1) { rtcApi = root.__watRtcHookV1; return; }
    } catch (e) { /* ignore */ }
    const OrigPC = root.RTCPeerConnection || root.webkitRTCPeerConnection;
    if (typeof OrigPC !== 'function') return;
    const api = {
      hooked: true,
      pcs: new Set(),
      own: new WeakSet(),
      onMic: null,
      onRemoteTrack: null,
      rawGetUserMedia: null,
      makeOwn(cfg) {
        const pc = new OrigPC(cfg);
        api.own.add(pc);
        return pc;
      },
    };
    function WatPC() {
      const pc = new OrigPC(...arguments);
      if (api.own.has(pc)) return pc;
      api.pcs.add(pc);
      try {
        pc.addEventListener('track', (ev) => {
          try { if (api.onRemoteTrack) api.onRemoteTrack(pc, ev); } catch (err) { /* ignore */ }
        });
      } catch (err) { /* ignore */ }
      try {
        pc.addEventListener('connectionstatechange', () => {
          try {
            if (pc.connectionState === 'closed') api.pcs.delete(pc);
          } catch (e2) { /* ignore */ }
        });
      } catch (err) { /* ignore */ }
      return pc;
    }
    WatPC.prototype = OrigPC.prototype;
    try { Object.setPrototypeOf(WatPC, OrigPC); } catch (e) { /* ignore */ }
    try {
      if (typeof OrigPC.generateCertificate === 'function') WatPC.generateCertificate = OrigPC.generateCertificate.bind(OrigPC);
    } catch (e) { /* ignore */ }
    try { WatPC.toString = function () { return OrigPC.toString(); }; } catch (e) { /* ignore */ }
    root.RTCPeerConnection = WatPC;
    if (root.webkitRTCPeerConnection) root.webkitRTCPeerConnection = WatPC;
    try {
      const md = root.navigator && root.navigator.mediaDevices;
      const origGum = md && md.getUserMedia;
      if (typeof origGum === 'function') {
        const bound = origGum.bind(md);
        api.rawGetUserMedia = bound;
        const wrapped = function (constraints) {
          let next = constraints;
          try { next = speakerMicConstraints(constraints); } catch (err) { next = constraints; }
          const args = next === constraints ? arguments : [next];
          return Promise.resolve(bound.apply(md, args)).then((stream) => {
            try { if (api.onMic) api.onMic(stream); } catch (err) { /* ignore */ }
            // WhatsApp 网页版通话要麦克风时（16kHz 单声道），同传打开就换成插件的「虚拟麦克风」；
            // 同传关着或出错时 mapMic 返回空，WhatsApp 拿到的就是原来的麦克风
            try {
              if (api.mapMic && isVoipMicRequest(constraints)) {
                const mapped = api.mapMic(stream, constraints);
                if (mapped) return Promise.resolve(mapped).then((m) => m || stream, () => stream);
              }
            } catch (err) { /* 出错就用原麦克风 */ }
            return stream;
          });
        };
        try { wrapped.toString = function () { return origGum.toString(); }; } catch (e) { /* ignore */ }
        md.getUserMedia = wrapped;
      }
    } catch (e) { /* 没有 mediaDevices 也不影响文字翻译 */ }
    // WhatsApp 网页版通话不用 WebRTC 音轨：对方的声音由音频处理器 voip-shared-buffer-playback-processor 接到扬声器。
    // 这里记下每个 AudioWorkletNode 的处理器名，它接到扬声器时通知同传模块「另接一路」出来做字幕（不影响播放）。
    try {
      const OrigAWN = root.AudioWorkletNode;
      if (typeof OrigAWN === 'function') {
        const WatAWN = function (ctx, name, opts) {
          const node = new OrigAWN(ctx, name, opts);
          try { node.__watName = String(name || ''); } catch (e2) { /* ignore */ }
          return node;
        };
        WatAWN.prototype = OrigAWN.prototype;
        try { Object.setPrototypeOf(WatAWN, OrigAWN); } catch (e2) { /* ignore */ }
        root.AudioWorkletNode = WatAWN;
      }
      const AN = root.AudioNode && root.AudioNode.prototype;
      if (AN && typeof AN.connect === 'function') {
        const origConnect = AN.connect;
        api.rawConnect = origConnect;
        AN.connect = function (dest) {
          const r = origConnect.apply(this, arguments);
          try {
            if (this.__watName && /playback/i.test(this.__watName) && dest && this.context && dest === this.context.destination) {
              api.lastPlayback = this; // 同传在通话中途才打开时，也能找到它出字幕
              if (api.onPlayback) api.onPlayback(this);
            }
          } catch (e2) { /* ignore */ }
          return r;
        };
      }
    } catch (e) { /* 没有 Web Audio 也不影响文字翻译 */ }
    try {
      Object.defineProperty(root, '__watRtcHookV1', { value: api, enumerable: false, configurable: true, writable: true });
    } catch (e) {
      try { root.__watRtcHookV1 = api; } catch (e2) { /* ignore */ }
    }
    rtcApi = api;
    try {
      const loc = root.location;
      if (loc && (loc.protocol === 'file:' || loc.hostname === 'localhost')) root.__WAT_RTC__ = api;
    } catch (e) { /* ignore */ }
  }
  try { installRtcHook(); } catch (e) { rtcApi = null; }

  /* ---------------- 配置 ---------------- */
  const LANGS = [
    ['en', 'English 英语'],
    ['es', 'Español 西班牙语'],
    ['ar', 'العربية 阿拉伯语'],
    ['ru', 'Русский 俄语'],
    ['uk', 'Українська 乌克兰语'],
    ['fr', 'Français 法语'],
    ['pt', 'Português 葡萄牙语'],
    ['vi', 'Tiếng Việt 越南语'],
    ['th', 'ไทย 泰语'],
    ['id', 'Indonesia 印尼语'],
    ['tr', 'Türkçe 土耳其语'],
    ['fa', 'فارسی 波斯语'],
    ['ur', 'اردو 乌尔都语'],
    ['uz', 'Oʻzbek 乌兹别克语'],
    ['kk', 'Қазақ 哈萨克语'],
    ['de', 'Deutsch 德语'],
    ['ja', '日本語 日语'],
    ['ko', '한국어 韩语'],
  ];
  // 微软接口的语言代码与谷歌个别不同
  const MS_CODE = { 'zh-CN': 'zh-Hans', 'zh': 'zh-Hans' };

  const store = {
    get(k, d) { try { const v = GM_getValue(k); return v === undefined ? d : v; } catch (e) { return d; } },
    set(k, v) { try { GM_setValue(k, v); } catch (e) {} },
  };

  /* ---------------- 插件日志 ----------------
   * 出问题时在 ⚙ 设置 →「日志」里点「复制日志」发给开发者。只记事件和错误：
   * UTC 时间、级别、模块（translate / ai / pi / vehicle / call / ui）、事件名、错误信息、stack 前 5 行、耗时、插件版本。
   * 绝不记聊天正文、AI 回复正文、密钥 / token、客户姓名、完整电话号码（最多留后 4 位）。
   * 只留最近 500 条，存在 Tampermonkey 的本地存储里（刷新不丢）。写日志出错一律吞掉，不影响主功能。 */
  const LOG_KEY = 'watLog';
  const LOG_MAX = 500;
  const PLUGIN_VERSION = (() => { try { return String(GM_info.script.version || ''); } catch (e) { return ''; } })();
  function logSecretNames() {
    const out = [];
    try { const n = getChatName(); if (n) out.push(n); } catch (e) {}
    try { Object.keys(store.get('chatLangs', {}) || {}).slice(0, 300).forEach((n) => out.push(n)); } catch (e) {}
    return out.filter((n) => n && n.length >= 2).sort((a, b) => b.length - a.length);
  }
  function scrubLog(v, max) {
    let t = String(v == null ? '' : v);
    try { logSecretNames().forEach((n) => { t = t.split(n).join('<客户>'); }); } catch (e) {}
    t = t.replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g, '***@$1')
      .replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
      .replace(/\b(Bearer|Basic)\s+[^\s"',]+/gi, '$1 ***')
      .replace(/(\b(?:api[_-]?key|key|k|token|secret|password|passwd|authorization)["']?\s*[=:]\s*["']?)[^&\s"',}]+/gi, '$1***')
      .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, '***')
      .replace(/\+?\d[\d\s()-]{5,}\d/g, (m) => { const d = m.replace(/\D/g, ''); return d.length >= 7 ? '***' + d.slice(-4) : m; });
    max = max || 300;
    return t.length > max ? t.slice(0, max) + '…' : t;
  }
  function scrubLogData(d, depth) {
    if (d == null || typeof d === 'number' || typeof d === 'boolean') return d;
    if (typeof d === 'string') return scrubLog(d, 160);
    if ((depth || 0) > 3) return '…';
    if (Array.isArray(d)) return d.slice(0, 30).map((x) => scrubLogData(x, (depth || 0) + 1));
    const o = {};
    Object.keys(d).slice(0, 40).forEach((k) => { o[k] = scrubLogData(d[k], (depth || 0) + 1); });
    return o;
  }
  function readLog() {
    try { const a = GM_getValue(LOG_KEY); return Array.isArray(a) ? a.slice() : []; } catch (e) { return []; }
  }
  // 统一的写日志函数。info: { msg, err, ms, data }。同一条错误 10 秒内重复出现只累加次数（断网时不刷屏）。
  function watLog(level, mod, event, info) {
    try {
      info = info || {};
      const err = info.err;
      const e = { t: new Date().toISOString(), lv: level || 'info', m: mod || 'ui', ev: String(event || ''), v: PLUGIN_VERSION };
      const msg = info.msg != null ? info.msg : (err ? (err.message || String(err)) : '');
      if (msg) e.msg = scrubLog(msg);
      if (err && err.stack) e.stack = String(err.stack).split('\n').slice(0, 5).map((x) => scrubLog(x, 200)).join('\n');
      const ms = info.ms != null ? info.ms : (err && err.ms);
      if (ms != null && isFinite(ms)) e.ms = Math.round(ms);
      if (info.data) e.data = scrubLogData(info.data);
      const arr = readLog();
      const last = arr[arr.length - 1];
      if (last && last.lv === e.lv && last.m === e.m && last.ev === e.ev && last.msg === e.msg && Date.parse(e.t) - Date.parse(last.t2 || last.t) < 10000) {
        last.n = (last.n || 1) + 1;
        last.t2 = e.t;
        if (e.ms != null) last.ms = e.ms;
      } else {
        arr.push(e);
      }
      if (arr.length > LOG_MAX) arr.splice(0, arr.length - LOG_MAX);
      GM_setValue(LOG_KEY, arr);
    } catch (x) { /* 写日志出错不能影响主功能 */ }
  }
  // 提示文字 → 模块（toast 统一写日志时用；调用处也可以直接指定）
  function logModFor(msg) {
    const t = String(msg || '');
    if (/通话|同传|中转|阿里云|百炼|OpenAI|临时密钥/.test(t)) return 'call';
    if (/PI|发票|银行|公章|编号|提取/.test(t)) return 'pi';
    if (/车型|资料|照片|视频|介绍|导入|添加失败/.test(t)) return 'vehicle';
    if (/翻译|输入框|发送按钮/.test(t)) return 'translate';
    if (/AI|DeepSeek|分析|学习|草稿|话术/.test(t)) return 'ai';
    return 'ui';
  }
  function browserVersion() {
    try {
      const ua = navigator.userAgent || '';
      const m = ua.match(/Edg\/[\d.]+/) || ua.match(/Chrome\/[\d.]+/) || ua.match(/Firefox\/[\d.]+/) || ua.match(/Version\/[\d.]+.*Safari/);
      return (m ? m[0] : 'unknown') + ' / ' + (navigator.platform || '');
    } catch (e) { return 'unknown'; }
  }
  function logLine(e) {
    return e.t + (e.t2 ? '~' + e.t2.slice(11) : '') + ' ' + String(e.lv).toUpperCase().padEnd(5) + ' [' + e.m + '] ' + e.ev +
      (e.n > 1 ? ' ×' + e.n : '') + (e.ms != null ? ' ' + e.ms + 'ms' : '') + (e.msg ? ' | ' + e.msg : '') +
      (e.data ? ' | ' + JSON.stringify(e.data) : '') + (e.stack ? '\n    ' + e.stack.split('\n').join('\n    ') : '') + '  (v' + e.v + ')';
  }
  function logText() {
    const arr = readLog();
    return ['WhatsApp 助手日志', '插件版本：' + PLUGIN_VERSION, '浏览器：' + browserVersion(), '复制时间：' + new Date().toISOString(), '条数：' + arr.length + '（最多保留 ' + LOG_MAX + ' 条）', '----']
      .concat(arr.map(logLine)).join('\n');
  }
  function clearLog() { try { GM_setValue(LOG_KEY, []); } catch (e) {} }
  const settings = {
    get defaultLang() { return store.get('defaultLang', 'en'); },
    set defaultLang(v) { store.set('defaultLang', v); },
    get autoSend() { return store.get('autoSend', true); },
    set autoSend(v) { store.set('autoSend', v); },
    get engine() { return store.get('engine', 'ai'); }, // ai：发送用 DeepSeek 翻译；接收翻译始终用谷歌/微软
    set engine(v) { store.set('engine', v); },
    get enabled() { return store.get('enabled', true); },
    set enabled(v) { store.set('enabled', v); },
    get autoIn() { return store.get('autoIn', true); },
    set autoIn(v) { store.set('autoIn', v); },
    chatLangs() { return store.get('chatLangs', {}); },
  };

  /* ---------------- 翻译接口 ---------------- */
  function request(opts) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest(Object.assign({
        timeout: 10000,
        onload: (r) => (r.status >= 200 && r.status < 300) ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status)),
        onerror: () => reject(new Error('网络错误')),
        ontimeout: () => reject(new Error('请求超时')),
      }, opts));
    });
  }

  async function googleTranslate(text, to) {
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&sl=auto&tl=' +
      encodeURIComponent(to) + '&q=' + encodeURIComponent(text);
    const data = JSON.parse(await request({ method: 'GET', url }));
    const out = (data[0] || []).map((seg) => seg[0] || '').join('');
    if (!out) throw new Error('谷歌返回为空');
    return { text: out, from: data[2] || '' };
  }

  let msToken = null, msTokenAt = 0;
  async function microsoftTranslate(text, to) {
    if (!msToken || Date.now() - msTokenAt > 8 * 60 * 1000) {
      msToken = (await request({ method: 'GET', url: 'https://edge.microsoft.com/translate/auth' })).trim();
      msTokenAt = Date.now();
    }
    const url = 'https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=' +
      encodeURIComponent(MS_CODE[to] || to);
    const data = JSON.parse(await request({
      method: 'POST', url,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + msToken },
      data: JSON.stringify([{ Text: text }]),
    }));
    const out = data && data[0] && data[0].translations && data[0].translations[0] && data[0].translations[0].text;
    if (!out) throw new Error('微软返回为空');
    return { text: out, from: (data[0].detectedLanguage || {}).language || '' };
  }

  // 首选引擎失败时自动换另一个
  async function translate(text, to) {
    const order = settings.engine === 'microsoft'
      ? [microsoftTranslate, googleTranslate]
      : [googleTranslate, microsoftTranslate];
    let lastErr;
    for (const fn of order) {
      try { return await fn(text, to); } catch (e) { lastErr = e; if (fn === microsoftTranslate) msToken = null; }
    }
    throw lastErr || new Error('翻译失败');
  }

  /* ---------------- 发送翻译：AI（DeepSeek）结合上下文翻译 + 术语表 ---------------- */
  // 术语表：每行「中文 = 英文译法 | 西语译法」，西语部分可省略
  function glossary() {
    return String(store.get('glossary', '') || '').split('\n').map((l) => {
      const m = l.match(/^\s*([^=＝#]+?)\s*[=＝]\s*(.+?)\s*$/);
      if (!m) return null;
      const [en, es] = m[2].split(/\s*[|｜]\s*/);
      return { zh: m[1], en: en || '', es: es || '' };
    }).filter((g) => g && (g.en || g.es));
  }
  // 机器翻译前，先把术语换成目标语言的说法（只支持英语、西语）
  function applyGlossary(text, lang) {
    const key = lang === 'es' ? 'es' : lang === 'en' ? 'en' : '';
    if (!key) return text;
    let out = text;
    glossary().filter((g) => g[key]).sort((a, b) => b.zh.length - a.zh.length)
      .forEach((g) => { out = out.split(g.zh).join(' ' + g[key] + ' '); });
    return out.replace(/ {2,}/g, ' ').trim();
  }
  const langName = (code) => ((LANGS.find(([c]) => c === code) || [])[1] || code);

  async function aiTranslateOut(text, lang) {
    const gl = glossary();
    const conv = readConversation(8);
    const system = [
      '你是专业的外贸汽车销售翻译。把销售写的中文消息翻译成「' + langName(lang) + '」，在 WhatsApp 上直接发给客户。客户在中美洲和加勒比地区，聊的是汽车生意。',
      '【要求】',
      '1. 意思必须忠实：不增加、不删除信息；严格保留人称和谁对谁做什么（我/你/我们、给/要、问/答），问句仍然是问句。不要自己加价格、优惠、承诺或客套话。',
      '2. 用母语者在 WhatsApp 上自然的说法，不要逐字直译，不要中式英语；可以调整语序和句式。英语用美式说法，西班牙语用拉美说法。',
      '3. 汽车行业用当地常用词，例如：二手车 = used car（西语 carro usado / vehículo usado），落地价 = landed price，定金 = deposit，现车 = in stock。',
      '4. 聊天记录只用来理解上下文（指代、车型、话题），不要翻译它，也不要替销售回答客户。',
      '5. 保留原文的换行、数字、型号和表情。',
      '6. 只输出译文本身，不要引号、不要解释、不要中文。',
      gl.length ? '【术语表（必须按这里的译法）】\n' + gl.map((g) => '- ' + g.zh + '：' + [g.en && '英语 ' + g.en, g.es && '西语 ' + g.es].filter(Boolean).join('；')).join('\n') : '',
    ].filter(Boolean).join('\n');
    const user = (conv.length ? '【最近的聊天记录（只作参考）】\n' + conv.map((m) => m.from + '：' + m.text.slice(0, 300)).join('\n') + '\n\n' : '') +
      '【要翻译的中文】\n' + text;
    const res = await callDeepSeek([{ role: 'system', content: system }, { role: 'user', content: user }], 600, { json: false, timeout: 15000 });
    const out = res.text.trim().replace(/^(译文|翻译|Translation)\s*[:：]\s*/i, '').replace(/^["“'「]([\s\S]*)["”'」]$/, '$1').trim();
    if (!out || res.truncated) throw new Error('AI 没有返回完整译文');
    if (hasChinese(out)) throw new Error('AI 译文里还有中文');
    return out;
  }

  // 发送用的翻译：选了 AI 且填了 Key 就用 AI，失败自动换谷歌/微软
  let noKeyTipShown = false;
  async function translateOut(text, lang) {
    if (settings.engine === 'ai') {
      if (store.get('dsKey', '')) {
        try { return { text: await aiTranslateOut(text, lang), via: 'AI' }; } catch (e) {
          const r = await translate(applyGlossary(text, lang), lang);
          return { text: r.text, via: '机器', note: 'AI 翻译失败（' + e.message + '），已改用谷歌/微软翻译' };
        }
      }
      const r = await translate(applyGlossary(text, lang), lang);
      const note = noKeyTipShown ? '' : '没有填 DeepSeek Key，已用谷歌翻译（在 ⚙ 设置里填 Key 后可用 AI 翻译）';
      noKeyTipShown = true;
      return { text: r.text, via: '机器', note };
    }
    const r = await translate(applyGlossary(text, lang), lang);
    return { text: r.text, via: '机器' };
  }

  /* ---------------- WhatsApp 页面元素 ---------------- */
  const hasChinese = (s) => /[\u3400-\u9fff\uf900-\ufaff]/.test(s);

  function getInput() {
    return document.querySelector('#main footer div[contenteditable="true"]');
  }
  function getInputText(el) {
    return (el.innerText || '').replace(/\u00a0/g, ' ').replace(/\n{2,}/g, '\n').trim();
  }
  function getChatName() {
    const h = document.querySelector('#main header span[dir="auto"]') ||
              document.querySelector('#main header span[title]');
    return h ? (h.getAttribute('title') || h.textContent || '').trim() : '';
  }
  // 每个聊天的回复语言：手动设置 > 根据对方消息自动识别 > 默认
  const autoLangs = {};
  function getChatLang() {
    const name = getChatName();
    const map = settings.chatLangs();
    return (name && (map[name] || autoLangs[name])) || settings.defaultLang;
  }
  function setChatLang(lang) {
    const name = getChatName();
    if (name) {
      const map = settings.chatLangs();
      map[name] = lang;
      store.set('chatLangs', map);
    } else {
      settings.defaultLang = lang;
    }
  }

  function selectAllIn(el) {
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // 用"粘贴"方式替换输入框内容（WhatsApp 的编辑器能正确识别），失败再用 insertText
  async function replaceInputText(el, text) {
    selectAllIn(el);
    await sleep(40); // 等编辑器同步选区，否则会追加而不是替换
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    } catch (e) { /* ignore */ }
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    await sleep(30);
    if (norm(getInputText(el)) === norm(text)) return true;

    selectAllIn(el);
    await sleep(40);
    document.execCommand('insertText', false, text);
    await sleep(30);
    return norm(getInputText(el)) === norm(text);
  }

  function clickSend() {
    const icon = document.querySelector(
      '#main footer span[data-icon="send"], #main footer span[data-icon="wds-ic-send-filled"], #main footer span[data-icon*="send"]'
    );
    const btn = (icon && icon.closest('button')) ||
      document.querySelector('#main footer button[aria-label="Send"], #main footer button[aria-label="发送"], #main footer button[aria-label="傳送"]');
    if (btn) { btn.click(); return true; }
    if (icon) { icon.click(); return true; }
    // 兜底：模拟回车
    const el = getInput();
    if (!el) return false;
    bypassNextEnter = true;
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    return true;
  }

  /* ---------------- 核心流程 ---------------- */
  let busy = false;
  let dragging = null; // 正在拖动工具栏
  let bypassNextEnter = false;
  let lastTranslated = ''; // 已翻译过的内容，回车时不再重复翻译
  let lastZh = '';         // lastTranslated 对应的中文原文（学习用）
  let lastFilled = null;   // 最近一次「填入」的 AI 稿 { text, chat, at }（学习用：对比你改后实际发出的）

  async function translateInput(andSend) {
    const el = getInput();
    if (!el || busy) return;
    const original = getInputText(el);
    if (!original) return;
    const lang = getChatLang();
    busy = true;
    ui.setBusy(true);
    const tStart = Date.now();
    try {
      const res = await translateOut(original, lang);
      if (res.note && /失败/.test(res.note)) watLog('warn', 'translate', 'ai-fallback', { msg: res.note, ms: Date.now() - tStart, data: { lang: lang } });
      if (getInputText(el) !== original) { toast('输入内容已改变，已取消本次翻译', true); return; }
      if (!(await replaceInputText(el, res.text))) { toast('无法写入输入框，请刷新页面后重试', true); return; }
      lastTranslated = getInputText(el);
      lastZh = original;
      if (andSend) {
        await sleep(120);
        if (!clickSend()) toast('未找到发送按钮，请手动按回车', true);
        else if (res.note) toast(res.note);
      } else {
        toast((res.note ? res.note + '。' : '') + '已翻译为 ' + lang.toUpperCase() + '（' + res.via + '），检查后按回车发送');
      }
    } catch (e) {
      toast('翻译失败：' + e.message + '（原文未发送）', true, { err: e, mod: 'translate', ev: 'send-translate', ms: Date.now() - tStart });
    } finally {
      busy = false;
      ui.setBusy(false);
    }
  }

  document.addEventListener('keydown', (e) => {
    if (!settings.enabled) return;
    const el = getInput();
    if (!el || !el.contains(e.target)) return;
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return; // 中文输入法选词时的回车不拦截

    // Ctrl/⌘ + Enter：只翻译不发送
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault(); e.stopImmediatePropagation();
      translateInput(false);
      return;
    }
    if (e.shiftKey || e.altKey) return; // Shift+Enter 换行
    if (bypassNextEnter) { bypassNextEnter = false; return; }
    if (busy) { e.preventDefault(); e.stopImmediatePropagation(); return; }

    // 回车：含中文且开启了自动模式 → 翻译后发送
    const cur = getInputText(el);
    if (settings.autoSend && hasChinese(cur) && cur !== lastTranslated) {
      e.preventDefault(); e.stopImmediatePropagation();
      translateInput(true);
    }
  }, true);

  // 学习用：消息真正发出时（回车没被上面拦下、或点了发送按钮），记下发出的内容
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    const el = getInput();
    if (el && el.contains(e.target)) recordSentFromInput();
  }, true);
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest && e.target.closest('#main footer button, #main footer [role="button"]');
    if (!btn) return;
    if (btn.querySelector('[data-icon*="send"]') || /^(Send|发送|傳送)$/.test(btn.getAttribute('aria-label') || '')) recordSentFromInput();
  }, true);

  /* ---------------- 选中对方消息 → 翻译成中文 ---------------- */
  const chip = document.createElement('div');
  chip.id = 'wat-chip';
  document.documentElement.appendChild(chip);
  let chipText = '';

  document.addEventListener('mouseup', (e) => {
    if (chip.contains(e.target)) return;
    setTimeout(() => {
      const sel = window.getSelection();
      const text = sel ? sel.toString().trim() : '';
      const main = document.querySelector('#main');
      const footer = document.querySelector('#main footer');
      if (!text || !main || !sel.anchorNode || !main.contains(sel.anchorNode) ||
          (footer && footer.contains(sel.anchorNode)) || text.length > 3000) {
        chip.style.display = 'none';
        return;
      }
      chipText = text;
      const r = sel.getRangeAt(0).getBoundingClientRect();
      chip.textContent = '译成中文';
      chip.className = 'wat-chip-btn';
      chip.style.left = Math.max(8, Math.min(window.innerWidth - 120, r.left)) + 'px';
      chip.style.top = Math.max(8, r.top - 34) + 'px';
      chip.style.display = 'block';
    }, 10);
  });
  chip.addEventListener('mousedown', (e) => e.preventDefault());
  chip.addEventListener('click', async () => {
    if (chip.className !== 'wat-chip-btn') { chip.style.display = 'none'; return; }
    chip.textContent = '翻译中…';
    try {
      const res = await translate(chipText, 'zh-CN');
      chip.className = 'wat-chip-result';
      chip.textContent = res.text + (res.from ? '  〔' + res.from + '〕' : '');
      // 顺便提示：对方语言可设为本聊天的发送语言
      const base = (res.from || '').split('-')[0];
      if (base && base !== 'zh' && LANGS.some(([c]) => c === base) && base !== getChatLang()) {
        const btn = document.createElement('button');
        btn.textContent = '本聊天改用该语言回复';
        btn.onclick = (ev) => { ev.stopPropagation(); setChatLang(base); ui.refresh(); chip.style.display = 'none'; toast('本聊天发送语言已设为 ' + base.toUpperCase()); };
        chip.appendChild(document.createElement('br'));
        chip.appendChild(btn);
      }
    } catch (e) {
      chip.className = 'wat-chip-result';
      chip.textContent = '翻译失败：' + e.message;
    }
  });

  /* ---------------- 对方消息自动翻译成中文（显示在原文下方） ---------------- */
  const trCache = new Map();     // 原文 -> {text, from} 或 {err, at}
  const pending = new Set();
  const queue = [];
  let running = 0;
  const MAX_PARALLEL = 2;

  // 主要是中文、或者没有文字（纯表情/数字）的消息不翻译
  function needsTranslate(text) {
    const letters = (text.match(/\p{L}/gu) || []).length;
    if (!letters) return false;
    const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
    return cjk / letters < 0.3;
  }

  function isIncoming(row, mainRect) {
    if (row.classList.contains('message-in') || row.querySelector('.message-in, [data-icon="tail-in"]')) return true;
    if (row.classList.contains('message-out') || row.querySelector('.message-out, [data-icon="tail-out"]')) return false;
    const c = row.querySelector('[data-testid="msg-container"]');
    if (!c) return false;
    const r = c.getBoundingClientRect();
    return (r.left - mainRect.left) < (mainRect.right - r.right);
  }

  function getMsgTextSpan(row) {
    const spans = row.querySelectorAll('.copyable-text [data-testid="selectable-text"], .copyable-text span.selectable-text');
    for (const s of spans) {
      if (s.closest('[data-testid="quoted-message"], [role="button"]')) continue; // 跳过引用回复里被引用的那条
      return s;
    }
    return null;
  }

  function trBoxOf(span) {
    const host = span.parentElement;
    return host && host.parentElement ? host.parentElement.querySelector(':scope > .wat-tr') : null;
  }

  function renderTr(span, text, res) {
    const host = span.parentElement;
    if (!host || !host.parentElement) return;
    let box = trBoxOf(span);
    if (!box) {
      box = document.createElement('div');
      box.className = 'wat-tr';
      host.insertAdjacentElement('afterend', box);
    }
    box.dataset.src = text;
    box.dataset.kind = res.ai ? 'ai' : res.err ? 'err' : 'mt';
    box.textContent = res.err ? '（翻译失败，稍后自动重试）' : res.text;
    box.classList.toggle('wat-tr-err', !!res.err);
    box.classList.toggle('wat-tr-ai', !!res.ai);
  }

  /* ---------- 对方消息的 AI 翻译：先显示机器翻译，AI 结果回来后替换 ---------- */
  // 只翻每个聊天最近 AI_IN_RECENT 条客户消息；多条合成一次请求；结果存起来，不重复翻
  const AI_IN_RECENT = 20, AI_IN_BATCH = 8, AI_IN_CACHE_MAX = 600;
  const aiInOn = () => store.get('aiIn', true) && !!store.get('dsKey', '');
  let aiTrStore = null;
  const aiTr = {
    all() { if (!aiTrStore) aiTrStore = store.get('aiTrCache', {}) || {}; return aiTrStore; },
    get(t) { return aiTr.all()[t]; },
    put(pairs) {
      const all = aiTr.all();
      pairs.forEach(([t, zh]) => { delete all[t]; all[t] = zh; });
      const keys = Object.keys(all);
      keys.slice(0, Math.max(0, keys.length - AI_IN_CACHE_MAX)).forEach((k) => delete all[k]);
      store.set('aiTrCache', all);
    },
  };
  const aiErr = new Map();   // 原文 -> 失败时间（2 分钟后再试）
  const aiPending = new Set();
  let aiQueue = [];          // { text, chat }
  let aiTimer = null, aiRunning = false, aiBackoffUntil = 0;

  function aiEnqueue(text, chat) {
    if (aiPending.has(text) || aiTr.get(text) || text.length > 1500) return;
    const e = aiErr.get(text);
    if (e && Date.now() - e < 120000) return;
    aiPending.add(text);
    aiQueue.push({ text, chat });
    if (!aiTimer) aiTimer = setTimeout(aiFlush, 600);
  }

  async function aiFlush() {
    aiTimer = null;
    if (aiRunning) return;
    const chat = getChatName();
    // 切换了聊天：别的聊天的排队消息先丢掉，回到那个聊天时会重新排队
    aiQueue.filter((q) => q.chat !== chat).forEach((q) => aiPending.delete(q.text));
    aiQueue = aiQueue.filter((q) => q.chat === chat);
    if (!aiQueue.length || !aiInOn()) { aiQueue.forEach((q) => aiPending.delete(q.text)); aiQueue = []; return; }
    if (Date.now() < aiBackoffUntil) { aiTimer = setTimeout(aiFlush, aiBackoffUntil - Date.now()); return; }
    const batch = aiQueue.splice(0, AI_IN_BATCH);
    aiRunning = true;
    const tAi = Date.now();
    try {
      const got = await aiTranslateIn(batch.map((q) => q.text), chat);
      const ok = [];
      batch.forEach((q, i) => { if (got[i]) ok.push([q.text, got[i]]); else aiErr.set(q.text, Date.now()); });
      if (ok.length) aiTr.put(ok);
    } catch (e) {
      batch.forEach((q) => aiErr.set(q.text, Date.now()));
      watLog('warn', 'translate', 'recv-translate', { err: e, ms: Date.now() - tAi, data: { engine: 'ai', count: batch.length } });
      aiBackoffUntil = Date.now() + 60000; // 出错（余额不足、网络等）先停 1 分钟，避免反复请求
    } finally {
      batch.forEach((q) => aiPending.delete(q.text));
      aiRunning = false;
      scanIncoming();
      if (aiQueue.length && !aiTimer) aiTimer = setTimeout(aiFlush, 300);
    }
  }

  async function aiTranslateIn(texts, chatName) {
    const gl = glossary();
    const conv = readConversation(12);
    const system = [
      '你是外贸汽车销售的翻译助手。把客户发来的 WhatsApp 消息翻译成简体中文，给中国销售看。客户在中美洲和加勒比地区，聊的是汽车生意。',
      '【要求】',
      '1. 忠实原文，逐句翻译，严格保留人称和谁对谁做什么（I/you/we、给/要、问/答），问句仍然是问句。不要总结、不要加建议、不要替销售回答。',
      '2. 结合聊天上下文理解指代、车型和数字。数字的单位能从上下文确定时，可以在括号里简短补充，例如「80（指 8 万公里）是上限」。',
      '3. 客户的拼写错误和缩写按本意翻译（如 ti → to、milage → mileage、pls → please），不用指出。',
      '4. 译文要像中国人说话一样自然，不要翻译腔。',
      '5. 原文有歧义时，按最可能的意思翻译，再在括号里用一句话注明另一种理解。',
      gl.length ? '【术语表（外语译成中文时用左边的中文说法）】\n' + gl.map((g) => '- ' + [g.en, g.es].filter(Boolean).join(' / ') + ' → ' + g.zh).join('\n') : '',
      '6. 只输出 JSON：{"items":[{"id":1,"zh":"中文译文"}]}，id 和下面的编号一一对应，每条都要有。',
    ].filter(Boolean).join('\n');
    const user = (conv.length ? '【最近的聊天记录（只作参考，不要翻译）】\n' + convText(conv, chatName) + '\n\n' : '') +
      '【需要翻译的客户消息】\n' + texts.map((t, i) => (i + 1) + '. ' + t).join('\n');
    const { json } = await callDeepSeek([{ role: 'system', content: system }, { role: 'user', content: user }], 1500, { timeout: 30000 });
    const items = (json && Array.isArray(json.items)) ? json.items : [];
    return texts.map((t, i) => {
      const it = items.find((x) => Number(x && x.id) === i + 1);
      const zh = it && String(it.zh || '').trim();
      return zh && hasChinese(zh) ? zh : '';
    });
  }

  function pump() {
    while (running < MAX_PARALLEL && queue.length) {
      const text = queue.shift();
      running++;
      const t0 = Date.now();
      translate(text, 'zh-CN')
        .then((res) => { trCache.set(text, res); })
        .catch((e) => {
          trCache.set(text, { err: true, at: Date.now() });
          // 对方消息翻译失败：只记原因和耗时，不记消息原文（10 秒内同样的错误只累加次数）
          watLog('warn', 'translate', 'recv-translate', { err: e, ms: Date.now() - t0, data: { engine: 'machine' } });
        })
        .finally(() => { running--; pending.delete(text); scanIncoming(); pump(); });
    }
  }

  function scanIncoming() {
    const main = document.querySelector('#main');
    if (!main) return;
    const on = settings.enabled && settings.autoIn;
    main.querySelectorAll('.wat-tr').forEach((b) => { b.style.display = on ? '' : 'none'; });
    if (!on) return;
    const mainRect = main.getBoundingClientRect();
    let lastInText = '';
    const useAi = aiInOn();
    const toTranslate = [];
    main.querySelectorAll('[data-testid^="conv-msg-"], .message-in').forEach((row) => {
      if (!isIncoming(row, mainRect)) return;
      const span = getMsgTextSpan(row);
      if (!span) return;
      const text = (span.innerText || '').trim();
      if (!text || text.length > 3000) return;
      if (/\p{L}/u.test(text)) lastInText = text; // 纯表情不算
      if (!needsTranslate(text)) return;
      toTranslate.push(text);
      const cached = trCache.get(text);
      if (cached && cached.err && Date.now() - cached.at > 30000) trCache.delete(text);
      const c = trCache.get(text);
      const aiText = useAi && aiTr.get(text);
      // 显示优先级：AI 译文 > 机器译文 > 失败提示
      const show = aiText ? { text: aiText, ai: true } : c;
      if (show) {
        const box = trBoxOf(span);
        const kind = show.ai ? 'ai' : show.err ? 'err' : 'mt';
        if (!box || box.dataset.src !== text || box.dataset.kind !== kind) renderTr(span, text, show);
      }
      // 机器翻译照常进行（用来识别客户语言，也是 AI 失败时的兜底）
      if (!c && !pending.has(text)) { pending.add(text); queue.push(text); }
    });
    if (useAi) {
      const chat = getChatName();
      [...new Set(toTranslate)].slice(-AI_IN_RECENT).forEach((t) => aiEnqueue(t, chat));
    }
    // 按对方最新一条消息的语言，自动设定本聊天的回复语言（手动选过的不覆盖）
    const last = lastInText && trCache.get(lastInText);
    const base = last && last.from ? last.from.split('-')[0] : '';
    const name = getChatName();
    if (name && base && base !== 'zh' && LANGS.some(([c]) => c === base) && !settings.chatLangs()[name] &&
        autoLangs[name] !== base) {
      autoLangs[name] = base;
      ui.refresh();
    }
    pump();
  }

  let scanTimer = null;
  function watchIncomingDom() {
    // document-start 时 body 可能还没有；等 DOM 再观察，避免整段脚本中断
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', watchIncomingDom, { once: true });
      return;
    }
    new MutationObserver(() => {
      if (scanTimer) return;
      scanTimer = setTimeout(() => { scanTimer = null; scanIncoming(); }, 300);
    }).observe(document.body, { childList: true, subtree: true });
  }
  watchIncomingDom();

  /* ---------------- 悬浮控制条 ---------------- */
  const style = document.createElement('style');
  style.textContent = `
  #wat-bar{position:fixed;z-index:10004;display:none;align-items:center;gap:6px;padding:4px 8px;
    background:#fff;color:#111;border:1px solid #d1d7db;border-radius:16px;font:12px/1.4 system-ui,"Microsoft YaHei",sans-serif;
    box-shadow:0 2px 8px rgba(0,0,0,.12)}
  #wat-bar select{font:inherit;border:1px solid #d1d7db;border-radius:8px;padding:1px 2px;background:#fff;color:#111;max-width:150px}
  #wat-bar label{display:flex;align-items:center;gap:3px;cursor:pointer;white-space:nowrap}
  #wat-bar button{white-space:nowrap;font:inherit;border:0;border-radius:10px;padding:2px 8px;background:#25d366;color:#fff;cursor:pointer}
  #wat-bar button:disabled{opacity:.5;cursor:default}
  #wat-handle{cursor:move;user-select:none;padding:0 2px}
  #wat-bar.mini > :not(#wat-handle):not(#wat-min){display:none !important}
  #wat-bar.in-panel{flex-wrap:wrap;border-radius:0;border:0;border-bottom:1px solid #e9edef;box-shadow:none;padding:8px 14px;box-sizing:border-box}
  #wat-bar.in-panel #wat-handle,#wat-bar.in-panel #wat-min{display:none}
  .wp-slot{flex:none}
  #wat-bar .wat-off{background:#8696a0}
  #wat-toast{position:fixed;z-index:10000;right:16px;bottom:16px;max-width:360px;white-space:pre-wrap;
    background:#111b21;color:#fff;padding:8px 14px;border-radius:10px;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;
    box-shadow:0 4px 14px rgba(0,0,0,.25);display:none}
  #wat-toast.err{background:#c62828}
  .wat-tr{direction:ltr;text-align:left;unicode-bidi:plaintext;margin-top:4px;padding-top:4px;border-top:1px dashed rgba(0,0,0,.18);color:#027eb5;font-size:.93em;line-height:1.45;white-space:pre-wrap;word-break:break-word}
  .wat-tr::before{content:"译：";color:#8696a0}
  .wat-tr.wat-tr-err{color:#c62828}
  .wat-tr.wat-tr-ai::before{content:"译(AI)："}
  .wat-lv{display:inline-block;font:500 11px/1.5 system-ui,"Microsoft YaHei",sans-serif;padding:0 6px;border-radius:6px;margin-left:6px;vertical-align:middle}
  .wat-lv.big{font-size:13px;padding:2px 8px;margin-left:0}
  .wat-lv-A{background:#d9fdd3;color:#0b6b3a}.wat-lv-B{background:#dbeefc;color:#0b4f7c}.wat-lv-C{background:#fdf0cc;color:#7a5200}.wat-lv-D{background:#e9edef;color:#54656f}
  html.wat-docked #app{width:calc(100% - var(--wat-pw)) !important;max-width:calc(100% - var(--wat-pw)) !important;overflow:hidden !important}
  html.wat-docked #app > div{width:100% !important;min-width:0 !important}
  #wat-panel{position:fixed;z-index:10002;display:none;flex-direction:column;right:0;top:0;bottom:0;width:var(--wat-pw);box-sizing:border-box;background:#fff;color:#111b21;
    border-left:1px solid #d1d7db;font:13px/1.55 system-ui,"Microsoft YaHei",sans-serif}
  #wat-panel .wp-head{padding:12px 14px 8px;margin:0;border-bottom:1px solid #e9edef}
  #wat-panel .wp-body{flex:1;overflow:auto;padding:10px 14px 16px}
  .wr-draft,.wr-ask{width:100%;box-sizing:border-box;border:1px solid #d1d7db;border-radius:8px;padding:6px 8px;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;resize:vertical}
  .wr-thread{max-height:240px;overflow:auto;display:flex;flex-direction:column;gap:6px;margin-bottom:6px}
  .wr-me{align-self:flex-end;background:#d9fdd3;border-radius:8px;padding:4px 8px;max-width:85%}
  .wr-ai{align-self:flex-start;background:#f0f2f5;border-radius:8px;padding:4px 8px;max-width:85%}
  .wr-err{color:#c62828}
  .wr-quick{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px}
  #wat-panel button.chip{background:#f0f2f5;color:#3b4a54;border-radius:12px;padding:2px 8px;font-size:11px}
  .wr-input{display:flex;gap:6px;align-items:flex-end}
  #wat-panel button:disabled{opacity:.5;cursor:default}
  #wat-panel button,#wat-settings button{white-space:nowrap;font:inherit;font-size:12px;border:0;border-radius:8px;padding:3px 10px;background:#25d366;color:#fff;cursor:pointer}
  #wat-panel button.sec,#wat-settings button.sec{background:#e9edef;color:#3b4a54}
  .wp-head{display:flex;align-items:center;gap:8px;margin-bottom:8px}.wp-head b{font-size:14px}
  .wp-sub{color:#667781;font-size:12px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #wat-panel .wp-x,#wat-settings .wp-x{background:none;color:#667781;font-size:18px;padding:0 4px}
  .wp-tags{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
  .wp-tag{display:inline-block;background:#f0f2f5;color:#3b4a54;border-radius:6px;padding:0 6px;font-size:11px}
  .wp-reason{margin-top:6px;color:#3b4a54}
  .wp-sec{margin:12px 0 4px;color:#667781;font-size:12px}
  .wp-known .ok{color:#0b6b3a}.wp-missing{margin-top:4px}.wp-missing .warn{color:#b26a00}
  .wp-sug{border:1px solid #e9edef;border-radius:8px;padding:8px;margin-bottom:8px}
  .wp-goal{color:#667781;font-size:12px}.wp-reply{margin:4px 0;white-space:pre-wrap}.wp-zh{color:#027eb5;font-size:12px}
  .wp-btns{display:flex;gap:6px;margin-top:6px}.wp-foot{display:flex;gap:6px;margin-top:12px;flex-wrap:wrap}
  .wp-muted{color:#8696a0;font-size:12px}
  #wat-settings{position:fixed;inset:0;z-index:10006;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.35)}
  .ws-card{width:520px;max-width:92vw;max-height:88vh;overflow:auto;background:#fff;color:#111b21;border-radius:12px;padding:16px 18px;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif}
  .ws-card label{display:block;margin:10px 0 4px;color:#3b4a54;font-size:12px}
  .ws-card label.ws-inline{display:flex;align-items:center;gap:6px}
  .ws-card input[type=password],.ws-card input[type=text],.ws-card textarea{width:100%;box-sizing:border-box;border:1px solid #d1d7db;border-radius:8px;padding:6px 8px;font:12px/1.5 system-ui,"Microsoft YaHei",sans-serif;resize:vertical}
  .ws-pb{max-height:220px;overflow:auto;border:1px solid #e9edef;border-radius:8px;padding:4px}
  .ws-pbi{display:flex;gap:6px;align-items:flex-start;padding:4px;border-bottom:1px solid #f0f2f5}
  .ws-pbt{flex:1;font-size:12px}
  .pi-ed .pi-f{display:block;margin:4px 0}.pi-ed .pi-f > span{display:block;font-size:11px;color:#667781}
  .pi-ed .pi-row{display:flex;gap:8px}.pi-ed .pi-f.half{flex:1;min-width:0}
  .pi-in{width:100%;box-sizing:border-box;border:1px solid #d1d7db;border-radius:6px;padding:4px 6px;font:12px/1.4 system-ui,"Microsoft YaHei",sans-serif;background:#fff;color:#111b21;resize:vertical}
  .pi-in.pi-miss{background:#fff4d6;border-color:#e8c46a}
  .pi-item{border:1px solid #e9edef;border-radius:8px;padding:6px 8px;margin-bottom:6px}
  .pi-item-h{display:flex;justify-content:space-between;align-items:center}
  .pi-total{margin:8px 0;padding:6px 10px;background:#0f2a44;color:#fff;border-radius:6px;font-weight:600;text-align:right}
  .pi-actions button{font-size:13px !important;padding:5px 12px !important}
  #wat-pi-modal{position:fixed;inset:0;z-index:10007;display:none;background:rgba(17,27,33,.75);overflow:auto;padding:16px 0}
  #wat-pi-modal .pim-bar{display:flex;justify-content:center;gap:16px;align-items:center;color:#fff;margin-bottom:10px;font:13px system-ui,"Microsoft YaHei",sans-serif}
  #wat-pi-modal .pim-bar button{border:0;border-radius:8px;padding:4px 14px;background:#fff;color:#111b21;cursor:pointer}
  .ws-pi{margin-top:4px}
  .ws-tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid #e9edef;padding-bottom:8px;margin-bottom:4px}
  #wat-settings button.ws-tab{background:#f0f2f5;color:#3b4a54}#wat-settings button.ws-tab.on{background:#0f2a44;color:#fff}
  .ws-save{position:sticky;bottom:-16px;background:#fff;padding:8px 0}
  #wat-panel button.wp-back{background:#f0f2f5;color:#3b4a54;padding:3px 10px}
  .wp-tabs{display:flex;gap:0;border-bottom:1px solid #e9edef;flex:none;padding:0 14px}
  #wat-panel button.wp-tab{background:none;color:#667781;border-radius:0;padding:8px 14px;font-size:13px;border-bottom:2px solid transparent}
  #wat-panel button.wp-tab.on{color:#0f2a44;font-weight:600;border-bottom-color:#25d366}
  #wat-panel .wp-body.ask{display:flex;flex-direction:column;overflow:hidden;padding-bottom:10px}
  .ask-top{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px;flex:none}
  .ask-title{font-weight:600;color:#3b4a54;margin:2px 0 4px;flex:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ask-attach{align-items:center;gap:6px;background:#e7f3ff;color:#0b4f7c;border-radius:8px;padding:4px 8px;margin-bottom:6px;font-size:12px;flex:none}
  .ask-ctx{font-size:11px;color:#3b6b47;margin-bottom:3px}
  .ask-hist{display:flex;align-items:center;gap:6px;border:1px solid #e9edef;border-radius:8px;padding:8px;margin-bottom:6px;cursor:pointer}
  .ask-hist.on{border-color:#25d366;background:#f4fff6}
  .ask-hist-main{flex:1;min-width:0}.ask-hist-t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #wat-panel .ask-hist button.ws-close{color:#8696a0;font-size:12px}
  .ask-thread{flex:1;overflow:auto;display:flex;flex-direction:column;gap:8px;padding:4px 0 8px}
  .ask-me{align-self:flex-end;background:#d9fdd3;border-radius:10px;padding:6px 10px;max-width:88%;white-space:pre-wrap}
  .ask-ai{align-self:flex-start;background:#f0f2f5;border-radius:10px;padding:8px 10px;max-width:94%;white-space:pre-wrap}
  .ask-reply{margin-top:8px;background:#fff;border:1px solid #d1d7db;border-radius:8px;padding:6px 8px}
  .ask-input{display:flex;gap:6px;align-items:flex-end;flex:none;border-top:1px solid #e9edef;padding-top:8px}
  .ask-input textarea{flex:1;box-sizing:border-box;border:1px solid #d1d7db;border-radius:8px;padding:6px 8px;font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;resize:none}
  .wp-status{padding:6px 14px;border-bottom:1px solid #e9edef;font-size:12px;flex:none}
  .wp-status .ws-line{display:flex;align-items:center;gap:6px;color:#54656f}
  .wp-status .ws-line.ok{color:#0b6b3a}.wp-status .ws-line.busy{color:#027eb5}.wp-status .ws-line.warn{color:#9a6700}
  .wp-status .ws-line.err{color:#c62828;background:#fdecea;border-radius:6px;padding:3px 6px;margin-top:3px}
  #wat-panel button.ws-close{background:none;color:#c62828;padding:0 4px;margin-left:auto;font-size:14px}
  .pi-warn{background:#fff4d6;border:1px solid #e8c46a;border-radius:8px;padding:6px 8px;margin:6px 0;font-size:12px}
  #wat-chip{position:fixed;z-index:10000;display:none;max-width:420px;padding:6px 10px;border-radius:10px;
    font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.2);cursor:pointer;white-space:pre-wrap}
  #wat-chip.wat-chip-btn{background:#25d366;color:#fff}
  #wat-chip.wat-chip-result{background:#fffbe6;color:#111;border:1px solid #e8d48a}
  #wat-chip button{margin-top:4px;font:inherit;border:0;border-radius:8px;padding:2px 8px;background:#25d366;color:#fff;cursor:pointer}
  #wat-callbox{position:fixed;z-index:10005;right:16px;bottom:72px;width:min(380px,calc(100vw - 32px));max-height:45vh;overflow:auto;box-sizing:border-box;
    background:rgba(17,27,33,.92);color:#e9edef;border-radius:12px;padding:8px 12px 10px;font:13px/1.45 system-ui,"Microsoft YaHei",sans-serif;
    box-shadow:0 6px 24px rgba(0,0,0,.28)}
  html.wat-docked #wat-callbox{right:0;bottom:0;width:var(--wat-pw);max-height:40vh;border-radius:12px 12px 0 0}
  #wat-callbox .hd{display:flex;gap:8px;align-items:center}
  #wat-callbox .hd b{font-size:13px;white-space:nowrap}
  #wat-callbox .st{flex:1;font-size:12px;color:#d1d7db;text-align:right;overflow:hidden;text-overflow:ellipsis}
  #wat-callbox .hd button{font:inherit;font-size:12px;border:0;border-radius:6px;padding:0 6px;background:#2a3942;color:#e9edef;cursor:pointer;line-height:20px}
  #wat-callbox.mini{width:auto;max-width:min(380px,calc(100vw - 32px));padding:4px 8px}
  html.wat-docked #wat-callbox.mini{width:var(--wat-pw)}
  #wat-callbox.mini .tip,#wat-callbox.mini .row,#wat-callbox.mini .lab,#wat-callbox.mini .orig,#wat-callbox.mini .out{display:none}
  #wat-callbox.mini .sub{margin-top:2px;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #wat-callbox.mini .st{display:none}
  #wat-callbox .tip{margin-top:4px;font-size:12px;color:#ffe08a}
  #wat-callbox .row{display:flex;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap}
  #wat-callbox select{font:inherit;border:0;border-radius:6px;padding:2px 4px;background:#2a3942;color:#e9edef}
  #wat-callbox .sub{margin-top:6px;font-size:16px;line-height:1.4;color:#fff;white-space:pre-wrap}
  #wat-callbox .out{margin-top:4px;font-size:14px;color:#7dffb3;white-space:pre-wrap}
  #wat-callbox .orig{margin-top:2px;font-size:12px;color:#aebac1;white-space:pre-wrap}
  #wat-callbox .lab{color:#8696a0;font-size:11px}
  @media (prefers-color-scheme: dark){
    #wat-bar{background:#202c33;color:#e9edef;border-color:#3b4a54}
    #wat-bar select{background:#2a3942;color:#e9edef;border-color:#3b4a54}
    .wat-tr{color:#53bdeb;border-top-color:rgba(255,255,255,.2)}
  }`;
  document.documentElement.appendChild(style);

  const bar = document.createElement('div');
  bar.id = 'wat-bar';
  bar.innerHTML = `
    <span id="wat-handle" title="按住拖动工具栏；双击恢复默认位置">🌐</span>
    <select id="wat-lang" title="本聊天发送语言（每个聊天单独记忆）">${LANGS.map(([c, n]) => `<option value="${c}">${n}</option>`).join('')}</select>
    <label title="开启后：输入含中文时按回车，自动翻译并发送"><input type="checkbox" id="wat-auto">回车自动翻译发送</label>
    <label title="对方发来的外语消息，在原文下方自动显示中文译文"><input type="checkbox" id="wat-in">对方消息译中文</label>
    <select id="wat-engine" title="发送翻译引擎。AI：结合聊天上下文、说法更地道（需要 DeepSeek Key，失败自动换谷歌）。对方消息的中文译文始终用谷歌/微软"><option value="ai">AI 翻译</option><option value="google">谷歌</option><option value="microsoft">微软</option></select>
    <label title="WhatsApp 网页语音通话：把您说的中文翻成客户的语言说给对方听，并把对方的话显示成中文字幕。默认关闭，不影响文字翻译。请戴耳机。"><input type="checkbox" id="wat-call">通话同传</label>
    <button id="wat-analyze" title="AI 分析当前客户的级别并给出回复建议" style="background:#027eb5">分析客户</button>
    <button id="wat-set" title="设置（API Key、价格表、话术库）" style="background:#8696a0">⚙</button>
    <button id="wat-go" title="只翻译不发送（快捷键 Ctrl+Enter）">翻译</button>
    <button id="wat-power" title="暂停/启用翻译助手">开</button>
    <button id="wat-min" title="收起/展开工具栏" style="background:#e9edef;color:#3b4a54">–</button>`;
  document.documentElement.appendChild(bar);

  const $ = (id) => bar.querySelector('#' + id);
  const toastEl = document.createElement('div');
  toastEl.id = 'wat-toast';
  document.documentElement.appendChild(toastEl);
  let toastTimer;
  // 错误提示统一写日志：extra = { err, mod, ev, ms }（都可省略；模块按提示文字判断）
  function toast(msg, isErr, extra) {
    if (isErr) {
      try { watLog('error', (extra && extra.mod) || logModFor(msg), (extra && extra.ev) || 'notice', { msg: msg, err: extra && extra.err, ms: extra && extra.ms }); } catch (e) {}
    }
    try { if (typeof panelNotice === 'function' && panelNotice(msg, isErr)) return; } catch (e) { /* 面板还没初始化 */ }
    toastEl.textContent = msg;
    toastEl.className = isErr ? 'err' : '';
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, isErr ? 5000 : 3000);
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const ui = {
    lastChat: null,
    refresh() {
      $('wat-lang').value = getChatLang();
      $('wat-auto').checked = settings.autoSend;
      $('wat-in').checked = settings.autoIn;
      $('wat-in').disabled = !settings.enabled;
      $('wat-engine').value = settings.engine;
      const on = settings.enabled;
      $('wat-power').textContent = on ? '开' : '关';
      $('wat-power').className = on ? '' : 'wat-off';
      $('wat-auto').disabled = !on;
      $('wat-go').disabled = !on || busy;
    },
    setBusy(b) { $('wat-go').disabled = b || !settings.enabled; $('wat-go').textContent = b ? '翻译中…' : '翻译'; },
    position() {
      const slot = document.documentElement.classList.contains('wat-docked') && document.getElementById('wat-barslot');
      if (slot) {
        // 三栏模式：工具栏放在右栏顶部，不挡聊天
        const sr = slot.getBoundingClientRect();
        bar.classList.add('in-panel');
        bar.classList.remove('mini');
        bar.style.display = 'flex';
        bar.style.width = sr.width + 'px';
        bar.style.left = sr.left + 'px';
        bar.style.top = sr.top + 'px';
        const hh = bar.offsetHeight + 'px';
        if (slot.style.height !== hh) slot.style.height = hh;
      } else {
        const footer = document.querySelector('#main footer');
        if (!footer) { bar.style.display = 'none'; return; }
        bar.classList.remove('in-panel');
        bar.classList.toggle('mini', !!store.get('barMin', false));
        bar.style.width = '';
        bar.style.display = 'flex';
        if (dragging) return;
        const pos = store.get('barPos', null);
        let left, top;
        if (pos) {
          left = window.innerWidth - pos.r - bar.offsetWidth;
          top = window.innerHeight - pos.b - bar.offsetHeight;
        } else {
          const r = footer.getBoundingClientRect();
          left = r.right - bar.offsetWidth - 12;
          top = r.top - bar.offsetHeight - 6;
        }
        bar.style.left = Math.min(Math.max(0, left), window.innerWidth - bar.offsetWidth) + 'px';
        bar.style.top = Math.min(Math.max(0, top), window.innerHeight - bar.offsetHeight) + 'px';
      }
      const chat = getChatName();
      if (chat !== ui.lastChat) { ui.lastChat = chat; ui.refresh(); }
    },
  };

  $('wat-lang').addEventListener('change', (e) => { setChatLang(e.target.value); toast('本聊天发送语言：' + e.target.value.toUpperCase()); });
  $('wat-auto').addEventListener('change', (e) => { settings.autoSend = e.target.checked; });
  $('wat-in').addEventListener('change', (e) => { settings.autoIn = e.target.checked; scanIncoming(); });
  $('wat-engine').addEventListener('change', (e) => { settings.engine = e.target.value; msToken = null; });
  $('wat-go').addEventListener('click', () => translateInput(false));
  $('wat-analyze').addEventListener('click', () => analyzeCurrent(false));
  $('wat-set').addEventListener('click', () => openSettings());
  $('wat-power').addEventListener('click', () => { settings.enabled = !settings.enabled; ui.refresh(); scanIncoming(); toast(settings.enabled ? '翻译助手已启用' : '翻译助手已暂停'); });


  /* ======================================================================
   *  客户分析（DeepSeek）
   * ==================================================================== */
  const DEFAULT_BIZ = '我们是奇瑞威麟（Chery RELY）汽车出口经销商。主要市场：中美洲和加勒比（伯利兹、多米尼加、巴拿马、洪都拉斯、萨尔瓦多、尼加拉瓜、阿鲁巴、库拉索等）。主推车型：R8 等。客户既有个人买家，也有当地经销商。广告里不写价格，引导客户私信询价。';
  const DEFAULT_RULES = [
    'A 马上成交：1～2 周内可能下单。信号：问了具体车型、价格、运到当地的落地价、付款方式、交期；给了收货地址或公司信息；主动说要付款/定车。',
    'B 有明确需求：在比价，需要跟进。信号：问了车型和价格，但没谈付款和时间；或经销商在问批量价、合作条件。',
    'C 初步了解：刚看完广告来问问。信号：只发了 "Price?"、"More info" 之类，没有回答我方追问。',
    'D 无效：同行、骚扰、明显买不起、答非所问，或很久不回复。',
  ].join('\n');
  const SEED_PLAYBOOK = [
    ['首次咨询', "Hi! Thanks for your interest in the Chery RELY. To give you the best price, may I know which country you're in and whether it's for personal use or for your business?"],
    ['首次咨询', "Hello! Thanks for reaching out 😊 Which model are you interested in, and which city would you like it delivered to?"],
    ['只问价格', "Good question! The price depends on the version and the delivery port. Which version do you prefer and which city are you in? Then I can send you an accurate landed price."],
    ['只问价格', "Sure! Before I send the quote — are you looking for 1 unit or more? We have special pricing for dealers and fleet orders."],
    ['嫌贵/比价', "I understand, it's smart to compare. Which model and version are you comparing with? Specs can differ a lot, and I want you to compare like for like."],
    ['嫌贵/比价', "Thanks for being honest. What price did you get elsewhere? Let me check what I can do for you."],
    ['运费/落地价', "We can ship to your nearest port. Which port or city works best for you? I'll calculate the landed cost for you."],
    ['付款', "Which payment method works best for you? Once I know, I'll prepare the details for you."],
    ['经销商合作', "Thanks! We're looking for partners in your area. Could you tell me a bit about your business — do you have a showroom, and how many cars do you sell per month?"],
    ['经销商合作', "For dealer orders we can offer wholesale pricing and spare parts support. How many units are you planning for the first order?"],
    ['不回复跟进-第1天', "Hi! Just checking if you received the info about the car? Happy to answer any questions 😊"],
    ['不回复跟进-第3天', "Hi! We're planning the next shipment. Would you like me to keep a unit for you?"],
    ['不回复跟进-第7天', "Hi, I don't want to bother you — just let me know if you're still interested, or if the timing isn't right. I'm happy to help anytime."],
    ['推进成交', "To prepare your proforma invoice, I just need your full name, city and the version/color you prefer. Shall we go ahead?"],
    ['推进成交', "Would you like a quick video call? I can show you the car in detail."],
  ];
  const PANEL_W = 400;

  const ai = {
    get apiKey() { return store.get('dsKey', ''); },
    set apiKey(v) { store.set('dsKey', v); },
    get biz() { return store.get('bizInfo', DEFAULT_BIZ); },
    set biz(v) { store.set('bizInfo', v); },
    get prices() { return store.get('priceTable', ''); },
    set prices(v) { store.set('priceTable', v); },
    get rules() { return store.get('gradeRules', DEFAULT_RULES); },
    set rules(v) { store.set('gradeRules', v); },
    get autoLabel() { return store.get('autoLabel', true); },
    set autoLabel(v) { store.set('autoLabel', v); },
    playbook() {
      let pb = store.get('playbook', null);
      if (!pb) {
        pb = SEED_PLAYBOOK.map(([scene, text], i) => ({ id: 'seed' + i, scene, text, seed: true, at: 0 }));
        store.set('playbook', pb);
      }
      // 旧版种子里那条带"[按实际付款方式修改]"的付款话术，换成不预设条件的问法
      const old = pb.find((p) => p.id === 'seed7' && /\[按实际/.test(p.text));
      if (old) { old.text = SEED_PLAYBOOK[7][1]; store.set('playbook', pb); }
      return pb;
    },
    savePlaybook(pb) { store.set('playbook', pb); },
    analyses() { return store.get('analyses', {}); },
    saveAnalysis(name, result, fp) {
      const all = ai.analyses();
      all[name] = { level: result.level, result, at: Date.now(), fp: fp || '' };
      store.set('analyses', all);
    },
  };
  const LEVEL_NAME = { A: '马上成交', B: '有需求', C: '了解中', D: '无效' };

  // 读取当前聊天记录（只读已加载到页面上的消息）
  function readConversation(maxMsgs) {
    const main = document.querySelector('#main');
    if (!main) return [];
    const mainRect = main.getBoundingClientRect();
    const out = [];
    main.querySelectorAll('[data-testid^="conv-msg-"], .message-in, .message-out').forEach((row) => {
      if (row.parentElement && row.parentElement.closest('[data-testid^="conv-msg-"]')) return;
      const incoming = isIncoming(row, mainRect);
      const span = getMsgTextSpan(row);
      const pre = row.querySelector('.copyable-text[data-pre-plain-text]');
      const time = pre ? (pre.getAttribute('data-pre-plain-text').match(/^\[([^\]]+)\]/) || [])[1] || '' : '';
      let text = span ? (span.innerText || '').trim() : '';
      if (!text) {
        if (row.querySelector('img[src^="blob:"], [data-icon*="image"]')) text = '[图片]';
        else if (row.querySelector('[data-icon*="audio"], [data-icon*="ptt"], audio')) text = '[语音]';
        else if (row.querySelector('[data-icon*="video"], video')) text = '[视频]';
        else if (row.querySelector('[data-icon*="document"], [data-icon*="doc"]')) text = '[文件]';
        else return;
      }
      out.push({ from: incoming ? '客户' : '我方', time, text: text.slice(0, 1200) });
    });
    return out.slice(-(maxMsgs || 60));
  }

  /* ======================================================================
   *  学习你的回复方式：自动收集你发出的回复 → 总结风格和偏好 → 写建议时参考
   *  数据只存在这台电脑的浏览器里（GM_setValue），格式方便以后导出到后端
   * ==================================================================== */
  const LEARN_MAX = 800, ASKS_MAX = 200, SEEDS_OFF_AT = 30;
  const learn = {
    samples() { return store.get('myReplies', []) || []; },
    saveSamples(l) { store.set('myReplies', l.slice(-LEARN_MAX)); },
    asks() { return store.get('refineAsks', []) || []; },
    profile() { return store.get('styleProfile', null) || { style: '', rules: '', at: 0, n: 0 }; },
    saveProfile(p) { store.set('styleProfile', p); },
  };
  const isMediaText = (t) => /^\[(图片|语音|视频|文件)\]$/.test(t);
  // 客户在我方这条回复之前说的话（最多合并最近 2 条）
  function custBefore(conv, idx) {
    const out = [];
    for (let i = idx - 1; i >= 0 && out.length < 2; i--) {
      if (conv[i].from === '我方') { if (out.length) break; continue; }
      if (!isMediaText(conv[i].text)) out.unshift(conv[i].text);
    }
    return out.join(' / ').slice(0, 400);
  }
  let lastRecord = { text: '', at: 0 };
  // 消息发出的那一刻调用：读输入框里即将发出的内容
  function recordSentFromInput() {
    try {
      const el = getInput();
      const text = el ? getInputText(el) : '';
      const chat = getChatName();
      if (!text || !chat || hasChinese(text) || text.length > 1500) return; // 直接发中文的不算（学的是发给客户的外语）
      if (text === lastRecord.text && Date.now() - lastRecord.at < 3000) return;
      lastRecord = { text, at: Date.now() };
      const conv = readConversation(12);
      const sample = { at: Date.now(), chat, cust: custBefore(conv, conv.length), sent: text, src: 'live' };
      if (text === lastTranslated && lastZh) sample.zh = lastZh.slice(0, 600);
      if (lastFilled && lastFilled.chat === chat && Date.now() - lastFilled.at < 3600000) {
        if (lastFilled.text !== text) sample.ai = lastFilled.text; else sample.aiKept = true;
      }
      lastFilled = null;
      const l = learn.samples(); l.push(sample); learn.saveSamples(l);
    } catch (e) { /* 学习失败不影响发送 */ }
  }
  // 打开聊天时，把页面上已加载的「客户说 → 我方回」补录进来（含手机上发的）
  function harvestHistory() {
    const chat = getChatName();
    if (!chat) return;
    const conv = readConversation(80);
    if (!conv.length) return;
    const l = learn.samples();
    const have = new Set(l.filter((s) => s.chat === chat).map((s) => s.sent));
    const fresh = [];
    conv.forEach((m, i) => {
      if (m.from !== '我方' || isMediaText(m.text) || hasChinese(m.text) || have.has(m.text)) return;
      const cust = custBefore(conv, i);
      if (!cust) return; // 没有上下文的（如开场群发）不收
      fresh.push({ at: Date.now(), chat, cust, sent: m.text, src: 'history' });
      have.add(m.text);
    });
    if (!fresh.length) return;
    // 补录的旧消息排在实时记录前面（实时记录更新、更有价值）
    let at = l.findIndex((s) => s.src === 'live');
    if (at < 0) at = l.length;
    l.splice(at, 0, ...fresh);
    learn.saveSamples(l);
  }
  setInterval(() => { try { harvestHistory(); } catch (e) { /* ignore */ } }, 5000);
  function recordAsk(req) {
    const l = learn.asks(); l.push({ at: Date.now(), chat: getChatName(), text: String(req).slice(0, 300) });
    store.set('refineAsks', l.slice(-ASKS_MAX));
  }

  // 按客户最新的话，找你过去类似情况下的回复（关键词重合度 + 新近程度）
  const STOP = new Set('the and you for are but not have has had this that with what when where your from can will just its our out all any get how was were been they them then than too very also into about would could should please hello thanks thank there here want need some more like know okay yes'.split(' '));
  const words = (s) => new Set((String(s).toLowerCase().match(/\p{L}{3,}/gu) || []).filter((w) => !STOP.has(w)));
  // only：只在这些样本里找（比如只找原样采用的 AI 回复）；不传就排除当前聊天，在全部样本里找
  function similarSamples(conv, chatName, n, only) {
    const lastCust = conv.filter((m) => m.from === '客户' && !isMediaText(m.text)).slice(-3).map((m) => m.text).join(' ');
    const q = words(lastCust);
    const pool = learn.samples().filter((s) => s.cust && s.sent && (only ? only(s) : s.chat !== chatName));
    const scored = pool.map((s, i) => {
      const w = words(s.cust);
      let hit = 0; q.forEach((x) => { if (w.has(x)) hit++; });
      return { s, score: (hit ? hit / Math.sqrt(w.size + 1) : 0) + i / (pool.length * 20) };
    }).sort((a, b) => b.score - a.score);
    return scored.slice(0, n).map((x) => x.s);
  }
  // 交给 AI 的「你的风格」部分
  function styleContext(conv, chatName) {
    const p = learn.profile();
    const parts = [];
    if (p.style.trim()) parts.push('【这位销售本人的回复风格（照这个风格写）】\n' + p.style.trim());
    if (p.rules.trim()) parts.push('【这位销售的长期偏好（必须遵守）】\n' + p.rules.trim().split('\n').filter((x) => x.trim()).map((x) => '- ' + x.replace(/^[-•\s]+/, '')).join('\n'));
    if (conv) {
      // 正面例子：AI 写的、销售一个字没改就发出去的回复（说明这样写是对的）
      const kept = similarSamples(conv, chatName, 3, (s) => s.aiKept);
      const keptSet = new Set(kept);
      const ex = similarSamples(conv, chatName, 6).filter((s) => !keptSet.has(s));
      if (ex.length) parts.push('【这位销售过去在类似情况下的真实回复（学他的语气、长度和推进方式；不要照抄里面的数字和具体条件）】\n' +
        ex.map((s) => '客户：' + s.cust.slice(0, 200) + '\n销售：' + s.sent.slice(0, 400)).join('\n---\n'));
      if (kept.length) parts.push('【AI 写的、销售原样采用发出的回复（说明这种写法他满意，保持这种长度、语气和推进方式）】\n' +
        kept.map((s) => '客户：' + s.cust.slice(0, 200) + '\n采用的回复：' + s.sent.slice(0, 400)).join('\n---\n'));
    }
    const edits = learn.samples().filter((s) => s.ai).slice(-3);
    if (edits.length) parts.push('【AI 写的稿子被销售改过的例子（想想他为什么这样改，避免再犯）】\n' +
      edits.map((s) => 'AI 原稿：' + s.ai.slice(0, 300) + '\n销售改成：' + s.sent.slice(0, 300)).join('\n---\n'));
    return parts.join('\n\n');
  }

  // 「学习我的风格」：把收集到的回复和修改要求交给 AI，总结风格说明和偏好规则
  async function learnStyle() {
    const all = learn.samples();
    if (all.length < 10) throw new Error('收集到的回复还太少（' + all.length + ' 条），多聊几天或打开几个聊过的客户再来');
    const edits = all.filter((s) => s.ai).slice(-20);
    const kept = all.filter((s) => s.aiKept).slice(-20);
    const plain = all.filter((s) => !s.ai && !s.aiKept).slice(-60);
    const asks = learn.asks().slice(-40);
    const old = learn.profile();
    const system = [
      '你在帮一位中国汽车出口销售总结他在 WhatsApp 上回复客户的个人风格，以后 AI 写回复建议时要模仿他。',
      '根据下面他真实发出的回复、他对 AI 稿子的修改（说明他不满意的地方）、他原样采用的 AI 稿（说明他满意的写法）、他提过的修改要求，总结：',
      '1. style：他的回复风格，中文，5～10 条要点。包括句子长短、语气、开头和结尾习惯、是否用表情、怎么提问和推进成交、常用说法（可以引用他的原句片段）。',
      '2. rules：他明确的偏好或禁忌，中文，每条一句，比如「不要用 I understand 开头」。只写有多次证据的，不要把针对某个客户的一次性要求写成规则。',
      '原来已有的总结仅供参考，以新证据为准，可以修改或删除。',
      '只输出 JSON：{"style":"多行文字，每行一条","rules":["规则1","规则2"]}',
    ].join('\n');
    const user = [
      old.style || old.rules ? '【原来的总结】\n' + old.style + '\n规则：\n' + old.rules : '',
      '【他真实发出的回复（客户说 → 他回）】\n' + plain.map((s) => '客户：' + s.cust.slice(0, 150) + '\n他：' + s.sent.slice(0, 300)).join('\n---\n'),
      edits.length ? '【他对 AI 稿子的修改】\n' + edits.map((s) => 'AI：' + s.ai.slice(0, 250) + '\n他改成：' + s.sent.slice(0, 250)).join('\n---\n') : '',
      kept.length ? '【他直接采用、一个字没改就发出去的 AI 稿】\n' + kept.map((s) => '客户：' + s.cust.slice(0, 150) + '\n采用：' + s.sent.slice(0, 300)).join('\n---\n') : '',
      asks.length ? '【他在「和 AI 改一改」里提过的要求】\n' + asks.map((a) => '- ' + a.text).join('\n') : '',
    ].filter(Boolean).join('\n\n');
    const { json } = await callDeepSeek([{ role: 'system', content: system }, { role: 'user', content: user }], 1500, { timeout: 90000 });
    const style = String((json && json.style) || '').trim();
    const rules = Array.isArray(json && json.rules) ? json.rules.map(String).filter((x) => x.trim()).join('\n') : String((json && json.rules) || '');
    if (!style) throw new Error('AI 没有给出总结，请重试');
    const p = { style, rules, at: Date.now(), n: all.length };
    learn.saveProfile(p);
    return p;
  }

  // 公共背景：业务、分级标准、价格与条款、你的风格、话术库、硬规则
  // conv / chatName：传了就附上你在类似情况下的真实回复
  function baseContext(conv, chatName) {
    const realCount = learn.samples().length;
    // 你的真实回复攒够了，通用种子话术就不再交给 AI（你自己收藏的照样保留）
    const pb = ai.playbook().filter((p) => !/\[[^\]]*\]/.test(p.text) && !(p.seed && realCount >= SEEDS_OFF_AT)); // 带方括号备注的话术不交给 AI
    const pbSorted = pb.slice().sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 40);
    const prices = ai.prices.trim();
    const sc = styleContext(conv, chatName);
    return [
      '你是一名资深的外贸汽车销售顾问，帮助中国经销商处理 WhatsApp 客户。',
      '【我方业务】\n' + ai.biz,
      '【客户分级标准】\n' + ai.rules,
      '【价格表与交易条款】\n' + (prices || '（暂无。）'),
      sc,
      pbSorted.length ? '【话术库（参考推进思路，可改写）】\n' + pbSorted.map((p) => '- [' + p.scene + '] ' + p.text).join('\n') : '',
      catalogContext(),
      '【硬规则】',
      '- 价格、优惠、付款方式、定金比例、交期、船期、库存、质保等具体条件，只能来自上面的【我方业务】【价格表与交易条款】【车型资料】，或者聊天记录里我方已经说过的内容。没有依据的一律不要写，改为向客户提问或说明会尽快确认。车型参数只能来自【车型资料】，标了「待确认」的不要给数字。',
      '- 回复用客户使用的语言，像 WhatsApp 聊天一样简短自然。',
      '- 回复要像这位销售本人写的：长度、语气、用词贴近他的真实回复。不要用 "I understand!"、"Great question!"、"Thanks for reaching out" 这类客服腔开头，除非他自己常这样写。',
    ].filter(Boolean).join('\n\n');
  }
  function convText(conv, chatName) {
    return '客户：' + (chatName || '未知') + '\n聊天记录（按时间顺序）：\n' +
      conv.map((m) => (m.time ? '[' + m.time + '] ' : '') + m.from + '：' + m.text).join('\n');
  }

  function buildPrompt(conv, chatName) {
    const system = baseContext(conv, chatName) + '\n\n' + [
      '【本次任务：分析客户并给出回复建议】',
      '1. 只根据聊天内容判断，没提到的信息填"未知"，不要猜。',
      '2. 只给 1 条你认为此刻最合适的建议回复（不超过 60 个单词），要推进一个具体目标：补齐缺失信息、消除顾虑或推进成交。如果最后一条是我方发的、客户还没回，就给跟进话术。',
      '2.1 建议必须接着聊天的最新进展往下走：客户已经回答过的问题不要再问，我方已经发过的话不要重复或换个说法再发；最重要的是回应客户最新的一条消息。',
      '3. 只输出 JSON，不要任何其他文字。格式：',
      '{"level":"A|B|C|D","customer_type":"个人|经销商|未知","language":"客户语言，如 English/Español",' +
        '"reason":"一句话中文理由","known":{"国家":"","车型":"","数量":"","预算":"","付款方式":"","购买时间":""},' +
        '"missing":["还缺的关键信息，中文"],"suggestions":[{"scene":"场景，中文","goal":"这条回复的目的，中文","reply":"客户语言的回复原文","reply_zh":"中文意思"}],' +
        '"next_followup":{"when":"建议跟进时间，如 明天上午","action":"中文，跟进做什么"}}',
    ].join('\n');
    return { system, user: convText(conv, chatName) };
  }

  // opts.json=false：普通文字回答（AI 助手用）；默认要求 JSON
  function deepSeekOnce(messages, maxTokens, json, timeout) {
    return new Promise((resolve, reject) => {
      const body = { model: 'deepseek-chat', messages, temperature: json ? 0.4 : 0.3, max_tokens: maxTokens || 1500 };
      if (json) body.response_format = { type: 'json_object' };
      GM_xmlhttpRequest({
        method: 'POST',
        url: 'https://api.deepseek.com/chat/completions',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ai.apiKey },
        data: JSON.stringify(body),
        timeout: timeout || 120000,
        onload: (r) => {
          if (r.status === 401) return reject(new Error('API Key 不正确，请在设置里检查'));
          if (r.status === 402) return reject(new Error('DeepSeek 账户余额不足，请充值'));
          if (r.status === 429) return reject(new Error('请求太频繁，请稍等几秒再试'));
          if (r.status < 200 || r.status >= 300) return reject(new Error('DeepSeek 返回错误 HTTP ' + r.status));
          try {
            const data = JSON.parse(r.responseText);
            resolve({ txt: String((data.choices[0].message && data.choices[0].message.content) || ''), finish: data.choices[0].finish_reason });
          } catch (e) { reject(new Error('DeepSeek 返回的数据格式不对')); }
        },
        onerror: () => reject(new Error('连不上 DeepSeek，请检查网络')),
        ontimeout: () => reject(new Error('DeepSeek 响应超时，请重试')),
      });
    });
  }
  function parseJsonLoose(txt) {
    const t = String(txt || '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
    try { return JSON.parse(t); } catch (e) { /* 继续尝试 */ }
    const m = t.match(/\{[\s\S]*\}/);
    if (m) { try { return JSON.parse(m[0]); } catch (e) { /* ignore */ } }
    return null;
  }
  async function callDeepSeek(messages, maxTokens, opts) {
    const t0 = Date.now();
    try {
      return await callDeepSeekInner(messages, maxTokens, opts);
    } catch (e) {
      try { e.ms = Date.now() - t0; } catch (x) {}
      watLog('warn', 'ai', 'deepseek-fail', { err: e, ms: Date.now() - t0 });
      throw e;
    }
  }
  async function callDeepSeekInner(messages, maxTokens, opts) {
    const json = !(opts && opts.json === false);
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) { // 偶尔返回空内容或格式不对，自动重试一次
      const { txt, finish } = await deepSeekOnce(messages, maxTokens, json, opts && opts.timeout);
      if (!json) {
        if (txt.trim()) return { text: txt, raw: txt, truncated: finish === 'length' };
        lastErr = new Error('AI 没有返回内容，请重试');
        continue;
      }
      const obj = parseJsonLoose(txt);
      if (obj) return { json: obj, raw: txt };
      lastErr = new Error(finish === 'length' ? 'AI 回答太长被截断了，请把问题拆小一点' : 'AI 返回的内容无法解析，请重试');
    }
    throw lastErr;
  }


  function normalizeResult(r) {
    r = r || {};
    const lv = String(r.level || '').trim().toUpperCase().charAt(0);
    r.level = 'ABCD'.includes(lv) && lv ? lv : 'C';
    r.known = r.known && typeof r.known === 'object' ? r.known : {};
    r.missing = Array.isArray(r.missing) ? r.missing : [];
    r.suggestions = Array.isArray(r.suggestions) ? r.suggestions.filter((s) => s && s.reply).slice(0, 1) : [];
    r.next_followup = r.next_followup || {};
    return r;
  }

  /* ---------- 自动加入 WhatsApp Business 列表（A/B/C/D） ---------- */
  // 聊天顶部的「添加到列表」按钮；加过列表后它会显示列表名（如「A 马上成交」）
  function findListButton() {
    const cands = [...document.querySelectorAll('#main header [role="button"], #main header button')];
    return cands.find((b) => /添加到列表|加入列表|Add to list|列表|list/i.test(b.getAttribute('aria-label') || '')) ||
      cands.find((b) => /^\s*[ABCD](\s|级)/.test(b.innerText || ''));
  }
  const menuEl = () => document.querySelector('[role="menu"]');
  async function openListMenu() {
    const btn = findListButton();
    if (!btn) return null;
    if (!menuEl()) btn.click();
    for (let i = 0; i < 15; i++) {
      await sleep(100);
      const m = menuEl();
      if (m && m.querySelector('[role="menuitemcheckbox"]')) return m;
    }
    return null;
  }
  // 关闭菜单：绝不发送 Esc 键（WhatsApp 里 Esc 会把整个聊天关掉）。
  // 先在插件自己的面板上模拟一次"点外面"，不行再点一次列表按钮把菜单收起。
  async function closeMenu() {
    for (let i = 0; i < 2 && menuEl(); i++) {
      if (i === 0) {
        const t = panel && panel.isConnected ? panel : document.documentElement;
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((type) => {
          try { t.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true })); } catch (e) { /* ignore */ }
        });
      } else {
        const btn = findListButton();
        if (btn) btn.click();
      }
      for (let k = 0; k < 6 && menuEl(); k++) await sleep(80);
    }
  }
  const levelOfItem = (li) => {
    const m = (li.innerText || '').trim().match(/^([ABCD])(?:\s|级|$)/i);
    return m ? m[1].toUpperCase() : null;
  };
  // chatName：开始时的聊天；中途发现切换了聊天就立即停止，避免标错人
  async function applyLevelList(level, chatName) {
    const stillSame = () => getChatName() === chatName;
    const switched = { ok: false, msg: '聊天已切换，已停止加入列表，请回到该客户重新分析' };
    for (let round = 0; round < 4; round++) {
      if (!stillSame()) { await closeMenu(); return switched; }
      const menu = await openListMenu();
      if (!menu) return { ok: false, msg: '没找到「添加到列表」按钮，请手动加入列表' };
      if (!stillSame()) { await closeMenu(); return switched; }
      const items = () => [...(menuEl() || menu).querySelectorAll('[role="menuitemcheckbox"]')].filter(levelOfItem);
      if (!items().length) { await closeMenu(); return { ok: false, msg: '没找到 A/B/C/D 列表，请先在 WhatsApp 里建好' }; }
      const isWrong = (li) => (levelOfItem(li) === level) !== (li.getAttribute('aria-checked') === 'true');
      // 菜单开着的时候，把需要改的项依次点掉（菜单如果点一下就自动关了，就下一轮再开）
      let clicked = 0;
      while (menuEl() && clicked < 5) {
        const wrong = items().find(isWrong);
        if (!wrong) break;
        wrong.click();
        clicked++;
        await sleep(400);
      }
      if (menuEl()) {
        const done = !items().find(isWrong);
        await closeMenu();
        if (done) return { ok: true };
      }
      await sleep(300);
    }
    await closeMenu();
    return { ok: false, msg: '加入列表没有成功，请手动加入' };
  }

  /* ---------- 右侧第三栏 ---------- */
  const h = (tag, attrs, ...kids) => {
    const el = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      if (k === 'class') el.className = attrs[k];
      else if (k === 'style') el.style.cssText = attrs[k];
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), attrs[k]);
      else el.setAttribute(k, attrs[k]);
    }
    kids.flat().forEach((c) => { if (c != null && c !== false) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return el;
  };

  const panel = h('div', { id: 'wat-panel' });
  document.documentElement.appendChild(panel);
  const PANEL_W_WIDE = 650;
  const applyPanelWidth = () => document.documentElement.style.setProperty('--wat-pw', (store.get('panelWide', false) ? PANEL_W_WIDE : PANEL_W) + 'px');
  applyPanelWidth();
  let panelChat = '';
  let panelView = 'result'; // result | refine | pi | cat | ask
  // 子页面「← 返回」去哪里：默认回客户分析；从发车型资料进的「改一改」要回发车型资料
  let panelBack = null;
  function goBack() { const f = panelBack; panelBack = null; (f || backToResult)(); }

  function dock(on) {
    const was = document.documentElement.classList.contains('wat-docked');
    document.documentElement.classList.toggle('wat-docked', on);
    panel.style.display = on ? 'flex' : 'none';
    store.set('docked', on); // 记住三栏状态，下次打开 WhatsApp 自动恢复
    if (was !== on) window.dispatchEvent(new Event('resize'));
    ui.position();
  }

  function showPanel(content, title) {
    panel.innerHTML = '';
    const sub = panelView === 'refine' || panelView === 'pi' || panelView === 'cat';
    panel.appendChild(h('div', { class: 'wp-head' },
      sub ? h('button', { class: 'wp-back', title: '返回上一页', onclick: goBack }, '← 返回') : null,
      h('b', null, title || '客户分析'),
      h('span', { class: 'wp-sub' }, panelView === 'ask' ? '' : panelChat),
      h('button', { class: 'wp-x', title: '关闭整个右栏', onclick: () => dock(false) }, '×')));
    panel.appendChild(h('div', { class: 'wp-slot', id: 'wat-barslot' }));
    if (!sub) {
      lastTab = panelView === 'ask' ? 'ask' : 'result';
      panel.appendChild(h('div', { class: 'wp-tabs' },
        h('button', { class: 'wp-tab' + (lastTab === 'result' ? ' on' : ''), onclick: () => { if (panelView !== 'result') backToResult(); } }, '客户分析'),
        h('button', { class: 'wp-tab' + (lastTab === 'ask' ? ' on' : ''), onclick: () => { if (panelView !== 'ask') openAsk(); } }, 'AI 助手')));
    }
    panel.appendChild(statusEl);
    panel.appendChild(h('div', { class: 'wp-body' + (panelView === 'ask' ? ' ask' : '') }, content));
    renderStatus();
    dock(true);
  }

  /* ---------- 右栏顶部状态行（分析状态 + 提示，替代盖住聊天的弹窗） ---------- */
  const statusEl = h('div', { class: 'wp-status' });
  let statusText = '', statusKind = '';
  let notice = null, noticeTimer = null;
  function setStatus(text, kind) { statusText = text || ''; statusKind = kind || ''; renderStatus(); }
  function renderStatus() {
    statusEl.innerHTML = '';
    if (statusText) statusEl.appendChild(h('div', { class: 'ws-line ' + statusKind }, statusText));
    if (notice) {
      statusEl.appendChild(h('div', { class: 'ws-line ' + (notice.err ? 'err' : 'ok') }, notice.msg,
        notice.err ? h('button', { class: 'ws-close', title: '知道了', onclick: () => { notice = null; renderStatus(); } }, '×') : null));
    }
    statusEl.style.display = statusEl.firstChild ? '' : 'none';
  }
  // 三栏打开时，提示显示在右栏顶部；成功类提示 4 秒后消失，错误要手动关掉
  function panelNotice(msg, isErr) {
    if (!document.documentElement.classList.contains('wat-docked') || panel.style.display === 'none') return false;
    notice = { msg, err: !!isErr };
    clearTimeout(noticeTimer);
    if (!isErr) noticeTimer = setTimeout(() => { notice = null; renderStatus(); }, 4000);
    renderStatus();
    return true;
  }

  /* ---------- 对话指纹：判断分析之后对话有没有新内容 ---------- */
  function convFingerprint() {
    const conv = readConversation(6);
    return conv.map((m) => m.from + '|' + m.time + '|' + m.text.slice(0, 80)).join('\n');
  }
  function chatScroller() {
    const any = document.querySelector('#main [data-testid^="conv-msg-"], #main .message-in, #main .message-out');
    let el = any && any.parentElement;
    while (el && el !== document.body) {
      const st = getComputedStyle(el);
      if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 10) return el;
      el = el.parentElement;
    }
    return null;
  }
  // 只有聊天停在最底部时才认为看到的是最新消息（往上翻历史时不触发）
  function atBottom() {
    const sc = chatScroller();
    return !sc || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 300;
  }
  const fmtTime = (ts) => new Date(ts).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  // opts.ai：填入的是 AI 写的稿子，发出时和实际发出的内容对比，用来学习
  async function fillInput(text, opts) {
    const el = getInput();
    if (!el) { toast('请先打开聊天', true); return; }
    if (await replaceInputText(el, String(text))) {
      lastTranslated = getInputText(el); lastZh = '';
      if (opts && opts.ai) lastFilled = { text: lastTranslated, chat: getChatName(), at: Date.now() };
      el.focus(); toast('已填入输入框，检查后按回车发送');
    }
    else toast('填入失败，请手动复制', true);
  }
  function savePb(text, zh, scene, level, btn) {
    const pb = ai.playbook();
    if (pb.some((p) => p.text === text)) { toast('话术库里已经有这条了'); return; }
    pb.push({ id: 'u' + Date.now(), scene: scene || '自定义', text, zh: zh || '', level: level || '', at: Date.now() });
    ai.savePlaybook(pb);
    if (btn) btn.textContent = '已收藏';
    toast('已收藏到话术库（共 ' + pb.length + ' 条）');
  }

  function renderResult(r, at) {
    const box = h('div', null);
    box.appendChild(h('div', { class: 'wp-tags' },
      h('span', { class: 'wat-lv wat-lv-' + r.level + ' big' }, r.level + ' ' + LEVEL_NAME[r.level]),
      r.customer_type ? h('span', { class: 'wp-tag' }, String(r.customer_type)) : null,
      r.language ? h('span', { class: 'wp-tag' }, String(r.language)) : null));
    if (r.reason) box.appendChild(h('div', { class: 'wp-reason' }, String(r.reason)));

    const known = Object.entries(r.known).filter(([, v]) => v && !/^未知|unknown$/i.test(String(v).trim()));
    box.appendChild(h('div', { class: 'wp-sec' }, '已知信息'));
    box.appendChild(h('div', { class: 'wp-known' }, known.length
      ? known.map(([k, v]) => h('div', null, h('span', { class: 'ok' }, '✓ '), k + '：' + v))
      : h('div', { class: 'wp-muted' }, '暂无')));
    if (r.missing.length) {
      box.appendChild(h('div', { class: 'wp-missing' }, h('span', { class: 'warn' }, '？ '), '还缺：' + r.missing.join('、')));
    }

    box.appendChild(h('div', { class: 'wp-sec' }, '建议回复'));
    if (!r.suggestions.length) box.appendChild(h('div', { class: 'wp-muted' }, 'AI 没有给出建议，请重试'));
    r.suggestions.forEach((s) => {
      const saveBtn = h('button', { class: 'sec', onclick: () => savePb(s.reply, s.reply_zh, s.scene, r.level, saveBtn) }, '☆ 收藏');
      const altBtn = h('button', { class: 'sec', onclick: () => anotherSuggestion(s, r, altBtn) }, '↻ 换一条');
      box.appendChild(h('div', { class: 'wp-sug' },
        h('div', { class: 'wp-goal' }, (s.scene ? '【' + s.scene + '】' : '') + (s.goal || '')),
        h('div', { class: 'wp-reply' }, String(s.reply)),
        s.reply_zh ? h('div', { class: 'wp-zh' }, '中文：' + s.reply_zh) : null,
        h('div', { class: 'wp-btns' },
          h('button', { onclick: () => fillInput(s.reply, { ai: true }) }, '填入'),
          h('button', { class: 'sec', onclick: () => openRefine(s, r) }, '✎ 和 AI 改一改'),
          altBtn, saveBtn)));
    });

    const nf = r.next_followup || {};
    if (nf.when || nf.action) {
      box.appendChild(h('div', { class: 'wp-sec' }, '下一步'));
      box.appendChild(h('div', null, '⏰ ' + [nf.when, nf.action].filter(Boolean).join(' · ')));
    }
    box.appendChild(h('div', { class: 'wp-foot' },
      h('button', { onclick: () => openCatalog() }, '🚗 发车型资料'),
      h('button', { onclick: () => openPI(false) }, '📄 生成 PI'),
      h('button', { class: 'sec', onclick: () => openRefine({ reply: '', reply_zh: '', scene: '自定义' }, r) }, '✎ 让 AI 写一条'),
      h('button', { class: 'sec', onclick: saveMyLastMessage }, '☆ 收藏我发的最后一条'),
      h('button', { class: 'sec', onclick: () => analyzeCurrent(true) }, '重新分析')));
    if (at) box.appendChild(h('div', { class: 'wp-muted', style: 'margin-top:6px' }, '分析时间：' + new Date(at).toLocaleString()));
    const newSamples = learn.samples().length - (learn.profile().n || 0);
    if (newSamples >= 30) {
      box.appendChild(h('div', { class: 'wp-muted', style: 'margin-top:6px' }, '又收集了 ' + newSamples + ' 条你的回复，可以让 AI 重新学习你的风格 ',
        h('button', { class: 'sec', onclick: () => openSettings('learn') }, '去学习')));
    }
    return box;
  }

  /* ---------- 和 AI 多轮修改话术 ---------- */
  // opts.back(草稿, 中文)：返回时交回草稿（发车型资料用）；opts.title：页面标题；opts.extra：额外要求
  function openRefine(sug, result, opts) {
    opts = opts || {};
    panelView = 'refine';
    const chatName = getChatName();
    const conv = readConversation(40);
    const lang = (result && result.language) || '客户使用的语言';
    const system = baseContext(conv, chatName) + '\n\n' + [
      '【本次任务：和销售一起修改一条准备发给客户的 WhatsApp 回复】',
      '- 销售会给出当前草稿（可能为空）和中文修改要求，你按要求改写。草稿里销售手动改过的内容要保留，除非要求里说要改。',
      '- 回复语言：' + lang + '。简短自然，像真人聊天。',
      opts.extra || '',
      '- 只输出 JSON：{"reply":"客户语言的回复","reply_zh":"中文意思","note":"这次改了什么，一句中文"}',
      '',
      convText(conv, chatName),
    ].join('\n');
    const history = [{ role: 'system', content: system }];
    let draftZh = sug.reply_zh || '';

    const draft = h('textarea', { class: 'wr-draft', rows: '5', placeholder: '还没有草稿。在下面告诉 AI 想写什么，比如：告诉客户下周有船，问他要不要先付定金锁车' });
    draft.value = sug.reply || '';
    const zhLine = h('div', { class: 'wp-zh' }, draftZh ? '中文：' + draftZh : '');
    panelBack = opts.back ? () => opts.back(draft.value.trim(), draft.value.trim() === String(sug.reply || '').trim() ? (sug.reply_zh || '') : draftZh) : null;
    const thread = h('div', { class: 'wr-thread' });
    const ask = h('textarea', { class: 'wr-ask', rows: '2', placeholder: '告诉 AI 怎么改，比如：语气热情一点 / 改短一点 / 加上可以视频看车（Enter 发送，Shift+Enter 换行）' });
    const sendBtn = h('button', null, '发送');
    const quick = ['更热情一点', '更简短', '更专业正式', '加一个问题推进成交', '换个说法'];

    async function send(textOverride) {
      const req = (textOverride || ask.value).trim();
      if (!req) { ask.focus(); return; }
      if (!ai.apiKey) { toast('请先在 ⚙ 设置里填写 DeepSeek API Key', true); return; }
      ask.value = '';
      recordAsk(req); // 学习用：你的修改要求
      thread.appendChild(h('div', { class: 'wr-me' }, req));
      const wait = h('div', { class: 'wr-ai wp-muted' }, 'AI 正在修改…');
      thread.appendChild(wait);
      thread.scrollTop = thread.scrollHeight;
      sendBtn.disabled = true;
      history.push({ role: 'user', content: '当前草稿：\n' + (draft.value.trim() || '（空）') + '\n\n修改要求：' + req });
      try {
        const { json, raw } = await callDeepSeek(history, 800);
        if (!json.reply) throw new Error('AI 没有给出新草稿，请换个说法再试');
        history.push({ role: 'assistant', content: raw });
        draft.value = String(json.reply);
        draftZh = String(json.reply_zh || '');
        zhLine.textContent = draftZh ? '中文：' + draftZh : '';
        wait.className = 'wr-ai';
        wait.textContent = '✓ ' + (json.note || '已修改') ;
      } catch (e) {
        if (history[history.length - 1].role === 'user') history.pop();
        wait.className = 'wr-ai wr-err';
        wait.textContent = '失败：' + e.message;
      } finally {
        sendBtn.disabled = false;
        thread.scrollTop = thread.scrollHeight;
      }
    }
    sendBtn.addEventListener('click', () => send());
    ask.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
    });

    const saveBtn = h('button', { class: 'sec', onclick: () => {
      if (!draft.value.trim()) { toast('草稿是空的', true); return; }
      savePb(draft.value.trim(), draftZh, sug.scene || '自定义', result && result.level, saveBtn);
    } }, '☆ 收藏');

    const box = h('div', { class: 'wr' },
      h('div', { class: 'wp-sec', style: 'margin-top:0' }, '草稿（可以直接手改）'),
      draft, zhLine,
      h('div', { class: 'wp-btns' },
        h('button', { onclick: () => { if (draft.value.trim()) fillInput(draft.value.trim(), { ai: true }); else toast('草稿是空的', true); } }, '填入聊天'),
        saveBtn,
        h('button', { class: 'sec', onclick: goBack }, opts.back ? '← 用这条，返回' : '← 返回分析')),
      h('div', { class: 'wp-sec' }, '和 AI 对话修改'),
      thread,
      h('div', { class: 'wr-quick' }, quick.map((q) => h('button', { class: 'chip', onclick: () => send(q) }, q))),
      h('div', { class: 'wr-input' }, ask, sendBtn));
    showPanel(box, opts.title || '修改话术');
    (draft.value ? ask : ask).focus();
  }

  function backToResult() {
    panelBack = null;
    panelView = 'result';
    lastTab = 'result';
    if (!getChatName()) { panelChat = ''; setStatus(''); showPanel(h('div', { class: 'wp-muted', style: 'padding:24px 0;text-align:center' }, '打开一个客户聊天，这里会显示分析')); return; }
    panelChat = getChatName();
    const saved = ai.analyses()[getChatName()];
    if (saved) {
      showPanel(renderResult(normalizeResult(saved.result), saved.at));
      staleStatus(saved);
    } else { setStatus(''); showNotAnalyzed(); }
  }

  function showNotAnalyzed() {
    panelView = 'result';
    showPanel(h('div', { style: 'padding:24px 0;text-align:center' },
      h('div', { class: 'wp-muted', style: 'margin-bottom:10px' }, '这个客户还没有分析'),
      h('button', { onclick: () => analyzeCurrent(true) }, '分析客户'), ' ',
      h('button', { class: 'sec', onclick: () => openCatalog() }, '🚗 发车型资料'), ' ',
      h('button', { class: 'sec', onclick: () => openPI(false) }, '📄 生成 PI')));
  }

  function saveMyLastMessage() {
    const mine = readConversation(80).filter((m) => m.from === '我方' && !/^\[(图片|语音|视频|文件)\]$/.test(m.text));
    const last = mine[mine.length - 1];
    if (!last) { toast('这个聊天里没有找到你发的文字消息', true); return; }
    const rec = ai.analyses()[getChatName()];
    savePb(last.text, '', '我的回复', rec ? rec.level : '');
  }

  let analyzing = false;
  let pendingLabel = null; // 级别变了但用户正在输入，等输入框清空再更新列表
  // force：强制重新分析；auto：对话有新消息时自动触发
  async function analyzeCurrent(force, auto) {
    const name = getChatName();
    if (!document.querySelector('#main') || !name) { toast('请先打开一个聊天', true); return; }
    panelChat = name;
    panelView = 'result';
    if (!ai.apiKey) {
      showPanel(h('div', null, h('p', null, '还没有填写 DeepSeek API Key。'), h('button', { onclick: () => openSettings() }, '打开设置')));
      return;
    }
    const saved = ai.analyses()[name];
    const fp = convFingerprint();
    if (saved && !force && saved.fp === fp) {
      showPanel(renderResult(normalizeResult(saved.result), saved.at));
      setStatus('对话没有新内容，这已是最新分析（' + fmtTime(saved.at) + '）', 'ok');
      return;
    }
    if (analyzing) return;
    const conv = readConversation(60);
    if (!conv.length) { toast('这个聊天里没有可分析的文字消息', true); return; }
    analyzing = true;
    if (saved) {
      // 已有旧结果：先留着旧内容，顶部提示正在更新，不清空页面
      if (!panel.querySelector('.wp-tags')) showPanel(renderResult(normalizeResult(saved.result), saved.at));
      setStatus(auto ? '对话有新消息，正在重新分析…' : '正在重新分析…', 'busy');
    } else {
      showPanel(h('div', { class: 'wp-muted', style: 'padding:20px 0;text-align:center' }, '正在分析 ' + conv.length + ' 条消息…'));
      setStatus('正在分析…', 'busy');
    }
    const prevLevel = saved && saved.level;
    try {
      const { system, user } = buildPrompt(conv, name);
      const r = normalizeResult((await callDeepSeek([{ role: 'system', content: system }, { role: 'user', content: user }])).json);
      ai.saveAnalysis(name, r, fp);
      const last = conv[conv.length - 1];
      if (getChatName() === name && panelView === 'result') {
        showPanel(renderResult(r, Date.now()));
        setStatus('已是最新分析（' + fmtTime(Date.now()) + (last ? '，最新：' + last.from + (last.time ? ' ' + last.time.split(',')[0] : '') : '') + '）' +
          (prevLevel && prevLevel !== r.level ? '　级别 ' + prevLevel + ' → ' + r.level : ''), 'ok');
      } else if (getChatName() === name) {
        setStatus('分析已更新，返回分析页查看', 'ok');
      }
      // 列表标签：级别没变就不动；用户正在输入时延后，避免打断打字
      if (ai.autoLabel && getChatName() === name && (!auto || prevLevel !== r.level)) {
        const el = getInput();
        if (el && getInputText(el)) pendingLabel = { name, level: r.level };
        else {
          let res;
          try { res = await applyLevelList(r.level, name); } catch (e) { res = { ok: false, msg: '加入列表出错：' + e.message + '，请手动加入' }; }
          if (!res.ok) toast(res.msg, true);
          else if (prevLevel !== r.level) toast('已加入列表「' + r.level + ' ' + LEVEL_NAME[r.level] + '」');
        }
      }
    } catch (e) {
      if (getChatName() === name && !saved) showPanel(h('div', null, h('p', { style: 'color:#c62828' }, '分析失败：' + e.message), h('button', { onclick: () => analyzeCurrent(true) }, '重试')));
      setStatus('');
      toast('分析失败：' + e.message, true, { err: e, mod: 'ai', ev: 'analyze' });
    } finally {
      analyzing = false;
    }
  }

  let lastTab = 'result';

  /* ---------- 换一条建议 ---------- */
  async function anotherSuggestion(s, r, btn) {
    const name = getChatName();
    if (!ai.apiKey) { toast('请先在 ⚙ 设置里填写 DeepSeek API Key', true); return; }
    const old = btn.textContent; btn.disabled = true; btn.textContent = '生成中…';
    try {
      const { system, user } = buildPrompt(readConversation(60), name);
      const { json } = await callDeepSeek([
        { role: 'system', content: system },
        { role: 'user', content: user },
        { role: 'user', content: '换一个思路，重新给 1 条建议回复，不要和这条相同或相近：\n' + s.reply +
          '\n只输出 JSON：{"scene":"场景，中文","goal":"目的，中文","reply":"客户语言的回复","reply_zh":"中文意思"}' },
      ], 600);
      const ns = json && (json.reply ? json : (json.suggestions && json.suggestions[0]));
      if (!ns || !ns.reply) throw new Error('AI 没有给出新的建议，请再试一次');
      const all = ai.analyses();
      if (all[name]) {
        all[name].result.suggestions = [ns];
        store.set('analyses', all);
        if (getChatName() === name && panelView === 'result') showPanel(renderResult(normalizeResult(all[name].result), all[name].at));
      }
    } catch (e) { toast(e.message, true, { err: e, mod: 'ai' }); btn.disabled = false; btn.textContent = old; }
  }

  /* ---------- AI 助手（独立对话，和客户无关；像豆包 / DeepSeek App） ---------- */
  const chats = {
    all() { return store.get('aiChats', []); },
    save(list) { store.set('aiChats', list.slice(-50)); },
    get(id) { return chats.all().find((c) => c.id === id); },
    put(chat) { const l = chats.all().filter((c) => c.id !== chat.id); l.push(chat); chats.save(l); },
    remove(id) { chats.save(chats.all().filter((c) => c.id !== id)); },
    get currentId() { return store.get('aiCurrent', ''); },
    set currentId(v) { store.set('aiCurrent', v); },
  };
  let askMode = 'chat'; // chat | history
  function assistantSystem() {
    const prices = ai.prices.trim();
    return [
      '你是一个通用 AI 助手，像豆包、DeepSeek 一样，什么问题都可以回答。',
      '【用户背景，仅在问题和他的生意有关时参考；不要因为这个背景去改变任何原文的意思】他是中国汽车出口经销商。' + ai.biz + (prices ? '\n他的价格表与交易条款：' + prices : ''),
      '【回答规则】',
      '1. 严格按用户这句话的要求回答，只做他让你做的事，不要自作主张给销售建议、不要主动替他写回复。',
      '2. 用户只粘贴了一段文字、没说要做什么时：如果是外语，就翻译成中文；如果是中文，就简要概括。然后用一句话问他需要怎么处理。不要分析、不要给建议。',
      '2.1 翻译时必须忠实原文：逐句翻译，严格保留人称和谁对谁做什么（I/you/we、给/要、问/答），不要根据上下文或常识去猜测、"纠正"或改写意思。原文有歧义或语病时，照字面翻译，再用一句话单独注明可能的其他理解。',
      '2.2 用户说你翻译错了时，先逐句对照原文检查哪里错了、说明错在哪，再给出改正后的译文；不要只是换个说法重复。',
      '3. 默认用中文回答；先给结论，简洁实用。不要使用 Markdown 的 # 标题和 ** 加粗。',
      '4. 关税、法规、汇率、海运时效、地理位置等外部信息，按你所知回答；不确定的要说明，涉及钱和法规的提醒以官方或货代确认为准，不要编造。',
      '5. 用户引用了客户的 WhatsApp 聊天时，结合那段聊天回答他的问题。涉及价格、付款、交期等具体条件，只用上面价格表里有的，没有的不要编数字。',
      '6. 只有当用户明确要你写一段发给客户的话（比如"帮我回复他""怎么回""写一段话发给他"）时，才在回答最后附上：',
      '【可发给客户】这里放用客户语言写的原文【/可发给客户】',
      '【中文】这里放中文意思【/中文】',
      '   其他情况不要输出这两个标记。',
    ].join('\n');
  }
  // 从 AI 的文字回答里拆出"可发给客户"的部分
  function splitAnswer(txt) {
    const t = String(txt || '');
    const r = t.match(/【可发给客户】([\s\S]*?)【\/可发给客户】/);
    const z = t.match(/【中文】([\s\S]*?)【\/中文】/);
    const answer = t.replace(/【可发给客户】[\s\S]*?【\/可发给客户】/g, '').replace(/【中文】[\s\S]*?【\/中文】/g, '').replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim();
    return { answer, reply: r ? r[1].trim() : '', reply_zh: z ? z[1].trim() : '' };
  }


  function openAsk() {
    panelChat = getChatName() || '';
    panelView = 'ask';
    lastTab = 'ask';
    setStatus('');
    if (askMode === 'history') return showPanel(renderHistory(), 'AI 助手');
    let chat = chats.get(chats.currentId);
    const thread = h('div', { class: 'ask-thread' });
    const input = h('textarea', { rows: '2', placeholder: '问点什么…（Enter 发送，Shift+Enter 换行）' });
    const sendBtn = h('button', null, '发送');
    let attach = null; // { name, conv }
    const attachChip = h('div', { class: 'ask-attach', style: 'display:none' });
    const renderAttach = () => {
      attachChip.innerHTML = '';
      if (!attach) { attachChip.style.display = 'none'; return; }
      attachChip.style.display = 'flex';
      attachChip.appendChild(h('span', null, '📎 将引用「' + attach.name + '」的聊天（' + attach.count + ' 条消息）'));
      attachChip.appendChild(h('button', { class: 'ws-close', title: '取消引用', onclick: () => { attach = null; renderAttach(); } }, '×'));
    };
    const quoteBtn = h('button', { class: 'sec', title: '把当前打开的客户聊天一起发给 AI（只附在下一条提问里）' }, '📎 引用当前客户聊天');
    quoteBtn.onclick = () => {
      const name = getChatName();
      if (!name) { toast('请先在左边打开一个客户聊天', true); return; }
      const conv = readConversation(60);
      if (!conv.length) { toast('这个聊天里没有可引用的文字消息', true); return; }
      attach = { name, count: conv.length, text: convText(conv, name) };
      renderAttach();
      input.focus();
    };

    const addBubble = (m) => {
      if (m.role === 'user') {
        thread.appendChild(h('div', { class: 'ask-me' }, m.ctxName ? h('div', { class: 'ask-ctx' }, '📎 引用了「' + m.ctxName + '」的聊天') : null, m.content));
        return;
      }
      const b = h('div', { class: 'ask-ai' }, String(m.answer || '').replace(/\*\*/g, ''));
      if (m.reply) {
        const saveBtn = h('button', { class: 'sec' }, '☆ 收藏');
        saveBtn.onclick = () => savePb(m.reply, m.reply_zh, 'AI 助手', '', saveBtn);
        b.appendChild(h('div', { class: 'ask-reply' },
          h('div', { class: 'wp-goal' }, '可以发给客户：'),
          h('div', { class: 'wp-reply' }, m.reply),
          m.reply_zh ? h('div', { class: 'wp-zh' }, '中文：' + m.reply_zh) : null,
          h('div', { class: 'wp-btns' }, h('button', { onclick: () => fillInput(m.reply, { ai: true }) }, '填入聊天'), saveBtn)));
      }
      thread.appendChild(b);
    };
    if (!chat || !chat.msgs.length) {
      thread.appendChild(h('div', { class: 'wp-muted', style: 'text-align:center;padding:24px 0' },
        '这是独立的 AI 助手，和客户聊天无关，切换客户也不会影响这里。需要它参考某个客户时，点下面的「📎 引用当前客户聊天」。'));
    } else chat.msgs.forEach(addBubble);

    async function send() {
      const q = input.value.trim();
      if (!q) { input.focus(); return; }
      if (!ai.apiKey) { toast('请先在 ⚙ 设置里填写 DeepSeek API Key', true); return; }
      input.value = '';
      if (!chat) { chat = { id: 'c' + Date.now(), title: q.slice(0, 24), at: Date.now(), msgs: [] }; chats.currentId = chat.id; }
      const userMsg = { role: 'user', content: q, at: Date.now() };
      if (attach) { userMsg.ctxName = attach.name; userMsg.ctx = attach.text; attach = null; renderAttach(); }
      chat.msgs.push(userMsg); chat.at = Date.now(); chats.put(chat);
      if (thread.firstChild && thread.firstChild.classList.contains('wp-muted')) thread.innerHTML = '';
      addBubble(userMsg);
      const wait = h('div', { class: 'ask-ai wp-muted' }, 'AI 正在思考…');
      thread.appendChild(wait); thread.scrollTop = thread.scrollHeight;
      sendBtn.disabled = true;
      const chatId = chat.id;
      try {
        const msgs = [{ role: 'system', content: assistantSystem() }];
        chat.msgs.slice(-24).forEach((m) => msgs.push(m.role === 'user'
          ? { role: 'user', content: (m.ctx ? '【我引用的客户聊天】\n' + m.ctx + '\n\n【我的问题】\n' : '') + m.content }
          : { role: 'assistant', content: m.raw || m.answer || '' }));
        const res = await callDeepSeek(msgs, 3000, { json: false });
        const parts = splitAnswer(res.text);
        const ans = { role: 'assistant', raw: res.text, answer: parts.answer + (res.truncated ? '\n\n（回答太长被截断了，可以说"继续"）' : ''), reply: parts.reply, reply_zh: parts.reply_zh, at: Date.now() };
        const c2 = chats.get(chatId) || chat;
        c2.msgs.push(ans); c2.at = Date.now(); chats.put(c2); chat = c2;
        wait.remove();
        if (panelView === 'ask' && chats.currentId === chatId) addBubble(ans);
      } catch (e) {
        wait.className = 'ask-ai wr-err'; wait.textContent = '失败：' + e.message + '（问题已保留，可以再发一次）';
        const c2 = chats.get(chatId);
        if (c2 && c2.msgs.length && c2.msgs[c2.msgs.length - 1].role === 'user') { const last = c2.msgs.pop(); chats.put(c2); chat = c2; input.value = last.content; }
      } finally {
        sendBtn.disabled = false;
        thread.scrollTop = thread.scrollHeight;
      }
    }
    sendBtn.addEventListener('click', send);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
    });

    const wide = store.get('panelWide', false);
    const top = h('div', { class: 'ask-top' },
      h('button', { onclick: () => { chats.currentId = ''; openAsk(); } }, '＋ 新对话'),
      h('button', { class: 'sec', onclick: () => { askMode = 'history'; openAsk(); } }, '🕘 历史对话（' + chats.all().length + '）'),
      h('button', { class: 'sec', title: '把右栏加宽或恢复', onclick: () => { store.set('panelWide', !wide); applyPanelWidth(); window.dispatchEvent(new Event('resize')); openAsk(); } }, wide ? '⇔ 恢复宽度' : '⇔ 加宽'));
    const box = h('div', { style: 'display:flex;flex-direction:column;height:100%;min-height:0' },
      top,
      chat && chat.msgs.length ? h('div', { class: 'ask-title' }, chat.title) : null,
      thread,
      attachChip,
      h('div', { class: 'ask-input' }, input, sendBtn),
      h('div', { style: 'margin-top:6px' }, quoteBtn));
    showPanel(box, 'AI 助手');
    thread.scrollTop = thread.scrollHeight;
    input.focus();
  }

  function renderHistory() {
    const list = chats.all().slice().sort((a, b) => b.at - a.at);
    const box = h('div', { style: 'height:100%;overflow:auto' },
      h('div', { class: 'ask-top' },
        h('button', { class: 'sec', onclick: () => { askMode = 'chat'; openAsk(); } }, '← 返回当前对话'),
        h('button', { onclick: () => { chats.currentId = ''; askMode = 'chat'; openAsk(); } }, '＋ 新对话')));
    if (!list.length) box.appendChild(h('div', { class: 'wp-muted', style: 'padding:20px 0;text-align:center' }, '还没有历史对话'));
    list.forEach((c) => {
      box.appendChild(h('div', { class: 'ask-hist' + (c.id === chats.currentId ? ' on' : '') },
        h('div', { class: 'ask-hist-main', onclick: () => { chats.currentId = c.id; askMode = 'chat'; openAsk(); } },
          h('div', { class: 'ask-hist-t' }, c.title || '（无标题）'),
          h('div', { class: 'wp-muted' }, fmtTime(c.at) + ' · ' + c.msgs.filter((m) => m.role === 'user').length + ' 个问题')),
        h('button', { class: 'ws-close', title: '删除这段对话（再点一次确认）', onclick: (e) => {
          e.stopPropagation();
          if (confirmInline(null, '将删除「' + (c.title || '').slice(0, 12) + '」')) { chats.remove(c.id); if (chats.currentId === c.id) chats.currentId = ''; openAsk(); }
        } }, '删除')));
    });
    return box;
  }

  // 分析结果是否过期：只提示，不自动分析（由你点「分析客户」更新）
  function staleStatus(saved) {
    if (!saved) { setStatus(''); return; }
    if (saved.fp === convFingerprint()) setStatus('已是最新分析（' + fmtTime(saved.at) + '）', 'ok');
    else setStatus('对话有新消息，这是 ' + fmtTime(saved.at) + ' 的分析。点「分析客户」更新', 'warn');
  }
  setInterval(async () => {
    if (!document.documentElement.classList.contains('wat-docked')) return;
    const name = getChatName();
    if (!name || name !== panelChat || analyzing) return;
    // 延后的列表标签：输入框清空后再更新
    if (pendingLabel && pendingLabel.name === name) {
      const el = getInput();
      if (el && !getInputText(el)) {
        const pl = pendingLabel; pendingLabel = null;
        let res;
        try { res = await applyLevelList(pl.level, name); } catch (e) { res = { ok: false, msg: '加入列表出错：' + e.message }; }
        if (res.ok) toast('已加入列表「' + pl.level + ' ' + LEVEL_NAME[pl.level] + '」'); else toast(res.msg, true);
      }
    }
    // 只更新顶部状态提示（不调用 AI）
    if (panelView === 'result' && atBottom() && !notice) {
      const saved = ai.analyses()[name];
      if (saved) {
        const stale = saved.fp !== convFingerprint();
        if (stale !== (statusKind === 'warn')) staleStatus(saved);
      }
    }
  }, 2000);

  function syncPanel() {
    const name = getChatName();
    if (!document.documentElement.classList.contains('wat-docked')) return;
    if (lastTab === 'ask' && panelView === 'ask') {
      // AI 助手和客户无关：切换客户不刷新，只更新标题里的客户名
      if (name !== panelChat) panelChat = name || '';
      return;
    }
    if (!name) {
      // 没打开聊天（或页面正在重新排版）时不收起第三栏，只显示提示
      if (panelChat !== '' || !panel.firstChild) {
        panelChat = '';
        showPanel(h('div', { class: 'wp-muted', style: 'padding:24px 0;text-align:center' }, '打开一个客户聊天，这里会显示分析'));
      }
      return;
    }
    if (name === panelChat) return;
    panelChat = name;
    notice = null;
    panelBack = null;
    panelView = 'result';
    const saved = ai.analyses()[name];
    if (saved) {
      showPanel(renderResult(normalizeResult(saved.result), saved.at));
      staleStatus(saved);
    } else { setStatus(''); showNotAnalyzed(); }
  }
  setInterval(syncPanel, 700);
  if (store.get('docked', false)) { document.documentElement.classList.add('wat-docked'); panel.style.display = 'flex'; syncPanel(); }

  /* ---------- 设置面板 ---------- */
  const setDlg = h('div', { id: 'wat-settings' });
  document.documentElement.appendChild(setDlg);

  function openSettings(tab) {
    setDlg.innerHTML = '';
    const keyIn = h('input', { type: 'password', placeholder: 'sk-…', autocomplete: 'off' });
    keyIn.value = ai.apiKey;
    const bizIn = h('textarea', { rows: '4' }); bizIn.value = ai.biz;
    const priceIn = h('textarea', { rows: '5', placeholder: '例：R8 标准版 FOB 上海 USD xxxx；运到伯利兹城落地价 USD xxxx；付款：T/T 30% 定金，70% 发货前付清；交期：付款后 xx 天（留空则 AI 不提任何价格和条件）' }); priceIn.value = ai.prices;
    const rulesIn = h('textarea', { rows: '5' }); rulesIn.value = ai.rules;
    const labelIn = h('input', { type: 'checkbox' }); labelIn.checked = ai.autoLabel;
    const glossIn = h('textarea', { rows: '4', placeholder: '每行一条：中文 = 英文 | 西语（西语可省略）\n二手车 = used car | carro usado\n落地价 = landed price | precio puesto en destino' });
    glossIn.value = store.get('glossary', '');
    const aiInIn = h('input', { type: 'checkbox' }); aiInIn.checked = store.get('aiIn', true);
    const piSec = piSettingsSection();
    const learnSec = learnSettingsSection();
    const catSec = catalogSettingsSection();
    const callSec = callSettingsSection();
    const logView = h('pre', { class: 'ws-log', style: 'display:none;max-height:320px;overflow:auto;white-space:pre-wrap;font-size:11px;background:#f0f2f5;padding:8px;border-radius:8px;margin:8px 0 0' });
    const logCount = h('div', { class: 'wp-muted' });
    const refreshLogCount = () => { logCount.textContent = '现在有 ' + readLog().length + ' 条（最多保留 ' + LOG_MAX + ' 条，刷新页面不会丢）。'; };
    refreshLogCount();
    const logSec = h('div', null,
      h('div', { class: 'wp-muted', style: 'margin-top:8px' }, '插件会记下错误和关键事件（翻译失败、AI 报错、PI / 车型资料出错、每通电话的摘要）。不记聊天内容、AI 回复内容、密钥、客户姓名和完整电话号码。出问题时点「复制日志」发给开发者。'),
      logCount,
      h('div', { class: 'wp-btns' },
        h('button', { class: 'sec', id: 'wat-log-view', type: 'button', onclick: () => {
          if (logView.style.display === 'none') { logView.textContent = logText(); logView.style.display = ''; }
          else logView.style.display = 'none';
          refreshLogCount();
        } }, '查看日志'),
        h('button', { class: 'sec', id: 'wat-log-copy', type: 'button', onclick: () => {
          const txt = logText();
          try { window.__watLastLogCopy = txt; } catch (e) {}
          navigator.clipboard.writeText(txt).then(() => toast('日志已复制（' + readLog().length + ' 条），可以直接粘贴发给开发者'), () => toast('复制失败，请点「查看日志」后手动全选复制', true));
        } }, '复制日志'),
        h('button', { class: 'sec', id: 'wat-log-clear', type: 'button', onclick: () => {
          if (!confirm('清空全部 ' + readLog().length + ' 条日志？清空后无法恢复。')) return;
          clearLog(); logView.textContent = ''; logView.style.display = 'none'; refreshLogCount(); toast('日志已清空');
        } }, '清空日志')),
      logView);
    const pbBox = h('div', { class: 'ws-pb' });
    const renderPb = () => {
      pbBox.innerHTML = '';
      ai.playbook().slice().reverse().forEach((p) => {
        pbBox.appendChild(h('div', { class: 'ws-pbi' },
          h('span', { class: 'wp-tag' }, p.scene + (p.level ? ' · ' + p.level : '')),
          h('span', { class: 'ws-pbt' }, p.text),
          h('button', { class: 'sec', title: '删除', onclick: () => { ai.savePlaybook(ai.playbook().filter((x) => x.id !== p.id)); renderPb(); } }, '删')));
      });
    };
    renderPb();
    const pages = {
      basic: h('div', null,
        h('label', null, 'DeepSeek API Key（只保存在这台电脑的浏览器里）'), keyIn,
        h('label', null, '我方业务介绍'), bizIn,
        h('label', null, '价格表与交易条款（价格、付款方式、交期等，AI 只会引用这里写的）'), priceIn,
        h('label', null, '客户分级标准'), rulesIn,
        h('label', null, '翻译术语表（发送翻译时固定用这些译法；AI 翻译和谷歌/微软都生效）'), glossIn,
        h('label', { class: 'ws-inline' }, aiInIn, ' 对方消息用 AI 翻译成中文（每个聊天最近 20 条；先显示谷歌/微软译文，AI 结果回来后替换）'),
        h('label', { class: 'ws-inline' }, labelIn, ' 分析后自动加入 WhatsApp 的 A/B/C/D 列表')),
      pi: piSec,
      pb: h('div', null, h('label', null, '话术库（共 ' + ai.playbook().length + ' 条，新收藏的在上面；带 [方括号备注] 的不会交给 AI）'), pbBox),
      learn: learnSec,
      cat: catSec,
      call: callSec,
      log: logSec,
    };
    const tabBtns = {};
    const showTab = (k) => {
      Object.keys(pages).forEach((x) => { pages[x].style.display = x === k ? '' : 'none'; tabBtns[x].classList.toggle('on', x === k); });
    };
    [['basic', '基本设置'], ['call', '通话同传'], ['pi', 'PI 发票（公司 / 银行 / 公章 / Logo）'], ['pb', '话术库'], ['learn', 'AI 学到的'], ['cat', '车型资料'], ['log', '日志']].forEach(([k, t]) => {
      tabBtns[k] = h('button', { class: 'ws-tab', onclick: () => showTab(k) }, t);
    });
    setDlg.appendChild(h('div', { class: 'ws-card' },
      h('div', { class: 'wp-head' }, h('b', null, '翻译助手设置'), h('button', { class: 'wp-x', onclick: () => { setDlg.style.display = 'none'; } }, '×')),
      h('div', { class: 'ws-tabs' }, Object.values(tabBtns)),
      pages.basic, pages.call, pages.pi, pages.pb, pages.learn, pages.cat, pages.log,
      h('div', { class: 'wp-btns ws-save', style: 'justify-content:flex-end;margin-top:10px' },
        h('button', { class: 'sec', onclick: () => {
          const data = JSON.stringify(ai.playbook(), null, 2);
          navigator.clipboard.writeText(data).then(() => toast('话术库已复制到剪贴板，可粘贴到记事本保存'), () => toast('复制失败', true));
        } }, '导出话术库'),
        h('button', { onclick: () => {
          ai.apiKey = keyIn.value.trim();
          ai.biz = bizIn.value.trim() || DEFAULT_BIZ;
          ai.prices = priceIn.value;
          ai.rules = rulesIn.value.trim() || DEFAULT_RULES;
          ai.autoLabel = labelIn.checked;
          store.set('glossary', glossIn.value.trim());
          store.set('aiIn', aiInIn.checked);
          scanIncoming();
          piSec.save();
          learnSec.save();
          catSec.save();
          callSec.save();
          setDlg.style.display = 'none';
          toast('设置已保存');
          if (panelView === 'pi' && getChatName()) openPI(false); // 刷新 PI 表单上方的提醒
        } }, '保存'))));
    showTab(pages[tab] ? tab : 'basic');
    setDlg.style.display = 'flex';
  }

  /* ---------- 设置 → AI 学到的 ---------- */
  function learnSettingsSection() {
    const p = learn.profile();
    const styleIn = h('textarea', { rows: '7', placeholder: '还没有总结。收集到一些回复后点上面的「学习我的风格」，也可以自己写，比如：\n回复很短，一般一两句\n很少用表情\n喜欢直接问客户要不要视频看车' });
    styleIn.value = p.style;
    const rulesIn = h('textarea', { rows: '5', placeholder: '每行一条，比如：\n不要用 I understand 开头\n不要问客户预算' });
    rulesIn.value = p.rules;
    const info = h('div', { class: 'wp-muted' });
    const rateEl = h('div', { style: 'margin-top:4px;font-size:12px;color:#0b6b3a' });
    const list = h('div', { class: 'ws-pb' });
    const render = () => {
      const all = learn.samples();
      const prof = learn.profile();
      info.textContent = '已收集你的回复 ' + all.length + ' 条（其中原样采用的 AI 稿 ' + all.filter((s) => s.aiKept).length + ' 条、改过的 AI 稿 ' + all.filter((s) => s.ai).length + ' 条），修改要求 ' + learn.asks().length + ' 条。' +
        (prof.at ? '上次学习：' + fmtTime(prof.at) + '（当时 ' + prof.n + ' 条）。' : '还没学习过。') +
        (all.length >= SEEDS_OFF_AT ? '已够 ' + SEEDS_OFF_AT + ' 条，通用模板话术不再交给 AI。' : '');
      // 采用率：填入的 AI 稿里，一个字没改就发出去的比例（全部 / 最近 20 次）
      const used = all.filter((s) => s.ai || s.aiKept);
      const rate = (l) => (l.length ? Math.round(l.filter((s) => s.aiKept).length * 100 / l.length) + '%（' + l.filter((s) => s.aiKept).length + '/' + l.length + '）' : '—');
      rateEl.textContent = used.length
        ? 'AI 稿原样采用率：全部 ' + rate(used) + '，最近 20 次 ' + rate(used.slice(-20)) + '。越高说明 AI 越懂你的写法。'
        : 'AI 稿原样采用率：还没有数据（点「填入」AI 写的回复并发出后开始统计）。';
      list.innerHTML = '';
      all.slice(-40).reverse().forEach((s) => {
        list.appendChild(h('div', { class: 'ws-pbi' },
          h('span', { class: 'wp-tag' }, s.ai ? '改过 AI' : s.aiKept ? '采用 AI' : s.src === 'history' ? '历史' : '发出'),
          h('span', { class: 'ws-pbt' },
            h('div', { class: 'wp-muted' }, (s.chat || '') + ' · 客户：' + (s.cust || '').slice(0, 80)),
            s.ai ? h('div', { class: 'wp-muted' }, 'AI 原稿：' + s.ai.slice(0, 120)) : null,
            h('div', null, '你：' + s.sent)),
          h('button', { class: 'sec', title: '删除这条（不让 AI 学它）', onclick: () => { learn.saveSamples(learn.samples().filter((x) => !(x.at === s.at && x.sent === s.sent))); render(); } }, '删')));
      });
      if (!all.length) list.appendChild(h('div', { class: 'wp-muted', style: 'padding:8px' }, '还没有收集到。你照常发消息、或打开聊过的客户往上翻一翻，就会自动收集。'));
    };
    render();
    const learnBtn = h('button', null, '学习我的风格');
    learnBtn.onclick = async () => {
      if (!ai.apiKey) { toast('请先在「基本设置」里填写 DeepSeek API Key', true); return; }
      learnBtn.disabled = true; learnBtn.textContent = '学习中…（约 20 秒）';
      try {
        const np = await learnStyle();
        styleIn.value = np.style; rulesIn.value = np.rules;
        render();
        toast('学习完成，下面的总结可以直接修改，改完点「保存」');
      } catch (e) { toast(e.message, true, { err: e, mod: 'ai', ev: 'learn-style' }); } finally { learnBtn.disabled = false; learnBtn.textContent = '学习我的风格'; }
    };
    const sec = h('div', null,
      h('div', { class: 'wp-muted', style: 'margin-top:8px' }, '插件会自动记下你发出的回复（包括你改过的 AI 稿和在「和 AI 改一改」里提的要求），写建议回复时照着你的风格写。数据只存在这台电脑的浏览器里。'),
      h('div', { class: 'wp-btns', style: 'margin-top:8px' }, learnBtn,
        h('button', { class: 'sec', onclick: () => {
          const data = JSON.stringify({ version: 1, myReplies: learn.samples(), refineAsks: learn.asks(), styleProfile: learn.profile() }, null, 2);
          navigator.clipboard.writeText(data).then(() => toast('学习数据已复制到剪贴板，可粘贴到记事本保存'), () => toast('复制失败', true));
        } }, '导出学习数据'),
        h('button', { class: 'sec', onclick: () => {
          if (confirmInline(null, '将清空收集到的全部回复和修改要求（风格总结保留）')) { learn.saveSamples([]); store.set('refineAsks', []); render(); }
        } }, '清空收集的回复')),
      info, rateEl,
      h('label', null, '你的回复风格（AI 写建议时照这个写）'), styleIn,
      h('label', null, '长期偏好（每行一条，AI 必须遵守）'), rulesIn,
      h('label', null, '最近收集的回复（不想让 AI 学的可以删掉）'), list);
    sec.save = () => {
      const cur = learn.profile();
      learn.saveProfile(Object.assign({}, cur, { style: styleIn.value.trim(), rules: rulesIn.value.trim() }));
    };
    return sec;
  }

  /* ======================================================================
   *  PI 形式发票：从聊天提取 → 编辑 → 生成 PDF → 放进 WhatsApp 发送预览
   * ==================================================================== */
  const SELLER_DEFAULT = {
    name: 'BOUNDLESS AUTOMOTIVE LIMITED',
    nameCn: '無界汽車有限公司',
    address: 'Rm 11, 13/F, Block C, Wong King Industrial Building, 192-198 Choi Hung Road, San Po Kong, Kowloon, Hong Kong',
    phone: '', email: '', web: 'cheryamc.com', contact: '',
    bankBeneficiary: 'BOUNDLESS AUTOMOTIVE LIMITED', bankName: '', bankAddress: '', bankSwift: '', bankAccount: '',
    logo: '', seal: '',
    payment: '', delivery: '', warranty: '', remarks: '',
    pol: 'Shanghai, China', incoterm: 'CIF', validDays: 15, prefix: 'PI',
  };
  const piCfg = {
    get() { return Object.assign({}, SELLER_DEFAULT, store.get('piSeller', {})); },
    set(v) { store.set('piSeller', v); },
  };

  const PI_T = {
    en: {
      title: 'PROFORMA INVOICE', no: 'PI No.', date: 'Date', valid: 'Valid until', seller: 'Seller', buyer: 'Buyer',
      desc: 'Description', color: 'Color', qty: 'Qty', unit: 'Unit price', amount: 'Amount',
      term: 'Trade term', pol: 'Port of loading', pod: 'Port of destination',
      subtotal: 'Subtotal', freight: 'Freight', insurance: 'Insurance', discount: 'Discount', total: 'TOTAL',
      terms: 'Terms', payment: 'Payment', delivery: 'Delivery', warranty: 'Warranty', remarks: 'Remarks',
      bank: 'Bank information', beneficiary: 'Beneficiary', bankName: 'Bank', bankAddr: 'Bank address', swift: 'SWIFT', account: 'Account No.',
      contact: 'Contact', sign: 'Authorized signature', included: 'Included',
      note: 'Prices are valid until the date above. Local taxes and customs duties at destination are paid by the buyer.',
    },
    es: {
      title: 'FACTURA PROFORMA', no: 'N.º PI', date: 'Fecha', valid: 'Válida hasta', seller: 'Vendedor', buyer: 'Comprador',
      desc: 'Descripción', color: 'Color', qty: 'Cant.', unit: 'Precio unitario', amount: 'Importe',
      term: 'Incoterm', pol: 'Puerto de carga', pod: 'Puerto de destino',
      subtotal: 'Subtotal', freight: 'Flete', insurance: 'Seguro', discount: 'Descuento', total: 'TOTAL',
      terms: 'Condiciones', payment: 'Pago', delivery: 'Entrega', warranty: 'Garantía', remarks: 'Observaciones',
      bank: 'Información bancaria', beneficiary: 'Beneficiario', bankName: 'Banco', bankAddr: 'Dirección del banco', swift: 'SWIFT', account: 'N.º de cuenta',
      contact: 'Contacto', sign: 'Firma autorizada', included: 'Incluido',
      note: 'Los precios son válidos hasta la fecha indicada. Los impuestos y aranceles locales en destino corren por cuenta del comprador.',
    },
  };

  /* ---------- 金额大写（英文 / 西班牙文） ---------- */
  function wordsEn(n) {
    const a = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
    const t = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
    const lt1000 = (x) => {
      let s = '';
      if (x >= 100) { s += a[Math.floor(x / 100)] + ' Hundred'; x %= 100; if (x) s += ' '; }
      if (x >= 20) { s += t[Math.floor(x / 10)]; if (x % 10) s += '-' + a[x % 10]; } else if (x) s += a[x];
      return s;
    };
    if (n === 0) return 'Zero';
    const parts = [];
    [[1e9, 'Billion'], [1e6, 'Million'], [1e3, 'Thousand'], [1, '']].forEach(([u, w]) => {
      const q = Math.floor(n / u); n %= u;
      if (q) parts.push(lt1000(q) + (w ? ' ' + w : ''));
    });
    return parts.join(' ');
  }
  function wordsEs(n) {
    const u = ['', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte', 'veintiuno', 'veintidós', 'veintitrés', 'veinticuatro', 'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve'];
    const d = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
    const c = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos'];
    const lt100 = (x) => (x < 30 ? u[x] : d[Math.floor(x / 10)] + (x % 10 ? ' y ' + u[x % 10] : ''));
    const lt1000 = (x) => {
      if (x === 100) return 'cien';
      const h = Math.floor(x / 100), r = x % 100;
      return [c[h], r ? lt100(r) : ''].filter(Boolean).join(' ');
    };
    if (n === 0) return 'cero';
    let s = [];
    const mil = Math.floor(n / 1e6), th = Math.floor((n % 1e6) / 1000), rest = n % 1000;
    if (mil) s.push(mil === 1 ? 'un millón' : lt1000(mil).replace(/veintiuno$/, 'veintiún').replace(/uno$/, 'un') + ' millones');
    if (th) s.push(th === 1 ? 'mil' : lt1000(th).replace(/veintiuno$/, 'veintiún').replace(/uno$/, 'un') + ' mil');
    if (rest) s.push(lt1000(rest));
    return s.join(' ');
  }
  function amountWords(total, lang, cur) {
    const whole = Math.floor(total + 1e-9), cents = Math.round((total - whole) * 100);
    if (lang === 'es') {
      // 名词前：uno→un，veintiuno→veintiún；整百万后加 de
      let w = wordsEs(whole).replace(/veintiuno$/, 'veintiún').replace(/uno$/, 'un');
      if (/(millón|millones)$/.test(w)) w += ' de';
      const unit = cur === 'USD' ? (whole === 1 ? 'dólar estadounidense' : 'dólares estadounidenses') : cur;
      return 'Son: ' + w.charAt(0).toUpperCase() + w.slice(1) + ' ' + unit + ' con ' + String(cents).padStart(2, '0') + '/100.';
    }
    return 'Say ' + (cur === 'USD' ? 'US Dollars' : cur) + ' ' + wordsEn(whole) + (cents ? ' and Cents ' + wordsEn(cents) : '') + ' Only.';
  }

  const num = (v) => { const x = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isNaN(x) ? null : x; };
  const money = (v) => (v == null ? '' : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const fmtDate = (d, lang) => d.toLocaleDateString(lang === 'es' ? 'es-ES' : 'en-US', { year: 'numeric', month: 'short', day: 'numeric' });

  function piTotals(pi) {
    const subtotal = pi.items.reduce((s, it) => s + (num(it.qty) || 0) * (num(it.price) || 0), 0);
    const f = num(pi.freight), ins = num(pi.insurance), dis = num(pi.discount);
    return { subtotal, freight: f, insurance: ins, discount: dis, total: subtotal + (f || 0) + (ins || 0) - (dis || 0) };
  }

  function nextPiNo() {
    const cfg = piCfg.get();
    const d = new Date();
    const ds = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    const seq = store.get('piSeq', {});
    const n = (seq[ds] || 0) + 1;
    return { no: (cfg.prefix || 'PI') + '-' + ds + '-' + String(n).padStart(3, '0'), ds, n };
  }
  function commitPiNo(no) {
    const m = no.match(/-(\d{8})-(\d+)$/);
    if (!m) return;
    const seq = store.get('piSeq', {});
    seq[m[1]] = Math.max(seq[m[1]] || 0, parseInt(m[2], 10));
    store.set('piSeq', seq);
  }

  /* ---------- 渲染 PI（客户看到的样子；全部内联样式，避免受 WhatsApp 样式影响） ---------- */
  function renderPiPage(pi, cfg) {
    const T = PI_T[pi.lang] || PI_T.en;
    const NAVY = '#0f2a44', GRAY = '#52606d', LIGHT = '#7b8794', LINE = '#e4e7eb';
    const lab = (t) => h('span', { style: 'font-size:10px;letter-spacing:.06em;color:' + LIGHT + ';text-transform:uppercase' }, t);
    const box = (title, ...kids) => h('div', { style: 'border:1px solid ' + LINE + ';border-radius:4px;padding:10px 12px' },
      h('div', { style: 'margin-bottom:4px' }, lab(title)), ...kids);
    const line = (k, v) => (v ? h('div', null, h('b', null, k + ': '), String(v)) : null);
    const tot = piTotals(pi);
    const cur = pi.currency || 'USD';
    const date = new Date(pi.dateTs || Date.now());
    const valid = new Date(date.getTime() + (num(pi.validDays) || 15) * 86400000);

    const page = h('div', { style: 'all:initial;display:block;box-sizing:border-box;width:794px;min-height:1123px;background:#fff;color:#1f2933;' +
      'font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;padding:40px 44px;position:relative' });

    // 顶部
    page.appendChild(h('div', { style: 'display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid ' + NAVY + ';padding-bottom:14px' },
      h('div', { style: 'display:flex;gap:12px;align-items:center;max-width:430px' },
        cfg.logo ? h('img', { src: cfg.logo, style: 'width:56px;height:56px;object-fit:contain' }) : null,
        h('div', null,
          h('div', { style: 'font-size:16px;font-weight:700;color:' + NAVY }, cfg.name),
          cfg.nameCn ? h('div', { style: 'color:' + GRAY }, cfg.nameCn) : null,
          h('div', { style: 'color:' + GRAY + ';font-size:11px' }, cfg.address),
          h('div', { style: 'color:' + GRAY + ';font-size:11px' }, [cfg.phone, cfg.email, cfg.web].filter(Boolean).join(' · ')))),
      h('div', { style: 'text-align:right' },
        h('div', { style: 'font-size:24px;font-weight:700;letter-spacing:.04em;color:' + NAVY }, T.title),
        h('table', { style: 'margin-left:auto;margin-top:4px;border-collapse:collapse' },
          h('tr', null, h('td', { style: 'padding-right:10px' }, lab(T.no)), h('td', { style: 'font-weight:700' }, pi.no)),
          h('tr', null, h('td', { style: 'padding-right:10px' }, lab(T.date)), h('td', null, fmtDate(date, pi.lang))),
          h('tr', null, h('td', { style: 'padding-right:10px' }, lab(T.valid)), h('td', null, fmtDate(valid, pi.lang)))))));

    // 买卖双方
    const b = pi.buyer || {};
    page.appendChild(h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:16px 0' },
      box(T.seller, h('div', { style: 'font-weight:700' }, cfg.name),
        cfg.contact ? h('div', { style: 'color:' + GRAY }, T.contact + ': ' + cfg.contact) : null,
        cfg.phone ? h('div', { style: 'color:' + GRAY }, cfg.phone) : null),
      box(T.buyer, h('div', { style: 'font-weight:700' }, [b.name, b.company].filter(Boolean).join(' · ') || '-'),
        h('div', { style: 'color:' + GRAY }, [b.address, b.city, b.country].filter(Boolean).join(', ')),
        h('div', { style: 'color:' + GRAY }, [b.phone, b.email].filter(Boolean).join(' · ')))));

    // 明细表
    const th = (t, right, w) => h('th', { style: 'background:' + NAVY + ';color:#fff;font-weight:500;font-size:11px;padding:8px;text-align:' + (right ? 'right' : 'left') + (w ? ';width:' + w : '') }, t);
    const td = (c, right, bold) => h('td', { style: 'padding:10px 8px;border-bottom:1px solid ' + LINE + ';vertical-align:top;text-align:' + (right ? 'right' : 'left') + (bold ? ';font-weight:700' : '') }, c);
    const table = h('table', { style: 'width:100%;border-collapse:collapse' },
      h('tr', null, th('#', false, '28px'), th(T.desc), th(T.color, false, '80px'), th(T.qty, true, '44px'), th(T.unit, true, '96px'), th(T.amount, true, '104px')));
    pi.items.forEach((it, i) => {
      const q = num(it.qty) || 0, p = num(it.price);
      table.appendChild(h('tr', null,
        td(String(i + 1)),
        td(h('div', null, h('div', { style: 'font-weight:700' }, it.model || ''), it.spec ? h('div', { style: 'color:' + GRAY }, it.spec) : null)),
        td(it.color || ''), td(String(q), true), td(money(p), true), td(money(p == null ? null : p * q), true, true)));
    });
    page.appendChild(table);

    // 条款 + 汇总
    const sumRow = (k, v) => h('tr', null, h('td', { style: 'color:' + GRAY + ';padding:3px 0' }, k), h('td', { style: 'text-align:right' }, v));
    const fv = (raw, n) => (n != null ? money(n) : (raw ? (/includ|incluid/i.test(raw) ? T.included : String(raw)) : null));
    const sumTable = h('table', { style: 'width:260px;border-collapse:collapse' }, sumRow(T.subtotal, money(tot.subtotal)));
    [[T.freight, fv(pi.freight, tot.freight)], [T.insurance, fv(pi.insurance, tot.insurance)], [T.discount, tot.discount ? '-' + money(tot.discount) : null]]
      .forEach(([k, v]) => { if (v) sumTable.appendChild(sumRow(k, v)); });
    sumTable.appendChild(h('tr', null, h('td', { colspan: '2', style: 'padding:0' },
      h('div', { style: 'background:' + NAVY + ';color:#fff;border-radius:4px;padding:9px 12px;margin-top:6px;display:flex;justify-content:space-between;align-items:baseline' },
        h('span', { style: 'font-size:10px;letter-spacing:.06em' }, T.total + ' (' + cur + ')'),
        h('span', { style: 'font-size:18px;font-weight:700' }, money(tot.total))))));
    page.appendChild(h('div', { style: 'display:flex;justify-content:space-between;gap:16px;margin-top:12px' },
      h('div', { style: 'flex:1;color:' + GRAY },
        pi.incoterm ? h('div', null, lab(T.term), ' ' + pi.incoterm + (pi.pod ? ' ' + pi.pod : '')) : null,
        pi.pol ? h('div', null, lab(T.pol), ' ' + pi.pol) : null,
        h('div', { style: 'margin-top:6px;font-style:italic' }, amountWords(tot.total, pi.lang, cur))),
      sumTable));

    page.appendChild(h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:18px' },
      box(T.terms, line(T.payment, pi.payment), line(T.delivery, pi.delivery), line(T.warranty, pi.warranty), line(T.remarks, pi.remarks)),
      box(T.bank, line(T.beneficiary, cfg.bankBeneficiary), line(T.bankName, cfg.bankName), line(T.bankAddr, cfg.bankAddress),
        line(T.swift, cfg.bankSwift), line(T.account, cfg.bankAccount))));

    page.appendChild(h('div', { style: 'display:flex;justify-content:space-between;align-items:flex-end;margin-top:26px' },
      h('div', { style: 'color:' + LIGHT + ';font-size:10px;max-width:380px' }, T.note),
      h('div', { style: 'text-align:center;width:200px;position:relative' },
        cfg.seal ? h('img', { src: cfg.seal, style: 'width:120px;height:120px;object-fit:contain;display:block;margin:0 auto -12px;opacity:.92' }) : h('div', { style: 'height:60px' }),
        h('div', { style: 'border-top:1px solid #1f2933;padding-top:3px;font-size:10px;color:' + GRAY }, T.sign))));
    return page;
  }

  /* ---------- 生成 PDF ---------- */
  function makePiFiles(pi, cfg, baseName) { return makePdfFiles(renderPiPage(pi, cfg), baseName); }
  // 把一个 794px 宽的页面元素生成 PDF（超过一页自动分页）和一张 JPG 预览图
  async function makePdfFiles(page, baseName) {
    if (typeof html2canvas !== 'function' || !window.jspdf) throw new Error('PDF 组件没有加载成功，请刷新页面重试');
    const holder = h('div', { style: 'position:fixed;left:-20000px;top:0;z-index:-1' });
    holder.appendChild(page);
    document.body.appendChild(holder);
    try {
      await Promise.all([...page.querySelectorAll('img')].map((im) => (im.complete ? 0 : new Promise((r) => { im.onload = im.onerror = r; }))));
      const canvas = await html2canvas(page, { scale: 2, backgroundColor: '#ffffff', logging: false, windowWidth: 794, useCORS: true });
      // 图片版：客户在聊天里不用点开就能看到 PI
      const imgBlob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
      const { jsPDF } = window.jspdf;
      const pdf = new jsPDF({ orientation: 'p', unit: 'mm', format: 'a4' });
      const pw = 210, ph = 297;
      const imgH = canvas.height * pw / canvas.width;
      if (imgH <= ph + 0.5) {
        pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, pw, imgH);
      } else {
        // 内容超过一页：按 A4 高度切片
        const sliceH = Math.floor(canvas.width * ph / pw);
        for (let y = 0, first = true; y < canvas.height; y += sliceH, first = false) {
          const c = document.createElement('canvas');
          c.width = canvas.width; c.height = Math.min(sliceH, canvas.height - y);
          const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
          ctx.drawImage(canvas, 0, y, c.width, c.height, 0, 0, c.width, c.height);
          if (!first) pdf.addPage();
          pdf.addImage(c.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, pw, c.height * pw / c.width);
        }
      }
      return {
        pdf: new File([pdf.output('blob')], baseName + '.pdf', { type: 'application/pdf' }),
        img: new File([imgBlob], baseName + '.jpg', { type: 'image/jpeg' }),
      };
    } finally {
      holder.remove();
    }
  }

  // 把文件放进 WhatsApp 的发送预览（不会自动发送）
  async function attachToChat(files) {
    const el = getInput();
    if (!el) throw new Error('请先打开客户聊天');
    el.focus();
    const dt = new DataTransfer();
    files.forEach((f) => dt.items.add(f));
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
  }

  // 含中文的字段，翻译成 PI 语言
  async function localizeFields(pi) {
    const out = JSON.parse(JSON.stringify(pi));
    const to = pi.lang === 'es' ? 'es' : 'en';
    const tr = async (s) => (s && hasChinese(String(s)) ? (await translate(String(s), to)).text : s);
    for (const k of ['payment', 'delivery', 'warranty', 'remarks', 'pol', 'pod', 'freight', 'insurance']) out[k] = await tr(out[k]);
    for (const k of Object.keys(out.buyer || {})) out.buyer[k] = await tr(out.buyer[k]);
    for (const it of out.items) { it.model = await tr(it.model); it.spec = await tr(it.spec); it.color = await tr(it.color); }
    return out;
  }

  /* ---------- AI 从聊天提取 ---------- */
  async function extractPiFromChat(conv, chatName) {
    const system = [
      '你帮中国汽车出口经销商从 WhatsApp 聊天中提取形式发票（PI）需要的信息。',
      '【我方业务】\n' + ai.biz,
      '【规则】',
      '- 只提取聊天里明确出现的内容，没有的填 null，不要猜。',
      '- 单价只取我方在聊天里报过的价格（数字，不带货币符号）；没报过就 null。',
      '- 文字字段用英文填写；如果客户主要用西班牙语交流，lang 填 "es" 且文字字段用西班牙语，否则 lang 填 "en"。',
      '- 只输出 JSON：{"lang":"en|es","buyer":{"name":null,"company":null,"address":null,"city":null,"country":null,"phone":null,"email":null},' +
        '"items":[{"model":"品牌车型，如 Chery RELY R8","spec":"配置：发动机/燃料/变速箱/驱动/年款等","color":null,"qty":1,"price":null}],' +
        '"currency":"USD","incoterm":"CIF/FOB/EXW 等，没有则 null","pol":"起运港","pod":"目的港",' +
        '"freight":"运费数字，或 included，或 null","insurance":"保险费数字，或 included，或 null","payment":null,"delivery":null,"remarks":null}',
    ].join('\n');
    const { json } = await callDeepSeek([{ role: 'system', content: system }, { role: 'user', content: convText(conv, chatName) }], 1200);
    return json || {};
  }

  function blankPi(chatName) {
    const cfg = piCfg.get();
    const phoneLike = /^\+?[\d\s\-()]{7,}$/.test(chatName || '');
    return {
      lang: 'en', no: nextPiNo().no, dateTs: Date.now(), validDays: cfg.validDays || 15, currency: 'USD',
      buyer: { name: phoneLike ? '' : (chatName || ''), company: '', address: '', city: '', country: '', phone: phoneLike ? chatName : '', email: '' },
      items: [{ model: '', spec: '', color: '', qty: 1, price: '' }],
      incoterm: cfg.incoterm || '', pol: cfg.pol || '', pod: '', freight: '', insurance: '', discount: '',
      payment: cfg.payment || '', delivery: cfg.delivery || '', warranty: cfg.warranty || '', remarks: cfg.remarks || '',
    };
  }
  function mergeExtracted(pi, x) {
    const pick = (v) => (v == null || v === '' || /^null|unknown|未知$/i.test(String(v)) ? '' : v);
    if (x.lang === 'es' || x.lang === 'en') pi.lang = x.lang;
    const xb = x.buyer || {};
    Object.keys(pi.buyer).forEach((k) => { const v = pick(xb[k]); if (v) pi.buyer[k] = String(v); });
    if (Array.isArray(x.items) && x.items.length) {
      pi.items = x.items.map((it) => ({ model: pick(it.model), spec: pick(it.spec), color: pick(it.color), qty: pick(it.qty) || 1, price: pick(it.price) }));
    }
    ['currency', 'incoterm', 'pol', 'pod', 'freight', 'insurance', 'payment', 'delivery', 'remarks'].forEach((k) => { const v = pick(x[k]); if (v) pi[k] = String(v); });
    return pi;
  }

  /* ---------- PI 编辑界面（右栏） ---------- */
  async function openPI(fresh) {
    const chatName = getChatName();
    if (!chatName) { toast('请先打开客户聊天', true); return; }
    panelChat = chatName;
    panelView = 'pi';
    panelBack = null;
    const drafts = store.get('piDrafts', {});
    if (drafts[chatName] && !fresh) { renderPiEditor(drafts[chatName], false); return; }
    let pi = blankPi(chatName);
    if (!ai.apiKey) { renderPiEditor(pi, true); toast('没有填 DeepSeek Key，只能手动填写', true); return; }
    showPanel(h('div', { class: 'wp-muted', style: 'padding:24px 0;text-align:center' }, 'AI 正在从聊天中提取 PI 信息…'), '生成 PI');
    try {
      pi = mergeExtracted(pi, await extractPiFromChat(readConversation(80), chatName));
    } catch (e) { toast('提取失败：' + e.message + '，请手动填写', true, { err: e, mod: 'pi', ev: 'pi-extract' }); }
    if (getChatName() === chatName && panelView === 'pi') renderPiEditor(pi, true);
  }

  function renderPiEditor(pi, isNew) {
    const chatName = getChatName();
    const save = () => { const d = store.get('piDrafts', {}); d[chatName] = pi; store.set('piDrafts', d); };
    const field = (label, obj, key, opts) => {
      opts = opts || {};
      const inp = h(opts.area ? 'textarea' : 'input', { class: 'pi-in', rows: opts.area ? '2' : null, placeholder: opts.ph || '' });
      if (!opts.area) inp.type = 'text';
      inp.value = obj[key] == null ? '' : obj[key];
      const mark = () => inp.classList.toggle('pi-miss', !String(inp.value).trim() && !opts.optional);
      inp.addEventListener('input', () => { obj[key] = inp.value; mark(); save(); refreshTotal(); });
      mark();
      return h('label', { class: 'pi-f' + (opts.half ? ' half' : '') }, h('span', null, label), inp);
    };
    const totalEl = h('div', { class: 'pi-total' });
    const refreshTotal = () => { const t = piTotals(pi); totalEl.textContent = '合计 ' + (pi.currency || 'USD') + ' ' + money(t.total); };

    const itemsBox = h('div');
    const renderItems = () => {
      itemsBox.innerHTML = '';
      pi.items.forEach((it, i) => {
        itemsBox.appendChild(h('div', { class: 'pi-item' },
          h('div', { class: 'pi-item-h' }, h('b', null, '车辆 ' + (i + 1)),
            pi.items.length > 1 ? h('button', { class: 'sec', onclick: () => { pi.items.splice(i, 1); save(); renderItems(); refreshTotal(); } }, '删除') : null),
          field('车型', it, 'model', { ph: 'Chery RELY R8' }),
          field('配置', it, 'spec', { ph: '2.0T Diesel · 8AT · 4x4 · 2026', optional: false }),
          h('div', { class: 'pi-row' },
            field('颜色', it, 'color', { half: true }),
            field('数量', it, 'qty', { half: true })),
          field('单价', it, 'price', { ph: '25000' })));
      });
      itemsBox.appendChild(h('button', { class: 'sec', onclick: () => { pi.items.push({ model: '', spec: '', color: '', qty: 1, price: '' }); save(); renderItems(); } }, '+ 添加车辆'));
    };
    renderItems();
    refreshTotal();

    const langSel = h('select', { class: 'pi-in' }, h('option', { value: 'en' }, 'English 英文版'), h('option', { value: 'es' }, 'Español 西班牙语版'));
    langSel.value = pi.lang || 'en';
    langSel.addEventListener('change', () => { pi.lang = langSel.value; save(); });

    const busyBtn = (btn, fn) => async () => {
      const old = btn.textContent; btn.disabled = true; btn.textContent = '处理中…';
      try { await fn(); } catch (e) { toast(e.message, true, { err: e, mod: 'pi', ev: 'pi-make' }); } finally { btn.disabled = false; btn.textContent = old; }
    };
    const build = async () => {
      const cfg = piCfg.get();
      if (!cfg.bankAccount || !cfg.bankName) toast('提醒：设置里还没填银行信息', true);
      const loc = await localizeFields(pi);
      const safe = (pi.buyer.name || pi.buyer.phone || 'customer').replace(/[^\w\-]+/g, '_').slice(0, 40);
      return makePiFiles(loc, cfg, pi.no + '_' + safe);
    };
    const recordSent = () => {
      commitPiNo(pi.no);
      const rec = store.get('piRecords', []);
      rec.push({ no: pi.no, chat: chatName, at: Date.now(), total: piTotals(pi).total, currency: pi.currency || 'USD', lang: pi.lang });
      store.set('piRecords', rec.slice(-500));
      save();
    };
    const previewBtn = h('button', { class: 'sec' }, '预览');
    previewBtn.onclick = busyBtn(previewBtn, async () => { showPiPreview(renderPiPage(await localizeFields(pi), piCfg.get())); });
    const withImg = h('input', { type: 'checkbox' });
    withImg.checked = store.get('piWithImg', true);
    withImg.addEventListener('change', () => store.set('piWithImg', withImg.checked));
    const sendBtn = h('button', null, '生成并放进聊天');
    sendBtn.onclick = busyBtn(sendBtn, async () => {
      const f = await build();
      await attachToChat(withImg.checked ? [f.img, f.pdf] : [f.pdf]);
      recordSent();
      toast((withImg.checked ? 'PI 图片和 PDF' : 'PDF') + ' 已放进发送预览，确认后点发送');
    });
    const dlBtn = h('button', { class: 'sec' }, '下载 PDF');
    dlBtn.onclick = busyBtn(dlBtn, async () => {
      const file = (await build()).pdf;
      const a = h('a', { href: URL.createObjectURL(file), download: file.name });
      document.body.appendChild(a); a.click(); a.remove();
      recordSent();
    });

    const b = pi.buyer;
    const cfgNow = piCfg.get();
    const missingCfg = [
      !cfgNow.logo && 'Logo', !cfgNow.seal && '公章',
      !(cfgNow.bankName && cfgNow.bankAccount && cfgNow.bankSwift) && '银行信息',
      !(cfgNow.phone || cfgNow.email) && '公司电话/邮箱',
    ].filter(Boolean);
    const box = h('div', { class: 'pi-ed' },
      missingCfg.length ? h('div', { class: 'pi-warn' }, '还没设置：' + missingCfg.join('、') + '。',
        h('button', { class: 'sec', style: 'margin-left:6px', onclick: () => openSettings('pi') }, '去设置')) : null,
      h('div', { class: 'wp-muted' }, (isNew ? 'AI 已从聊天中提取，' : '这是上次保存的 PI，') + '黄色框是需要你补充的内容。中文也可以，生成时会自动翻译。'),
      h('div', { class: 'pi-row' }, field('PI 编号', pi, 'no', { half: true }), h('label', { class: 'pi-f half' }, h('span', null, '语言'), langSel)),
      h('div', { class: 'wp-sec' }, '买方'),
      field('姓名', b, 'name'), field('公司（可选）', b, 'company', { optional: true }),
      field('地址', b, 'address'),
      h('div', { class: 'pi-row' }, field('城市', b, 'city', { half: true }), field('国家', b, 'country', { half: true })),
      h('div', { class: 'pi-row' }, field('电话/WhatsApp', b, 'phone', { half: true }), field('邮箱（可选）', b, 'email', { half: true, optional: true })),
      h('div', { class: 'wp-sec' }, '车辆明细'), itemsBox,
      h('div', { class: 'wp-sec' }, '价格条款'),
      h('div', { class: 'pi-row' }, field('币种', pi, 'currency', { half: true }), field('贸易术语', pi, 'incoterm', { half: true, ph: 'CIF' })),
      h('div', { class: 'pi-row' }, field('起运港', pi, 'pol', { half: true }), field('目的港', pi, 'pod', { half: true, ph: 'Belize City' })),
      h('div', { class: 'pi-row' }, field('运费', pi, 'freight', { half: true, optional: true, ph: '数字或 included' }), field('保险费', pi, 'insurance', { half: true, optional: true, ph: '数字或 included' })),
      h('div', { class: 'pi-row' }, field('折扣', pi, 'discount', { half: true, optional: true }), field('有效天数', pi, 'validDays', { half: true })),
      totalEl,
      h('div', { class: 'wp-sec' }, '条款'),
      field('付款方式', pi, 'payment', { area: true }), field('交期', pi, 'delivery', { area: true }),
      field('质保', pi, 'warranty', { area: true, optional: true }), field('备注', pi, 'remarks', { area: true, optional: true }),
      h('label', { class: 'ws-inline', style: 'display:flex;gap:6px;align-items:center;margin-top:10px;font-size:12px' }, withImg, '同时附一张 PI 图片（客户在聊天里直接能看到）'),
      h('div', { class: 'wp-foot pi-actions' }, sendBtn, previewBtn, dlBtn),
      h('div', { class: 'wp-foot' },
        h('button', { class: 'sec', onclick: () => { if (confirmInline(box, '重新从聊天提取会覆盖当前内容')) openPI(true); } }, '重新从聊天提取'),
        h('button', { class: 'sec', onclick: () => { pi.no = nextPiNo().no; pi.dateTs = Date.now(); save(); renderPiEditor(pi, false); toast('已换新编号 ' + pi.no); } }, '新编号（改版重发）'),
        h('button', { class: 'sec', onclick: () => openSettings('pi') }, '⚙ 公司/银行/公章'),
        h('button', { class: 'sec', onclick: backToResult }, '← 返回分析')));
    save();
    showPanel(box, '生成 PI');
  }
  // 简单的二次确认：第一次点提示，3 秒内再点才执行
  let confirmAt = 0;
  function confirmInline(_box, msg) {
    if (Date.now() - confirmAt < 3000) { confirmAt = 0; return true; }
    confirmAt = Date.now(); toast(msg + '，再点一次确认'); return false;
  }

  const piModal = h('div', { id: 'wat-pi-modal' });
  document.documentElement.appendChild(piModal);
  function showPiPreview(page) {
    piModal.innerHTML = '';
    const scale = Math.min(1, (window.innerHeight - 80) / 1123);
    const wrap = h('div', { style: 'transform:scale(' + scale + ');transform-origin:top center;box-shadow:0 8px 30px rgba(0,0,0,.3)' }, page);
    piModal.appendChild(h('div', { class: 'pim-bar' }, h('span', null, 'PI 预览（客户看到的样子）'), h('button', { onclick: () => { piModal.style.display = 'none'; } }, '关闭')));
    piModal.appendChild(h('div', { style: 'height:' + Math.ceil(1123 * scale) + 'px;display:flex;justify-content:center' }, wrap));
    piModal.style.display = 'block';
  }

  /* ---------- PI 设置 ---------- */
  function piSettingsSection() {
    const cfg = piCfg.get();
    const inputs = {};
    const f = (label, key, opts) => {
      opts = opts || {};
      const el = h(opts.area ? 'textarea' : 'input', { rows: opts.area ? '2' : null, placeholder: opts.ph || '', autocomplete: 'off' });
      if (!opts.area) el.type = 'text';
      el.value = cfg[key] == null ? '' : cfg[key];
      inputs[key] = el;
      return h('div', null, h('label', null, label), el);
    };
    const imgField = (label, key) => {
      const prev = h('img', { style: 'max-width:90px;max-height:90px;display:' + (cfg[key] ? 'block' : 'none') + ';margin-top:4px' });
      if (cfg[key]) prev.src = cfg[key];
      const file = h('input', { type: 'file', accept: 'image/*' });
      file.addEventListener('change', () => {
        const fl = file.files[0]; if (!fl) return;
        const rd = new FileReader();
        rd.onload = () => { cfg[key] = rd.result; prev.src = rd.result; prev.style.display = 'block'; };
        rd.readAsDataURL(fl);
      });
      const clear = h('button', { class: 'sec', onclick: () => { cfg[key] = ''; prev.style.display = 'none'; } }, '清除');
      return h('div', null, h('label', null, label), h('div', { style: 'display:flex;gap:8px;align-items:center' }, file, clear), prev);
    };
    const sec = h('div', { class: 'ws-pi' },
      h('div', { class: 'wp-muted' }, '这里填一次就行，以后每张 PI 都会自动带出。只保存在这台电脑的浏览器里。'),
      f('公司英文名', 'name'), f('公司中文名', 'nameCn'), f('公司地址', 'address', { area: true }),
      f('电话', 'phone'), f('邮箱', 'email'), f('网站', 'web'), f('联系人（显示在卖方栏）', 'contact'),
      imgField('Logo（可选）', 'logo'), imgField('公章图片（PNG 透明底效果最好）', 'seal'),
      f('收款人', 'bankBeneficiary'), f('开户银行', 'bankName'), f('银行地址', 'bankAddress'), f('SWIFT', 'bankSwift'), f('银行账号', 'bankAccount'),
      f('默认付款方式（可写中文）', 'payment', { area: true, ph: '如：30% T/T 定金，70% 发货前付清' }),
      f('默认交期（可写中文）', 'delivery', { area: true, ph: '如：收到定金后 30 天内发货' }),
      f('默认质保（可写中文）', 'warranty', { area: true }),
      f('默认起运港', 'pol'), f('默认贸易术语', 'incoterm'), f('PI 有效天数', 'validDays'), f('PI 编号前缀', 'prefix'));
    sec.save = () => {
      Object.keys(inputs).forEach((k) => { cfg[k] = inputs[k].value.trim(); });
      cfg.validDays = parseInt(cfg.validDays, 10) || 15;
      piCfg.set(cfg);
    };
    return sec;
  }

  /* ======================================================================
   *  车型资料：导入资料包（配置参数 + 照片 + 视频）→ 一键发介绍、照片、规格书 PDF、视频
   *  参数和价格只存在这台电脑的浏览器里：文字在 GM 存储（catalog / catPrice），照片视频在 IndexedDB（wat-media）
   * ==================================================================== */
  const catStore = {
    get() { const c = store.get('catalog', null); return c && Array.isArray(c.groups) ? c : null; },
    set(c) { store.set('catalog', c); },
    price() { return Object.assign({ port: 'Belize City', freight: '', insurance: '', override: {} }, store.get('catPrice', {}) || {}); },
    setPrice(p) { store.set('catPrice', p); },
  };
  // CIF 到港价：手动填的优先；否则 FOB + 运费 + 保险费（运费没填就算不出来）
  function cifOf(v) {
    const p = catStore.price();
    const o = num(p.override && p.override[v.id]);
    if (o != null) return o;
    const f = num(p.freight);
    if (f == null || v.fob == null) return null;
    return v.fob + f + (num(p.insurance) || 0);
  }
  const groupHasCif = (g) => g.versions.some((v) => cifOf(v) != null);

  const mediaDb = (() => {
    let dbp = null;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('wat-media', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('media', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => { dbp = null; rej(r.error || new Error('无法打开本地媒体库')); };
    }));
    const tx = async (mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction('media', mode);
        const req = fn(t.objectStore('media'));
        t.oncomplete = () => res(req ? req.result : undefined);
        t.onerror = () => rej(t.error);
        t.onabort = () => rej(t.error || new Error('保存失败（可能是磁盘空间不足）'));
      });
    };
    return {
      all: () => tx('readonly', (s) => s.getAll()),
      put: (rec) => tx('readwrite', (s) => s.put(rec)),
      del: (id) => tx('readwrite', (s) => s.delete(id)),
      clear: () => tx('readwrite', (s) => s.clear()),
    };
  })();
  const mediaFor = (list, gid) => list.filter((m) => !m.groups || !m.groups.length || m.groups.includes(gid))
    .sort((a, b) => a.name.localeCompare(b.name));
  const fmtSize = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB');

  // 照片导入时压缩到最长边 1600px 的 JPG（原图动辄几 MB 到几十 MB）
  async function compressImage(file) {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
  }
  async function addMediaFile(file, groups, src) {
    const isImg = /^image\//.test(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name);
    const isVid = /^video\//.test(file.type) || /\.(mp4|mov|3gp)$/i.test(file.name);
    if (!isImg && !isVid) return null;
    const base = file.name.replace(/^.*[\\/]/, '');
    const blob = isImg ? await compressImage(file) : file;
    const rec = {
      id: 'm' + Date.now() + Math.random().toString(36).slice(2, 7), kind: isImg ? 'image' : 'video',
      name: isImg ? base.replace(/\.\w+$/, '') + '.jpg' : base, type: isImg ? 'image/jpeg' : (file.type || 'video/mp4'),
      size: blob.size, groups: groups || [], src: src || 'manual', at: Date.now(), blob,
    };
    await mediaDb.put(rec);
    return rec;
  }
  // 导入资料包文件夹：里面一个 .json（车型参数），子文件夹名是适用的车型组（如 diesel+gasoline、ev），放照片和视频
  async function importCatalogFolder(files, onProgress) {
    const list = [...files];
    const jf = list.find((f) => /\.json$/i.test(f.name));
    if (!jf) throw new Error('文件夹里没有找到资料包 .json 文件');
    let cat;
    try { cat = JSON.parse(await jf.text()); } catch (e) { throw new Error('资料包 .json 文件格式不对'); }
    if (!cat || cat.format !== 'wat-catalog-1' || !Array.isArray(cat.groups)) throw new Error('这不是车型资料包（format 不对）');
    // 资料包根目录下的 logo（如 logo.png）放进规格书页眉，不当作车型照片
    const depth = (f) => (f.webkitRelativePath || f.name).split('/').length;
    const lf = list.find((f) => depth(f) <= 2 && /logo/i.test(f.name) && /\.(png|jpe?g|webp|svg)$/i.test(f.name));
    if (lf) cat.logo = await blobToDataUrl(lf);
    catStore.set(cat);
    const ids = cat.groups.map((g) => g.id);
    const old = (await mediaDb.all()).filter((m) => m.src === 'pack');
    for (const m of old) await mediaDb.del(m.id); // 重新导入时替换上次资料包里的照片视频，手动添加的保留
    const media = list.filter((f) => f !== jf && f !== lf && /\.(jpe?g|png|webp|mp4|mov|3gp)$/i.test(f.name));
    let n = 0;
    for (const f of media) {
      const parts = (f.webkitRelativePath || f.name).split('/');
      const folder = parts.length > 2 ? parts[parts.length - 2] : '';
      const groups = folder.split('+').filter((x) => ids.includes(x));
      if (await addMediaFile(f, groups, 'pack')) n++;
      if (onProgress) onProgress(n, media.length);
    }
    return { cat, media: n };
  }

  /* ---------- 交给 AI 的车型资料（参数和 CIF 价） ---------- */
  function catalogContext() {
    const cat = catStore.get();
    if (!cat) return '';
    const p = catStore.price();
    const out = cat.groups.map((g) => {
      const lines = g.versions.map((v) => {
        const key = (cat.keyRows || []).map((r) => (v.key && v.key[r.id] ? r.en + ' ' + v.key[r.id] : '')).filter(Boolean).join('; ');
        const std = (cat.featRows || []).filter((f) => v.feat && v.feat[f.id] === 'S').map((f) => f.en).join(', ');
        const opt = (cat.featRows || []).filter((f) => v.feat && v.feat[f.id] === 'O').map((f) => f.en).join(', ');
        const cif = cifOf(v);
        return '- ' + v.name + '：' + key + (std ? '；标配：' + std : '') + (opt ? '；选装：' + opt : '') +
          (cif != null ? '；报价 CIF ' + p.port + ' USD ' + money(cif) : '');
      });
      return g.title.en + '（' + (g.zh || g.id) + '）\n' + lines.join('\n') + ((g.pending || []).length ? '\n待确认（不要给数字，说会尽快确认）：' + g.pending.join('；') : '');
    });
    const anyCif = cat.groups.some(groupHasCif);
    return '【车型资料（参数以此为准；有报价的版本可以直接报 CIF 价，没有的不要编）】\n' + out.join('\n\n') +
      (anyCif ? '\n\n报 CIF 价时要说明：CIF ' + p.port + ' 只包含到港的海运费和保险费，不包含进口关税、当地税费、港口费用和内陆运输。客户问落地价时，说明这些费用需要另算，不要自己估数字。' : '');
  }

  /* ---------- 规格书页面（客户看到的 PDF；全部内联样式） ---------- */
  const SPEC_T = {
    en: { title: 'SPECIFICATIONS', hl: 'Highlights', key: 'Key specifications', feat: 'Features', price: (port) => 'Price CIF ' + port + ' (USD)',
      legend: '● Standard   ○ Optional   — Not available', date: 'Date', valid: 'Prices valid until',
      cifNote: (port) => 'CIF ' + port + ': includes ocean freight and insurance to the port. Import duties, local taxes, port charges and inland delivery are not included.' },
    es: { title: 'FICHA TÉCNICA', hl: 'Puntos destacados', key: 'Especificaciones principales', feat: 'Equipamiento', price: (port) => 'Precio CIF ' + port + ' (USD)',
      legend: '● De serie   ○ Opcional   — No disponible', date: 'Fecha', valid: 'Precios válidos hasta',
      cifNote: (port) => 'CIF ' + port + ': incluye flete marítimo y seguro hasta el puerto. No incluye aranceles de importación, impuestos locales, gastos portuarios ni transporte terrestre.' },
  };
  function renderSpecPage(cat, g, lang, withPrice, heroUrl, cfg) {
    const T = SPEC_T[lang] || SPEC_T.en;
    const L = (o) => (o && (o[lang] || o.en)) || '';
    const NAVY = '#0f2a44', GRAY = '#52606d', LINE = '#e4e7eb';
    const p = catStore.price();
    const vs = g.versions;
    const logo = cat.logo || cfg.logo; // 资料包自带的 logo 优先，其次用 PI 设置里的
    const page = h('div', { style: 'all:initial;display:block;box-sizing:border-box;width:794px;background:#fff;color:#1f2933;' +
      'font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.45;padding:34px 40px' });
    page.appendChild(h('div', { style: 'display:flex;justify-content:space-between;align-items:center;border-bottom:3px solid ' + NAVY + ';padding-bottom:10px' },
      h('div', { style: 'display:flex;gap:10px;align-items:center' },
        logo ? h('img', { src: logo, style: 'width:48px;height:48px;object-fit:contain' }) : null,
        h('div', null, h('div', { style: 'font-size:14px;font-weight:700;color:' + NAVY }, cfg.name),
          h('div', { style: 'color:' + GRAY + ';font-size:10px' }, [cfg.phone, cfg.email, cfg.web].filter(Boolean).join(' · ')))),
      h('div', { style: 'text-align:right' }, h('div', { style: 'font-size:20px;font-weight:700;letter-spacing:.05em;color:' + NAVY }, T.title),
        h('div', { style: 'color:' + GRAY }, T.date + ': ' + fmtDate(new Date(), lang)))));
    page.appendChild(h('div', { style: 'font-size:22px;font-weight:700;color:' + NAVY + ';margin:14px 0 8px' }, L(g.title)));
    if (heroUrl) page.appendChild(h('img', { src: heroUrl, style: 'display:block;width:100%;height:300px;object-fit:cover;border-radius:6px' }));
    const hl = (g.highlights && (g.highlights[lang] || g.highlights.en)) || [];
    if (hl.length) {
      page.appendChild(h('div', { style: 'margin:14px 0 4px;font-size:10px;letter-spacing:.06em;color:#7b8794;text-transform:uppercase' }, T.hl));
      page.appendChild(h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:4px 18px' },
        hl.map((x) => h('div', null, h('span', { style: 'color:#25a35a;font-weight:700' }, '✓ '), x))));
    }
    const colW = Math.floor(60 / vs.length) + '%';
    const th = (t, w) => h('th', { style: 'background:' + NAVY + ';color:#fff;font-weight:600;font-size:10.5px;padding:7px 6px;text-align:' + (w ? 'center;width:' + w : 'left') }, t);
    const sec = (t) => h('tr', null, h('td', { colspan: String(vs.length + 1), style: 'background:#f0f4f8;color:' + NAVY + ';font-weight:700;padding:6px' }, t));
    const row = (label, vals, bold) => h('tr', null,
      h('td', { style: 'padding:5px 6px;border-bottom:1px solid ' + LINE + ';color:' + GRAY }, label),
      vals.map((x) => h('td', { style: 'padding:5px 6px;border-bottom:1px solid ' + LINE + ';text-align:center' + (bold ? ';font-weight:700;font-size:12px;color:' + NAVY : '') }, x || '—')));
    const table = h('table', { style: 'width:100%;border-collapse:collapse;margin-top:14px;font-size:11px;line-height:1.35;font-family:Arial,Helvetica,sans-serif;color:#1f2933' },
      h('tr', null, th(''), vs.map((v) => th(v.name, colW))));
    if (withPrice) table.appendChild(row(T.price(p.port), vs.map((v) => { const c = cifOf(v); return c == null ? '' : money(c); }), true));
    table.appendChild(sec(T.key));
    const tbd = lang === 'es' ? 'Por confirmar' : 'To be confirmed';
    (cat.keyRows || []).forEach((r) => {
      const vals = vs.map((v) => { const x = (v.key && v.key[r.id]) || ''; return /^(TBD|待定)$/i.test(x) ? tbd : x; });
      if (vals.some(Boolean)) table.appendChild(row(L(r), vals));
    });
    table.appendChild(sec(T.feat));
    const mark = { S: '●', O: '○' };
    (cat.featRows || []).forEach((f) => { const vals = vs.map((v) => mark[v.feat && v.feat[f.id]] || ''); if (vals.some(Boolean)) table.appendChild(row(L(f), vals)); });
    page.appendChild(table);
    page.appendChild(h('div', { style: 'margin-top:8px;color:' + GRAY + ';font-size:10px' }, T.legend));
    // 带价格时，在表格下方醒目说明 CIF 包含 / 不包含哪些费用，避免客户误以为是落地价
    if (withPrice) page.appendChild(h('div', { style: 'margin-top:6px;padding:6px 8px;background:#f0f4f8;border-left:3px solid ' + NAVY + ';color:#1f2933;font-size:10.5px' }, T.cifNote(p.port)));
    const notes = [L(cat.notes)];
    if (withPrice) notes.push(T.valid + ' ' + fmtDate(new Date(Date.now() + (num(cfg.validDays) || 15) * 86400000), lang) + '.');
    page.appendChild(h('div', { style: 'margin-top:6px;color:#7b8794;font-size:9.5px' }, notes.filter(Boolean).join(' ')));
    return page;
  }
  const blobToDataUrl = (blob) => new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });

  /* ---------- 右栏：发车型资料 ---------- */
  function guessGroup(cat) {
    const t = readConversation(40).map((m) => m.text).join(' ').toLowerCase();
    const has = (id) => cat.groups.some((g) => g.id === id);
    if (has('ev') && /\b(ev|electric|eléctric|electrica|battery|batería|charg|carga)\b/.test(t)) return 'ev';
    if (has('gasoline') && /\b(gasoline|petrol|gasolina)\b/.test(t)) return 'gasoline';
    return has('diesel') ? 'diesel' : cat.groups[0].id;
  }
  const catSel = {}; // 每个聊天记住上次选的车型组
  const catState = {}; // 「聊天|车型组」→ 介绍文字、选中的照片视频、规格书选项
  async function openCatalog() {
    const chatName = getChatName();
    if (!chatName) { toast('请先打开客户聊天', true); return; }
    panelChat = chatName;
    panelView = 'cat';
    panelBack = null;
    const cat = catStore.get();
    if (!cat) {
      showPanel(h('div', { style: 'padding:20px 0;text-align:center' }, h('div', { class: 'wp-muted', style: 'margin-bottom:10px' }, '还没有导入车型资料'),
        h('button', { onclick: () => openSettings('cat') }, '去导入')), '发车型资料');
      return;
    }
    let all = [];
    try { all = await mediaDb.all(); } catch (e) { toast('读取照片视频失败：' + e.message, true, { err: e, mod: 'vehicle', ev: 'media-read' }); }
    if (getChatName() !== chatName || panelView !== 'cat') return;
    const gid = catSel[chatName] && cat.groups.some((g) => g.id === catSel[chatName]) ? catSel[chatName] : guessGroup(cat);
    catSel[chatName] = gid;
    renderCatalogPanel(cat, cat.groups.find((g) => g.id === gid), all, chatName);
  }

  function renderCatalogPanel(cat, g, all, chatName) {
    const lang = getChatLang() === 'es' ? 'es' : 'en';
    const urls = [];
    const imgs = mediaFor(all, g.id).filter((m) => m.kind === 'image');
    const vids = mediaFor(all, g.id).filter((m) => m.kind === 'video');
    const hasCif = groupHasCif(g);
    // 每个聊天、每个车型组记住填过的介绍和选过的照片（去「改一改」再回来不丢）
    const key = chatName + '|' + g.id;
    const st = catState[key] || (catState[key] = { intro: '', introZh: '', introAi: false, picked: null, pickedV: [], spec: true, price: hasCif, lang });
    const picked = new Set(st.picked || imgs.slice(0, 4).map((m) => m.id));
    const pickedV = new Set(st.pickedV);
    const keepPicks = () => { st.picked = [...picked]; st.pickedV = [...pickedV]; };

    const tabs = h('div', { class: 'ask-top' }, cat.groups.map((x) => h('button', {
      class: x.id === g.id ? '' : 'sec',
      onclick: () => { catSel[chatName] = x.id; urls.forEach((u) => URL.revokeObjectURL(u)); renderCatalogPanel(cat, x, all, chatName); },
    }, x.zh || x.id)));

    // 介绍文字
    const intro = h('textarea', { class: 'wr-draft', rows: '7', placeholder: '点下面的按钮生成介绍，也可以直接写' });
    const introZh = h('div', { class: 'wp-zh' });
    const setIntro = (text, zh, isAi) => {
      intro.value = text; introZh.textContent = zh ? '中文：' + zh : '';
      st.intro = text; st.introZh = zh || ''; st.introAi = !!isAi;
    };
    setIntro(st.intro, st.introZh, st.introAi);
    intro.addEventListener('input', () => { st.intro = intro.value; });
    const stdBtn = h('button', { class: 'sec', onclick: () => {
      const hl = (g.highlights && (g.highlights[lang] || g.highlights.en)) || [];
      const cifs = g.versions.map(cifOf).filter((x) => x != null);
      const p = catStore.price();
      const low = cifs.length ? money(Math.min(...cifs)) : '';
      const priceLine = priceIn.checked && cifs.length ? (lang === 'es'
        ? '\nPrecio CIF ' + p.port + ': desde USD ' + low + ' (hasta el puerto; no incluye aranceles ni gastos locales)'
        : '\nPrice CIF ' + p.port + ': from USD ' + low + ' (to the port; import duties and local fees not included)') : '';
      setIntro((lang === 'es' ? 'Te presento la ' : 'Here is the ') + ((g.title && (g.title[lang] || g.title.en)) || '') + ':\n' +
        hl.map((x) => '• ' + x).join('\n') + priceLine + '\n' +
        (lang === 'es' ? 'Te envío fotos y la ficha técnica completa. ¿Qué versión te interesa?' : "I'm sending you photos and the full spec sheet. Which version are you interested in?"), '', false);
    } }, '标准介绍');
    const priceRule = () => (priceIn.checked && hasCif ? '可以提 CIF 起价。' : '不要提价格。');
    const refineBtn = h('button', { class: 'sec', title: '不满意的话，和 AI 对话继续修改；改好点「用这条，返回」' }, '✎ 和 AI 改一改');
    refineBtn.onclick = () => {
      if (!ai.apiKey) { toast('请先在 ⚙ 设置里填写 DeepSeek API Key', true); return; }
      openRefine({ reply: intro.value.trim(), reply_zh: st.introZh, scene: '车型介绍' }, { language: lang === 'es' ? 'Español' : 'English' }, {
        title: '修改车型介绍',
        extra: '- 这是一条介绍「' + g.title.en + '」的消息：参数只能来自【车型资料】，标了「待确认」的不要给数字；' + priceRule(),
        back: (text, zh) => { if (text && text !== st.intro) setIntro(text, zh, true); openCatalog(); },
      });
    };
    const aiBtn = h('button', { class: 'sec' }, 'AI 按客户需求写');
    aiBtn.onclick = async () => {
      if (!ai.apiKey) { toast('请先在 ⚙ 设置里填写 DeepSeek API Key', true); return; }
      aiBtn.disabled = true; aiBtn.textContent = '写作中…';
      try {
        const conv = readConversation(40);
        const system = baseContext(conv, chatName) + '\n\n' + [
          '【本次任务：给这位客户写一条介绍「' + g.title.en + '」的 WhatsApp 消息】',
          '- 从【车型资料】里挑 3～4 个和这位客户需求最相关的卖点（比如他关心的用途、对比的品牌、预算、里程或油耗），用他的语言、按这位销售的风格写，不超过 80 个单词，可以分行。',
          '- 参数只能来自【车型资料】，标了「待确认」的不要给数字。' + priceRule(),
          '- 结尾说明会发照片和规格书，并问一个推进的问题（比如他更想要哪个版本）。',
          '- 只输出 JSON：{"reply":"客户语言的消息","reply_zh":"中文意思"}',
        ].join('\n');
        const { json } = await callDeepSeek([{ role: 'system', content: system }, { role: 'user', content: convText(conv, chatName) }], 800);
        if (!json || !json.reply) throw new Error('AI 没有写出介绍，请重试');
        if (getChatName() === chatName && panelView === 'cat') setIntro(String(json.reply), String(json.reply_zh || ''), true);
        else { st.intro = String(json.reply); st.introZh = String(json.reply_zh || ''); st.introAi = true; }
      } catch (e) { toast(e.message, true, { err: e, mod: 'vehicle', ev: 'intro-ai' }); } finally { aiBtn.disabled = false; aiBtn.textContent = 'AI 按客户需求写'; }
    };

    // 照片
    const grid = h('div', { style: 'display:grid;grid-template-columns:repeat(4,1fr);gap:6px' });
    imgs.forEach((m) => {
      const u = URL.createObjectURL(m.blob); urls.push(u);
      const im = h('img', { src: u, title: m.name, style: 'width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:6px;cursor:pointer;box-sizing:border-box' });
      const paint = () => { im.style.outline = picked.has(m.id) ? '3px solid #25d366' : '1px solid #d1d7db'; im.style.opacity = picked.has(m.id) ? '1' : '.55'; };
      im.onclick = () => { if (picked.has(m.id)) picked.delete(m.id); else picked.add(m.id); keepPicks(); paint(); refreshSend(); };
      paint(); grid.appendChild(im);
    });

    // 规格书
    const specIn = h('input', { type: 'checkbox' }); specIn.checked = st.spec;
    const priceIn = h('input', { type: 'checkbox' }); priceIn.checked = hasCif && st.price; priceIn.disabled = !hasCif;
    priceIn.onchange = () => { st.price = priceIn.checked; };
    const langSel = h('select', { class: 'pi-in', style: 'width:auto' }, h('option', { value: 'en' }, 'English'), h('option', { value: 'es' }, 'Español'));
    langSel.value = st.lang || lang;
    langSel.onchange = () => { st.lang = langSel.value; };
    const heroUrl = async () => { const m = imgs.find((x) => picked.has(x.id)) || imgs[0]; return m ? blobToDataUrl(m.blob) : ''; };
    const specPage = async () => renderSpecPage(cat, g, langSel.value, priceIn.checked && hasCif, await heroUrl(), piCfg.get());
    const prevBtn = h('button', { class: 'sec' }, '预览规格书');
    prevBtn.onclick = async () => { prevBtn.disabled = true; try { showPiPreview(await specPage()); } catch (e) { toast(e.message, true, { err: e, mod: 'vehicle', ev: 'spec-preview' }); } finally { prevBtn.disabled = false; } };

    // 视频
    const vidBox = h('div');
    vids.forEach((m) => {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = pickedV.has(m.id);
      cb.onchange = () => { if (cb.checked) pickedV.add(m.id); else pickedV.delete(m.id); keepPicks(); refreshSend(); };
      vidBox.appendChild(h('label', { class: 'ws-inline', style: 'display:flex;gap:6px;align-items:center;margin:3px 0' }, cb, '🎬 ' + m.name + '（' + fmtSize(m.size) + '）'));
    });

    const sendBtn = h('button');
    const refreshSend = () => {
      const parts = [picked.size ? '照片 ' + picked.size + ' 张' : '', specIn.checked ? '规格书' : '', pickedV.size ? '视频 ' + pickedV.size + ' 个' : ''].filter(Boolean);
      sendBtn.textContent = parts.length ? '放进聊天：' + parts.join(' + ') : '请先选择要发的内容';
      sendBtn.disabled = !parts.length;
    };
    specIn.onchange = () => { st.spec = specIn.checked; refreshSend(); };
    sendBtn.onclick = async () => {
      const old = sendBtn.textContent; sendBtn.disabled = true; sendBtn.textContent = '生成中…';
      try {
        const files = imgs.filter((m) => picked.has(m.id)).map((m) => new File([m.blob], m.name, { type: m.type }));
        if (specIn.checked) {
          const f = await makePdfFiles(await specPage(), 'RELY_R8_' + g.id + '_' + (langSel.value === 'es' ? 'Ficha_Tecnica' : 'Spec_Sheet'));
          files.push(f.img, f.pdf);
        }
        vids.filter((m) => pickedV.has(m.id)).forEach((m) => files.push(new File([m.blob], m.name, { type: m.type })));
        if (getChatName() !== chatName) throw new Error('聊天已切换，已取消');
        await attachToChat(files);
        toast('已放进发送预览（' + files.length + ' 个文件），确认后点发送');
      } catch (e) { toast(e.message, true, { err: e, mod: 'vehicle', ev: 'catalog-send' }); } finally { sendBtn.textContent = old; refreshSend(); }
    };
    refreshSend();

    const box = h('div', null,
      tabs,
      h('div', { class: 'wp-sec', style: 'margin-top:4px' }, '① 介绍文字（' + (lang === 'es' ? '西语' : '英语') + '）'),
      intro, introZh,
      h('div', { class: 'wp-btns', style: 'flex-wrap:wrap' }, stdBtn, aiBtn, refineBtn,
        h('button', { onclick: () => { if (intro.value.trim()) fillInput(intro.value.trim(), { ai: st.introAi }); else toast('介绍是空的', true); } }, '填入聊天')),
      h('div', { class: 'wp-sec' }, '② 照片（点图片选择 / 取消）'),
      imgs.length ? grid : h('div', { class: 'wp-muted' }, '这个车型还没有照片，去 ⚙ 设置 → 车型资料 添加'),
      h('div', { class: 'wp-sec' }, '③ 规格书 PDF（附一张预览图）'),
      h('label', { class: 'ws-inline', style: 'display:flex;gap:6px;align-items:center' }, specIn, '发送规格书'),
      h('label', { class: 'ws-inline', style: 'display:flex;gap:6px;align-items:center;margin-top:3px' }, priceIn,
        hasCif ? '带 CIF ' + catStore.price().port + ' 到港价' : '带到港价（还没设置运费，', hasCif ? null : h('a', { href: '#', onclick: (e) => { e.preventDefault(); openSettings('cat'); } }, '去设置'), hasCif ? null : '）'),
      h('div', { class: 'wp-btns' }, langSel, prevBtn),
      vids.length ? h('div', { class: 'wp-sec' }, '④ 视频（文件较大，发送会慢一些）') : null,
      vids.length ? vidBox : null,
      h('div', { class: 'wp-foot pi-actions' }, sendBtn),
      h('div', { class: 'wp-muted', style: 'margin-top:6px' }, '建议：先填入介绍文字并发送，再点上面的按钮发照片和规格书。不会自动发送，都要你确认。'));
    showPanel(box, '发车型资料');
  }

  /* ---------- 设置 → 车型资料 ---------- */
  function catalogSettingsSection() {
    const p = catStore.price();
    const portIn = h('input', { type: 'text' }); portIn.value = p.port;
    const freightIn = h('input', { type: 'text', placeholder: '每台运费，如 2800' }); freightIn.value = p.freight;
    const insIn = h('input', { type: 'text', placeholder: '每台保险费，如 80（可不填）' }); insIn.value = p.insurance;
    const override = Object.assign({}, p.override || {});
    const info = h('div', { class: 'wp-muted' });
    const priceBox = h('div');
    const mediaBox = h('div', { class: 'ws-pb' });
    const tmpPrice = () => ({ port: portIn.value.trim() || 'Belize City', freight: freightIn.value.trim(), insurance: insIn.value.trim(), override });
    const renderPrices = () => {
      const cat = catStore.get();
      priceBox.innerHTML = '';
      if (!cat) return;
      const keep = catStore.price();
      catStore.setPrice(tmpPrice()); // 临时用输入框里的值计算，关闭不保存时恢复
      const tbl = h('table', { style: 'width:100%;border-collapse:collapse;font-size:12px;margin-top:6px' },
        h('tr', null, ['版本', 'FOB', '手动 CIF（可不填）', 'CIF 到港价'].map((t) => h('th', { style: 'text-align:left;border-bottom:1px solid #e9edef;padding:3px' }, t))));
      cat.groups.forEach((g) => g.versions.forEach((v) => {
        const o = h('input', { type: 'text', style: 'width:90px', placeholder: '—' });
        o.value = override[v.id] == null ? '' : override[v.id];
        const cif = cifOf(v);
        o.onchange = () => { if (o.value.trim()) override[v.id] = o.value.trim(); else delete override[v.id]; renderPrices(); };
        tbl.appendChild(h('tr', null,
          h('td', { style: 'padding:3px' }, (g.zh || g.id) + ' ' + v.name),
          h('td', { style: 'padding:3px' }, v.fob == null ? '—' : money(v.fob)),
          h('td', { style: 'padding:3px' }, o),
          h('td', { style: 'padding:3px;font-weight:600' }, cif == null ? '—' : money(cif))));
      }));
      catStore.setPrice(keep);
      priceBox.appendChild(tbl);
    };
    [freightIn, insIn, portIn].forEach((x) => x.addEventListener('input', renderPrices));
    const groupSel = (cur, onChange) => {
      const cat = catStore.get();
      const s = h('select', { class: 'pi-in', style: 'width:auto' }, h('option', { value: '' }, '全部车型'),
        (cat ? cat.groups : []).map((g) => h('option', { value: g.id }, g.zh || g.id)));
      if (cur && cur.length > 1) s.appendChild(h('option', { value: cur.join('+') }, cur.map((id) => { const g = cat && cat.groups.find((x) => x.id === id); return (g && g.zh) || id; }).join(' + ')));
      s.value = (cur && cur.length) ? cur.join('+') : '';
      if (onChange) s.onchange = () => onChange(s.value ? s.value.split('+') : []);
      return s;
    };
    const renderMedia = async () => {
      const cat = catStore.get();
      let all = [];
      try { all = await mediaDb.all(); } catch (e) { info.textContent = '读取本地媒体库失败：' + e.message; return; }
      info.textContent = cat
        ? '已导入「' + (cat.name || '车型资料') + '」（' + (cat.updated || '') + '）：' + cat.groups.length + ' 个车型、' + cat.groups.reduce((s, g) => s + g.versions.length, 0) + ' 个版本；照片 ' +
          all.filter((m) => m.kind === 'image').length + ' 张、视频 ' + all.filter((m) => m.kind === 'video').length + ' 个。' +
          (cat.logo ? '规格书使用资料包里的 logo。' : (piCfg.get().logo ? '规格书使用 PI 设置里的 logo。' : '没有 logo：在资料包根目录放一个 logo.png 再导入。'))
        : '还没有导入车型资料。点「导入资料包文件夹」，选 D:\\威麟\\WhatsApp资料包。';
      mediaBox.innerHTML = '';
      all.sort((a, b) => a.name.localeCompare(b.name)).forEach((m) => {
        const thumb = m.kind === 'image' ? h('img', { src: URL.createObjectURL(m.blob), style: 'width:48px;height:36px;object-fit:cover;border-radius:4px' }) : h('span', { style: 'font-size:22px' }, '🎬');
        mediaBox.appendChild(h('div', { class: 'ws-pbi', style: 'align-items:center' }, thumb,
          h('span', { class: 'ws-pbt' }, m.name, h('div', { class: 'wp-muted' }, fmtSize(m.size))),
          groupSel(m.groups, async (gs) => { m.groups = gs; await mediaDb.put(m); }),
          h('button', { class: 'sec', title: '删除', onclick: async () => { await mediaDb.del(m.id); renderMedia(); } }, '删')));
      });
      if (!all.length) mediaBox.appendChild(h('div', { class: 'wp-muted', style: 'padding:8px' }, '还没有照片和视频'));
    };
    const folderIn = h('input', { type: 'file', style: 'display:none' });
    folderIn.webkitdirectory = true; folderIn.multiple = true;
    const folderBtn = h('button', { onclick: () => folderIn.click() }, '导入资料包文件夹');
    folderIn.onchange = async () => {
      if (!folderIn.files.length) return;
      folderBtn.disabled = true;
      try {
        const r = await importCatalogFolder(folderIn.files, (n, t) => { folderBtn.textContent = '导入中 ' + n + '/' + t + '…'; });
        toast('已导入「' + (r.cat.name || '车型资料') + '」，照片和视频 ' + r.media + ' 个');
        renderPrices(); renderMedia();
      } catch (e) { toast('导入失败：' + e.message, true, { err: e, mod: 'vehicle', ev: 'catalog-import' }); } finally { folderBtn.disabled = false; folderBtn.textContent = '导入资料包文件夹'; folderIn.value = ''; }
    };
    let addGroups = [];
    const addIn = h('input', { type: 'file', multiple: 'multiple', accept: 'image/*,video/*', style: 'display:none' });
    const addBtn = h('button', { class: 'sec', onclick: () => addIn.click() }, '添加照片/视频');
    addIn.onchange = async () => {
      addBtn.disabled = true;
      let n = 0;
      try { for (const f of [...addIn.files]) { if (await addMediaFile(f, addGroups, 'manual')) n++; addBtn.textContent = '添加中 ' + n + '…'; } toast('已添加 ' + n + ' 个'); }
      catch (e) { toast('添加失败：' + e.message, true, { err: e, mod: 'vehicle', ev: 'media-add' }); } finally { addBtn.disabled = false; addBtn.textContent = '添加照片/视频'; addIn.value = ''; renderMedia(); }
    };
    const sec = h('div', null,
      h('div', { class: 'wp-muted', style: 'margin-top:8px' }, '车型参数、价格、照片和视频只保存在这台电脑的浏览器里。换电脑或清除浏览器数据后要重新导入。'),
      h('div', { class: 'wp-btns', style: 'margin-top:8px;flex-wrap:wrap;align-items:center' }, folderBtn, folderIn, addBtn, addIn,
        h('span', { class: 'wp-muted' }, '添加到：'), groupSel([], (gs) => { addGroups = gs; }),
        h('button', { class: 'sec', onclick: async () => {
          if (!confirmInline(null, '将清空车型资料、照片和视频（价格设置保留）')) return;
          store.set('catalog', null); await mediaDb.clear(); renderPrices(); renderMedia();
        } }, '清空')),
      info,
      h('label', null, '到港价 CIF：FOB + 每台运费 + 每台保险费（也可以按版本手动填）'),
      h('div', { class: 'pi-row', style: 'display:flex;gap:8px' },
        h('div', { style: 'flex:1' }, h('label', null, '目的港'), portIn),
        h('div', { style: 'flex:1' }, h('label', null, '每台运费 USD'), freightIn),
        h('div', { style: 'flex:1' }, h('label', null, '每台保险费 USD'), insIn)),
      priceBox,
      h('label', null, '照片和视频（选「适用车型」，发资料时只显示对应车型的）'), mediaBox);
    renderPrices(); renderMedia();
    sec.save = () => catStore.setPrice(tmpPrice());
    return sec;
  }

  /* ======================================================================
   *  通话同传（默认关闭）
   *  客户 -> 您：拿网页通话的远端音轨，字幕显示中文（可留原文）
   *  您 -> 客户：麦克风进翻译，译文声音 replaceTrack 送回通话；原声按比例垫在下面
   *  翻译断开时把原麦克风轨道放回去，通话不会变成静音
   *  术语表：设置里的「通话术语」+ 原来的翻译术语表。同声传译模型不能保证照术语读，要强制译法用「带术语表」
   *  耳机模式：麦克风一直送去翻译。外放模式：对方出声时把麦克风从翻译通道掐掉，避免扬声器回声被再翻一遍
   *  引擎表 CALL_PROVIDERS。默认阿里云百炼 qwen3.8-livetranslate-flash-realtime（北京）。OpenAI 仍可选
   * ==================================================================== */
  const CALL_TRANSLATE_MODEL = 'gpt-realtime-translate';
  const CALL_AGENT_MODEL = 'gpt-realtime-2.1';
  const CALL_TRANSCRIBE_MODEL = 'gpt-live-transcribe';
  const CALL_WHISPER_MODEL = 'gpt-realtime-whisper';
  const CALL_AGENT_VOICE = 'marin';
  const DEFAULT_CALL_TERMS = 'Chery\nRELY\nR8\nTiggo\n瑞虎\n奇瑞\n威麟';
  const CALL_LANGS = [['en', '英语'], ['es', '西语'], ['fr', '法语']];

  let callPhase = 'idle';
  let callStarting = false;
  let callActivePc = null;
  let callForcedPc = null;
  let callSlots = [];
  let callManaged = new WeakMap();
  let callAudio = null;
  let callDuck = null;
  let callTtsGain = null;
  let callDest = null;
  let callMicNode = null;
  let callTtsNode = null;
  let callMixed = null;
  let callEngaged = false;
  let callFallback = false;
  let callTold = false;
  let callClosing = false;
  let callOut = null;
  let callIn = null;
  let callOutGen = 0;
  let callInGen = 0;
  let callOutEpoch = 0;
  let callInStarting = false;
  let callLastMic = null;
  let callNativeReplace = null;
  let callStatusText = '';
  let callDetected = '';
  let callStreak = { lang: '', n: 0 };
  let callHeard = '';
  let callTries = { out: 0, in: 0 };
  let callTimers = { out: 0, in: 0 };
  let callMtSeq = 0;
  let callGate = null;
  let callGateSrc = null;
  let callGateDest = null;
  let callGateTrack = null;
  let callFeedTrack = null;
  let callRemoteHot = false;
  let callRemoteUntil = 0;
  let callHeardRemote = false;
  let callLeoHot = false;
  let callGateOpen = true;
  let callLevelTimer = null;
  let callRemoteAnalyser = null;
  let callLocalAnalyser = null;
  let callRemoteSrc = null;
  let callLocalSrc = null;
  let callBoundRemote = null;
  let callBoundLocal = null;
  let callWatchedRemote = null;
  let callLastRemoteRms = 0;
  let callLastLocalRms = 0;
  // 通话诊断：只记时间、次数、音量和状态，不记 Key。用来查「字幕慢」「没翻译」这类只在真通话里出现的问题。
  const callDiag = { t0: Date.now(), log: [], n: {}, http: {}, lvl: { rMax: 0, lMax: 0, rSum: 0, lSum: 0, k: 0 } };
  function diag(kind, info) {
    try {
      callDiag.n[kind] = (callDiag.n[kind] || 0) + 1;
      if (info === undefined) return;
      callDiag.log.push([Math.round((Date.now() - callDiag.t0) / 100) / 10, kind, info]);
      if (callDiag.log.length > 400) callDiag.log.splice(0, callDiag.log.length - 400);
    } catch (e) {}
  }
  function diagHttp(tag, ms) {
    const h = callDiag.http[tag] || (callDiag.http[tag] = { n: 0, sum: 0, max: 0, last: 0 });
    h.n++; h.sum += ms; h.last = ms; if (ms > h.max) h.max = ms;
  }
  function diagLat(tag, ms) {
    if (!(ms >= 0) || ms > 60000) return;
    const L = callDiag.lat || (callDiag.lat = {});
    const h = L[tag] || (L[tag] = { n: 0, sum: 0, max: 0, last: 0 });
    h.n++; h.sum += ms; h.last = ms; if (ms > h.max) h.max = ms;
  }
  function diagReset() { callDiag.t0 = Date.now(); callDiag.log = []; callDiag.n = {}; callDiag.http = {}; callDiag.lat = {}; callDiag.lvl = { rMax: 0, lMax: 0, rSum: 0, lSum: 0, k: 0 }; }
  const callHist = { inZh: [], inSrc: [], out: [], me: [] };
  const callBucket = { inZh: '', inSrc: '', out: '', me: '' };

  function callSilenceMs() {
    const n = Number(store.get('callSilenceMs', 400));
    if (!isFinite(n)) return 400;
    return Math.round(Math.min(800, Math.max(200, n)));
  }
  function callDuckGain() {
    const n = Number(store.get('callDuck', 15));
    if (!isFinite(n)) return 0.15;
    return Math.min(100, Math.max(0, n)) / 100;
  }
  function callAudioMode() {
    return store.get('callAudioMode', 'headphone') === 'speaker' ? 'speaker' : 'headphone';
  }
  function callRemoteRms() {
    const n = Number(store.get('callRemoteRms', 0.02));
    if (!isFinite(n)) return 0.02;
    return Math.min(0.2, Math.max(0.005, n));
  }
  function callLocalRms() {
    const n = Number(store.get('callLocalRms', 0.03));
    if (!isFinite(n)) return 0.03;
    return Math.min(0.2, Math.max(0.005, n));
  }
  function callSpeakerHangMs() {
    const n = Number(store.get('callSpeakerHangMs', 400));
    if (!isFinite(n)) return 400;
    return Math.round(Math.min(800, Math.max(200, n)));
  }
  // WhatsApp 网页版通话要麦克风的样子（2026-11 实测）：{audio:{sampleRate:16000, channelCount:1, sampleSize:16, …}, video:false}。
  // 只认这种请求，录语音消息等别的麦克风请求不碰。
  function isVoipMicRequest(c) {
    if (!c || !c.audio || c.video) return false;
    const a = c.audio;
    if (a === true || typeof a !== 'object') return false;
    return Number(a.sampleRate) === 16000 || Number(a.sampleSize) === 16 || Number(a.channelCount) === 1;
  }
  // 外放模式时，浏览器新开的麦克风带上回声消除和降噪。耳机模式不改 WhatsApp 原来的参数。
  // 只在「通话同传」打开时生效：关掉之后（比如录语音消息）一律不动 WhatsApp 的麦克风参数。
  function speakerMicConstraints(constraints) {
    try {
      if (!store || !store.get('callOn', false) || store.get('callAudioMode', 'headphone') !== 'speaker') return constraints;
    } catch (e) { return constraints; }
    if (!constraints || !constraints.audio) return constraints;
    const next = {};
    for (const k in constraints) next[k] = constraints[k];
    const audio = constraints.audio === true ? {} : {};
    if (constraints.audio && constraints.audio !== true) {
      for (const k in constraints.audio) audio[k] = constraints.audio[k];
    }
    audio.echoCancellation = true;
    audio.noiseSuppression = true;
    if (audio.autoGainControl == null) audio.autoGainControl = true;
    next.audio = audio;
    return next;
  }
  function preferMicProcessing(track) {
    if (!track || typeof track.applyConstraints !== 'function') return;
    if (callAudioMode() !== 'speaker') return;
    try {
      const p = track.applyConstraints({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
      if (p && p.catch) p.catch(function () {});
    } catch (e) { /* 有的音轨不让改处理参数，外放门控仍然生效 */ }
  }
  function callOutId() {
    const id = store.get('callOutProvider', 'aliyun') || 'aliyun';
    return CALL_PROVIDERS[id] ? id : 'aliyun';
  }
  function callInId() {
    const id = store.get('callInProvider', 'aliyun') || 'aliyun';
    return CALL_PROVIDERS[id] ? id : 'aliyun';
  }
  function callEngineKind(id) {
    if (id === 'fake') return 'none';
    if (id === 'aliyun') return 'aliyun';
    if (id && id.indexOf('openai') === 0) return 'openai';
    return 'none';
  }
  function callHasCreds() {
    const kinds = [callEngineKind(callOutId()), callEngineKind(callInId())];
    const relay = String(store.get('callRelay', '') || '').trim();
    const key = String(store.get('callApiKey', '') || '').trim();
    if (kinds.indexOf('aliyun') >= 0 && !relay) return false;
    if (kinds.indexOf('openai') >= 0 && !relay && !key) return false;
    return true;
  }
  function callLangName(code) {
    if (code === 'zh') return '中文';
    const hit = CALL_LANGS.find((x) => x[0] === code);
    return hit ? hit[1] : (code || '');
  }
  function callTargetLang() {
    const mode = store.get('callLangMode', 'auto') || 'auto';
    if (mode === 'en' || mode === 'es' || mode === 'fr') return mode;
    if (callDetected === 'en' || callDetected === 'es' || callDetected === 'fr' || callDetected === 'zh') return callDetected;
    try {
      const chat = getChatLang();
      if (chat === 'en' || chat === 'es' || chat === 'fr') return chat;
    } catch (e) { /* 页面还没就绪 */ }
    const d = store.get('defaultLang', 'en');
    if (d === 'en' || d === 'es' || d === 'fr') return d;
    return 'en';
  }
  function detectLang(text) {
    const raw = String(text || '');
    if (raw.replace(/\s/g, '').length < 8) return '';
    const zh = (raw.match(/[\u3400-\u9fff]/g) || []).length;
    const latin = (raw.match(/[A-Za-z\u00c0-\u024f]/g) || []).length;
    if (zh >= 4 && zh >= latin) return 'zh';
    const words = raw.toLowerCase().split(/[^a-z\u00e1\u00e9\u00ed\u00f3\u00fa\u00fc\u00f1\u00e0\u00e2\u00e7\u00e8\u00ea\u00eb\u00ee\u00ef\u00f4\u00f9\u00fb\u0153']+/i).filter(Boolean);
    const ES = new Set('el los las que por para con una hola gracias precio quiero como cuánto cuanto cuesta carro coche usado usted ustedes donde dónde'.split(' '));
    const FR = new Set('le les des une et vous nous est pas pour avec bonjour merci prix voiture comment où ou quel quelle'.split(' '));
    const BOTH = new Set('la de un en'.split(' '));
    const EN = new Set('the of to and in is are you we they this that for with price car hello thanks please want how what where much can your'.split(' '));
    let es = 0, fr = 0, en = 0;
    words.forEach((w) => {
      if (ES.has(w)) es++;
      if (FR.has(w)) fr++;
      if (EN.has(w)) en++;
      if (BOTH.has(w)) { es++; fr++; }
    });
    if (/[¿¡ñ]/.test(raw)) es += 2;
    if (/[áéíóú]/i.test(raw)) es += 1;
    if (/[çœêëîïàèù]/i.test(raw)) fr += 2;
    const ranked = [['es', es], ['fr', fr], ['en', en]].sort((a, b) => b[1] - a[1]);
    if (!ranked[0][1]) return latin ? 'en' : '';
    if (ranked[0][1] === ranked[1][1]) return '';
    return ranked[0][0];
  }
  function termList() {
    const out = [];
    const seen = new Set();
    const add = (s) => {
      s = String(s || '').replace(/[<>\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!s || s.length > 40) return;
      const k = s.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push(s);
    };
    String(store.get('callTerms', DEFAULT_CALL_TERMS)).split('\n').forEach(add);
    String(store.get('glossary', '') || '').split('\n').forEach((line) => {
      const m = line.match(/^\s*([^=＝#]+?)\s*[=＝]\s*(.+?)\s*$/);
      if (!m) return;
      add(m[1]);
      m[2].split(/\s*[|｜]\s*/).forEach(add);
    });
    return out.slice(0, 40);
  }
  function agentInstructions(lang) {
    const name = lang === 'es' ? 'Latin American Spanish' : lang === 'fr' ? 'French' : 'American English';
    const terms = termList().slice(0, 30).map((t) => '- ' + t).join('\n');
    return [
      'You are a simultaneous interpreter on a live WhatsApp call for a car dealer in China.',
      'The person you hear speaks Mandarin Chinese. Speak ONLY the translation in ' + name + '.',
      'Do not answer, greet, explain, or add anything. Keep numbers, prices, and names exact.',
      'Start speaking as soon as a phrase is clear. A short pause means the sentence ended.',
      terms ? 'When they refer to these, say them exactly:\n' + terms : '',
    ].filter(Boolean).join('\n');
  }
  function vadBody() {
    return {
      type: 'server_vad',
      threshold: 0.5,
      prefix_padding_ms: 200,
      silence_duration_ms: callSilenceMs(),
      create_response: true,
      interrupt_response: true,
    };
  }
  function transcribePrompt() {
    return 'WhatsApp call about buying a Chery RELY car. The customer speaks English, Spanish, or French. Keep these names as spoken: ' + termList().slice(0, 20).join(', ');
  }

  function callHttp(opts) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') { reject(new Error('没有 GM_xmlhttpRequest')); return; }
      GM_xmlhttpRequest(Object.assign({
        timeout: 20000,
        onload: (r) => {
          if (r.status >= 200 && r.status < 300) resolve(r.responseText || '');
          else reject(new Error('HTTP ' + r.status + ' ' + String(r.responseText || '').slice(0, 180)));
        },
        onerror: () => reject(new Error('网络错误')),
        ontimeout: () => reject(new Error('请求超时')),
      }, opts));
    });
  }
  // 通话时发给中转的请求：优先用 Tampermonkey 的 fetch 方式（2026-12 实测原方式每个请求要 0.35–0.4 秒，
  // 而同一台电脑上网络来回只要约 30 毫秒，多出来的都是扩展发请求的开销）。fetch 方式在 Chrome 上不支持 timeout，这里自己计时。
  // 第一次就失败（老版本 Tampermonkey、别的脚本管理器）就退回原方式，之后都用原方式。
  let relayFetchOk = null;
  function callHttpFast(opts) {
    if (relayFetchOk === false || typeof GM_xmlhttpRequest !== 'function') return callHttp(opts);
    return new Promise((resolve, reject) => {
      let done = false;
      let req = null;
      const finish = (ok, v) => { if (done) return; done = true; clearTimeout(timer); (ok ? resolve : reject)(v); };
      const fallback = (why) => {
        if (done) return;
        relayFetchOk = false;
        diag('fetchOff', why);
        done = true; clearTimeout(timer);
        callHttp(opts).then(resolve, reject);
      };
      const timer = setTimeout(() => {
        try { if (req && req.abort) req.abort(); } catch (e) {}
        if (relayFetchOk !== true) fallback('timeout'); else finish(false, new Error('请求超时'));
      }, opts.timeout || 20000);
      try {
        const o = Object.assign({}, opts, {
          fetch: true,
          onload: (r) => {
            if (r.status >= 200 && r.status < 300) { if (relayFetchOk !== true) { relayFetchOk = true; diag('fetchOn'); } finish(true, r.responseText || ''); }
            else if (!r.status && relayFetchOk !== true) fallback('status0');
            else finish(false, new Error('HTTP ' + r.status + ' ' + String(r.responseText || '').slice(0, 180)));
          },
          onerror: () => { if (relayFetchOk !== true) fallback('error'); else finish(false, new Error('网络错误')); },
          ontimeout: () => { if (relayFetchOk !== true) fallback('timeout'); else finish(false, new Error('请求超时')); },
        });
        delete o.timeout;
        req = GM_xmlhttpRequest(o);
      } catch (e) { fallback('throw'); }
    });
  }
  function relayEndpoint(relay) {
    const s = String(relay || '').trim();
    if (!s) return '';
    if (/\/session\/?$/.test(s.split('?')[0])) return s;
    return s.replace(/\/$/, '') + '/session';
  }
  async function mintCallSecret(url, body, creds) {
    const relay = creds && creds.relay != null ? String(creds.relay).trim() : String(store.get('callRelay', '') || '').trim();
    const relayKey = creds && creds.relayKey != null ? String(creds.relayKey).trim() : String(store.get('callRelayKey', '') || '').trim();
    const apiKey = creds && creds.apiKey != null ? String(creds.apiKey).trim() : String(store.get('callApiKey', '') || '').trim();
    let text;
    if (relay) {
      const headers = { 'Content-Type': 'application/json' };
      if (relayKey) headers.Authorization = 'Bearer ' + relayKey;
      text = await callHttp({ method: 'POST', url: relayEndpoint(relay), headers, data: JSON.stringify({ url: url, body: body }) });
    } else if (apiKey) {
      text = await callHttp({
        method: 'POST', url: url,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        data: JSON.stringify(body),
      });
    } else throw new Error('没有填写中转地址或 OpenAI Key');
    let data;
    try { data = JSON.parse(text); } catch (e) { throw new Error('临时密钥不是 JSON'); }
    const token = data.value || (data.client_secret && data.client_secret.value) || '';
    if (!token) {
      const err = data.error;
      throw new Error((err && (err.message || (typeof err === 'string' ? err : ''))) || '没有拿到临时通话密钥');
    }
    return token;
  }
  async function mintCallTry(url, bodies, creds) {
    let last;
    for (let i = 0; i < bodies.length; i++) {
      try { return await mintCallSecret(url, bodies[i], creds); } catch (e) { last = e; }
    }
    throw last || new Error('申请临时密钥失败');
  }

  function waitIce(pc, ms) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; try { pc.removeEventListener('icegatheringstatechange', on); } catch (e) {} resolve(); };
      const on = () => { if (pc.iceGatheringState === 'complete') finish(); };
      try { pc.addEventListener('icegatheringstatechange', on); } catch (e) { finish(); return; }
      setTimeout(finish, ms);
    });
  }
  function keepCallSink(stream, slot) {
    try {
      const id = slot === 'in' ? 'wat-call-sink-in' : 'wat-call-sink-out';
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('audio');
        el.id = id;
        el.autoplay = true;
        el.muted = true;
        el.volume = 0;
        el.setAttribute('playsinline', '');
        el.style.cssText = 'position:fixed;left:-9999px;width:1px;height:1px';
        document.documentElement.appendChild(el);
      }
      el.muted = true;
      el.volume = 0;
      el.srcObject = stream;
      const p = el.play();
      if (p && p.catch) p.catch(function () {});
    } catch (e) { /* 静音播放失败时，WebAudio 仍会拉流 */ }
  }
  function handleOaiEvent(msg, onEvent) {
    if (!msg || !msg.type) return;
    const t = msg.type;
    if (t === 'error') {
      const err = msg.error || {};
      onEvent({ type: 'error', message: err.message || err.code || '翻译服务报错' });
      return;
    }
    const delta = typeof msg.delta === 'string' ? msg.delta : '';
    const doneText = typeof msg.transcript === 'string' ? msg.transcript : (typeof msg.text === 'string' ? msg.text : '');
    if (t === 'session.output_transcript.delta' || t === 'response.output_audio_transcript.delta' || t === 'response.audio_transcript.delta' || t === 'response.output_text.delta' || t === 'response.text.delta') {
      if (delta) onEvent({ type: 'transcript', role: 'translated', text: delta, partial: true });
      return;
    }
    if (t === 'session.input_transcript.delta' || t === 'conversation.item.input_audio_transcription.delta') {
      if (delta) onEvent({ type: 'transcript', role: 'source', text: delta, partial: true });
      return;
    }
    if (t === 'conversation.item.input_audio_transcription.completed' || t === 'session.input_transcript.done') {
      onEvent({ type: 'transcript', role: 'source', text: doneText || delta, partial: false });
      return;
    }
    if (t === 'session.output_transcript.done' || t === 'response.output_audio_transcript.done' || t === 'response.audio_transcript.done') {
      onEvent({ type: 'transcript', role: 'translated', text: doneText || delta, partial: false });
    }
  }
  async function openCallWebRTC(opts) {
    if (!rtcApi || typeof rtcApi.makeOwn !== 'function') throw new Error('通话钩子没装上，请刷新页面');
    const pc = rtcApi.makeOwn();
    const dc = pc.createDataChannel('oai-events');
    const clone = opts.sourceTrack.clone();
    const sender = pc.addTrack(clone);
    let dead = false;
    const pending = [];
    const send = (obj) => {
      const raw = JSON.stringify(obj);
      if (dc.readyState === 'open') dc.send(raw);
      else pending.push(raw);
    };
    dc.addEventListener('open', () => {
      pending.splice(0).forEach((raw) => { try { dc.send(raw); } catch (e) {} });
    });
    dc.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      handleOaiEvent(msg, opts.onEvent);
    });
    dc.addEventListener('close', () => { if (!dead) opts.onEvent({ type: 'close', message: '事件通道关闭' }); });
    pc.addEventListener('track', (ev) => {
      const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
      keepCallSink(stream, opts.sink || 'out');
      try { opts.onEvent({ type: 'audio-track', stream: stream, track: ev.track }); } catch (e) {}
    });
    pc.addEventListener('connectionstatechange', () => {
      if (dead) return;
      const st = pc.connectionState;
      if (st === 'connected') opts.onEvent({ type: 'open' });
      if (st === 'failed') opts.onEvent({ type: 'error', message: '语音通道失败' });
      if (st === 'disconnected') {
        setTimeout(() => {
          if (dead) return;
          if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') opts.onEvent({ type: 'error', message: '语音通道中断' });
        }, 2000);
      }
    });
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitIce(pc, 1200);
      const answer = await callHttp({
        method: 'POST',
        url: opts.callsUrl,
        headers: { Authorization: 'Bearer ' + opts.token, 'Content-Type': 'application/sdp' },
        data: pc.localDescription.sdp,
      });
      if (!answer || answer.charAt(0) === '{') throw new Error(String(answer || '没有 SDP').slice(0, 180));
      await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    } catch (e) {
      dead = true;
      try { clone.stop(); } catch (e2) {}
      try { pc.close(); } catch (e2) {}
      throw e;
    }
    let currentClone = clone;
    return {
      send: send,
      updateLanguage(lang) {
        if (opts.kind === 'agent') {
          send({ type: 'session.update', session: { instructions: agentInstructions(lang), audio: { input: { turn_detection: vadBody() } } } });
        } else {
          send({ type: 'session.update', session: { audio: { output: { language: lang } } } });
        }
      },
      replaceSource(track) {
        const next = track.clone();
        const p = sender.replaceTrack(next);
        const swap = () => { try { currentClone.stop(); } catch (e) {} currentClone = next; };
        if (p && p.then) return p.then(swap);
        swap();
        return p;
      },
      close() {
        if (dead) return;
        dead = true;
        try { if (dc.readyState === 'open') dc.send(JSON.stringify({ type: 'session.close' })); } catch (e) {}
        try { dc.close(); } catch (e) {}
        try { currentClone.stop(); } catch (e) {}
        try { pc.close(); } catch (e) {}
      },
    };
  }

  async function startTranslate(ctx) {
    const lang = ctx.lang === 'zh' ? 'zh' : (ctx.lang || 'en');
    const terms = termList().slice(0, 20).join(', ');
    const full = { session: { model: CALL_TRANSLATE_MODEL, audio: {
      input: {
        transcription: { model: CALL_WHISPER_MODEL, prompt: terms ? ('Proper nouns: ' + terms) : 'Car sales call.' },
        noise_reduction: { type: ctx.direction === 'out' ? 'near_field' : 'far_field' },
      },
      output: { language: lang },
    } } };
    const plain = { session: { model: CALL_TRANSLATE_MODEL, audio: { output: { language: lang } } } };
    const token = await mintCallTry('https://api.openai.com/v1/realtime/translations/client_secrets', [full, plain]);
    const handle = await openCallWebRTC({
      callsUrl: 'https://api.openai.com/v1/realtime/translations/calls',
      token: token, sourceTrack: ctx.track, onEvent: ctx.onEvent, kind: 'translate', sink: ctx.direction === 'in' ? 'in' : 'out',
    });
    return handle;
  }
  async function startAgent(ctx) {
    const lang = ctx.lang === 'zh' ? 'en' : (ctx.lang || 'en');
    const full = { session: {
      type: 'realtime', model: CALL_AGENT_MODEL, instructions: agentInstructions(lang),
      audio: {
        input: { transcription: { model: CALL_WHISPER_MODEL }, turn_detection: vadBody() },
        output: { voice: CALL_AGENT_VOICE },
      },
    } };
    const noVoice = { session: {
      type: 'realtime', model: CALL_AGENT_MODEL, instructions: agentInstructions(lang),
      audio: { input: { turn_detection: vadBody() } },
    } };
    const token = await mintCallTry('https://api.openai.com/v1/realtime/client_secrets', [full, noVoice]);
    return openCallWebRTC({
      callsUrl: 'https://api.openai.com/v1/realtime/calls',
      token: token, sourceTrack: ctx.track, onEvent: ctx.onEvent, kind: 'agent', sink: 'out',
    });
  }
  function attachCallVad(track, onSilence) {
    if (!callAudio) return function () {};
    let src;
    try { src = callAudio.createMediaStreamSource(new MediaStream([track])); } catch (e) { return function () {}; }
    const analyser = callAudio.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);
    let speaking = false, silenceAt = 0, voicedAt = 0;
    const timer = setInterval(() => {
      try { analyser.getByteTimeDomainData(buf); } catch (e) { return; }
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const x = (buf[i] - 128) / 128; sum += x * x; }
      const rms = Math.sqrt(sum / buf.length);
      const now = Date.now();
      if (rms > 0.02) {
        if (!speaking) voicedAt = now;
        speaking = true;
        silenceAt = 0;
      } else if (speaking) {
        if (!silenceAt) silenceAt = now;
        if (now - silenceAt >= callSilenceMs() && now - voicedAt > 240) {
          speaking = false;
          silenceAt = 0;
          try { onSilence(); } catch (e) {}
        }
      }
    }, 80);
    return function () { clearInterval(timer); try { src.disconnect(); } catch (e) {} };
  }
  async function startTranscribe(ctx) {
    const keywords = termList().slice(0, 20);
    const full = { session: { type: 'transcription', audio: { input: {
      transcription: { model: CALL_TRANSCRIBE_MODEL, prompt: transcribePrompt(), keywords: keywords, languages: ['en', 'es', 'fr'], delay: 'low' },
      turn_detection: null,
    } } } };
    const plain = { session: { type: 'transcription', audio: { input: {
      transcription: { model: CALL_TRANSCRIBE_MODEL, languages: ['en', 'es', 'fr'] },
      turn_detection: null,
    } } } };
    const token = await mintCallTry('https://api.openai.com/v1/realtime/client_secrets', [full, plain]);
    const handle = await openCallWebRTC({
      callsUrl: 'https://api.openai.com/v1/realtime/calls',
      token: token, sourceTrack: ctx.track, onEvent: ctx.onEvent, kind: 'transcribe', sink: 'in',
    });
    const stopVad = attachCallVad(ctx.track, () => handle.send({ type: 'input_audio_buffer.commit' }));
    const orig = handle.close;
    handle.close = function () { stopVad(); orig(); };
    return handle;
  }
  function startFake(ctx) {
    let osc = null, closed = false;
    const handle = {
      updateLanguage(lang) { ctx.onEvent({ type: 'transcript', role: 'translated', text: 'LANG ' + lang, partial: false }); },
      replaceSource() {},
      fail() { if (!closed) ctx.onEvent({ type: 'error', message: '测试：翻译断开' }); },
      close() { closed = true; try { if (osc) osc.stop(); } catch (e) {} },
    };
    setTimeout(() => {
      if (closed) return;
      try {
        const AC = pageWin().AudioContext || pageWin().webkitAudioContext;
        const ctxAudio = callAudio || new AC();
        const dest = ctxAudio.createMediaStreamDestination();
        osc = ctxAudio.createOscillator();
        osc.frequency.value = 880;
        osc.connect(dest);
        osc.start();
        ctx.onEvent({ type: 'audio-track', stream: dest.stream, track: dest.stream.getAudioTracks()[0] });
        ctx.onEvent({ type: 'open' });
      } catch (e) {
        ctx.onEvent({ type: 'error', message: e.message || 'fake 音频失败' });
      }
    }, 30);
    return Promise.resolve(handle);
  }

  const ALIYUN_MODEL = 'qwen3.8-livetranslate-flash-realtime';
  // 实时同传可用的音色（阿里云百炼「音色列表」LiveTranslate 3.8 / 3.5 实时，2026-11）。性别取自同名音色在 Qwen-TTS 列表里的标注。
  const CALL_VOICES = [
    ['Ethan', '男声 · 晨煦（默认）'],
    ['Ryan', '男声 · 甜茶'],
    ['Aiden', '男声 · 艾登'],
    ['Andre', '男声 · 安德雷'],
    ['Tina', '女声 · 甜甜（阿里云默认）'],
    ['Serena', '女声 · 苏瑶'],
    ['Jennifer', '女声 · 詹妮弗'],
  ];
  function callVoice() {
    const v = store.get('callVoice', 'Ethan');
    return CALL_VOICES.some((x) => x[0] === v) ? v : 'Ethan';
  }
  function aliyunPhrases(targetLang) {
    const phrases = {};
    let n = 0;
    const put = (src, dst) => {
      src = String(src || '').replace(/[\r\n]/g, ' ').trim();
      dst = String(dst || '').replace(/[\r\n]/g, ' ').trim();
      if (!src || !dst || src.length > 80 || dst.length > 80 || phrases[src] || n >= 1000) return;
      phrases[src] = dst;
      n++;
    };
    String(store.get('callTerms', DEFAULT_CALL_TERMS) || '').split('\n').forEach((line) => {
      const t = line.replace(/[<>]/g, '').trim();
      if (t) put(t, t);
    });
    String(store.get('glossary', '') || '').split('\n').forEach((line) => {
      const m = line.match(/^\s*([^=＝#]+?)\s*[=＝]\s*(.+?)\s*$/);
      if (!m) return;
      const zh = m[1].trim();
      const parts = m[2].split(/\s*[|｜]\s*/);
      const en = (parts[0] || '').trim();
      const es = (parts[1] || '').trim();
      const fr = (parts[2] || '').trim();
      const foreign = targetLang === 'es' ? (es || en) : targetLang === 'fr' ? (fr || en) : en;
      if (targetLang === 'zh') {
        if (en) put(en, zh);
        if (es) put(es, zh);
        if (fr) put(fr, zh);
      } else if (foreign) {
        put(zh, foreign);
      }
    });
    return phrases;
  }
  function aliyunSession(opts) {
    const incoming = opts.direction === 'in';
    const lang = incoming ? 'zh' : (opts.lang || 'en');
    const session = {
      input_modalities: ['audio'],
      output_modalities: incoming ? ['text'] : ['text', 'audio'],
      audio: {
        input: {
          format: { type: 'pcm', sample_rate: 16000 },
          turn_detection: { type: 'server_vad', threshold: 0.5, silence_duration_ms: opts.silenceMs || 400 },
        },
      },
      translation: {
        language: lang,
        corpus: { phrases: opts.phrases || {} },
      },
    };
    if (!incoming) {
      // 声音复刻时文档要求 voice 填 default；否则用设置里选的音色（默认男声 Ethan）
      session.audio.output = { voice: opts.clone ? 'default' : (opts.voice || callVoice()) };
      if (opts.clone) {
        session.enable_voice_clone = true;
        session.voice_clone_options = { frequency: 'once' };
      }
    }
    return { type: 'session.update', session: session };
  }
  function aliyunWsUrl(relay, relayKey) {
    const raw = String(relay || '').trim();
    if (!raw) throw new Error('请填写中转地址');
    const u = new URL(raw);
    u.pathname = u.pathname.replace(/\/session\/?$/, '').replace(/\/$/, '') + '/aliyun';
    u.protocol = u.protocol === 'https:' ? 'wss:' : u.protocol === 'http:' ? 'ws:' : u.protocol;
    u.search = '';
    if (relayKey) u.searchParams.set('k', relayKey);
    return u.toString();
  }
  // 中转的根地址：https://IP:8443/session → https://IP:8443
  function relayBase(relay) {
    const raw = String(relay || '').trim();
    if (!raw) throw new Error('请填写中转地址');
    const u = new URL(raw);
    u.pathname = u.pathname.replace(/\/session\/?$/, '').replace(/\/$/, '');
    u.search = ''; u.hash = '';
    return u.toString().replace(/\/$/, '');
  }
  // 和中转之间的「类 WebSocket」通道，走 GM_xmlhttpRequest。
  // WhatsApp 网页的安全策略（connect-src）只允许连 WhatsApp / Facebook 自己的域名，网页里 new WebSocket 到我们的服务器会被拦；
  // GM_xmlhttpRequest 由 Tampermonkey 扩展发出，不受这条限制。发送：POST 批量；接收：长轮询。
  const RELAY_POLL_TIMEOUT = 30000;
  // 每路只留一个请求在路上：发送和取结果合成一次（中转 send?wait=），没有声音要送时最多等这么久取结果。
  // 2026-11 实测用户电脑上发往同一地址的请求会排队，挂着 20 秒的长轮询会把发送也拖 20 秒，所以不再用长轮询。
  // 不能太长：等的时候刚好开口，头几包声音要等这个请求回来才发得出去（1.9.1 由 600 改为 250）
  const RELAY_IDLE_WAIT = 250;
  // 待发的声音包（每包 64 毫秒）：最多积压约 25 秒才丢最旧的；每次请求最多带约 10 秒。
  // 1.9.1 曾经只留 80 包（约 5 秒），网络一卡，长句开头就被丢掉，客户只听到后半句。
  const RELAY_MAX_QUEUE = 400;
  const RELAY_BATCH = 150;
  function openRelayChannel(relay, relayKey, tag) {
    tag = tag || 'ch';
    const base = relayBase(relay);
    const headers = { 'Content-Type': 'application/json' };
    if (relayKey) headers.Authorization = 'Bearer ' + relayKey;
    const ch = { readyState: 0, url: base + '/aliyun', onopen: null, onmessage: null, onclose: null, onerror: null };
    let id = '';
    let busy = false;
    let fails = 0;
    const out = [];
    const post = (p, data, timeout) => callHttpFast({ method: 'POST', url: base + p, headers: headers, data: data || '{}', timeout: timeout || 15000 });
    const end = (isErr) => {
      if (ch.readyState === 3) return;
      ch.readyState = 3;
      if (isErr && ch.onerror) { try { ch.onerror(); } catch (e) {} }
      if (ch.onclose) { try { ch.onclose(); } catch (e) {} }
      if (id) post('/aliyun/close?id=' + id).catch(() => {});
    };
    const pump = () => {
      if (busy || ch.readyState !== 1 || !out.length) return;
      busy = true;
      const batch = out.splice(0, RELAY_BATCH);
      const t = Date.now();
      post('/aliyun/send?id=' + id, JSON.stringify(batch)).then(() => {
        diagHttp(tag + '.send', Date.now() - t);
        if (out.length > 20) diag(tag + '.backlog', out.length);
        busy = false; pump();
      }, (e) => { diag(tag + '.sendFail', String(e && e.message)); busy = false; end(true); });
    };
    let legacy = false;
    const exchange = async () => {
      while (ch.readyState === 1 && !legacy) {
        const batch = out.splice(0, RELAY_BATCH);
        const wait = (batch.length || out.length) ? 0 : RELAY_IDLE_WAIT;
        let r;
        const t = Date.now();
        try {
          r = JSON.parse(await post('/aliyun/send?id=' + id + '&wait=' + wait, JSON.stringify(batch)));
          diagHttp(tag + (batch.length ? '.send' : '.poll'), Date.now() - t);
          fails = 0;
        } catch (e) {
          if (ch.readyState !== 1) return;
          const m = String(e && e.message);
          diag(tag + '.xFail', m);
          if (/^HTTP 4/.test(m) || ++fails >= 3) { end(true); return; }
          out.unshift.apply(out, batch);
          await sleep(300 * fails);
          continue;
        }
        if (!r || !Array.isArray(r.events)) {
          // 老版本中转（send 只回 {ok:true}）：退回原来的「发送 + 长轮询」
          legacy = true;
          diag(tag + '.legacy');
          loop(); pump();
          return;
        }
        if (out.length > 20) diag(tag + '.backlog', out.length);
        for (let i = 0; i < r.events.length; i++) {
          if (ch.readyState === 1 && ch.onmessage) { try { ch.onmessage({ data: r.events[i] }); } catch (e) {} }
        }
        if (r.closed) { end(false); return; }
      }
    };
    const loop = async () => {
      while (ch.readyState === 1) {
        let r;
        try {
          const t = Date.now();
          r = JSON.parse(await post('/aliyun/poll?id=' + id, '{}', RELAY_POLL_TIMEOUT));
          diagHttp(tag + '.poll', Date.now() - t);
          fails = 0;
        } catch (e) {
          if (ch.readyState !== 1) return;
          diag(tag + '.pollFail', String(e && e.message));
          if (/^HTTP 4/.test(String(e && e.message)) || ++fails >= 3) { end(true); return; }
          await sleep(300 * fails);
          continue;
        }
        (r.events || []).forEach((t) => {
          if (ch.readyState === 1 && ch.onmessage) { try { ch.onmessage({ data: t }); } catch (e) {} }
        });
        if (r.closed) { end(false); return; }
      }
    };
    ch.send = (text) => {
      if (ch.readyState === 3) return;
      out.push(String(text));
      if (out.length > RELAY_MAX_QUEUE) { diag(tag + '.drop', out.length - RELAY_MAX_QUEUE); out.splice(0, out.length - RELAY_MAX_QUEUE); }
      if (legacy) pump();
    };
    ch.close = () => end(false);
    const tOpen = Date.now();
    post('/aliyun/open', '{}').then((t) => {
      diag(tag + '.open', Date.now() - tOpen);
      const r = JSON.parse(t);
      if (!r.id) throw new Error('中转没有返回会话');
      if (ch.readyState === 3) { post('/aliyun/close?id=' + r.id).catch(() => {}); return; }
      id = r.id;
      ch.readyState = 1;
      if (ch.onopen) { try { ch.onopen(); } catch (e) {} }
      exchange();
    }).catch((e) => { diag(tag + '.openFail', String(e && e.message)); end(true); });
    return ch;
  }
  function pcm16ToBase64(int16) {
    const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function downsampleTo16k(float32, inRate) {
    const ratio = inRate / 16000;
    const n = Math.max(0, Math.floor(float32.length / ratio));
    const out = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const idx = Math.min(float32.length - 1, Math.floor(i * ratio));
      let s = float32[idx];
      if (s > 1) s = 1;
      if (s < -1) s = -1;
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const CALL_SEND_RMS = 0.006;
  function startAliyun(ctx) {
    if (typeof GM_xmlhttpRequest !== 'function') return Promise.reject(new Error('没有 GM_xmlhttpRequest，无法连中转'));
    if (!callAudio) return Promise.reject(new Error('音频还没准备好'));
    const relay = store.get('callRelay', '');
    const relayKey = store.get('callRelayKey', '');
    try { relayBase(relay); } catch (e) { return Promise.reject(e); }
    const update = aliyunSession({
      direction: ctx.direction,
      lang: ctx.lang,
      silenceMs: callSilenceMs(),
      clone: ctx.direction !== 'in' && !!store.get('callAliyunClone', false),
      phrases: aliyunPhrases(ctx.direction === 'in' ? 'zh' : (ctx.lang || 'en')),
    });
    let ws = null;
    let closed = false;
    let ready = false;
    let reconnecting = false;
    let proc = null;
    let zero = null;
    let micSrc = null;
    const timing = { talkAt: 0, startAt: 0, stopAt: 0, firstOut: false };
    const openSocket = () => new Promise((resolve, reject) => {
      const sock = openRelayChannel(relay, relayKey, ctx.direction);
      ws = sock;
      let settled = false;
      const fail = (err) => { if (!settled) { settled = true; reject(err); } };
      sock.onerror = () => fail(new Error('连不上翻译中转'));
      sock.onopen = () => {};
      sock.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        diag(ctx.direction + '.ev.' + msg.type);
        if (msg.type !== 'response.audio.delta' && msg.type !== 'response.text.delta' && msg.type !== 'response.audio_transcript.delta' && msg.type !== 'conversation.item.input_audio_transcription.delta') diag(ctx.direction + '.ev', msg.type);
        try {
          const T = timing;
          const now = Date.now();
          if (msg.type === 'input_audio_buffer.speech_started') {
            if (T.talkAt) diagLat(ctx.direction + '.talkToHeard', now - T.talkAt);
            T.startAt = now; T.firstOut = false;
          } else if (msg.type === 'input_audio_buffer.speech_stopped') {
            T.stopAt = now;
          } else if (!T.firstOut && T.startAt && (msg.type === 'response.audio.delta' || msg.type === 'response.text.delta' || msg.type === 'response.audio_transcript.delta')) {
            T.firstOut = true;
            diagLat(ctx.direction + '.startToFirstOut', now - T.startAt);
          } else if (msg.type === 'response.done' && T.stopAt) {
            diagLat(ctx.direction + '.stopToDone', now - T.stopAt);
            T.stopAt = 0;
          }
        } catch (e) {}
        if (msg.type === 'session.created') {
          try { sock.send(JSON.stringify(update)); } catch (e) { fail(e); }
          return;
        }
        if (msg.type === 'session.updated') {
          ready = true;
          if (!settled) { settled = true; resolve(sock); }
          try { ctx.onEvent({ type: 'open' }); } catch (e) {}
          return;
        }
        const delta = typeof msg.delta === 'string' ? msg.delta : '';
        if ((msg.type === 'response.text.delta' || msg.type === 'response.audio_transcript.delta') && delta) {
          ctx.onEvent({ type: 'transcript', role: 'translated', text: delta, partial: true });
        } else if (msg.type === 'conversation.item.input_audio_transcription.delta' && delta) {
          ctx.onEvent({ type: 'transcript', role: 'source', text: delta, partial: true });
        } else if (msg.type === 'conversation.item.input_audio_transcription.completed') {
          ctx.onEvent({ type: 'transcript', role: 'source', text: msg.transcript || delta, partial: false });
        } else if (msg.type === 'response.done') {
          ctx.onEvent({ type: 'transcript', role: 'translated', text: '', partial: false, flush: true });
        } else if (msg.type === 'response.audio.delta' && delta && ctx.direction !== 'in') {
          ctx.onEvent({ type: 'pcm', delta: delta, rate: 24000 });
        } else if (msg.type === 'error') {
          const text = (msg.error && (msg.error.message || msg.error.code)) || msg.message || '阿里云翻译报错';
          if (/no semantic result after merged audio exceeded 60s/i.test(String(text))) {
            reconnect();
            return;
          }
          ctx.onEvent({ type: 'error', message: String(text) });
        }
      };
      sock.onclose = () => {
        ready = false;
        // 还没配好会话就断了（中转连不上阿里云、密钥不对等）：让启动失败，交给上层重试或改回原声
        if (!settled) { fail(new Error('翻译中转连接已断开')); return; }
        if (closed || reconnecting) return;
        ctx.onEvent({ type: 'close', message: '阿里云连接已断开' });
      };
    });
    function reconnect() {
      if (closed || reconnecting) return;
      reconnecting = true;
      ready = false;
      try { ws.close(); } catch (e) {}
      try { ctx.onEvent({ type: 'status', message: '静音较久，正在重新连接翻译' }); } catch (e) {}
      openSocket().then(() => { reconnecting = false; }).catch((e) => {
        reconnecting = false;
        ctx.onEvent({ type: 'error', message: '重新连接失败：' + (e.message || '') });
      });
    }
    try {
      micSrc = callAudio.createMediaStreamSource(new MediaStream([ctx.track]));
      // 16kHz 下 1024 点 = 64 毫秒一包（1.9.1 由 2048 改小，少等一半）
      proc = callAudio.createScriptProcessor(1024, 1, 1);
      zero = callAudio.createGain();
      zero.gain.value = 0;
      micSrc.connect(proc);
      proc.connect(zero);
      zero.connect(callAudio.destination);
      // 网速慢时（2026-11 实测：每次上传要十几秒），持续送静音会把声音越积越多，字幕晚到几分钟。
      // 所以只在有声音时送：开口前补 3 包（约 0.4 秒），停口后再送 1.2 秒，让阿里云判断一句话结束；
      // 静音时每 5 秒送一包，免得连接因为没数据被断开。
      const pre = [];
      let hotUntil = 0;
      let lastSent = 0;
      proc.onaudioprocess = (ev) => {
        if (!ready || !ws || ws.readyState !== 1) return;
        const input = ev.inputBuffer.getChannelData(0);
        const pcm = downsampleTo16k(input, callAudio.sampleRate || 48000);
        if (!pcm.length) return;
        let sum = 0;
        for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
        const rms = Math.sqrt(sum / input.length);
        const now = Date.now();
        const msg = () => JSON.stringify({ type: 'input_audio_buffer.append', audio: pcm16ToBase64(pcm) });
        if (rms >= CALL_SEND_RMS) {
          if (now >= hotUntil) { pre.splice(0).forEach((m) => { try { ws.send(m); } catch (e) {} }); diag(ctx.direction + '.talk'); timing.talkAt = now; }
          hotUntil = now + 1200;
        }
        if (now < hotUntil || now - lastSent > 5000) {
          lastSent = now;
          diag(ctx.direction + '.pkt');
          try { ws.send(msg()); } catch (e) {}
        } else {
          pre.push(msg());
          if (pre.length > 6) pre.shift(); // 约 0.4 秒
          diag(ctx.direction + '.skip');
        }
      };
    } catch (e) { /* 没有采集节点时仍允许会话配置，测试用假 WebSocket */ }
    const handle = {
      updateLanguage(lang) {
        update.session.translation.language = lang === 'zh' ? 'zh' : lang;
        update.session.translation.corpus.phrases = aliyunPhrases(lang === 'zh' ? 'zh' : lang);
        if (ctx.direction === 'in') update.session.output_modalities = ['text'];
        if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(update)); } catch (e) {} }
      },
      replaceSource(track) {
        ctx.track = track;
        try {
          if (micSrc) micSrc.disconnect();
          micSrc = callAudio.createMediaStreamSource(new MediaStream([track]));
          if (proc) micSrc.connect(proc);
        } catch (e) {}
      },
      close() {
        closed = true;
        ready = false;
        try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'session.finish' })); } catch (e) {}
        try { if (ws) ws.close(); } catch (e) {}
        try { if (proc) proc.disconnect(); } catch (e) {}
        try { if (zero) zero.disconnect(); } catch (e) {}
      },
    };
    return openSocket().then(() => handle);
  }
  // 每家引擎：start({ direction, track, lang, onEvent }) => { updateLanguage, replaceSource, close }
  const CALL_PROVIDERS = {
    'aliyun': { label: '阿里云百炼同声传译（默认，国内）', dirs: 'both', start: startAliyun },
    'openai-translate': { label: 'OpenAI 同声传译（最快，术语表不保证）', dirs: 'both', start: startTranslate },
    'openai-agent': { label: 'OpenAI 带术语表（稍慢）', dirs: 'out', start: startAgent },
    'openai-transcribe': { label: 'OpenAI 转写再翻译（更省，仅字幕）', dirs: 'in', start: startTranscribe },
  };
  function registerCallProvider(id, spec) {
    if (!id || !spec || typeof spec.start !== 'function') throw new Error('引擎需要 start');
    CALL_PROVIDERS[id] = { label: spec.label || id, dirs: spec.dirs || 'both', start: spec.start };
  }
  try {
    const loc0 = pageWin().location;
    if (loc0 && (loc0.protocol === 'file:' || loc0.hostname === 'localhost')) CALL_PROVIDERS.fake = { label: 'fake', dirs: 'both', start: startFake };
  } catch (e) { /* ignore */ }

  function setCallStatus(text) {
    if ((text || '') !== callStatusText) diag('status', text || '');
    callStatusText = text || '';
    paintCall();
  }
  function callLine(key) {
    const rows = (callHist[key] || []).slice(-3);
    const partial = (callBucket[key] || '').trim();
    if (partial) rows.push(partial);
    return rows.join('\n');
  }
  function paintCall() {
    const box = document.getElementById('wat-callbox');
    if (!box) return;
    const st = document.getElementById('wat-call-st');
    if (st) st.textContent = callStatusText;
    const showOrig = store.get('callShowOrig', true) !== false;
    const z = document.getElementById('wat-call-in-zh');
    const src = document.getElementById('wat-call-in-src');
    const out = document.getElementById('wat-call-out');
    const me = document.getElementById('wat-call-me');
    if (z) z.textContent = callLine('inZh');
    if (src) src.textContent = showOrig && callLine('inSrc') ? ('客户原文：' + callLine('inSrc')) : '';
    if (out) out.textContent = callLine('out') ? ('客户听到：' + callLine('out')) : '';
    if (me) me.textContent = showOrig && callLine('me') ? ('我方识别：' + callLine('me')) : '';
    const det = document.getElementById('wat-call-det');
    if (det) det.textContent = callDetected ? ('识别到 ' + callLangName(callDetected)) : '还没听出客户的语言';
    const sel = document.getElementById('wat-call-lang');
    if (sel && document.activeElement !== sel) sel.value = store.get('callLangMode', 'auto') || 'auto';
    const modeSel = document.getElementById('wat-call-audio');
    if (modeSel && document.activeElement !== modeSel) modeSel.value = callAudioMode();
    const tip = document.getElementById('wat-call-tip');
    if (tip) {
      tip.textContent = callAudioMode() === 'speaker'
        ? '外放模式：对方说话时，您的麦克风不会送去翻译（含说完后约 ' + callSpeakerHangMs() + ' 毫秒）。对方停口后马上恢复。中文译文不从扬声器播放。房间要安静。'
        : '耳机模式：您的话一直送去翻译。请戴耳机。用扬声器外放时，放出的声音会被麦克风收进去，再翻一遍。';
    }
  }
  function ensureCallBox() {
    if (document.getElementById('wat-callbox')) return;
    const box = document.createElement('div');
    box.id = 'wat-callbox';
    box.style.display = 'none';
    box.innerHTML = '<div class="hd"><b>通话同传</b><span class="st" id="wat-call-st"></span>' +
      '<button type="button" id="wat-call-mini" title="收起 / 展开">–</button><button type="button" id="wat-call-x" title="这通电话不再显示（同传照常工作）">×</button></div>' +
      '<div class="tip" id="wat-call-tip">耳机模式：您的话一直送去翻译。请戴耳机。用扬声器外放时，放出的声音会被麦克风收进去，再翻一遍。</div>' +
      '<div class="row"><span class="lab">听音</span><select id="wat-call-audio">' +
      '<option value="headphone">耳机模式</option><option value="speaker">外放模式</option></select>' +
      '<span class="lab">客户听到的语言</span><select id="wat-call-lang">' +
      '<option value="auto">自动（跟着客户）</option><option value="en">英语</option><option value="es">西语</option><option value="fr">法语</option>' +
      '</select><span class="lab" id="wat-call-det"></span></div>' +
      '<div class="lab">对方说的（中文）</div><div class="sub" id="wat-call-in-zh"></div>' +
      '<div class="orig" id="wat-call-in-src"></div>' +
      '<div class="lab">您说的，译给客户</div><div class="out" id="wat-call-out"></div>' +
      '<div class="orig" id="wat-call-me"></div>';
    document.documentElement.appendChild(box);
    if (store.get('callBoxMini', false)) box.classList.add('mini');
    const miniBtn = box.querySelector('#wat-call-mini');
    const syncMini = () => { miniBtn.textContent = box.classList.contains('mini') ? '▴' : '–'; };
    syncMini();
    miniBtn.addEventListener('click', () => {
      box.classList.toggle('mini');
      store.set('callBoxMini', box.classList.contains('mini'));
      syncMini();
    });
    box.querySelector('#wat-call-x').addEventListener('click', () => { callBoxDismissed = true; hideCallBox(); });
    const sel = box.querySelector('#wat-call-lang');
    sel.addEventListener('change', () => {
      store.set('callLangMode', sel.value);
      pushOutLang(callTargetLang());
      if (callPhase === 'live') setCallStatus(liveCallStatus());
      else paintCall();
    });
    const modeSel = box.querySelector('#wat-call-audio');
    modeSel.addEventListener('change', () => { setCallAudioMode(modeSel.value); });
  }
  let callBoxDismissed = false; // 点了 ×：这通电话不再弹出，下一通重新显示
  function showCallBox() {
    if (callBoxDismissed) return;
    ensureCallBox();
    const box = document.getElementById('wat-callbox');
    if (box) box.style.display = 'block';
    paintCall();
  }
  function hideCallBox() { const box = document.getElementById('wat-callbox'); if (box) box.style.display = 'none'; }

  function acceptCallLang(lang, strong) {
    lang = String(lang || '').toLowerCase().split('-')[0];
    if (lang === 'zh-cn' || lang === 'cmn' || lang === 'zh-hans') lang = 'zh';
    if (['en', 'es', 'fr', 'zh'].indexOf(lang) < 0) return;
    if (strong) callStreak = { lang: lang, n: 2 };
    else if (lang === callStreak.lang) callStreak.n++;
    else callStreak = { lang: lang, n: 1 };
    if (callStreak.n >= 2 && lang !== callDetected) {
      callDetected = lang;
      paintCall();
      if ((store.get('callLangMode', 'auto') || 'auto') === 'auto') pushOutLang(callTargetLang());
    }
  }
  function noteHeard(chunk) {
    if (!chunk) return;
    callHeard = (callHeard + chunk).slice(-500);
    const lang = detectLang(callHeard);
    if (lang) acceptCallLang(lang, false);
  }
  function pushCallHist(key, text) {
    text = String(text || '').trim();
    if (!text) return;
    const arr = callHist[key];
    if (arr[arr.length - 1] === text) return;
    arr.push(text.length > 180 ? text.slice(-180) : text);
    if (arr.length > 4) arr.shift();
  }
  let callZhSrcAt = 0;
  function commitCallText(key) {
    const text = (callBucket[key] || '').trim();
    callBucket[key] = '';
    // 对方说中文时，阿里云「中译中」常常不返回译文，字幕就空了一段：直接把原话当字幕，并跳过紧跟着的那条译文（免得重复）
    if (key === 'inSrc' && text && callInId() !== 'openai-transcribe' && (detectLang(text) === 'zh' || (/[一-鿿]/.test(text) && !/[A-Za-z]{3,}/.test(text)))) {
      pushCallHist('inZh', text);
      callZhSrcAt = Date.now();
    } else if (key === 'inZh' && callZhSrcAt && Date.now() - callZhSrcAt < 2500) {
      callZhSrcAt = 0;
      paintCall();
      return;
    }
    if (text) pushCallHist(key, text);
    paintCall();
    if (key === 'inSrc' && callInId() === 'openai-transcribe' && text) translateIncomingLine(text);
  }
  function takeCallText(key, ev) {
    if (ev.partial) {
      callBucket[key] = (callBucket[key] || '') + (ev.text || '');
      if (/[。！？!?\n]\s*$/.test(callBucket[key]) || callBucket[key].length > 120) commitCallText(key);
      else paintCall();
    } else {
      if (ev.text) callBucket[key] = ev.text;
      commitCallText(key);
    }
    // 只根据客户的话判断语言。我方识别是中文，不能拿来把目标语言改成中文。
    if (key === 'inSrc') noteHeard(ev.text || '');
  }
  async function translateIncomingLine(text) {
    const seq = ++callMtSeq;
    try {
      const r = await translate(text, 'zh');
      if (seq !== callMtSeq) return;
      if (r && r.from) acceptCallLang(r.from, true);
      pushCallHist('inZh', (r && r.text) || '');
      paintCall();
    } catch (e) {
      if (seq !== callMtSeq) return;
      pushCallHist('inZh', '（这句没译出来）');
      paintCall();
    }
  }

  function rtpProto() {
    const C = pageWin().RTCRtpSender;
    return C && C.prototype;
  }
  function nativeSetTrack(sender, track) {
    const fn = callNativeReplace || sender.replaceTrack;
    return fn.call(sender, track);
  }
  function armCallReplace() {
    const proto = rtpProto();
    if (!proto || typeof proto.replaceTrack !== 'function' || callNativeReplace) return;
    callNativeReplace = proto.replaceTrack;
    proto.replaceTrack = function (track) {
      try {
        if (callEngaged && callManaged.has(this) && callMixed && track !== callMixed) {
          const slot = callManaged.get(this);
          if (!track) { slot.muted = true; return callNativeReplace.call(this, null); }
          slot.muted = false;
          slot.original = track;
          try { buildCallGraph(track); } catch (e) {}
          if (callAudioMode() === 'speaker') preferMicProcessing(track);
          if (callOut && callOut.replaceSource) { try { callOut.replaceSource(feedTranslator(track)); } catch (e) {} }
          return callNativeReplace.call(this, callMixed);
        }
      } catch (e) { /* 钩子出错就用原来的，避免没声音 */ }
      return callNativeReplace.apply(this, arguments);
    };
  }
  function disarmCallReplace() {
    const proto = rtpProto();
    if (proto && callNativeReplace) proto.replaceTrack = callNativeReplace;
    callNativeReplace = null;
  }
  function readRms(analyser) {
    if (!analyser) return 0;
    const buf = new Uint8Array(analyser.fftSize || 1024);
    try { analyser.getByteTimeDomainData(buf); } catch (e) { return 0; }
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const x = (buf[i] - 128) / 128;
      sum += x * x;
    }
    return Math.sqrt(sum / buf.length);
  }
  function bindLevelInput(track, which) {
    if (!callAudio || !track) return;
    try {
      const analyser = callAudio.createAnalyser();
      analyser.fftSize = 1024;
      const src = callAudio.createMediaStreamSource(new MediaStream([track]));
      src.connect(analyser);
      if (which === 'remote') {
        if (callRemoteSrc) { try { callRemoteSrc.disconnect(); } catch (e) {} }
        callRemoteSrc = src;
        callRemoteAnalyser = analyser;
        callBoundRemote = track;
      } else {
        if (callLocalSrc) { try { callLocalSrc.disconnect(); } catch (e) {} }
        callLocalSrc = src;
        callLocalAnalyser = analyser;
        callBoundLocal = track;
      }
    } catch (e) { /* 量不到能量就不做外放门控，耳机模式不受影响 */ }
  }
  function currentRemoteTrack() {
    const live = callActivePc ? remoteCallTrack(callActivePc) : null;
    return live || callWatchedRemote;
  }
  function syncSpeakerWatch() {
    if (callAudioMode() !== 'speaker' || !callAudio) return;
    const remote = currentRemoteTrack();
    if (remote && remote !== callBoundRemote) bindLevelInput(remote, 'remote');
    const local = callSlots[0] && callSlots[0].original;
    if (local && local !== callBoundLocal) bindLevelInput(local, 'local');
    ensureLevelTimer();
  }
  function ensureLevelTimer() {
    if (callLevelTimer) return;
    callLevelTimer = setInterval(() => {
      try {
        if (callAudioMode() !== 'speaker' || callClosing) return;
        callLastRemoteRms = readRms(callRemoteAnalyser);
        callLastLocalRms = readRms(callLocalAnalyser);
        noteCallLevels(callLastRemoteRms, callLastLocalRms);
      } catch (e) {}
    }, 80);
  }
  // 外放模式只在「对方正在说话（含尾音）」时关门。1.9.3 之前对方停口后还要等 Leo 音量超过门槛才开门，
  // 2026-12 实测 Leo 平均音量只有 0.019，一句话开头声音轻就被挡掉，客户只听到后半句。
  function gateShouldClose() {
    if (callAudioMode() !== 'speaker') return false;
    return !!callRemoteHot;
  }
  // 对方底噪：快降慢升地跟着对方音量走。「对方在说话」的门槛至少是底噪的 3 倍，
  // 免得对方那边背景吵（实测平均 0.042，比默认门槛 0.02 还高）就一直以为对方在说话。
  let callRemoteFloor = 0;
  function remoteSpeechRms(r) {
    if (!callRemoteFloor || r < callRemoteFloor) callRemoteFloor = callRemoteFloor ? callRemoteFloor * 0.9 + r * 0.1 : r;
    else callRemoteFloor += (r - callRemoteFloor) * 0.002;
    return Math.max(callRemoteRms(), Math.min(0.2, callRemoteFloor * 3));
  }
  function noteCallLevels(remoteRms, localRms) {
    const now = Date.now();
    const L = callDiag.lvl;
    L.k++; L.rSum += remoteRms; L.lSum += localRms;
    if (remoteRms > L.rMax) L.rMax = remoteRms;
    if (localRms > L.lMax) L.lMax = localRms;
    if (remoteRms >= remoteSpeechRms(remoteRms)) {
      callHeardRemote = true;
      callRemoteHot = true;
      callRemoteUntil = now + callSpeakerHangMs();
      callLeoHot = false;
    } else if (callRemoteHot && now >= callRemoteUntil) {
      callRemoteHot = false;
    }
    if (!callRemoteHot && localRms >= callLocalRms()) callLeoHot = true;
    applySpeakerGate();
  }
  function applySpeakerGate() {
    const close = gateShouldClose();
    if (callGateOpen === close) diag('gate', close ? 'closed' : 'open');
    callGateOpen = !close;
    if (callGate && callAudio) {
      const g = close ? 0 : 1;
      callGate.gain.value = g;
      try { callGate.gain.setTargetAtTime(g, callAudio.currentTime, 0.02); } catch (e) {}
    }
    if (callAudioMode() === 'speaker') applyCallDuck();
  }
  function ensureGateTrack(track) {
    if (!callAudio || !track) return track;
    if (!callGate || !callGateDest) {
      callGate = callAudio.createGain();
      callGate.gain.value = 1;
      callGateDest = callAudio.createMediaStreamDestination();
      callGate.connect(callGateDest);
      callGateTrack = callGateDest.stream.getAudioTracks()[0];
    }
    if (callGateSrc) { try { callGateSrc.disconnect(); } catch (e) {} }
    try {
      callGateSrc = callAudio.createMediaStreamSource(new MediaStream([track]));
      callGateSrc.connect(callGate);
    } catch (e) { return track; }
    applySpeakerGate();
    return callGateTrack || track;
  }
  function feedTranslator(raw) {
    if (!raw) return raw;
    if (callAudioMode() === 'speaker') {
      callFeedTrack = ensureGateTrack(raw) || raw;
      return callFeedTrack;
    }
    callFeedTrack = raw;
    return raw;
  }
  function setCallAudioMode(mode) {
    store.set('callAudioMode', mode === 'speaker' ? 'speaker' : 'headphone');
    if (callAudioMode() !== 'speaker') {
      callRemoteHot = false;
      callHeardRemote = false;
      callLeoHot = false;
      callGateOpen = true;
      if (callGate) callGate.gain.value = 1;
    }
    const raw = callSlots[0] && callSlots[0].original;
    if (raw && callAudioMode() === 'speaker') preferMicProcessing(raw);
    if (raw && callOut && callOut.replaceSource) {
      try { callOut.replaceSource(feedTranslator(raw)); } catch (e) {}
    } else if (raw) {
      feedTranslator(raw);
    }
    if (callAudioMode() === 'speaker') syncSpeakerWatch();
    applyCallDuck();
    applySpeakerGate();
    if (callPhase === 'live') setCallStatus(liveCallStatus());
    else paintCall();
  }
  function watchRemoteForTest(track) {
    callWatchedRemote = track || null;
    callBoundRemote = null;
    syncSpeakerWatch();
  }
  function buildCallGraph(track, rate) {
    const AC = pageWin().AudioContext || pageWin().webkitAudioContext;
    if (!AC) throw new Error('这个浏览器没有音频接口');
    if (!callAudio || callAudio.state === 'closed') {
      callAudio = null;
      // WhatsApp 网页版通话按 16kHz 处理，虚拟麦克风用同样的采样率，避免两边重采样
      if (rate) { try { callAudio = new AC({ sampleRate: rate, latencyHint: 'interactive' }); } catch (e) { callAudio = null; } }
      if (!callAudio) callAudio = new AC();
    }
    if (!callDuck) callDuck = callAudio.createGain();
    if (!callTtsGain) callTtsGain = callAudio.createGain();
    if (!callDest) {
      callDest = callAudio.createMediaStreamDestination();
      callDuck.connect(callDest);
      callTtsGain.connect(callDest);
      callDuck.gain.value = 1;
      callTtsGain.gain.value = 1;
      callMixed = callDest.stream.getAudioTracks()[0];
      callMixed.addEventListener('ended', () => {
        if (callEngaged) deliverOriginal(false, '混音中断，已改回您的原声');
      });
    }
    if (callMicNode) { try { callMicNode.disconnect(); } catch (e) {} }
    callMicNode = callAudio.createMediaStreamSource(new MediaStream([track]));
    callMicNode.connect(callDuck);
  }
  function duckTarget() {
    if (!(callEngaged && !callFallback)) return 1;
    if (gateShouldClose()) return 0;
    return callDuckGain();
  }
  function applyCallDuck() {
    if (!callDuck || !callAudio) return;
    const v = duckTarget();
    callDuck.gain.value = v;
    try { callDuck.gain.setTargetAtTime(v, callAudio.currentTime, 0.04); } catch (e) {}
    // 译文只在同传接通时混进去；改回原声时把还在排队的译文也静音
    if (callTtsGain) {
      const t = (callEngaged && !callFallback) ? 1 : 0;
      callTtsGain.gain.value = t;
      try { callTtsGain.gain.setTargetAtTime(t, callAudio.currentTime, 0.02); } catch (e) {}
    }
  }
  let callPcmCursor = 0;
  function playCallPcm(b64, rate) {
    if (!callAudio || !callTtsGain || !b64) return;
    let bin;
    try { bin = atob(b64); } catch (e) { return; }
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const samples = Math.floor(bytes.length / 2);
    if (!samples) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 2);
    const audioBuf = callAudio.createBuffer(1, samples, rate || 24000);
    const ch = audioBuf.getChannelData(0);
    for (let i = 0; i < samples; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
    const src = callAudio.createBufferSource();
    src.buffer = audioBuf;
    src.connect(callTtsGain);
    const now = callAudio.currentTime;
    const startAt = Math.max(now + 0.02, callPcmCursor || 0);
    try { src.start(startAt); } catch (e) { return; }
    callPcmCursor = startAt + audioBuf.duration;
  }
  function connectCallTts(stream) {
    if (!callAudio || !callTtsGain) return;
    if (callTtsNode) { try { callTtsNode.disconnect(); } catch (e) {} }
    try {
      callTtsNode = callAudio.createMediaStreamSource(stream);
      callTtsNode.connect(callTtsGain);
    } catch (e) { /* 译文声音接不上时，下面的回退会放原声 */ }
  }
  function deliverOriginal(silent, message) {
    diag('original', message || '');
    callFallback = true;
    callEngaged = false;
    applyCallDuck();
    callSlots.forEach((s) => {
      // 虚拟麦克风（WhatsApp 网页版）没有 sender：上面 applyCallDuck 已把原声开到 100%、译文静音
      if (!s.original || !s.sender) return;
      try {
        if (s.sender.track !== s.original) nativeSetTrack(s.sender, s.original);
      } catch (e) {}
    });
    if (message) setCallStatus(message);
    if (!silent && message && !callTold) {
      callTold = true;
      try { toast(message, true); } catch (e) {}
    }
  }
  function deliverMix() {
    diag('mix', callTargetLang());
    if (callTargetLang() === 'zh') {
      deliverOriginal(true, '对方在说中文，已直接送出您的原声');
      return;
    }
    if (!callMixed) {
      setCallStatus('混音没有建起来，客户听到的是您的原声');
      return;
    }
    callEngaged = true;
    callFallback = false;
    callTold = false;
    callSlots.forEach((s) => {
      if (s.muted || !s.original || !s.sender) return;
      try {
        const p = nativeSetTrack(s.sender, callMixed);
        if (p && p.catch) p.catch(() => deliverOriginal(false, '没法替换通话声音，已保持您的原声'));
      } catch (e) {
        deliverOriginal(false, '没法替换通话声音，已保持您的原声');
      }
    });
    applyCallDuck();
  }
  function liveCallStatus() {
    const id = callOutId();
    const how = id === 'openai-agent' ? '带术语表' : id === 'openai-translate' ? '同声传译' : id === 'fake' ? '测试' : id;
    if (!callSlots.length) return '只在出字幕（没有找到送出的麦克风）';
    const room = callAudioMode() === 'speaker' ? '外放' : '耳机';
    const name = id === 'aliyun' ? '百炼' : how;
    return '同传中 · ' + room + ' · 客户听到' + callLangName(callTargetLang()) + ' · ' + name;
  }
  async function ensureCallRunning() {
    if (!callAudio) return false;
    if (callAudio.state === 'suspended') { try { await callAudio.resume(); } catch (e) {} }
    return callAudio.state === 'running';
  }
  function pushOutLang(lang) {
    if (!callOut) return;
    if (lang === 'zh') {
      deliverOriginal(true, '对方在说中文，已直接送出您的原声');
      if (callOut.updateLanguage) callOut.updateLanguage('zh');
      return;
    }
    if (callOut.updateLanguage) callOut.updateLanguage(lang);
    if (callAudio && callMixed && !callFallback) deliverMix();
    if (callPhase === 'live') setCallStatus(liveCallStatus());
  }
  function onOutEvent(ev) {
    if (!ev) return;
    if (ev.type === 'open') {
      callTries.out = 0;
      const epoch = callOutEpoch;
      ensureCallRunning().then((ok) => {
        if (epoch !== callOutEpoch || callClosing) return;
        if (!ok) {
          deliverOriginal(true);
          setCallStatus('浏览器暂停了音频。请用鼠标点一下页面，再说一句话。');
          const resume = () => {
            document.removeEventListener('pointerdown', resume, true);
            ensureCallRunning().then((ok2) => {
              if (epoch !== callOutEpoch || callClosing) return;
              if (ok2 && callTargetLang() !== 'zh') { deliverMix(); setCallStatus(liveCallStatus()); }
            });
          };
          document.addEventListener('pointerdown', resume, true);
          return;
        }
        if (callTargetLang() === 'zh') { deliverOriginal(true, '对方在说中文，已直接送出您的原声'); return; }
        deliverMix();
        setCallStatus(liveCallStatus());
        pushOutLang(callTargetLang());
      });
      return;
    }
    if (ev.type === 'status') { if (ev.message) setCallStatus(ev.message); return; }
    if (ev.type === 'pcm') { playCallPcm(ev.delta, ev.rate || 24000); return; }
    if (ev.type === 'audio-track' && ev.stream) { connectCallTts(ev.stream); return; }
    if (ev.type === 'transcript') {
      if (ev.role === 'translated') takeCallText('out', ev);
      else takeCallText('me', ev);
      return;
    }
    if (ev.type === 'error' || ev.type === 'close') {
      if (callClosing) return;
      callOutEpoch++;
      deliverOriginal(false, '翻译中断（' + (ev.message || '连接断开') + '），客户现在听到的是您的原声');
      scheduleCallReconnect('out');
    }
  }
  function onInEvent(ev) {
    if (!ev || callClosing) return;
    if (ev.type === 'open') { callTries.in = 0; if (callPhase === 'live') setCallStatus(liveCallStatus()); return; }
    // 对方方向只出字幕。中文语音不接到扬声器，外放模式尤其不能放。
    if (ev.type === 'audio-track') return;
    if (ev.type === 'transcript') {
      if (callInId() === 'openai-transcribe') takeCallText('inSrc', ev);
      else if (ev.role === 'translated') takeCallText('inZh', ev);
      else takeCallText('inSrc', ev);
      return;
    }
    if (ev.type === 'error' || ev.type === 'close') {
      setCallStatus('对方字幕中断：' + (ev.message || '连接断开') + '。您说的翻译不受影响的话，客户仍听得到。');
      scheduleCallReconnect('in');
    }
  }
  function collectCallSenders(pc) {
    const list = [];
    let found = [];
    try { found = pc.getTransceivers ? pc.getTransceivers() : []; } catch (e) { found = []; }
    found.forEach((t) => {
      const sender = t && t.sender;
      if (!sender) return;
      const kind = (sender.track && sender.track.kind) || (t.receiver && t.receiver.track && t.receiver.track.kind);
      if (kind !== 'audio' || !sender.track) return;
      list.push({ sender: sender, original: sender.track, muted: false });
    });
    if (!list.length && pc.getSenders) {
      try {
        pc.getSenders().forEach((sender) => {
          if (sender.track && sender.track.kind === 'audio') list.push({ sender: sender, original: sender.track, muted: false });
        });
      } catch (e) {}
    }
    return list;
  }
  function remoteCallTrack(pc) {
    try {
      const rs = pc.getReceivers ? pc.getReceivers() : [];
      for (let i = 0; i < rs.length; i++) {
        const tr = rs[i].track;
        // 还没协商时，发送端那条 transceiver 的 receiver 是一条静音占位，不能当成客户的声音
        if (!tr || tr.kind !== 'audio' || tr.readyState !== 'live' || tr.muted) continue;
        return tr;
      }
    } catch (e) {}
    return null;
  }
  async function recoverCallMic() {
    if (callLastMic && callLastMic.readyState === 'live') return callLastMic;
    const gum = rtcApi && rtcApi.rawGetUserMedia;
    if (typeof gum !== 'function') return null;
    try {
      const stream = await gum({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      const t = stream.getAudioTracks()[0];
      if (t) callLastMic = t;
      return t || null;
    } catch (e) { return null; }
  }
  async function startCallOut() {
    const my = ++callOutGen;
    if (callOut) { const old = callOut; callOut = null; try { old.close(); } catch (e) {} }
    let track = callSlots[0] && callSlots[0].original;
    if (!track || track.readyState === 'ended') track = await recoverCallMic();
    if (my !== callOutGen) return;
    if (!track) {
      setCallStatus('通话里没有麦克风轨道，只能准备字幕。请允许网页使用麦克风。');
      return;
    }
    if (callSlots[0]) callSlots[0].original = track;
    try { buildCallGraph(track); } catch (e) {
      setCallStatus('音频初始化失败（' + e.message + '）。客户听到的是您的原声。');
      return;
    }
    if (callAudioMode() === 'speaker') {
      preferMicProcessing(track);
      syncSpeakerWatch();
    }
    const feed = feedTranslator(track);
    const prov = CALL_PROVIDERS[callOutId()];
    if (!prov || prov.dirs === 'in') { setCallStatus('我方语音引擎不可用'); return; }
    const lang = callTargetLang();
    try {
      const handle = await prov.start({
        direction: 'out',
        track: feed,
        lang: lang === 'zh' ? 'en' : lang,
        onEvent: (ev) => { if (my === callOutGen) onOutEvent(ev); },
      });
      if (my !== callOutGen) { try { handle.close(); } catch (e) {} return; }
      callOut = handle;
    } catch (e) {
      if (my !== callOutGen) return;
      deliverOriginal(false, '翻译没连上（' + e.message + '），客户听到的是您的原声');
      scheduleCallReconnect('out');
    }
  }
  async function startCallIn() {
    // 同一时间只开一路对方字幕：重复开会多占连接（浏览器对同一服务器最多 6 条），慢网下请求排队一分钟
    if (callInStarting) return;
    const my = ++callInGen;
    if (callIn) { const old = callIn; callIn = null; try { old.close(); } catch (e) {} }
    const fromPc = callActivePc ? remoteCallTrack(callActivePc) : null;
    const track = fromPc || (callWatchedRemote && callWatchedRemote.readyState === 'live' ? callWatchedRemote : null);
    if (!track) return;
    const prov = CALL_PROVIDERS[callInId()];
    if (!prov || prov.dirs === 'out') return;
    // WhatsApp 先接对方声音、还没要麦克风时，插件的音频环境还没建：这里先建好，免得第一次必然失败
    if (!callAudio || callAudio.state === 'closed') {
      const AC = pageWin().AudioContext || pageWin().webkitAudioContext;
      try { callAudio = new AC({ sampleRate: 16000, latencyHint: 'interactive' }); } catch (e) { try { callAudio = new AC(); } catch (e2) {} }
      if (callAudio && callAudio.state !== 'running') { try { await Promise.race([callAudio.resume(), sleep(400)]); } catch (e) {} }
      if (my !== callInGen) return;
    }
    callInStarting = true;
    try {
      const handle = await prov.start({
        direction: 'in',
        track: track,
        lang: 'zh',
        onEvent: (ev) => { if (my === callInGen) onInEvent(ev); },
      });
      if (my !== callInGen) { try { handle.close(); } catch (e) {} return; }
      callIn = handle;
    } catch (e) {
      if (my !== callInGen) return;
      setCallStatus('对方字幕没连上（' + e.message + '）。您的声音仍按原样送出，直到我方翻译连上。');
      scheduleCallReconnect('in');
    } finally {
      if (my === callInGen) callInStarting = false;
    }
  }
  function scheduleCallReconnect(dir) {
    const id = dir === 'out' ? callOutId() : callInId();
    if (id === 'fake') return;
    if (!store.get('callOn', false) || !callActivePc || callClosing) return;
    if (callTimers[dir]) return;
    if (callTries[dir] >= 3) {
      if (dir === 'out') setCallStatus('翻译多次没连上，已保持您的原声。关掉「通话同传」再打开可以重试。');
      return;
    }
    callTries[dir]++;
    const n = callTries[dir];
    callTimers[dir] = setTimeout(() => {
      callTimers[dir] = 0;
      if (!store.get('callOn', false) || !callActivePc || callClosing) return;
      const p = dir === 'out' ? startCallOut() : startCallIn();
      Promise.resolve(p).catch(() => {});
    }, 700 * n);
  }
  function clearCallCaptions() {
    callHist.inZh = []; callHist.inSrc = []; callHist.out = []; callHist.me = [];
    callBucket.inZh = ''; callBucket.inSrc = ''; callBucket.out = ''; callBucket.me = '';
    callHeard = '';
    callDetected = '';
    callStreak = { lang: '', n: 0 };
    callMtSeq++;
  }
  /* ---------- WhatsApp 网页版通话（2026-11 实测，不走 WebRTC 音轨） ----------
   * 您的声音：WhatsApp 用 getUserMedia({audio:{sampleRate:16000,…}}) 要麦克风 → 自己的 16k AudioContext → 采集处理器 → 数据通道。
   *   插件在这一步交给它「虚拟麦克风」（callMixed 的克隆）：平时 = 原声 100%；同传接通 = 译文 + 压低的原声。
   * 对方的声音：WhatsApp 的播放处理器 voip-shared-buffer-playback-processor 接到扬声器。插件另接一路到 MediaStreamDestination，拿去出字幕。
   * 通话结束 = WhatsApp 把播放用的 AudioContext 关掉。只有这时才拆掉虚拟麦克风；中途关同传或翻译断开，虚拟麦克风继续送原声。 */
  const VOIP_MARK = { voip: true };
  let callVoip = null; // { raw, mapped, playCtx, remote, ended }
  function voipLive() { return !!(callVoip && !callVoip.ended); }
  async function mapVoipMic(stream) {
    if (!store.get('callOn', false) || !callHasCreds()) return null;
    const raw = stream && stream.getAudioTracks && stream.getAudioTracks()[0];
    if (!raw) return null;
    if (callVoip && callVoip.mapped) endVoipCall(''); // 上一通没收尾干净
    if (!callVoip || callVoip.ended) callVoip = { raw: null, mapped: false, playCtx: null, remote: null, ended: false };
    try {
      buildCallGraph(raw, 16000);
      if (callAudio.state !== 'running') {
        try { await Promise.race([callAudio.resume(), sleep(400)]); } catch (e) {}
      }
      if (callAudio.state !== 'running') throw new Error('音频被浏览器暂停');
    } catch (e) {
      // 建不起来就让 WhatsApp 用原麦克风，通话不受影响
      setCallStatus('同传音频没准备好（' + e.message + '），这通电话用您的原声。');
      return null;
    }
    callVoip.raw = raw;
    callVoip.mapped = true;
    callSlots = [{ sender: null, original: raw, muted: false }];
    callEngaged = false; callFallback = false;
    applyCallDuck(); // 先送 100% 原声，翻译接通后才混译文
    try { raw.addEventListener('ended', () => { if (callVoip && callVoip.raw === raw) endVoipCall('麦克风断开了，同传已停止'); }); } catch (e) {}
    const handed = callMixed.clone();
    callVoip.handed = handed;
    try { handed.addEventListener('ended', () => { if (callVoip && callVoip.handed === handed) endVoipCall('通话已结束'); }); } catch (e) {}
    setTimeout(() => { try { callTick(); } catch (e) {} }, 0);
    return new MediaStream([handed]);
  }
  function tapVoipPlayback(node) {
    if (!store.get('callOn', false) || !rtcApi || !rtcApi.rawConnect) return;
    const ctx = node.context;
    if (callVoip && !callVoip.ended && callVoip.playCtx === ctx) return;
    let track;
    try {
      const dest = ctx.createMediaStreamDestination();
      rtcApi.rawConnect.call(node, dest); // 另接一路，不影响扬声器
      track = dest.stream.getAudioTracks()[0];
    } catch (e) { return; }
    if (!callVoip || callVoip.ended) callVoip = { raw: null, mapped: false, playCtx: null, remote: null, ended: false };
    callVoip.playCtx = ctx;
    callVoip.remote = track;
    if (!callVoip.since) callVoip.since = Date.now();
    callWatchedRemote = track;
    callBoundRemote = null;
    try { ctx.addEventListener('statechange', () => { if (ctx.state === 'closed' && callVoip && callVoip.playCtx === ctx) endVoipCall('通话已结束'); }); } catch (e) {}
    setTimeout(() => { try { callTick(); } catch (e) {} }, 0);
  }
  // 每通电话结束时写一条摘要：时长、断线 / 重连次数、丢包率、延迟、错误事件。完整诊断数据不写。
  function logCallSummary(why) {
    try {
      const r = callDiagReport();
      const c = r.counts || {};
      const dirSum = (d) => {
        const sent = c[d + '.pkt'] || 0, drop = c[d + '.drop'] || 0;
        const lat = {};
        Object.keys(r.latency || {}).filter((k) => k.indexOf(d + '.') === 0).forEach((k) => { lat[k.slice(d.length + 1)] = [r.latency[k].avg, r.latency[k].max]; });
        const hs = r.http[d + '.send'] || {}, hp = r.http[d + '.poll'] || {};
        return {
          packets: sent, dropRate: sent + drop ? +(drop / (sent + drop) * 100).toFixed(2) : 0,
          opens: c[d + '.open'] || 0,
          reconnects: Math.max(0, (c[d + '.open'] || 0) - 1),
          failures: (c[d + '.xFail'] || 0) + (c[d + '.sendFail'] || 0) + (c[d + '.pollFail'] || 0) + (c[d + '.openFail'] || 0),
          sentences: c[d + '.ev.response.done'] || 0,
          reqMs: [hs.avg || 0, hs.max || 0, hp.avg || 0, hp.max || 0],
          latencyAvgMax: lat,
        };
      };
      const errors = (callDiag.log || []).filter((x) => /Fail|fetchOff|legacy|drop/.test(x[1]) || (x[1] === 'status' && /中断|失败|没连上|断开|暂停|没准备好/.test(String(x[2])))).slice(-15).map((x) => x[0] + 's ' + x[1] + (x[2] != null && x[1] !== 'drop' ? ' ' + String(x[2]) : ''));
      watLog(errors.length ? 'warn' : 'info', 'call', 'call-summary', {
        msg: why || '',
        data: {
          secs: r.secs, mode: r.state.audioMode, out: dirSum('out'), in: dirSum('in'),
          fetch: r.relayFetch, gateFlips: c.gate || 0, remoteFloor: r.remoteFloor,
          errors: errors,
        },
      });
    } catch (e) { /* 摘要失败不影响挂断 */ }
  }
  function endVoipCall(why) {
    const v = callVoip;
    if (!v) return;
    diag('voipEnd', why || '');
    logCallSummary(why || '');
    v.ended = true;
    shutdownCall(why || '');
    if (v.mapped && v.raw) { try { v.raw.stop(); } catch (e) {} } // WhatsApp 拿的是克隆，原麦克风由插件关掉
    if (callVoip === v) callVoip = null;
    callBoxDismissed = false;
    setTimeout(() => { if (!voipLive() && callPhase === 'idle') hideCallBox(); }, 3000);
  }
  async function beginVoipCall() {
    if (callStarting) return;
    diagReset();
    watLog('info', 'call', 'call-start', { data: { mapped: !!(callVoip && callVoip.mapped), mode: callAudioMode(), engine: callOutId() + '/' + callInId() } });
    diag('voipBegin', { mapped: !!(callVoip && callVoip.mapped), remote: !!(callVoip && callVoip.remote), rate: callAudio ? callAudio.sampleRate : 0, mode: callAudioMode(), target: callTargetLang() });
    callStarting = true;
    callPhase = 'starting';
    callActivePc = VOIP_MARK;
    callClosing = false;
    clearCallCaptions();
    try {
      callPhase = 'live';
      setCallStatus('正在连接翻译…');
      // WhatsApp 有时先接对方的声音、后要麦克风（2026-11 实测两种顺序都有），所以这里不能只看一次；
      // 麦克风后到时由 maintainVoip 补上我方翻译
      if (callVoip && callVoip.mapped) { callVoip.outTried = true; await startCallOut(); }
      if (callVoip && callVoip.remote) await startCallIn();
    } finally {
      callStarting = false;
    }
  }

  function checkVoipEnded() {
    const v = callVoip;
    if (!v || v.ended) return;
    try {
      if (v.handed && v.handed.readyState === 'ended') return endVoipCall('通话已结束');
      if (v.playCtx && v.playCtx.state === 'closed') return endVoipCall('通话已结束');
      if (v.mapped && v.raw && v.raw.readyState === 'ended') return endVoipCall('麦克风断开了，同传已停止');
    } catch (e) {}
  }
  function maintainVoip() {
    if (callStarting) return;
    if (callVoip && callVoip.mapped && !callVoip.outTried && !callOut) {
      callVoip.outTried = true;
      diag('outLate');
      startCallOut();
    }
    // 通话开始 4 秒还没拿到麦克风：多半是同传在通话中途才打开，WhatsApp 已经拿走了原麦克风
    if (callVoip && !callVoip.mapped && !callVoip.outTried && callVoip.since && Date.now() - callVoip.since > 4000) {
      callVoip.outTried = true;
      setCallStatus('只出字幕：这通电话开始时同传还没打开，您的声音按原样送出');
    }
    if (!callIn && !callInStarting && !callTimers.in && callVoip && callVoip.remote && callVoip.remote.readyState === 'live') startCallIn();
    if (callAudioMode() === 'speaker') syncSpeakerWatch();
  }

  function shutdownCall(why) {
    callClosing = true;
    clearTimeout(callTimers.out); clearTimeout(callTimers.in);
    callTimers = { out: 0, in: 0 };
    callTries = { out: 0, in: 0 };
    callOutGen++; callInGen++;
    if (callOut) { try { callOut.close(); } catch (e) {} callOut = null; }
    if (callIn) { try { callIn.close(); } catch (e) {} callIn = null; }
    deliverOriginal(true);
    // WhatsApp 还拿着虚拟麦克风（通话没结束）：保留音频图，只停翻译，继续送 100% 原声
    if (callVoip && callVoip.mapped && !callVoip.ended) {
      callVoip.outTried = false;
      if (callLevelTimer) { clearInterval(callLevelTimer); callLevelTimer = null; }
      callRemoteHot = false; callHeardRemote = false; callLeoHot = false; callGateOpen = true;
      applyCallDuck();
      callActivePc = null; callEngaged = false; callFallback = false;
      callInStarting = false; callStarting = false; callPhase = 'idle';
      if (why) setCallStatus(why);
      callClosing = false;
      return;
    }
    disarmCallReplace();
    callSlots.forEach((s) => { try { if (s.sender) callManaged.delete(s.sender); } catch (e) {} });
    callSlots = [];
    callManaged = new WeakMap();
    if (callMicNode) { try { callMicNode.disconnect(); } catch (e) {} }
    if (callTtsNode) { try { callTtsNode.disconnect(); } catch (e) {} }
    callMicNode = null; callTtsNode = null;
    if (callLevelTimer) { clearInterval(callLevelTimer); callLevelTimer = null; }
    if (callRemoteSrc) { try { callRemoteSrc.disconnect(); } catch (e) {} }
    if (callLocalSrc) { try { callLocalSrc.disconnect(); } catch (e) {} }
    if (callGateSrc) { try { callGateSrc.disconnect(); } catch (e) {} }
    callRemoteSrc = null; callLocalSrc = null; callRemoteAnalyser = null; callLocalAnalyser = null;
    callBoundRemote = null; callBoundLocal = null; callWatchedRemote = null;
    callGate = null; callGateSrc = null; callGateDest = null; callGateTrack = null; callFeedTrack = null;
    callRemoteHot = false; callRemoteUntil = 0; callHeardRemote = false; callLeoHot = false; callGateOpen = true;
    callPcmCursor = 0;
    if (callAudio && callAudio.state !== 'closed') { try { callAudio.close(); } catch (e) {} }
    callAudio = null; callDest = null; callDuck = null; callTtsGain = null; callMixed = null;
    callActivePc = null;
    callEngaged = false;
    callFallback = false;
    callInStarting = false;
    callStarting = false;
    callPhase = 'idle';
    if (why) setCallStatus(why);
    callClosing = false;
  }
  async function beginCall(pc) {
    if (callStarting) return;
    callStarting = true;
    callPhase = 'starting';
    callActivePc = pc;
    callClosing = false;
    clearCallCaptions();
    try {
      armCallReplace();
      callSlots = collectCallSenders(pc);
      callSlots.forEach((s) => callManaged.set(s.sender, s));
      const mic = (callSlots[0] && callSlots[0].original) || callLastMic;
      if (mic) { try { buildCallGraph(mic); } catch (e) { setCallStatus('音频初始化失败：' + e.message + '。对方仍听到您的原声。'); } }
      callPhase = 'live';
      setCallStatus('正在连接翻译…');
      await startCallOut();
      await startCallIn();
    } finally {
      callStarting = false;
    }
  }
  function findCallPc() {
    if (!rtcApi) return null;
    let best = null;
    rtcApi.pcs.forEach((pc) => {
      if (rtcApi.own && rtcApi.own.has(pc)) return;
      let st = '';
      try { st = pc.connectionState || pc.iceConnectionState || ''; } catch (e) { return; }
      if (st !== 'connected' && st !== 'connecting') return;
      let audio = false;
      try {
        const ts = pc.getTransceivers ? pc.getTransceivers() : [];
        audio = ts.some((t) => {
          const k = (t.sender && t.sender.track && t.sender.track.kind) || (t.receiver && t.receiver.track && t.receiver.track.kind);
          return k === 'audio';
        });
        if (!audio && pc.getSenders) audio = pc.getSenders().some((s) => s.track && s.track.kind === 'audio');
        if (!audio && pc.getReceivers) audio = pc.getReceivers().some((r) => r.track && r.track.kind === 'audio');
      } catch (e) { audio = false; }
      if (audio) best = pc;
    });
    return best;
  }
  function maintainCall() {
    if (!callActivePc || callStarting) return;
    if (callEngaged && callMixed) {
      callSlots.forEach((s) => {
        if (!s.sender) return;
        const cur = s.sender.track;
        if (!cur) { s.muted = true; return; }
        s.muted = false;
        if (cur !== callMixed && cur.readyState === 'live' && cur !== s.original) {
          s.original = cur;
          try { buildCallGraph(cur); } catch (e) {}
          if (callAudioMode() === 'speaker') preferMicProcessing(cur);
          if (callOut && callOut.replaceSource) { try { callOut.replaceSource(feedTranslator(cur)); } catch (e) {} }
        }
        if (s.sender.track !== callMixed) {
          try { nativeSetTrack(s.sender, callMixed); } catch (e) {}
        }
      });
    }
    if (!callIn && !callInStarting) {
      const rt = remoteCallTrack(callActivePc) || (callWatchedRemote && callWatchedRemote.readyState === 'live');
      if (rt) startCallIn();
    }
    if (callAudioMode() === 'speaker') syncSpeakerWatch();
  }
  function callTick() {
    try {
      if (rtcApi) {
        rtcApi.pcs.forEach((pc) => {
          try { if (pc.connectionState === 'closed') rtcApi.pcs.delete(pc); } catch (e) { rtcApi.pcs.delete(pc); }
        });
      }
      const on = !!store.get('callOn', false);
      const box = document.getElementById('wat-call');
      if (box && document.activeElement !== box && box.checked !== on) box.checked = on;
      checkVoipEnded();
      if (!on) {
        if (callActivePc || callPhase === 'live' || callPhase === 'starting' || callEngaged) shutdownCall('');
        hideCallBox();
        if (rtcApi) { rtcApi.onMic = null; rtcApi.mapMic = null; rtcApi.onPlayback = null; }
        return;
      }
      if (!rtcApi) {
        callHint('没能钩住浏览器的通话接口。请刷新 WhatsApp 后再打开。文字翻译不受影响。');
        return;
      }
      rtcApi.mapMic = (stream) => mapVoipMic(stream);
      rtcApi.onPlayback = (node) => tapVoipPlayback(node);
      // 同传在通话中途才打开：找到正在播放的对方声音，至少出字幕
      if (!voipLive() && rtcApi.lastPlayback) {
        const lp = rtcApi.lastPlayback;
        let alive = false;
        try { alive = lp.context && lp.context.state !== 'closed'; } catch (e) {}
        if (alive) tapVoipPlayback(lp); else rtcApi.lastPlayback = null;
      }
      rtcApi.onMic = (stream) => {
        try {
          const t = stream.getAudioTracks && stream.getAudioTracks()[0];
          if (t) callLastMic = t;
        } catch (e) {}
      };
      rtcApi.onRemoteTrack = () => { if (callActivePc && !callIn && !callInStarting) startCallIn(); };
      if (!callHasCreds()) {
        if (callActivePc) shutdownCall('');
        callHint('请先在 ⚙ 设置 → 通话同传 里填写中转地址。阿里云的长期 Key 只放在你自己的服务器上。只用 OpenAI 时也可以改填 OpenAI Key。没配好之前，对方听到的是您的原声。', voipLive());
        return;
      }
      if (voipLive()) {
        showCallBox();
        if (callActivePc !== VOIP_MARK) {
          if (callActivePc) shutdownCall('');
          beginVoipCall();
          return;
        }
        maintainVoip();
        return;
      }
      if (callActivePc === VOIP_MARK) shutdownCall('通话已结束');
      let pc = null;
      if (callForcedPc) {
        try { if (callForcedPc.connectionState !== 'closed') pc = callForcedPc; } catch (e) { pc = callForcedPc; }
      }
      if (!pc) pc = findCallPc();
      if (!pc) {
        if (callActivePc) shutdownCall('通话已结束');
        callHint('同传已打开，等您用网页版打语音电话（手机上打的这里看不到）。');
        return;
      }
      showCallBox();
      if (pc !== callActivePc) {
        if (callActivePc) shutdownCall('');
        beginCall(pc);
        return;
      }
      maintainCall();
    } catch (e) { /* 通话模块出错不能弄坏文字翻译 */ }
  }
  // 没有通话时不显示浮层（不挡聊天），提示写在工具栏「通话同传」开关的悬停说明里
  function callHint(text, show) {
    if (callStatusText !== text) setCallStatus(text);
    const sw = document.getElementById('wat-call');
    const lab = sw && (sw.closest('label') || sw.parentElement);
    if (lab) {
      if (lab.dataset.watTip == null) lab.dataset.watTip = lab.title || '';
      const t = lab.dataset.watTip + (text ? '\n\n现在：' + text : '');
      if (lab.title !== t) lab.title = t;
    }
    if (show) showCallBox();
    else if (callPhase === 'idle' && !voipLive()) hideCallBox();
  }
  function onCallSettingsSaved() {
    applyCallDuck();
    if (callActivePc === VOIP_MARK && store.get('callOn', false)) {
      shutdownCall('正在按新设置重连…');
      beginVoipCall();
      return;
    }
    if (callActivePc && store.get('callOn', false)) {
      const pc = callActivePc;
      const forced = callForcedPc;
      shutdownCall('正在按新设置重连…');
      callForcedPc = forced;
      beginCall(pc);
    }
  }
  function callState() {
    const slot = callSlots[0];
    let overlay = '';
    const box = document.getElementById('wat-callbox');
    if (box && box.style.display !== 'none') overlay = box.innerText || '';
    return {
      hooked: !!(rtcApi && rtcApi.hooked),
      enabled: !!store.get('callOn', false),
      phase: callPhase,
      status: callStatusText,
      target: callTargetLang(),
      detected: callDetected,
      fallback: !!callFallback,
      engaged: !!callEngaged,
      duck: callDuckGain(),
      outProvider: callOutId(),
      inProvider: callInId(),
      audioMode: callAudioMode(),
      audioRunning: !!(callAudio && callAudio.state === 'running'),
      hasRemoteAnalyser: !!callRemoteAnalyser,
      lastRemoteRms: callLastRemoteRms,
      lastLocalRms: callLastLocalRms,
      gateOpen: callAudioMode() === 'speaker' ? !!callGateOpen : true,
      remoteHot: !!callRemoteHot,
      heardRemote: !!callHeardRemote,
      leoHot: !!callLeoHot,
      feedTrackId: callFeedTrack ? callFeedTrack.id : '',
      gateTrackId: callGateTrack ? callGateTrack.id : '',
      incomingPlayback: false,
      senderTrackId: slot && slot.sender && slot.sender.track ? slot.sender.track.id : '',
      originalTrackId: slot && slot.original ? slot.original.id : '',
      mixed: !!(slot && callMixed && slot.sender && slot.sender.track === callMixed),
      voip: !!voipLive(),
      lastMicState: callLastMic ? callLastMic.readyState : '',
      voipMapped: !!(callVoip && callVoip.mapped),
      voipRemote: !!(callVoip && callVoip.remote),
      ttsGain: callTtsGain ? callTtsGain.gain.value : -1,
      duckGain: callDuck ? callDuck.gain.value : -1,
      boxVisible: !!(box && box.style.display !== 'none'),
      overlay: overlay,
    };
  }
  function callDiagReport() {
    const L = callDiag.lvl;
    const http = {};
    Object.keys(callDiag.http).forEach((k) => { const h = callDiag.http[k]; http[k] = { n: h.n, avg: Math.round(h.sum / Math.max(1, h.n)), max: h.max, last: h.last }; });
    const st = callState();
    delete st.overlay;
    return {
      version: (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '',
      secs: Math.round((Date.now() - callDiag.t0) / 1000),
      state: st,
      counts: callDiag.n,
      http: http,
      relayFetch: relayFetchOk,
      latency: Object.keys(callDiag.lat || {}).reduce((o, k) => { const h = callDiag.lat[k]; o[k] = { n: h.n, avg: Math.round(h.sum / Math.max(1, h.n)), max: h.max, last: h.last }; return o; }, {}),
      remoteFloor: +callRemoteFloor.toFixed(4),
      levels: { remoteAvg: L.k ? +(L.rSum / L.k).toFixed(4) : 0, remoteMax: +L.rMax.toFixed(4), localAvg: L.k ? +(L.lSum / L.k).toFixed(4) : 0, localMax: +L.lMax.toFixed(4), thresholds: [callRemoteRms(), callLocalRms()] },
      captions: { inZh: callHist.inZh.length, inSrc: callHist.inSrc.length, out: callHist.out.length, me: callHist.me.length },
      log: callDiag.log.slice(-150),
    };
  }
  try { Object.defineProperty(pageWin(), '__watCallDiag', { value: callDiagReport, configurable: true, writable: true }); } catch (e) {}
  function attachCallForTest(pc) { callForcedPc = pc; callTick(); }
  function failCallOut() { if (callOut && callOut.fail) callOut.fail(); }
  function setCallOn(v) {
    store.set('callOn', !!v);
    const box = document.getElementById('wat-call');
    if (box) box.checked = !!v;
    callTick();
  }

  function callSettingsSection() {
    const relayIn = h('input', { type: 'text', id: 'wat-call-relay', placeholder: 'https://你的服务器/session', autocomplete: 'off' });
    relayIn.value = store.get('callRelay', '') || '';
    const relayKeyIn = h('input', { type: 'password', id: 'wat-call-relay-key', placeholder: '跟服务器上的 RELAY_KEY 一致', autocomplete: 'off' });
    relayKeyIn.value = store.get('callRelayKey', '') || '';
    const keyIn = h('input', { type: 'password', id: 'wat-call-key', placeholder: 'sk-…（只用 OpenAI、且没有中转时才填）', autocomplete: 'off' });
    keyIn.value = store.get('callApiKey', '') || '';
    const outSel = h('select', { id: 'wat-call-out', class: 'pi-in' });
    const inSel = h('select', { id: 'wat-call-in', class: 'pi-in' });
    Object.keys(CALL_PROVIDERS).forEach((id) => {
      if (id === 'fake') return;
      const p = CALL_PROVIDERS[id];
      if (p.dirs !== 'in') outSel.appendChild(h('option', { value: id }, p.label));
      if (p.dirs !== 'out') inSel.appendChild(h('option', { value: id }, p.label));
    });
    outSel.value = callOutId();
    inSel.value = callInId();
    const voiceSel = h('select', { id: 'wat-call-voice', class: 'pi-in' });
    CALL_VOICES.forEach((x) => voiceSel.appendChild(h('option', { value: x[0] }, x[1])));
    voiceSel.value = callVoice();
    const cloneIn = h('input', { type: 'checkbox', id: 'wat-call-clone' });
    cloneIn.checked = !!store.get('callAliyunClone', false);
    const silenceIn = h('input', { type: 'number', id: 'wat-call-silence', min: '200', max: '800', step: '50' });
    silenceIn.value = String(callSilenceMs());
    const duckIn = h('input', { type: 'number', id: 'wat-call-duck', min: '0', max: '100', step: '5' });
    duckIn.value = String(Math.round(callDuckGain() * 100));
    const modeSel = h('select', { id: 'wat-call-mode', class: 'pi-in' },
      h('option', { value: 'headphone' }, '耳机模式（推荐）'),
      h('option', { value: 'speaker' }, '外放模式（安静房间、不戴耳机）'));
    modeSel.value = callAudioMode();
    const remoteRmsIn = h('input', { type: 'number', id: 'wat-call-remote-rms', min: '0.005', max: '0.2', step: '0.005' });
    remoteRmsIn.value = String(callRemoteRms());
    const hangIn = h('input', { type: 'number', id: 'wat-call-hang', min: '200', max: '800', step: '50' });
    hangIn.value = String(callSpeakerHangMs());
    const localRmsIn = h('input', { type: 'number', id: 'wat-call-local-rms', min: '0.005', max: '0.2', step: '0.005' });
    localRmsIn.value = String(callLocalRms());
    const showIn = h('input', { type: 'checkbox', id: 'wat-call-orig' });
    showIn.checked = store.get('callShowOrig', true) !== false;
    const termsIn = h('textarea', { id: 'wat-call-terms', rows: '4', placeholder: '每行一个专名，例如 Chery、RELY、R8、Tiggo、瑞虎' });
    termsIn.value = store.get('callTerms', DEFAULT_CALL_TERMS);
    const testBtn = h('button', { class: 'sec', type: 'button' }, '测试连接');
    testBtn.onclick = async () => {
      testBtn.disabled = true;
      const old = testBtn.textContent;
      testBtn.textContent = '测试中…';
      try {
        const relay = relayIn.value.trim();
        if (relay) {
          const u = new URL(relay);
          u.pathname = u.pathname.replace(/\/session\/?$/, '/health') || '/health';
          u.search = '';
          const txt = await callHttp({ method: 'GET', url: u.toString() });
          if (txt.indexOf('ok') < 0) throw new Error('中转没有响应');
          toast('中转已连通。阿里云的长期 Key 在服务器上，真正通话时才会连百炼。');
        } else if (keyIn.value.trim()) {
          await mintCallTry('https://api.openai.com/v1/realtime/translations/client_secrets', [
            { session: { model: CALL_TRANSLATE_MODEL, audio: { output: { language: 'es' } } } },
          ], { relay: '', relayKey: '', apiKey: keyIn.value.trim() });
          toast('OpenAI 临时密钥已拿到。');
        } else throw new Error('请填写中转地址');
      } catch (e) {
        toast('连接失败：' + e.message, true, { err: e, mod: 'call', ev: 'relay-test' });
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = old;
      }
    };
    const sec = h('div', null,
      h('div', { class: 'wp-muted', style: 'margin-top:8px' }, '默认关闭。打开后，只在 WhatsApp 网页语音通话里生效：您说中文，客户听到译好的英语 / 西语 / 法语；客户说的话在页面上显示中文字幕。客户不用装任何东西。建议戴耳机；不戴耳机时，在下面选「外放模式」。'),
      h('div', { class: 'wp-muted' }, '默认引擎阿里云百炼：通话中您和客户双方的声音都会经过您自己的中转服务器（仓库里的 call-relay），再送到阿里云（北京）识别和翻译。阿里云的长期 Key 只放在服务器上，不要填在这里。选 OpenAI 引擎时，中转只负责换一个临时密钥，声音直接送到 OpenAI；没有服务器时也可以把 OpenAI Key 填在下面，只存在这台浏览器里。'),
      h('div', { class: 'wp-muted' }, '费用提醒：通话期间双方的声音会持续送去翻译（没人说话时也在送），按用量计费。建议在阿里云控制台打开「免费额度用完即停」，第一次通话后去看一下用了多少。'),
      h('label', null, '中转地址'), relayIn,
      h('label', null, '中转密钥（服务器上的 RELAY_KEY）'), relayKeyIn,
      h('label', null, 'OpenAI API Key（只用 OpenAI 引擎、且没有中转时才填。阿里云的长期 Key 不要填在这里）'), keyIn,
      h('div', { class: 'wp-btns' }, testBtn),
      h('label', null, '我说话（译给客户听）'), outSel,
      h('label', null, '客户听到的译文声音（阿里云）'), voiceSel,
      h('label', { class: 'ws-inline' }, cloneIn, ' 阿里云尽量模仿我的声音（实时声音复刻；勾上后上面的声音不起作用）'),
      h('div', { class: 'wp-muted' }, '阿里云（默认）：边说边译，并会把下面的「通话术语」和基本设置里的翻译术语表交给模型。选 OpenAI 时：「OpenAI 同声传译」延迟最低，但不能带术语表（车型名可能读错）；要强制 Chery、R8 这类译法选「OpenAI 带术语表」，它会等一句说完（下面的停顿）再开口，大约慢半秒。'),
      h('label', null, '对方说话（只给您看字幕）'), inSel,
      h('div', { class: 'wp-muted' }, '阿里云（默认）：对方的话只出中文文字，不生成语音，比较省。选 OpenAI 时：「转写再翻译」更省（约 $0.017/分钟），「同声传译」约 $0.034/分钟。价格以各家官网为准。'),
      h('label', null, '句尾停顿（毫秒，200–800，默认 400）'), silenceIn,
      h('div', { class: 'wp-muted' }, '阿里云用它判断一句话说完（仍然边说边出字）；OpenAI「带术语表」和「转写再翻译」也用它，OpenAI 同声传译不看。300 更快但容易把一句话切断；600 更稳但更慢。'),
      h('label', null, '原声混入（0–100，0 表示客户只听到译文）'), duckIn,
      h('div', { class: 'wp-muted' }, '15 左右是译文下面垫一层很小的您的原声。翻译服务一旦断开，会立刻改回 100% 原声，避免对方听成静音。'),
      h('label', null, '听音方式（通话中也可以在浮层里改）'), modeSel,
      h('div', { class: 'wp-muted' }, '耳机模式和以前一样。外放模式给安静、不戴耳机的房间：浏览器麦克风打开回声消除和降噪；对方说话时（含尾音），您的麦克风暂时不送去翻译，送给对方的原声也静音，避免扬声器里的话被再翻一遍；对方一停口就恢复。插件会自动估算对方那边的背景噪音，背景吵也不会一直当成对方在说话。对方的中文只出字幕，不从扬声器放出来。'),
      h('label', null, '外放：把对方当成「正在说话」的音量（0.005–0.2，默认 0.02）'), remoteRmsIn,
      h('label', null, '外放：对方停口后的尾音（毫秒，200–800，默认 400）'), hangIn,
      h('label', null, '外放：把您当成「开始说话」的音量（0.005–0.2，默认 0.03；只用于诊断，不再挡住您的话）'), localRmsIn,
      h('div', { class: 'wp-muted' }, '对方声音小、门控关得太晚，就把「对方正在说话」的音量调低；对方那边很吵、您的话老被挡住，就调高。默认引擎是阿里云百炼（北京，qwen3.8-livetranslate-flash-realtime），长期 Key 只放在中转服务器上。OpenAI 仍可在上面两个下拉框里改回去。'),
      h('label', { class: 'ws-inline' }, showIn, ' 字幕里同时显示原文'),
      h('label', null, '通话术语（每行一个专名；也会带上「基本设置」里的翻译术语表）'), termsIn,
      h('div', { class: 'wp-muted' }, '术语写成「中文 = 英文 | 西语 | 法语」时，第三段法语只给通话用，不影响原来的文字翻译。'));
    sec.save = () => {
      store.set('callRelay', relayIn.value.trim());
      store.set('callRelayKey', relayKeyIn.value.trim());
      store.set('callApiKey', keyIn.value.trim());
      store.set('callAliyunClone', !!cloneIn.checked);
      if (voiceSel.value) store.set('callVoice', voiceSel.value);
      if (outSel.value) store.set('callOutProvider', outSel.value);
      if (inSel.value) store.set('callInProvider', inSel.value);
      const silence = Number(silenceIn.value);
      store.set('callSilenceMs', isFinite(silence) ? Math.round(Math.min(800, Math.max(200, silence))) : 400);
      const duck = Number(duckIn.value);
      store.set('callDuck', isFinite(duck) ? Math.round(Math.min(100, Math.max(0, duck))) : 15);
      store.set('callAudioMode', modeSel.value === 'speaker' ? 'speaker' : 'headphone');
      const remoteRms = Number(remoteRmsIn.value);
      store.set('callRemoteRms', isFinite(remoteRms) ? Math.min(0.2, Math.max(0.005, remoteRms)) : 0.02);
      const localRms = Number(localRmsIn.value);
      store.set('callLocalRms', isFinite(localRms) ? Math.min(0.2, Math.max(0.005, localRms)) : 0.03);
      const hang = Number(hangIn.value);
      store.set('callSpeakerHangMs', isFinite(hang) ? Math.round(Math.min(800, Math.max(200, hang))) : 400);
      store.set('callShowOrig', !!showIn.checked);
      store.set('callTerms', termsIn.value);
      try { onCallSettingsSaved(); } catch (e) {}
    };
    return sec;
  }

  function bootCallFeature() {
    const prevRefresh = ui.refresh;
    ui.refresh = function () {
      prevRefresh.call(ui);
      const box = document.getElementById('wat-call');
      if (box) box.checked = !!store.get('callOn', false);
    };
    const box = document.getElementById('wat-call');
    if (box) box.addEventListener('change', () => { store.set('callOn', box.checked); callTick(); });
    setInterval(callTick, 700);
    try {
      const loc = pageWin().location;
      if (loc && (loc.protocol === 'file:' || loc.hostname === 'localhost')) {
        pageWin().__WAT_CALL__ = {
          detectLang: detectLang,
          terms: termList,
          state: callState,
          attach: attachCallForTest,
          failOut: failCallOut,
          setOn: setCallOn,
          watchRemote: watchRemoteForTest,
          registerProvider: registerCallProvider,
          aliyunSession: aliyunSession,
          aliyunPhrases: aliyunPhrases,
          aliyunWsUrl: aliyunWsUrl,
          log: { write: watLog, read: readLog, text: logText, clear: clearLog, scrub: scrubLog },
        };
      }
    } catch (e) { /* 正式页面不挂测试接口 */ }
  }
  try { bootCallFeature(); } catch (e) { /* 通话模块启动失败时，文字翻译照常 */ }

  /* ---------- 工具栏拖动 / 收起 ---------- */
  $('wat-handle').addEventListener('mousedown', (e) => {
    if (bar.classList.contains('in-panel')) return;
    e.preventDefault();
    const r = bar.getBoundingClientRect();
    dragging = { dx: e.clientX - r.left, dy: e.clientY - r.top };
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const left = Math.min(Math.max(0, e.clientX - dragging.dx), window.innerWidth - bar.offsetWidth);
    const top = Math.min(Math.max(0, e.clientY - dragging.dy), window.innerHeight - bar.offsetHeight);
    bar.style.left = left + 'px';
    bar.style.top = top + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = null;
    const r = bar.getBoundingClientRect();
    store.set('barPos', { r: Math.round(window.innerWidth - r.right), b: Math.round(window.innerHeight - r.bottom) });
  });
  $('wat-handle').addEventListener('dblclick', () => { store.set('barPos', null); ui.position(); toast('工具栏已恢复默认位置'); });
  $('wat-min').addEventListener('click', () => {
    const v = !store.get('barMin', false);
    store.set('barMin', v);
    $('wat-min').textContent = v ? '+' : '–';
    ui.position();
  });
  $('wat-min').textContent = store.get('barMin', false) ? '+' : '–';

  ui.refresh();
  setInterval(ui.position, 500);
  scanIncoming();
  setInterval(scanIncoming, 3000); // 兜底：定时检查新消息/失败重试
  window.addEventListener('resize', ui.position);
})();
