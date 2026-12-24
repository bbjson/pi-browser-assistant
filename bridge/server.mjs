#!/usr/bin/env node
/**
 * pi browser bridge
 * -----------------
 * 本机 WebSocket 桥：浏览器扩展连上来，桥为每个工作目录拉起一个
 * `pi --mode rpc` 子进程，把浏览器发来的 JSON 命令写进 stdin，
 * 把 pi stdout 的 JSONL 记录原样广播回浏览器。
 *
 * 不依赖任何第三方包（自带最小 RFC6455 WebSocket 实现）。
 *
 * 用法:
 *   node server.mjs [--port 8787] [--host 127.0.0.1] [--cwd /path] [--pi /path/to/pi] [--idle 30]
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VERSION = '0.3.0';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = argv[++i];
    else if (a === '--host') out.host = argv[++i];
    else if (a === '--cwd') out.cwd = argv[++i];
    else if (a === '--pi') out.pi = argv[++i];
    else if (a === '--idle') out.idle = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`pi browser bridge ${VERSION}

用法: node server.mjs [options]
  --port <n>    监听端口 (默认 8787，也可用 PI_BRIDGE_PORT)
  --host <ip>   监听地址 (默认 127.0.0.1，只监听本机)
  --cwd <dir>   默认工作目录 (默认当前目录，也可用 PI_BRIDGE_CWD)
  --pi <path>   pi 可执行文件路径 (默认自动查找，也可用 PI_BIN)
  --idle <min>  没有客户端连接后保留 pi 进程的分钟数 (默认 30)
`);
  process.exit(0);
}

const PORT = Number(args.port ?? process.env.PI_BRIDGE_PORT ?? 8787);
const HOST = args.host ?? process.env.PI_BRIDGE_HOST ?? '127.0.0.1';
const DEFAULT_CWD = path.resolve(args.cwd ?? process.env.PI_BRIDGE_CWD ?? process.cwd());
const IDLE_MS = Math.max(1, Number(args.idle ?? 30)) * 60 * 1000;
const PI_BIN = resolvePiBin();
const BRIDGE_URL = `http://${HOST}:${PORT}`;
const PI_EXTENSION_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pi-browser-extension.ts');

function resolvePiBin() {
  if (args.pi) return args.pi;
  if (process.env.PI_BIN) return process.env.PI_BIN;
  const home = os.homedir();
  const candidates = [
    path.join(home, '.local/bin/pi'),
    path.join(home, '.pi/agent/bin/pi'),
  ];
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch {}
  }
  // 交给 spawn 按 PATH 查找
  return 'pi';
}

function log(...parts) {
  console.log(new Date().toISOString().slice(11, 19), ...parts);
}

// ---------------------------------------------------------------------------
// 最小 WebSocket 连接封装
// ---------------------------------------------------------------------------

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  return Buffer.concat([header, payload]);
}

class WsConn {
  constructor(socket) {
    this.socket = socket;
    this.alive = true;
    this.features = new Set();
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.onmessage = null;
    this.onclose = null;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onClose());
    socket.on('error', () => this._onClose());
  }

  send(text) {
    if (!this.alive || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
    } catch {
      this._onClose();
    }
  }

  close(code = 1000) {
    if (!this.alive || this.socket.destroyed) return;
    this.alive = false;
    try {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      this.socket.write(encodeFrame(0x8, payload));
      this.socket.end();
    } catch {}
    this.socket.destroy?.();
  }

  _onClose() {
    if (!this.alive) return;
    this.alive = false;
    try { this.socket.destroy(); } catch {}
    this.onclose?.();
  }

  _onData(chunk) {
    if (!this.alive) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const frame = this._readFrame();
      if (!frame) break;
      this.buffer = this.buffer.subarray(frame.total);
      this._handleFrame(frame);
      if (!this.alive) break;
    }
  }

  _readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      const hi = buf.readUInt32BE(2);
      const lo = buf.readUInt32BE(6);
      len = hi * 0x100000000 + lo;
      off = 10;
    }
    let maskKey = null;
    if (masked) {
      if (buf.length < off + 4) return null;
      maskKey = buf.subarray(off, off + 4);
      off += 4;
    }
    if (len > 64 * 1024 * 1024) {
      // 协议异常，直接断开
      this.close(1009);
      return null;
    }
    if (buf.length < off + len) return null;
    const payload = Buffer.from(buf.subarray(off, off + len));
    if (masked) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
    }
    return { fin, opcode, payload, total: off + len };
  }

  _handleFrame(frame) {
    const { fin, opcode, payload } = frame;
    if (opcode === 0x9) {
      // ping -> pong
      try { this.socket.write(encodeFrame(0xa, payload)); } catch {}
      return;
    }
    if (opcode === 0xa) return; // pong
    if (opcode === 0x8) {
      // close
      this.alive = false;
      try {
        const p = Buffer.alloc(2);
        p.writeUInt16BE(1000, 0);
        this.socket.write(encodeFrame(0x8, p));
      } catch {}
      try { this.socket.end(); } catch {}
      this.onclose?.();
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        if (opcode === 0x1) this.onmessage?.(payload.toString('utf8'));
        return;
      }
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      return;
    }
    if (opcode === 0x0) {
      this.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragments);
        this.fragments = [];
        if (this.fragmentOpcode === 0x1) this.onmessage?.(full.toString('utf8'));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// pi RPC 进程槽（每个工作目录一个）
// ---------------------------------------------------------------------------

const slots = new Map(); // cwd -> slot

function stripParentSessionEnv(env) {
  const out = { ...env };
  // 如果 bridge 是从某个 pi 会话里启动的，避免把父会话 id 传给子进程
  delete out.PI_SESSION_FILE;
  delete out.PI_SESSION_ID;
  delete out.PI_SESSION_DIR;
  return out;
}

function createSlot(cwd, bootKey, tabKey, sessionKey, sessionId) {
  // 会话维度：浏览器启动(bootKey) + 标签页(tabKey) + 该标签页的网址代次(sessionKey)。
  // 每个标签页一个会话；同一标签页网址变化 -> 新 sessionKey -> 新会话。
  const piArgs = ['--mode', 'rpc', '--session-id', sessionId];
  if (fs.existsSync(PI_EXTENSION_PATH)) piArgs.push('-e', PI_EXTENSION_PATH);

  const proc = spawn(PI_BIN, piArgs, {
    cwd,
    env: { ...stripParentSessionEnv(process.env), PI_BRIDGE_URL: BRIDGE_URL },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const slot = {
    key: `${cwd}\0${sessionKey}`,
    cwd,
    bootKey,
    tabKey,
    sessionKey,
    sessionId,
    proc,
    piArgs,
    clients: new Set(),
    buf: '',
    stderrTail: [],
    exited: false,
    idleTimer: null,
    startedAt: Date.now(),
  };

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    slot.buf += chunk;
    let idx;
    while ((idx = slot.buf.indexOf('\n')) !== -1) {
      const line = slot.buf.slice(0, idx).replace(/\r$/, '');
      slot.buf = slot.buf.slice(idx + 1);
      if (!line.trim()) continue;
      broadcast(slot, line);
    }
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    for (const line of chunk.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      slot.stderrTail.push(t);
      if (slot.stderrTail.length > 40) slot.stderrTail.shift();
      log(`[pi stderr ${cwd}]`, t.slice(0, 500));
    }
  });

  proc.stdin.on('error', () => {});

  proc.on('error', (err) => {
    log('[spawn error]', err.message);
    broadcast(slot, JSON.stringify({
      type: 'bridge_error',
      message: `无法启动 pi: ${err.message}`,
      piBin: PI_BIN,
    }));
    slot.exited = true;
    if (slots.get(slot.key) === slot) slots.delete(slot.key);
  });

  proc.on('exit', (code, signal) => {
    slot.exited = true;
    if (slots.get(slot.key) === slot) slots.delete(slot.key);
    log(`[pi exit ${cwd}] code=${code} signal=${signal} session=${sessionId}`);
    broadcast(slot, JSON.stringify({
      type: 'bridge_exit',
      code,
      signal,
      stderr: slot.stderrTail.slice(-10).join('\n'),
    }));
  });

  log(`[pi start ${cwd}] pid=${proc.pid} session=${sessionId} args=${piArgs.join(' ')}`);
  return slot;
}

function stopSlot(slot, reason) {
  if (!slot || slot.exited) return;
  slot.exited = true;
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  if (slots.get(slot.key) === slot) slots.delete(slot.key);
  log(`[pi stop ${slot.cwd}] session=${slot.sessionId} reason=${reason}`);
  try { slot.proc.stdin.end(); } catch {}
  const proc = slot.proc;
  setTimeout(() => { try { if (proc.exitCode === null) proc.kill('SIGTERM'); } catch {} }, 1500).unref();
  setTimeout(() => { try { if (proc.exitCode === null) proc.kill('SIGKILL'); } catch {} }, 5000).unref();
}

function getSlot(cwd, bootKey, tabKey, sessionKey) {
  const resolved = path.resolve(cwd || DEFAULT_CWD);
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new Error(`工作目录不存在: ${resolved}`);
  }
  if (!st.isDirectory()) throw new Error(`工作目录不是目录: ${resolved}`);

  const key = `${resolved}\0${sessionKey}`;
  const sessionId = `pi-browser-${sessionKey}`;
  let slot = slots.get(key);
  if (slot && slot.exited) {
    slots.delete(key);
    slot = null;
  }
  if (!slot) {
    // 同一工作目录下：
    // 1) 其它 bootKey 的进程来自上一次浏览器启动 -> 停掉
    // 2) 同一 bootKey + 同一标签页但旧 sessionKey -> 该标签页网址变了，旧会话停掉
    // 不同标签页的会话各自保留（空闲 30 分钟后再回收）
    for (const [k, old] of [...slots.entries()]) {
      if (k === key || old.cwd !== resolved) continue;
      if (old.bootKey !== bootKey) stopSlot(old, `new browser boot ${bootKey}`);
      else if (old.tabKey === tabKey && old.sessionKey !== sessionKey) stopSlot(old, `tab ${tabKey} navigated -> ${sessionKey}`);
    }
    slot = createSlot(resolved, bootKey, tabKey, sessionKey, sessionId);
    slots.set(key, slot);
  }
  return slot;
}

function broadcast(slot, line) {
  for (const c of slot.clients) c.send(line);
}

// 浏览器接管：pi 扩展工具 -> HTTP -> bridge -> WebSocket -> 侧边栏执行 chrome API -> 原路返回
let browserSeq = 0;
const pendingBrowser = new Map(); // id -> { resolve, reject, timer }

function connectedClients() {
  const out = [];
  for (const slot of slots.values()) {
    if (slot.exited) continue;
    for (const c of slot.clients) out.push(c);
  }
  return out;
}

function requestBrowser(action, params, timeoutMs = 45000) {
  const all = connectedClients();
  if (!all.length) {
    return Promise.reject(new Error('没有已连接的浏览器扩展：请先在 Chromium 里打开 pi 侧边栏'));
  }
  const clients = all.filter((c) => c.features && c.features.has('browser'));
  if (!clients.length) {
    return Promise.reject(new Error('浏览器扩展页面是旧版（不会处理 browser_* 工具）：请关闭侧边栏再重新打开，或到 chrome://extensions 点「pi 浏览器助手」的刷新按钮'));
  }
  if (!action || typeof action !== 'string') {
    return Promise.reject(new Error('缺少浏览器操作类型'));
  }
  const id = 'b' + (++browserSeq);
  const payload = JSON.stringify({ type: 'browser_request', id, action, params: params || {} });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingBrowser.delete(id);
      reject(new Error(`浏览器操作超时: ${action}`));
    }, timeoutMs);
    pendingBrowser.set(id, { resolve, reject, timer });
    for (const c of clients) c.send(payload);
  });
}

function resolveBrowserResponse(rec) {
  const p = pendingBrowser.get(rec.id);
  if (!p) return;
  pendingBrowser.delete(rec.id);
  clearTimeout(p.timer);
  if (rec.ok) p.resolve(rec.result);
  else p.reject(new Error(rec.error || '浏览器操作失败'));
}

function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('JSON 解析失败'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(data));
}

function scheduleIdleKill(slot) {
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => {
    if (slot.clients.size > 0 || slot.exited) return;
    log(`[pi idle-stop ${slot.cwd}]`);
    try { slot.proc.stdin.end(); } catch {}
    setTimeout(() => {
      if (!slot.exited) {
        try { slot.proc.kill('SIGTERM'); } catch {}
      }
    }, 3000).unref();
    setTimeout(() => {
      if (!slot.exited) {
        try { slot.proc.kill('SIGKILL'); } catch {}
      }
    }, 8000).unref();
  }, IDLE_MS);
  slot.idleTimer.unref?.();
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket 服务
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health') {
    const data = {
      ok: true,
      service: 'pi-browser-bridge',
      version: VERSION,
      defaultCwd: DEFAULT_CWD,
      piBin: PI_BIN,
      slots: [...slots.values()].map((s) => ({
        cwd: s.cwd,
        pid: s.proc.pid,
        sessionId: s.sessionId,
        boot: s.bootKey,
        tab: s.tabKey,
        clients: s.clients.size,
        exited: s.exited,
      })),
    };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(data, null, 2));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/browser/status') {
    sendJson(res, 200, { ok: true, clients: connectedClients().length, pending: pendingBrowser.size });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/browser/action') {
    readJsonBody(req)
      .then(async (body) => {
        try {
          const result = await requestBrowser(body.action, body.params || {});
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: String(err?.message || err) });
        }
      })
      .catch((err) => sendJson(res, 400, { ok: false, error: String(err?.message || err) }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('pi browser bridge: connect via WebSocket at /ws, health at /health\n');
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const origin = req.headers.origin || '';
  if (origin && !origin.startsWith('chrome-extension://') && !origin.startsWith('http://127.0.0.1') && !origin.startsWith('http://localhost') && origin !== 'null') {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const requestedCwd = url.searchParams.get('cwd') || '';
  const rawBoot = url.searchParams.get('boot') || '';
  const bootKey = rawBoot.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || ('adhoc-' + crypto.randomBytes(6).toString('hex'));
  const rawSession = url.searchParams.get('session') || '';
  const sessionKey = rawSession.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 56) || bootKey;
  const rawTab = url.searchParams.get('tab') || '';
  const tabKey = rawTab ? `${bootKey}-t${rawTab.replace(/[^0-9]/g, '').slice(0, 16)}` : bootKey;
  let slot;
  try {
    slot = getSlot(requestedCwd || DEFAULT_CWD, bootKey, tabKey, sessionKey);
  } catch (err) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    log('[connect rejected]', err.message);
    return;
  }

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const conn = new WsConn(socket);

  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
  slot.clients.add(conn);

  conn.send(JSON.stringify({
    type: 'bridge_hello',
    version: VERSION,
    cwd: slot.cwd,
    sessionId: slot.sessionId,
    tabKey: slot.tabKey,
    pid: slot.proc.pid,
    bridgePid: process.pid,
  }));

  conn.onmessage = (text) => {
    let obj;
    try {
      obj = JSON.parse(text);
    } catch (err) {
      conn.send(JSON.stringify({
        type: 'response',
        command: 'parse',
        success: false,
        error: `Failed to parse command: ${err.message}`,
      }));
      return;
    }
    if (obj.type === 'client_hello') {
      conn.features = new Set(Array.isArray(obj.features) ? obj.features : []);
      log(`[client_hello ${slot.cwd}] version=${obj.version || '?'} features=${[...conn.features].join(',')}`);
      return;
    }
    if (obj.type === 'browser_response') {
      resolveBrowserResponse(obj);
      return;
    }
    try {
      slot.proc.stdin.write(JSON.stringify(obj) + '\n');
    } catch (err) {
      conn.send(JSON.stringify({
        id: obj.id,
        type: 'response',
        command: obj.type || 'unknown',
        success: false,
        error: `写入 pi 失败: ${err.message}`,
      }));
    }
  };

  conn.onclose = () => {
    slot.clients.delete(conn);
    log(`[ws close ${slot.cwd}] clients=${slot.clients.size}`);
    if (slot.clients.size === 0) scheduleIdleKill(slot);
  };

  log(`[ws open ${slot.cwd}] clients=${slot.clients.size}`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用。换一个端口: node server.mjs --port <其他端口>`);
  } else {
    console.error('bridge 错误:', err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log(`pi browser bridge v${VERSION} 监听 ws://${HOST}:${PORT}/ws`);
  log(`默认工作目录: ${DEFAULT_CWD}`);
  log(`pi: ${PI_BIN}`);
});

function shutdownAll() {
  for (const slot of slots.values()) {
    try { slot.proc.stdin.end(); } catch {}
    try { slot.proc.kill('SIGTERM'); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdownAll);
process.on('SIGTERM', shutdownAll);
