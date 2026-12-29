// 官网 Web 接口签名会话（隐藏浏览器）
// 背景：hongguoduanju.com 的 /api/search/result 等 Web 接口由 mssdk 强制校验
//   msToken + a_bogus（绑定 query+page，Node 侧无法离线复算，缺失/复用一律 444/403）。
//   浏览器页面上下文内发起的 fetch 会被页面自带 SDK 自动签名，因此这里维护一个
//   常驻 headless Edge/Chrome（CDP 驱动）作为「签名代理」。
// 设计：
//   - 懒启动 + 后台预热；异常自动降级（state=down），按指数退避重启；找不到浏览器则 absent。
//   - 仅监听 127.0.0.1；专用 user-data-dir（临时目录），与用户日常浏览器隔离。
//   - 单次请求硬超时，永不把调用方挂死。
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SITE = 'https://hongguoduanju.com';
const WARM_URL = `${SITE}/search/${encodeURIComponent('热度')}`;
const PROFILE_DIR = path.join(os.tmpdir(), 'hongguo-web-signer');
const PID_FILE = path.join(PROFILE_DIR, 'browser.pid');
const CDP_PORT_BASE = 25333;
const RESTART_BACKOFF_MS = [15_000, 60_000, 240_000]; // 连续失败后的重启退避

function browserCandidates() {
  const list = [];
  if (process.platform === 'win32') {
    const pf = [process.env['ProgramFiles(x86)'], process.env['ProgramFiles'], process.env['LOCALAPPDATA'] && path.join(process.env['LOCALAPPDATA'], '..')].filter(Boolean);
    for (const base of pf) {
      list.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      list.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    if (process.env['SystemRoot']) {
      list.push(path.join(process.env['SystemRoot'], 'System32', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    list.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    list.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    list.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  return list.filter((p) => { try { return fs.existsSync(p); } catch { return false; } });
}

class WebSigner {
  constructor() {
    this.state = 'idle'; // idle | starting | ready | down | absent
    this.child = null;
    this.ws = null;
    this.msgId = 0;
    this.pending = new Map();
    this.failureStreak = 0;
    this.nextStartAt = 0;
    this.starting = null;
    this.lastError = null;
    this.port = 0;
  }

  info() {
    return {
      state: this.state,
      lastError: this.lastError,
      nextStartAt: this.nextStartAt,
      failureStreak: this.failureStreak,
    };
  }

  // 快速判断当前是否可能可用（不发起启动）
  usableNow() {
    if (this.state === 'ready') return true;
    if (this.state === 'absent') return false;
    return (this.state === 'idle' || this.state === 'down') && Date.now() >= this.nextStartAt && browserCandidates().length > 0;
  }

  // 预热：服务端启动时调用，后台拉起浏览器，不阻塞调用方
  warm() {
    return this.start().catch(() => false);
  }

  async start() {
    if (this.state === 'ready' && this.#wsAlive()) return true;
    if (this.starting) return this.starting;
    if (this.state === 'absent' || Date.now() < this.nextStartAt) return false;
    this.starting = this.#startInner().finally(() => { this.starting = null; });
    return this.starting;
  }

  async #startInner() {
    this.state = 'starting';
    const exe = browserCandidates()[0];
    if (!exe) {
      this.state = 'absent';
      this.lastError = '未找到可用的 Edge/Chrome';
      return false;
    }
    this.#killStale();
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    let port = 0;
    for (let i = 0; i < 8; i++) {
      const candidate = CDP_PORT_BASE + i;
      if (await this.#portFree(candidate)) { port = candidate; break; }
    }
    if (!port) { this.#fail('无可用 CDP 端口'); return false; }
    this.port = port;
    this.child = spawn(exe, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--mute-audio',
      '--window-size=1280,900',
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${PROFILE_DIR}`,
      WARM_URL,
    ], { stdio: 'ignore', detached: false });
    try { fs.writeFileSync(PID_FILE, String(this.child.pid)); } catch {}
    this.child.on('exit', () => {
      if (this.state === 'ready' || this.state === 'starting') this.#fail('浏览器进程退出');
      this.child = null;
    });
    this.child.on('error', (e) => this.#fail(`浏览器启动失败: ${e.message}`));

    // 等 CDP 就绪
    const deadline = Date.now() + 15_000;
    let wsUrl = null;
    while (Date.now() < deadline) {
      await this.#sleep(400);
      try {
        const list = await this.#httpJson(`http://127.0.0.1:${port}/json/list`);
        const page = Array.isArray(list) && list.find((t) => t.type === 'page' && /hongguoduanju/.test(t.url || ''))
          || Array.isArray(list) && list.find((t) => t.type === 'page');
        if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch {}
    }
    if (!wsUrl) { this.#fail('CDP 未就绪'); return false; }

    try {
      await this.#connect(wsUrl);
    } catch (e) { this.#fail(`CDP 连接失败: ${e.message}`); return false; }

    // 等页面 SDK 完成初始化：以真实探测为准（最多 20s）
    const probeDeadline = Date.now() + 20_000;
    for (;;) {
      try {
        const r = await this.#signedFetch('/api/search/result', { query: '热度', page: 1 }, 8000);
        if (r.status === 200 && this.#looksLikeSearch(r.body)) {
          this.state = 'ready';
          this.failureStreak = 0;
          this.nextStartAt = 0;
          this.lastError = null;
          return true;
        }
      } catch {}
      if (Date.now() > probeDeadline) break;
      await this.#sleep(1500);
    }
    this.#fail('签名探测未通过（页面可能未完成初始化）');
    return false;
  }

  #looksLikeSearch(body) {
    try { const j = JSON.parse(body); return Array.isArray(j.searchList); } catch { return false; }
  }

  #wsAlive() {
    return this.ws && this.ws.readyState === 1;
  }

  #connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const to = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP 握手超时')); }, 8000);
      ws.onopen = () => {
        clearTimeout(to);
        this.ws = ws;
        ws.onmessage = (e) => {
          let m = null;
          try { m = JSON.parse(e.data); } catch { return; }
          if (m.id && this.pending.has(m.id)) {
            const { resolve: r } = this.pending.get(m.id);
            this.pending.delete(m.id);
            r(m);
          }
        };
        ws.onclose = () => { if (this.ws === ws) this.#fail('CDP 连接断开'); };
        ws.onerror = () => {};
        resolve();
      };
      ws.onerror = (e) => { clearTimeout(to); reject(new Error(e?.message || 'CDP ws 失败')); };
    });
  }

  #cdp(method, params = {}, timeoutMs = 10_000) {
    if (!this.#wsAlive()) return Promise.reject(new Error('CDP 未连接'));
    return new Promise((resolve, reject) => {
      const id = ++this.msgId;
      const to = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (m) => {
          clearTimeout(to);
          if (m.error) reject(new Error(`${method}: ${m.error.message}`));
          else resolve(m.result);
        },
      });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(to); this.pending.delete(id); reject(e); }
    });
  }

  // 在页面上下文里请求官网 Web API（自动获得 msToken+a_bogus）
  async #signedFetch(pathname, params, timeoutMs) {
    const url = new URL(pathname, SITE);
    url.searchParams.set('aid', '8662');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    url.searchParams.set('device_platform', 'webapp');
    url.searchParams.set('language', 'zh');
    const expr = `(async () => {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        const r = await fetch(${JSON.stringify(url.href)}, { headers: { Accept: 'application/json, text/plain, */*' }, signal: ctrl.signal });
        const text = await r.text();
        clearTimeout(timer);
        return { status: r.status, body: text.slice(0, 200000) };
      } catch (e) {
        return { status: 0, error: String((e && e.message) || e) };
      }
    })()`;
    const res = await this.#cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, timeoutMs);
    const value = res?.result?.value;
    if (!value) throw new Error(res?.exceptionDetails ? '页面执行异常' : '页面执行无结果');
    if (value.status === 0) throw new Error(`页面 fetch 失败: ${value.error}`);
    return value;
  }

  // 对外：搜索建议签名请求（官网真实建议词：剧集带封面/热度 + 关键词/分类项）
  async suggest(word, { timeoutMs = 5000 } = {}) {
    if (this.state !== 'ready') {
      if (this.usableNow()) this.start().catch(() => {});
      throw Object.assign(new Error('签名会话不可用'), { code: 'SIGNER_UNAVAILABLE' });
    }
    let value;
    try {
      value = await this.#signedFetch('/api/search/suggestion/', { query: word }, timeoutMs);
    } catch (e) {
      this.#fail(`建议签名请求失败: ${e.message}`);
      throw e;
    }
    if (value.status !== 200) {
      throw Object.assign(new Error(`建议签名请求 HTTP ${value.status}`), { code: 'SIGNER_HTTP' });
    }
    let json = null;
    try { json = JSON.parse(value.body); } catch { throw new Error('建议签名响应解析失败'); }
    if (!json || !Array.isArray(json.suggestionList)) {
      throw Object.assign(new Error('建议响应结构已变化'), { code: 'SIGNER_SHAPE' });
    }
    return json;
  }

  // 对外：搜索签名请求。返回官网原始 JSON（searchList/totalPages/...）。
  // 注意：不在此处阻塞等待浏览器启动——冷启动/重启由 warm()/上一次调用触发的后台
  // start() 完成，未就绪时立即抛 SIGNER_UNAVAILABLE，让 search() 走回退链，
  // 保证任何情况下用户请求不被签名会话拖慢。
  async searchResult(word, page = 1, { timeoutMs = 9000 } = {}) {
    if (this.state !== 'ready') {
      if (this.usableNow()) this.start().catch(() => {});
      throw Object.assign(new Error('签名会话不可用'), { code: 'SIGNER_UNAVAILABLE' });
    }
    let value;
    try {
      value = await this.#signedFetch('/api/search/result', { query: word, page }, timeoutMs);
    } catch (e) {
      this.#fail(`签名请求失败: ${e.message}`);
      throw e;
    }
    if (value.status === 429 || value.status === 403 || value.status === 444) {
      // 上游对浏览器会话也开始风控：短暂退避，交由回退链处理
      this.#fail(`签名请求被拒 ${value.status}`);
      throw Object.assign(new Error(`上游拒绝签名请求(${value.status})`), { code: 'SIGNER_REJECTED', upstreamStatus: value.status });
    }
    if (value.status !== 200) {
      throw Object.assign(new Error(`签名请求 HTTP ${value.status}`), { code: 'SIGNER_HTTP' });
    }
    let json = null;
    try { json = JSON.parse(value.body); } catch { this.#fail('签名响应非 JSON（可能被跳转拦截）'); throw new Error('签名响应解析失败'); }
    if (!json || !Array.isArray(json.searchList)) {
      this.#fail('签名响应结构变化');
      throw Object.assign(new Error('签名响应结构已变化'), { code: 'SIGNER_SHAPE' });
    }
    return json;
  }

  #fail(msg) {
    this.lastError = msg;
    if (this.state === 'ready' || this.state === 'starting') {
      this.state = 'down';
      const idx = Math.min(this.failureStreak, RESTART_BACKOFF_MS.length - 1);
      this.failureStreak += 1;
      this.nextStartAt = Date.now() + RESTART_BACKOFF_MS[idx];
    }
    this.#teardown();
  }

  #teardown() {
    try { if (this.ws) this.ws.close(); } catch {}
    this.ws = null;
    for (const [, p] of this.pending) { try { p.resolve({ error: { message: '会话已重置' } }); } catch {} }
    this.pending.clear();
    try { if (this.child && !this.child.killed) this.child.kill(); } catch {}
    this.child = null;
  }

  async #portFree(port) {
    return new Promise((resolve) => {
      const req = `http://127.0.0.1:${port}/json/version`;
      fetch(req, { signal: AbortSignal.timeout(800) })
        .then(() => resolve(false)) // 端口已被占用
        .catch(() => resolve(true));
    });
  }

  #httpJson(url) {
    return fetch(url, { signal: AbortSignal.timeout(2000) }).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
  }

  #killStale() {
    try {
      if (!fs.existsSync(PID_FILE)) return;
      const pid = Number(fs.readFileSync(PID_FILE, 'utf8'));
      if (pid && pid !== process.pid) {
        if (process.platform === 'win32') {
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {});
        } else {
          try { process.kill(pid); } catch {}
        }
      }
    } catch {}
    this.#teardown();
  }

  #sleep(ms) { return new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }); }

  stop() {
    this.state = 'absent';
    this.#teardown();
    try { fs.rmSync(PID_FILE, { force: true }); } catch {}
  }
}

export const webSigner = new WebSigner();
