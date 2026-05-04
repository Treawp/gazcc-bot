const http = require('http');
const mineflayer = require('mineflayer');
const net = require('net');
const dns = require('dns');
const { promisify } = require('util');

const resolveSrv = promisify(dns.resolveSrv);

// ========== MINECRAFT SERVER PING UTILS ==========
function writeVarint(value) {
  const arr = [];
  do {
    let temp = value & 0x7f;
    value >>>= 7;
    if (value !== 0) temp |= 0x80;
    arr.push(temp);
  } while (value !== 0);
  return Buffer.from(arr);
}

function readVarint(buf, offset = 0) {
  let value = 0;
  let shift = 0;
  let i = offset;
  while (true) {
    if (i >= buf.length) return { value: null, bytesRead: i - offset };
    const byte = buf[i++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (shift >= 35) throw new Error('Varint too big');
  }
  return { value, bytesRead: i - offset };
}

function writeString(str) {
  const buf = Buffer.from(str, 'utf8');
  return Buffer.concat([writeVarint(buf.length), buf]);
}

async function resolveMinecraftHost(host) {
  try {
    const records = await resolveSrv(`_minecraft._tcp.${host}`);
    if (records && records.length > 0) {
      return { host: records[0].name, port: records[0].port, srv: true };
    }
  } catch (e) {}
  return { host, port: 25565, srv: false };
}

function pingServer(host, port, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let buffer = Buffer.alloc(0);
    let resolved = false;
    const startTime = Date.now();

    function finish(err, result) {
      if (resolved) return;
      resolved = true;
      socket.destroy();
      if (err) reject(err);
      else resolve({ ...result, latency: Date.now() - startTime });
    }

    socket.setTimeout(timeout);
    socket.on('timeout', () => finish(new Error('Timeout')));
    socket.on('error', (err) => finish(err));

    socket.connect(port, host, () => {
      const protocolBuf = writeVarint(47);
      const hostBuf = writeString(host);
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);
      const nextStateBuf = writeVarint(1);
      const handshakePayload = Buffer.concat([Buffer.from([0x00]), protocolBuf, hostBuf, portBuf, nextStateBuf]);
      const handshakeLength = writeVarint(handshakePayload.length);
      const requestPacket = Buffer.from([0x01, 0x00]);
      socket.write(Buffer.concat([handshakeLength, handshakePayload, requestPacket]));
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        let offset = 0;
        const lenRes = readVarint(buffer, offset);
        if (lenRes.value === null) return;
        const packetLen = lenRes.value;
        offset += lenRes.bytesRead;
        if (buffer.length < offset + packetLen) return;

        const idRes = readVarint(buffer, offset);
        const packetId = idRes.value;
        offset += idRes.bytesRead;

        if (packetId !== 0x00) return finish(new Error('Invalid packet ID'));

        const jsonLenRes = readVarint(buffer, offset);
        const jsonLen = jsonLenRes.value;
        offset += jsonLenRes.bytesRead;

        const jsonStr = buffer.slice(offset, offset + jsonLen).toString('utf8');
        const json = JSON.parse(jsonStr);
        finish(null, json);
      } catch (e) {
        finish(e);
      }
    });

    socket.on('close', () => {
      if (!resolved) finish(new Error('Connection closed unexpectedly'));
    });
  });
}

// ========== STATE ==========
let globalConfig = null;
const activeBots = new Map();
const stoppedBots = new Set();
const pendingReconnects = new Map();
let clients = [];

function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randFloat(min, max) {
  return Math.random() * (max - min) + min;
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// ========== BROADCAST SSE ==========
function broadcast(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  clients = clients.filter(c => {
    try { c.write(msg); return true; }
    catch (e) { return false; }
  });
}

function logEvent(username, type, message) {
  const entry = {
    time: new Date().toLocaleTimeString('id-ID'),
    username,
    type,
    message
  };
  console.log(`[${entry.time}] [${type.toUpperCase()}] ${username}: ${message}`);
  broadcast({ type: 'log', data: entry });
}

function updateBotInfo(username, info) {
  const data = activeBots.get(username);
  if (data) {
    data.info = { ...data.info, ...info };
    if (info.status) data.status = info.status;
    broadcast({ type: 'update', username, info: data.info });
  }
}

// ========== HTML DASHBOARD ==========
const HTML_PAGE = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>👿 Gazcc V1 - Bot Dashboard</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      background: #0a0a0a;
      color: #e0e0e0;
      font-family: 'Segoe UI', 'Consolas', monospace;
      min-height: 100vh;
    }
    .header {
      background: #111;
      border-bottom: 2px solid #ff4444;
      padding: 16px 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .header h1 { color: #ff4444; font-size: 1.3rem; }
    .header .status { color: #666; font-size: 0.8rem; }
    .container {
      display: grid;
      grid-template-columns: 340px 1fr;
      height: calc(100vh - 60px);
    }
    .sidebar {
      background: #111;
      border-right: 1px solid #222;
      padding: 20px;
      overflow-y: auto;
    }
    .main {
      padding: 20px;
      overflow-y: auto;
      background: #0d0d0d;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .section-title {
      color: #ff4444;
      font-size: 0.85rem;
      margin-bottom: 12px;
      text-transform: uppercase;
      font-weight: 700;
    }
    .form-group { margin-bottom: 12px; }
    label {
      display: block;
      margin-bottom: 4px;
      color: #888;
      font-size: 0.78rem;
      font-weight: 600;
      text-transform: uppercase;
    }
    input, select, textarea {
      width: 100%;
      padding: 8px 12px;
      background: #1a1a1a;
      border: 1px solid #333;
      border-radius: 6px;
      color: #e0e0e0;
      font-size: 0.88rem;
      outline: none;
      font-family: inherit;
    }
    input:focus, select:focus, textarea:focus { border-color: #ff4444; }
    textarea { resize: vertical; min-height: 60px; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .hidden { display: none !important; }
    button {
      width: 100%;
      padding: 10px;
      border: none;
      border-radius: 6px;
      font-size: 0.9rem;
      font-weight: 700;
      cursor: pointer;
      transition: opacity 0.2s;
    }
    button:hover { opacity: 0.9; }
    button:disabled { background: #444; cursor: not-allowed; opacity: 0.5; }
    .btn-check { background: #2c3e50; color: #fff; margin-top: 4px; }
    .btn-start { background: #ff4444; color: #fff; }
    .btn-stop { background: #e74c3c; color: #fff; }
    .btn-toggle {
      background: #1a1a1a;
      border: 1px solid #333;
      color: #888;
    }
    .btn-toggle.active { background: #ff4444; border-color: #ff4444; color: #fff; }
    .btn-chat { background: #3498db; color: #fff; margin-top: 8px; }
    .check-result {
      margin-top: 10px;
      padding: 10px;
      background: #0d0d0d;
      border: 1px solid #222;
      border-radius: 6px;
      font-size: 0.8rem;
      line-height: 1.6;
    }
    .divider {
      height: 1px;
      background: #222;
      margin: 18px 0;
    }
    .bot-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .bot-card {
      background: #111;
      border: 1px solid #222;
      border-radius: 10px;
      padding: 14px;
      transition: border-color 0.3s;
    }
    .bot-card.online { border-color: #2ecc71; }
    .bot-card.connecting { border-color: #f39c12; }
    .bot-card.offline { border-color: #e74c3c; }
    .bot-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 8px;
    }
    .bot-name { font-weight: 700; font-size: 0.95rem; }
    .bot-status {
      padding: 2px 8px;
      border-radius: 10px;
      font-size: 0.65rem;
      font-weight: 700;
      text-transform: uppercase;
    }
    .bot-status.online { background: #2ecc7120; color: #2ecc71; }
    .bot-status.connecting { background: #f39c1220; color: #f39c12; }
    .bot-status.offline { background: #e74c3c20; color: #e74c3c; }
    .bot-info {
      font-size: 0.78rem;
      color: #888;
      line-height: 1.6;
    }
    .bot-info span { color: #ccc; }
    .health-bar {
      height: 5px;
      background: #222;
      border-radius: 3px;
      margin-top: 6px;
      overflow: hidden;
    }
    .health-fill {
      height: 100%;
      background: #2ecc71;
      border-radius: 3px;
      transition: width 0.3s, background 0.3s;
    }
    .health-fill.low { background: #e74c3c; }
    .health-fill.mid { background: #f39c12; }
    .logs-container {
      background: #111;
      border: 1px solid #222;
      border-radius: 10px;
      padding: 14px;
      max-height: 280px;
      overflow-y: auto;
    }
    .logs-container h3 {
      color: #888;
      font-size: 0.8rem;
      margin-bottom: 8px;
      text-transform: uppercase;
    }
    .log-entry {
      font-size: 0.75rem;
      padding: 3px 0;
      border-bottom: 1px solid #1a1a1a;
      display: flex;
      gap: 8px;
    }
    .log-time { color: #555; min-width: 55px; }
    .log-type { min-width: 60px; font-weight: 600; }
    .log-type.info { color: #3498db; }
    .log-type.success { color: #2ecc71; }
    .log-type.error { color: #e74c3c; }
    .log-type.warn { color: #f39c12; }
    .log-user { color: #888; min-width: 70px; }
    .log-msg { color: #bbb; }
    .stats-bar {
      display: flex;
      gap: 14px;
      margin-bottom: 16px;
      flex-wrap: wrap;
    }
    .stat-box {
      background: #111;
      border: 1px solid #222;
      border-radius: 8px;
      padding: 10px 16px;
      min-width: 100px;
    }
    .stat-box .stat-label { color: #666; font-size: 0.7rem; text-transform: uppercase; }
    .stat-box .stat-value { color: #fff; font-size: 1.2rem; font-weight: 700; margin-top: 2px; }

    /* Chat Panel Styles */
    .chat-section {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
      flex: 1;
      min-height: 0;
    }
    .chat-panel {
      background: #111;
      border: 1px solid #222;
      border-radius: 10px;
      padding: 14px;
      display: flex;
      flex-direction: column;
      min-height: 0;
    }
    .chat-panel h3 {
      color: #888;
      font-size: 0.8rem;
      margin-bottom: 10px;
      text-transform: uppercase;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .chat-messages {
      flex: 1;
      overflow-y: auto;
      background: #0a0a0a;
      border-radius: 6px;
      padding: 10px;
      margin-bottom: 10px;
      font-size: 0.82rem;
      line-height: 1.5;
    }
    .chat-msg {
      padding: 4px 0;
      border-bottom: 1px solid #1a1a1a;
      display: flex;
      gap: 8px;
      align-items: flex-start;
    }
    .chat-msg:last-child { border-bottom: none; }
    .chat-msg-time { color: #555; font-size: 0.7rem; min-width: 55px; }
    .chat-msg-sender { color: #ff4444; font-weight: 600; min-width: 80px; }
    .chat-msg-bot { color: #3498db; font-weight: 600; min-width: 80px; }
    .chat-msg-text { color: #ccc; flex: 1; word-break: break-word; }
    .chat-msg-system { color: #888; font-style: italic; }
    .chat-input-row {
      display: flex;
      gap: 8px;
    }
    .chat-input-row input {
      flex: 1;
    }
    .chat-input-row button {
      width: auto;
      padding: 8px 16px;
      white-space: nowrap;
    }
    .chat-target-select {
      margin-bottom: 8px;
    }
    .clear-chat-btn {
      background: #333;
      color: #888;
      font-size: 0.7rem;
      padding: 4px 10px;
      width: auto;
      border-radius: 4px;
    }
    .clear-chat-btn:hover { background: #444; color: #fff; }

    .uptime-badge { font-size:0.7rem; color:#27ae60; margin-top:2px; }
    .radar-panel { background:#111; border:1px solid #222; border-radius:10px; padding:14px; }
    .radar-panel h3 { color:#888; font-size:0.8rem; margin-bottom:10px; text-transform:uppercase; display:flex; justify-content:space-between; align-items:center; }
    .radar-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(200px,1fr)); gap:10px; }
    .radar-bot { background:#0d0d0d; border:1px solid #1e1e1e; border-radius:8px; padding:10px; }
    .radar-bot-name { color:#3498db; font-size:0.8rem; font-weight:700; margin-bottom:6px; }
    .radar-player { display:flex; justify-content:space-between; font-size:0.72rem; padding:2px 0; border-bottom:1px solid #1a1a1a; color:#ccc; }
    .radar-player:last-child { border-bottom:none; }
    .radar-dist { color:#f39c12; font-size:0.68rem; }
    .radar-empty { color:#555; font-size:0.75rem; font-style:italic; }
    .export-btn { background:#27ae60; color:#fff; font-size:0.7rem; padding:4px 10px; width:auto; border-radius:4px; }
    .export-btn:hover { background:#2ecc71; }
    .export-row { display:flex; gap:6px; align-items:center; }
    /* ===== REMOTE CONTROL PANEL ===== */
    .rc-panel {
      background: #111;
      border: 1px solid #222;
      border-radius: 10px;
      padding: 14px;
    }
    .rc-panel h3 {
      color: #888;
      font-size: 0.8rem;
      margin-bottom: 12px;
      text-transform: uppercase;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .rc-target-row {
      display: flex;
      gap: 8px;
      align-items: center;
      margin-bottom: 14px;
    }
    .rc-target-row select { flex: 1; }
    .rc-target-row .rc-status-dot {
      width: 10px; height: 10px;
      border-radius: 50%;
      background: #444;
      flex-shrink: 0;
    }
    .rc-target-row .rc-status-dot.live { background: #2ecc71; box-shadow: 0 0 6px #2ecc71; }
    .rc-body {
      display: flex;
      gap: 20px;
      align-items: center;
      justify-content: center;
      flex-wrap: wrap;
    }
    /* D-pad */
    .dpad {
      display: grid;
      grid-template-columns: repeat(3, 52px);
      grid-template-rows: repeat(3, 52px);
      gap: 4px;
      user-select: none;
    }
    .dpad-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      background: #1e1e1e;
      border: 1px solid #333;
      border-radius: 8px;
      font-size: 1.3rem;
      cursor: pointer;
      transition: background 0.1s, transform 0.08s;
      touch-action: none;
      -webkit-tap-highlight-color: transparent;
    }
    .dpad-btn:active, .dpad-btn.pressed {
      background: #ff4444;
      border-color: #ff4444;
      transform: scale(0.92);
    }
    .dpad-empty { background: transparent; border: none; pointer-events: none; }
    /* Action buttons */
    .rc-actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      width: 160px;
    }
    .rc-btn {
      padding: 12px 8px;
      border: 1px solid #333;
      border-radius: 8px;
      background: #1e1e1e;
      color: #ccc;
      font-size: 0.78rem;
      font-weight: 700;
      cursor: pointer;
      text-align: center;
      text-transform: uppercase;
      transition: background 0.1s;
      touch-action: manipulation;
      user-select: none;
      -webkit-tap-highlight-color: transparent;
    }
    .rc-btn:active, .rc-btn.active {
      background: #ff4444;
      border-color: #ff4444;
      color: #fff;
    }
    .rc-btn.stop-btn {
      grid-column: span 2;
      background: #2c1010;
      border-color: #e74c3c;
      color: #e74c3c;
    }
    .rc-btn.stop-btn:active { background: #e74c3c; color: #fff; }
    .rc-btn.sprint-btn.active { background: #f39c12; border-color: #f39c12; color: #000; }
    .rc-btn.sneak-btn.active  { background: #8e44ad; border-color: #8e44ad; color: #fff; }
    /* Look joystick */
    .look-zone {
      position: relative;
      width: 100px;
      height: 100px;
      background: #1a1a1a;
      border: 1px solid #333;
      border-radius: 50%;
      cursor: crosshair;
      overflow: hidden;
      touch-action: none;
      user-select: none;
      flex-shrink: 0;
    }
    .look-zone::after {
      content: '👁';
      position: absolute;
      top: 50%; left: 50%;
      transform: translate(-50%,-50%);
      font-size: 1.3rem;
      opacity: 0.3;
      pointer-events: none;
    }
    .look-dot {
      position: absolute;
      width: 18px; height: 18px;
      background: #ff4444;
      border-radius: 50%;
      transform: translate(-50%, -50%);
      top: 50%; left: 50%;
      transition: top 0.05s, left 0.05s;
      pointer-events: none;
    }
    .rc-hint {
      color: #555;
      font-size: 0.68rem;
      text-align: center;
      margin-top: 10px;
    }
    @media (max-width: 768px) {
      .container { grid-template-columns: 1fr; }
      .sidebar { border-right: none; border-bottom: 1px solid #222; max-height: 50vh; }
      .chat-section { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="header">
    <h1>👿 GAZCC V1</h1>
    <div class="status" id="connStatus">● Disconnected</div>
  </div>
  <div class="container">
    <div class="sidebar">
      <!-- CHECK SERVER -->
      <div class="section-title">🔍 Check Server</div>
      <div class="row">
        <div class="form-group">
          <label>Host / IP</label>
          <input type="text" id="checkHost" placeholder="play.server.com">
        </div>
        <div class="form-group">
          <label>Port (opsional)</label>
          <input type="number" id="checkPort" placeholder="auto">
        </div>
      </div>
      <button class="btn-check" onclick="checkServer()">🔍 CHECK SERVER</button>
      <div id="checkResult" class="check-result hidden"></div>

      <div class="divider"></div>

      <!-- BOT CONFIG -->
      <div class="section-title">🤖 Bot Config</div>
      <div style="display: flex; gap: 8px; margin-bottom: 12px;">
        <button class="btn-toggle active" id="btnSingle" onclick="setMode('single')" style="flex:1">Single</button>
        <button class="btn-toggle" id="btnMulti" onclick="setMode('multi')" style="flex:1">Multi</button>
      </div>
      <form id="botForm" onsubmit="startBot(event)">
        <div class="row">
          <div class="form-group">
            <label>IP Server</label>
            <input type="text" name="host" placeholder="127.0.0.1" required>
          </div>
          <div class="form-group">
            <label>Port</label>
            <input type="number" name="port" value="25565" required>
          </div>
        </div>
        <div class="form-group">
          <label>Password</label>
          <input type="text" name="passwordBot" placeholder="password123" required>
        </div>
        <div class="row">
          <div class="form-group">
            <!-- FIX 7: default value "auto", tambah tooltip -->
            <label title="Isi 'auto' untuk auto-detect versi server, atau spesifik seperti '1.21.1'">Versi ❓</label>
            <input type="text" name="version" value="auto"
              title="'auto' = mineflayer auto-detect versi server. Isi manual jika perlu versi spesifik, contoh: 1.21.1"
              placeholder="auto / 1.21.1">
          </div>
          <div class="form-group">
            <label>Auth</label>
            <select name="auth">
              <option value="offline" selected>offline</option>
              <option value="microsoft">microsoft</option>
            </select>
          </div>
        </div>
        <div class="form-group">
          <label title="Opsional. Dipakai untuk BungeeCord/proxy. Kosongkan jika tidak perlu.">Fake Host ❓</label>
          <input type="text" name="fakeHost"
            title="Opsional. Hanya diisi jika server pakai BungeeCord/Waterfall dan butuh hostname khusus."
            placeholder="opsional - kosongkan jika ragu">
        </div>
        <div id="singleGroup">
          <div class="form-group">
            <label>Nama Bot</label>
            <input type="text" name="username" placeholder="GazccBot">
          </div>
        </div>
        <div id="multiGroup" class="hidden">
          <div class="row">
            <div class="form-group">
              <label>Username Dasar</label>
              <input type="text" name="baseUsername" placeholder="udin">
            </div>
            <div class="form-group">
              <label>Jumlah</label>
              <input type="number" name="jumlah" value="5" min="1" max="50">
            </div>
          </div>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px;">
          <button type="submit" class="btn-start" id="btnStart">🚀 START</button>
          <button type="button" class="btn-stop" onclick="stopBots()">🛑 STOP</button>
        </div>
      </form>

      <div class="divider"></div>

      <!-- CHAT CONTROL -->
      <div class="section-title">💬 Kirim Chat</div>
      <div class="form-group chat-target-select">
        <label>Target Bot</label>
        <select id="chatTarget">
          <option value="__all__">📢 Semua Bot</option>
        </select>
      </div>
      <div class="form-group">
        <label>Pesan</label>
        <textarea id="chatMessage" placeholder="Ketik pesan..." rows="2"></textarea>
      </div>
      <button class="btn-chat" onclick="sendChat()">📨 KIRIM CHAT</button>
    </div>

    <div class="main">
      <!-- REMOTE CONTROL PANEL -->
      <div class="rc-panel">
        <h3>🕹️ Remote Control <span id="rcStatusText" style="color:#555;font-size:0.7rem">— pilih bot dulu</span></h3>
        <div class="rc-target-row">
          <div class="rc-status-dot" id="rcDot"></div>
          <select id="rcTarget" onchange="onRcTargetChange()">
            <option value="">— Pilih Bot —</option>
          </select>
          <span id="rcModeBadge" style="font-size:0.68rem;color:#f39c12;display:none">🟡 MANUAL</span>
        </div>
        <div class="rc-body">
          <!-- D-Pad -->
          <div class="dpad">
            <div class="dpad-empty"></div>
            <div class="dpad-btn" id="btn-forward" title="Maju (W)"
              onmousedown="rcHold('forward',true)" onmouseup="rcHold('forward',false)" onmouseleave="rcHold('forward',false)"
              ontouchstart="rcHold('forward',true)" ontouchend="rcHold('forward',false)">▲</div>
            <div class="dpad-empty"></div>

            <div class="dpad-btn" id="btn-left" title="Kiri (A)"
              onmousedown="rcHold('left',true)" onmouseup="rcHold('left',false)" onmouseleave="rcHold('left',false)"
              ontouchstart="rcHold('left',true)" ontouchend="rcHold('left',false)">◀</div>
            <div class="dpad-btn stop-btn" id="btn-stop" title="Stop semua"
              onmousedown="rcStop()" ontouchstart="rcStop()" style="font-size:0.8rem;color:#e74c3c">■</div>
            <div class="dpad-btn" id="btn-right" title="Kanan (D)"
              onmousedown="rcHold('right',true)" onmouseup="rcHold('right',false)" onmouseleave="rcHold('right',false)"
              ontouchstart="rcHold('right',true)" ontouchend="rcHold('right',false)">▶</div>

            <div class="dpad-empty"></div>
            <div class="dpad-btn" id="btn-back" title="Mundur (S)"
              onmousedown="rcHold('back',true)" onmouseup="rcHold('back',false)" onmouseleave="rcHold('back',false)"
              ontouchstart="rcHold('back',true)" ontouchend="rcHold('back',false)">▼</div>
            <div class="dpad-empty"></div>
          </div>

          <!-- Look Joystick -->
          <div class="look-zone" id="lookZone" title="Drag untuk arahkan pandangan bot">
            <div class="look-dot" id="lookDot"></div>
          </div>

          <!-- Action Buttons -->
          <div class="rc-actions">
            <div class="rc-btn" id="btn-jump" title="Lompat (Space)"
              onmousedown="rcTap('jump')" ontouchstart="rcTap('jump')">🦘 Jump</div>
            <div class="rc-btn sneak-btn" id="btn-sneak" title="Sneak (Shift)"
              onmousedown="rcToggle('sneak')" ontouchstart="rcToggle('sneak')">🦆 Sneak</div>
            <div class="rc-btn sprint-btn" id="btn-sprint" title="Sprint"
              onmousedown="rcToggle('sprint')" ontouchstart="rcToggle('sprint')">💨 Sprint</div>
            <div class="rc-btn" id="btn-attack" title="Serang entitas terdekat"
              onmousedown="rcAction('attack')" ontouchstart="rcAction('attack')">⚔️ Attack</div>
            <div class="rc-btn stop-btn" onmousedown="rcStop()" ontouchstart="rcStop()">⛔ STOP ALL</div>
          </div>
        </div>
        <div class="rc-hint">Hold tombol arah = bot jalan terus • Drag lingkaran = arahkan pandangan</div>
      </div>
      <div class="stats-bar">
        <div class="stat-box">
          <div class="stat-label">Total Bot</div>
          <div class="stat-value" id="statTotal">0</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Online</div>
          <div class="stat-value" id="statOnline">0</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Connecting</div>
          <div class="stat-value" id="statConnecting">0</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Offline</div>
          <div class="stat-value" id="statOffline">0</div>
        </div>
      </div>
      <div class="bot-grid" id="botGrid"></div>

      <!-- RADAR PANEL -->
      <div class="radar-panel">
        <h3>👥 Player Radar <span style="color:#555;font-size:0.7rem">realtime</span></h3>
        <div class="radar-grid" id="radarGrid"><div class="radar-empty">Belum ada bot online...</div></div>
      </div>

      <!-- CHAT SECTION -->
      <div class="chat-section">
        <div class="chat-panel">
          <h3>
            💬 Chat Server (Live)
            <div class="export-row">
              <button class="export-btn" onclick="exportChat('server','txt')">⬇ TXT</button>
              <button class="export-btn" onclick="exportChat('server','csv')">⬇ CSV</button>
              <button class="clear-chat-btn" onclick="clearServerChat()">🗑️</button>
            </div>
          </h3>
          <div class="chat-messages" id="serverChat"></div>
        </div>
        <div class="chat-panel">
          <h3>
            🤖 Chat Bot (Live)
            <div class="export-row">
              <button class="export-btn" onclick="exportChat('bot','txt')">⬇ TXT</button>
              <button class="export-btn" onclick="exportChat('bot','csv')">⬇ CSV</button>
              <button class="clear-chat-btn" onclick="clearBotChat()">🗑️</button>
            </div>
          </h3>
          <div class="chat-messages" id="botChat"></div>
        </div>
      </div>

      <div class="logs-container">
        <h3>📋 Live Logs</h3>
        <div id="logs"></div>
      </div>
    </div>
  </div>

  <script>
    let currentMode = 'single';
    let botData = {};
    let serverChatHistory = [];
    let botChatHistory = [];
    let radarData = {};

    function formatUptime(ms) {
      if (!ms) return '-';
      const s = Math.floor(ms / 1000);
      const m = Math.floor(s / 60);
      const h = Math.floor(m / 60);
      if (h > 0) return \`\${h}j \${m%60}m \${s%60}d\`;
      if (m > 0) return \`\${m}m \${s%60}d\`;
      return \`\${s}d\`;
    }

    function setMode(mode) {
      currentMode = mode;
      document.getElementById('btnSingle').classList.toggle('active', mode === 'single');
      document.getElementById('btnMulti').classList.toggle('active', mode === 'multi');
      document.getElementById('singleGroup').classList.toggle('hidden', mode === 'multi');
      document.getElementById('multiGroup').classList.toggle('hidden', mode === 'single');
    }

    function addLog(entry) {
      const logs = document.getElementById('logs');
      const div = document.createElement('div');
      div.className = 'log-entry';
      div.innerHTML = \`
        <span class="log-time">\${entry.time}</span>
        <span class="log-type \${entry.type}">\${entry.type}</span>
        <span class="log-user">\${entry.username || '-'}</span>
        <span class="log-msg">\${entry.message}</span>
      \`;
      logs.insertBefore(div, logs.firstChild);
      if (logs.children.length > 100) logs.lastChild.remove();
    }

    function updateStats() {
      const bots = Object.values(botData);
      document.getElementById('statTotal').textContent = bots.length;
      document.getElementById('statOnline').textContent = bots.filter(b => b.status === 'online').length;
      document.getElementById('statConnecting').textContent = bots.filter(b => b.status === 'connecting').length;
      document.getElementById('statOffline').textContent = bots.filter(b => b.status === 'offline').length;
    }

    function updateChatTargetSelect() {
      const select = document.getElementById('chatTarget');
      const currentVal = select.value;
      select.innerHTML = '<option value="__all__">📢 Semua Bot</option>';
      Object.keys(botData).forEach(username => {
        const opt = document.createElement('option');
        opt.value = username;
        opt.textContent = '🤖 ' + username;
        select.appendChild(opt);
      });
      if ([...select.options].some(o => o.value === currentVal)) {
        select.value = currentVal;
      }
    }

    function addServerChat(entry) {
      serverChatHistory.push(entry);
      if (serverChatHistory.length > 200) serverChatHistory.shift();
      renderServerChat();
    }

    function addBotChat(entry) {
      botChatHistory.push(entry);
      if (botChatHistory.length > 200) botChatHistory.shift();
      renderBotChat();
    }

    function renderServerChat() {
      const container = document.getElementById('serverChat');
      container.innerHTML = serverChatHistory.map(entry => \`
        <div class="chat-msg">
          <span class="chat-msg-time">\${entry.time}</span>
          <span class="chat-msg-sender">\${escapeHtml(entry.sender)}</span>
          <span class="chat-msg-text">\${escapeHtml(entry.message)}</span>
        </div>
      \`).join('');
      container.scrollTop = container.scrollHeight;
    }

    function renderBotChat() {
      const container = document.getElementById('botChat');
      container.innerHTML = botChatHistory.map(entry => \`
        <div class="chat-msg">
          <span class="chat-msg-time">\${entry.time}</span>
          <span class="chat-msg-bot">\${escapeHtml(entry.bot)}</span>
          <span class="chat-msg-text">\${escapeHtml(entry.message)}</span>
        </div>
      \`).join('');
      container.scrollTop = container.scrollHeight;
    }

    function clearServerChat() {
      serverChatHistory = [];
      renderServerChat();
    }

    function clearBotChat() {
      botChatHistory = [];
      renderBotChat();
    }

    function escapeHtml(text) {
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }

    async function sendChat() {
      const target = document.getElementById('chatTarget').value;
      const message = document.getElementById('chatMessage').value.trim();
      if (!message) return;

      try {
        const res = await fetch('/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target, message })
        });
        const data = await res.json();
        if (data.success) {
          document.getElementById('chatMessage').value = '';
          addLog({ time: new Date().toLocaleTimeString('id-ID'), type: 'info', username: target === '__all__' ? 'ALL' : target, message: 'Chat terkirim: ' + message });
        } else {
          addLog({ time: new Date().toLocaleTimeString('id-ID'), type: 'error', username: '-', message: data.message });
        }
      } catch (err) {
        addLog({ time: new Date().toLocaleTimeString('id-ID'), type: 'error', username: '-', message: err.message });
      }
    }

    function updateBotCard(username, info) {
      botData[username] = { ...botData[username], ...info };
      if (info.nearbyPlayers !== undefined) {
        radarData[username] = info.nearbyPlayers;
        renderRadar();
      }
      const grid = document.getElementById('botGrid');
      let card = document.getElementById('card-' + username);

      if (!card) {
        card = document.createElement('div');
        card.id = 'card-' + username;
        card.className = 'bot-card connecting';
        card.innerHTML = \`
          <div class="bot-header">
            <span class="bot-name">\${username}</span>
            <span class="bot-status connecting" data-el="status">connecting</span>
          </div>
          <div class="uptime-badge" data-el="uptime">⏱ Uptime: -</div>
          <div class="bot-info" style="margin-top:6px">
            📍 Pos: <span data-el="pos">? ? ?</span><br>
            ❤️ Health: <span data-el="health">?/?</span> | 🍖 Food: <span data-el="food">?</span><br>
            🎮 Gamemode: <span data-el="gm">?</span> | 🌍 Dimensi: <span data-el="dim">?</span><br>
            📦 Items: <span data-el="items">0</span> | 🔁 Reconnect: <span data-el="rc">#0</span>
          </div>
          <div class="health-bar"><div class="health-fill" data-el="hpfill" style="width:100%"></div></div>
        \`;
        grid.appendChild(card);
        updateStats();
        updateChatTargetSelect();
      }

      const d = botData[username];
      const hp = d.health || 20;
      const maxHp = d.maxHealth || 20;
      const hpPct = Math.max(0, Math.min(100, (hp / maxHp) * 100));
      const hpCls = hpPct < 30 ? 'low' : hpPct < 60 ? 'mid' : '';
      const st = d.status || 'offline';
      const upStr = d.uptime ? formatUptime(d.uptime) : '-';

      card.className = 'bot-card ' + st;
      const q = s => card.querySelector(\`[data-el="\${s}"]\`);
      const setText = (s, v) => { const el = q(s); if (el && el.textContent !== String(v)) el.textContent = v; };

      const stEl = q('status');
      if (stEl) { stEl.textContent = st; stEl.className = 'bot-status ' + st; }
      setText('uptime', '⏱ Uptime: ' + upStr);
      setText('pos', \`X:\${d.x||'?'} Y:\${d.y||'?'} Z:\${d.z||'?'}\`);
      setText('health', \`\${hp}/\${maxHp}\`);
      setText('food', d.food || '?');
      setText('gm', d.gamemode || '?');
      setText('dim', d.dimension || '?');
      setText('items', d.items || 0);
      setText('rc', '#' + (d.reconnectCount || 0));
      const fill = q('hpfill');
      if (fill) { fill.style.width = hpPct + '%'; fill.className = 'health-fill ' + hpCls; }
    }

    function removeBotCard(username) {
      delete botData[username];
      delete radarData[username];
      const card = document.getElementById('card-' + username);
      if (card) card.remove();
      updateStats();
      updateChatTargetSelect();
      renderRadar();
    }

    function renderRadar() {
      const grid = document.getElementById('radarGrid');
      if (!grid) return;
      const bots = Object.keys(radarData);
      if (bots.length === 0) {
        grid.innerHTML = '<div class="radar-empty">Belum ada bot online...</div>';
        return;
      }
      grid.innerHTML = bots.map(botName => {
        const players = radarData[botName] || [];
        const rows = players.length === 0
          ? '<div class="radar-empty">Tidak ada player terdekat</div>'
          : players.map(p => \`<div class="radar-player"><span>👤 \${escapeHtml(p.name)}</span><span class="radar-dist">\${p.dist}m</span></div>\`).join('');
        return \`<div class="radar-bot"><div class="radar-bot-name">🤖 \${botName}</div>\${rows}</div>\`;
      }).join('');
    }

    function exportChat(type, format) {
      const history = type === 'server' ? serverChatHistory : botChatHistory;
      if (!history.length) { alert('Tidak ada chat untuk diexport'); return; }
      let content, filename, mime;
      if (format === 'csv') {
        const hdr = type === 'server' ? 'time,sender,message' : 'time,bot,message';
        const rows = history.map(e => {
          const s = type === 'server' ? e.sender : e.bot;
          return \`"\${e.time}","\${(s||'').replace(/"/g,'""')}","\${(e.message||'').replace(/"/g,'""')}"\`;
        });
        content = hdr + '\\n' + rows.join('\\n');
        filename = \`gazcc_\${type}_\${Date.now()}.csv\`;
        mime = 'text/csv';
      } else {
        content = history.map(e => {
          const s = type === 'server' ? e.sender : e.bot;
          return \`[\${e.time}] \${s}: \${e.message}\`;
        }).join('\\n');
        filename = \`gazcc_\${type}_\${Date.now()}.txt\`;
        mime = 'text/plain';
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([content], { type: mime }));
      a.download = filename;
      a.click();
    }

    async function checkServer() {
      const host = document.getElementById('checkHost').value.trim();
      const portVal = document.getElementById('checkPort').value.trim();
      const resultDiv = document.getElementById('checkResult');
      if (!host) {
        resultDiv.innerHTML = '<span style="color:#e74c3c">Host wajib diisi</span>';
        resultDiv.classList.remove('hidden');
        return;
      }
      resultDiv.classList.remove('hidden');
      resultDiv.innerHTML = '<span style="color:#f39c12">⏳ Mengecek server...</span>';
      try {
        const res = await fetch('/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ host, port: portVal ? parseInt(portVal) : null })
        });
        const data = await res.json();
        if (data.online) {
          resultDiv.innerHTML = \`
            <div style="color:#2ecc71;font-weight:700;margin-bottom:6px">● ONLINE</div>
            <div>Host: <span style="color:#ccc">\${data.host}</span></div>
            <div>Port: <span style="color:#ccc">\${data.port}</span> \${data.srv ? '<span style="color:#3498db">(SRV)</span>' : '<span style="color:#666">(default)</span>'}</div>
            <div>Latency: <span style="color:#ccc">\${data.latency}ms</span></div>
            <div>Versi: <span style="color:#ccc">\${data.version}</span> <span style="color:#666">(protocol \${data.protocol})</span></div>
            <div>Player: <span style="color:#ccc">\${data.players.online} / \${data.players.max}</span></div>
            <div style="margin-top:4px;color:#888">\${data.motd}</div>
          \`;
        } else {
          resultDiv.innerHTML = \`<div style="color:#e74c3c;font-weight:700">● OFFLINE</div><div style="color:#888;margin-top:4px">\${data.message || 'Server tidak merespons'}</div>\`;
        }
      } catch (err) {
        resultDiv.innerHTML = \`<span style="color:#e74c3c">Error: \${err.message}</span>\`;
      }
    }

    async function stopBots() {
      try {
        const res = await fetch('/stop', { method: 'POST' });
        const data = await res.json();
        addLog({ time: new Date().toLocaleTimeString('id-ID'), type: 'warn', username: '-', message: data.message });
      } catch (err) {
        addLog({ time: new Date().toLocaleTimeString('id-ID'), type: 'error', username: '-', message: err.message });
      }
    }

    const evtSource = new EventSource('/events');
    document.getElementById('connStatus').textContent = '● Connected';
    document.getElementById('connStatus').style.color = '#2ecc71';

    evtSource.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'log') addLog(msg.data);
      else if (msg.type === 'update') updateBotCard(msg.username, msg.info);
      else if (msg.type === 'remove') removeBotCard(msg.username);
      else if (msg.type === 'init') msg.bots.forEach(b => updateBotCard(b.username, b.info));
      else if (msg.type === 'serverChat') addServerChat(msg.data);
      else if (msg.type === 'botChat') addBotChat(msg.data);
    };

    evtSource.onerror = () => {
      document.getElementById('connStatus').textContent = '● Disconnected';
      document.getElementById('connStatus').style.color = '#e74c3c';
    };

    async function startBot(e) {
      e.preventDefault();
      const btn = document.getElementById('btnStart');
      btn.disabled = true;
      btn.textContent = '⏳ ...';
      const form = new FormData(e.target);
      const data = Object.fromEntries(form);
      data.mode = currentMode;
      data.port = parseInt(data.port);
      data.jumlah = parseInt(data.jumlah) || 1;
      try {
        const res = await fetch('/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data)
        });
        const result = await res.json();
        addLog({ time: new Date().toLocaleTimeString('id-ID'), type: result.success ? 'success' : 'error', username: '-', message: result.message });
      } catch (err) {
        addLog({ time: new Date().toLocaleTimeString('id-ID'), type: 'error', username: '-', message: err.message });
      }
      btn.disabled = false;
      btn.textContent = '🚀 START';
    }

    // ===== REMOTE CONTROL =====
    let rcActiveToggles = { sprint: false, sneak: false };
    let rcManualMode = false;

    function onRcTargetChange() {
      const target = document.getElementById('rcTarget').value;
      const dot = document.getElementById('rcDot');
      const badge = document.getElementById('rcModeBadge');
      const statusText = document.getElementById('rcStatusText');
      if (!target) {
        dot.classList.remove('live');
        badge.style.display = 'none';
        statusText.textContent = '— pilih bot dulu';
        return;
      }
      const info = botData[target];
      const isOnline = info && info.status === 'online';
      dot.classList.toggle('live', isOnline);
      statusText.textContent = isOnline ? '● Bot siap dikontrol' : '○ Bot offline';
    }

    function updateRcSelect() {
      const sel = document.getElementById('rcTarget');
      const cur = sel.value;
      sel.innerHTML = '<option value="">— Pilih Bot —</option>';
      Object.keys(botData).forEach(username => {
        const opt = document.createElement('option');
        opt.value = username;
        opt.textContent = '🤖 ' + username + (botData[username]?.status === 'online' ? ' ●' : ' ○');
        sel.appendChild(opt);
      });
      if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
      onRcTargetChange();
    }

    async function sendControl(payload) {
      const target = document.getElementById('rcTarget').value;
      if (!target) return;
      try {
        await fetch('/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target, ...payload })
        });
      } catch (e) {}
    }

    function rcHold(action, down) {
      const btn = document.getElementById('btn-' + action);
      if (btn) btn.classList.toggle('pressed', down);
      sendControl({ action, value: down });
      if (down) {
        document.getElementById('rcModeBadge').style.display = 'inline';
        rcManualMode = true;
      }
    }

    function rcTap(action) {
      const btn = document.getElementById('btn-' + action);
      if (btn) { btn.classList.add('pressed'); setTimeout(() => btn.classList.remove('pressed'), 200); }
      sendControl({ action, value: true });
      setTimeout(() => sendControl({ action, value: false }), 250);
    }

    function rcToggle(action) {
      rcActiveToggles[action] = !rcActiveToggles[action];
      const btnId = 'btn-' + action;
      const btn = document.getElementById(btnId);
      if (btn) btn.classList.toggle('active', rcActiveToggles[action]);
      sendControl({ action, value: rcActiveToggles[action] });
    }

    function rcAction(action) {
      const btn = document.getElementById('btn-' + action);
      if (btn) { btn.classList.add('pressed'); setTimeout(() => btn.classList.remove('pressed'), 200); }
      sendControl({ action });
    }

    function rcStop() {
      ['forward','back','left','right','jump','sprint','sneak'].forEach(a => {
        rcActiveToggles[a] = false;
        const btn = document.getElementById('btn-' + a);
        if (btn) btn.classList.remove('pressed', 'active');
      });
      sendControl({ action: 'stop' });
      document.getElementById('rcModeBadge').style.display = 'none';
      rcManualMode = false;
    }

    // Keyboard shortcuts
    const keyMap = { w: 'forward', a: 'left', s: 'back', d: 'right', ' ': 'jump', ArrowUp: 'forward', ArrowDown: 'back', ArrowLeft: 'left', ArrowRight: 'right' };
    const keysDown = new Set();
    document.addEventListener('keydown', (e) => {
      if (['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName)) return;
      const action = keyMap[e.key];
      if (action && !keysDown.has(action)) {
        keysDown.add(action);
        rcHold(action, true);
      }
      if (e.key === 'Escape') rcStop();
    });
    document.addEventListener('keyup', (e) => {
      const action = keyMap[e.key];
      if (action) { keysDown.delete(action); rcHold(action, false); }
    });

    // Look joystick
    (function() {
      const zone = document.getElementById('lookZone');
      const dot = document.getElementById('lookDot');
      let dragging = false, rect, sendTimer;

      function startDrag(e) {
        dragging = true;
        rect = zone.getBoundingClientRect();
        moveDrag(e);
      }
      function moveDrag(e) {
        if (!dragging) return;
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        let dx = clientX - cx;
        let dy = clientY - cy;
        const dist = Math.sqrt(dx*dx + dy*dy);
        const maxR = rect.width / 2 - 10;
        if (dist > maxR) { dx = dx/dist*maxR; dy = dy/dist*maxR; }
        dot.style.left = (50 + dx / rect.width * 100) + '%';
        dot.style.top  = (50 + dy / rect.height * 100) + '%';
        // yaw = angle, pitch = tilt
        const yaw   = Math.atan2(dx, -dy) - Math.PI/2;
        const pitch = (dy / maxR) * (Math.PI/4);
        clearTimeout(sendTimer);
        sendTimer = setTimeout(() => sendControl({ action: 'look', yaw, pitch }), 50);
      }
      function endDrag() {
        if (!dragging) return;
        dragging = false;
        dot.style.left = '50%'; dot.style.top = '50%';
      }
      zone.addEventListener('mousedown', startDrag);
      zone.addEventListener('touchstart', e => { e.preventDefault(); startDrag(e); }, { passive: false });
      document.addEventListener('mousemove', moveDrag);
      document.addEventListener('touchmove', e => { e.preventDefault(); moveDrag(e); }, { passive: false });
      document.addEventListener('mouseup', endDrag);
      document.addEventListener('touchend', endDrag);
    })();

    // ===== PATCH updateBotCard to also sync RC select =====
    const _origUpdateBotCard = updateBotCard;
    updateBotCard = function(username, info) {
      _origUpdateBotCard(username, info);
      updateRcSelect();
    };
    const _origRemoveBotCard = removeBotCard;
    removeBotCard = function(username) {
      _origRemoveBotCard(username);
      updateRcSelect();
    };

    // Enter key to send chat
    document.getElementById('chatMessage').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChat();
      }
    });
  </script>
</body>
</html>`;

// ========== BOT SCHEDULE ==========
// FIX 5: Interval lebih lambat & random, sprintChance/jumpChance lebih rendah
function generateBotSchedule() {
  return {
    moveInterval:     rand(4000, 12000),   // was 3000-8000
    lookInterval:     rand(2000, 8000),    // was 1500-6000
    swingInterval:    rand(8000, 20000),   // was 5000-12000
    moveDurationMin:  500,
    moveDurationMax:  3500,
    sprintChance:     randFloat(0.10, 0.30), // was 0.20-0.50
    jumpChance:       randFloat(0.05, 0.20), // was 0.10-0.35
    reconnectBase:    rand(15000, 20000),    // was 5000-10000
  };
}

function stopAllBots() {
  globalConfig = null;
  for (const tid of pendingReconnects.values()) clearTimeout(tid);
  pendingReconnects.clear();
  for (const [username, data] of activeBots) {
    stoppedBots.add(username);
    if (data.bot) {
      try { data.bot.end(); } catch (e) {}
    }
    broadcast({ type: 'remove', username });
  }
  activeBots.clear();
  logEvent('SYSTEM', 'info', 'Semua bot dihentikan');
}

// FIX 1: Reconnect exponential backoff — base 15s × 1.5^n, max 120s
function getReconnectDelay(reconnectCount, schedule) {
  if (reconnectCount === 0) return rand(10000, 20000); // was 3000-6000
  const baseDelay = Math.min(schedule.reconnectBase * Math.pow(1.5, reconnectCount), 120000); // was 1.3^n, max 25s
  return baseDelay + rand(1000, 5000);
}

function getBotInfo(bot) {
  if (!bot || !bot.entity) return {};
  const nearbyPlayers = Object.values(bot.players || {})
    .filter(p => p.entity && p.username !== bot.username)
    .map(p => ({ name: p.username, dist: Math.round(bot.entity.position.distanceTo(p.entity.position)) }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 10);
  return {
    x: Math.floor(bot.entity.position.x),
    y: Math.floor(bot.entity.position.y),
    z: Math.floor(bot.entity.position.z),
    health: Math.floor(bot.health || 20),
    maxHealth: Math.floor(bot.maxHealth || 20),
    food: Math.floor(bot.food || 20),
    gamemode: bot.game?.gameMode || '?',
    dimension: bot.game?.dimension || '?',
    items: bot.inventory?.items()?.length || 0,
    nearbyPlayers,
  };
}

function createBotInstance(username) {
  if (!globalConfig) return;

  logEvent(username, 'info', 'Membuat koneksi...');

  // FIX 2: Auto-detect versi — hanya pass version kalau bukan 'auto'
  const isAutoVersion = !globalConfig.version || globalConfig.version === 'auto';

  const botOptions = {
    host: globalConfig.host,
    port: globalConfig.port,
    username: username,
    auth: globalConfig.auth,
    connectTimeout: 20000,        // FIX 6: was 15000
    keepAlive: true,
    checkTimeoutInterval: 60000,  // FIX 6: was 30000
    // FIX 2: brand 'vanilla' dihapus — bisa trigger anti-bot di beberapa server
  };

  if (!isAutoVersion) {
    botOptions.version = globalConfig.version; // FIX 2: only set if manual
  }

  // FIX 3: FakeHost hanya diset kalau ada isinya setelah trim
  const fakeHostVal = (globalConfig.fakeHost || '').trim();
  if (fakeHostVal) {
    botOptions.fakeHost = fakeHostVal;
  }

  let bot;
  try {
    bot = mineflayer.createBot(botOptions);
  } catch (err) {
    logEvent(username, 'error', 'Gagal create: ' + err.message.substring(0, 120));
    setTimeout(() => createBotInstance(username), rand(10000, 20000));
    return;
  }

  const schedule = generateBotSchedule();
  let isAuthenticated = false;
  // FIX 5: Ganti setInterval sonar bypass ke recursive setTimeout
  let bypassActive = false;
  let bypassTimeout = null;
  let behaviorIntervals = [];
  let reconnectCount = (activeBots.get(username) || {}).reconnectCount || 0;

  activeBots.set(username, { bot, reconnectCount, status: 'connecting', info: {} });
  broadcast({ type: 'update', username, info: { status: 'connecting', reconnectCount } });

  function clearAllIntervals() {
    // FIX 5: stop recursive bypass
    bypassActive = false;
    if (bypassTimeout) { clearTimeout(bypassTimeout); bypassTimeout = null; }
    behaviorIntervals.forEach(iv => clearInterval(iv));
    behaviorIntervals = [];
  }

  // FIX 5: Sonar bypass pakai recursive setTimeout dengan delay random 400-900ms
  function startSonarBypass() {
    if (bypassActive) return;
    bypassActive = true;

    function scheduleNext() {
      if (!bypassActive) return;
      bypassTimeout = setTimeout(() => {
        if (bot && bot.entity && bypassActive) {
          bot.setControlState('sneak', true);
          setTimeout(() => {
            if (bot && bot.entity) bot.setControlState('sneak', false);
          }, rand(300, 600));
        }
        scheduleNext(); // rekursif
      }, rand(400, 900)); // was setInterval 350-550ms
    }
    scheduleNext();
  }

  function stopSonarBypass() {
    bypassActive = false;
    if (bypassTimeout) { clearTimeout(bypassTimeout); bypassTimeout = null; }
  }

  function startNormalBehavior() {
    const moveInterval = setInterval(() => {
      // FIX: skip AI movement kalau sedang manual control
      const d = activeBots.get(username);
      if (!bot || !bot.entity || (d && d.manualMode)) return;
      const actions = ['forward', 'back', 'left', 'right'];
      const action = pick(actions);
      bot.clearControlStates();
      bot.setControlState(action, true);
      if (Math.random() < schedule.sprintChance) bot.setControlState('sprint', true);
      if (Math.random() < schedule.jumpChance) bot.setControlState('jump', true);
      const duration = rand(schedule.moveDurationMin, schedule.moveDurationMax);
      setTimeout(() => { if (bot && bot.entity && !(activeBots.get(username)?.manualMode)) bot.clearControlStates(); }, duration);
    }, schedule.moveInterval);
    behaviorIntervals.push(moveInterval);

    const lookInterval = setInterval(() => {
      const d = activeBots.get(username);
      if (!bot || !bot.entity || (d && d.manualMode)) return;
      bot.look(Math.random() * Math.PI * 2, (Math.random() - 0.5) * Math.PI, false);
    }, schedule.lookInterval);
    behaviorIntervals.push(lookInterval);

    const swingInterval = setInterval(() => {
      if (!bot || !bot.entity) return;
      bot.swingArm('right');
    }, schedule.swingInterval);
    behaviorIntervals.push(swingInterval);

    const infoInterval = setInterval(() => {
      if (!bot) return;
      const d = activeBots.get(username);
      const uptime = d && d.onlineAt ? (Date.now() - d.onlineAt) : null;
      updateBotInfo(username, { ...getBotInfo(bot), status: 'online', reconnectCount, uptime });
    }, 1000);
    behaviorIntervals.push(infoInterval);
  }

  // Listen to ALL chat messages from server
  bot.on('messagestr', (message, messagePosition, jsonMsg) => {
    const msg = message.toLowerCase();

    // Broadcast server chat to dashboard
    broadcast({
      type: 'serverChat',
      data: {
        time: new Date().toLocaleTimeString('id-ID'),
        sender: jsonMsg?.extra?.[0]?.text || jsonMsg?.text || 'Server',
        message: message
      }
    });

    if (!isAuthenticated && msg.includes('/register') && msg.includes('please')) {
      bot.chat(`/register ${globalConfig.passwordBot} ${globalConfig.passwordBot}`);
      setTimeout(() => { if (bot) bot.chat(`/register ${globalConfig.passwordBot}`); }, rand(1000, 2500));
      isAuthenticated = true;
      logEvent(username, 'info', 'Mengirim register...');
      return;
    }
    if (!isAuthenticated && msg.includes('/login') && msg.includes('please')) {
      bot.chat(`/login ${globalConfig.passwordBot}`);
      isAuthenticated = true;
      logEvent(username, 'info', 'Mengirim login...');
      return;
    }
    if (msg.includes('successfully') || msg.includes('logged in') || msg.includes('welcome') || msg.includes('selamat datang')) {
      logEvent(username, 'success', 'Autentikasi sukses!');
      const d = activeBots.get(username);
      if (d && !d.onlineAt) d.onlineAt = Date.now();
      stopSonarBypass();
      startNormalBehavior();
      updateBotInfo(username, { status: 'online', ...getBotInfo(bot) });
    }
  });

  bot.on('login', () => {
    logEvent(username, 'success', 'Terhubung ke server');
    isAuthenticated = false;
    reconnectCount = 0;
    activeBots.set(username, { bot, reconnectCount, status: 'connecting', info: {} });
    updateBotInfo(username, { status: 'connecting', reconnectCount: 0 });
    startSonarBypass();
  });

  // FIX 6: Spawn & Auth Flow — delay 3-6s, register dulu baru login, timeout bypass 12-20s
  bot.on('spawn', () => {
    logEvent(username, 'success', 'Spawn di dunia!');
    reconnectCount = 0;
    setTimeout(() => {               // FIX 6: delay 3-6s (was 2-4s)
      if (!bot) return;
      if (!isAuthenticated) {
        // FIX 6: register dulu, login fallback setelahnya
        bot.chat(`/register ${globalConfig.passwordBot} ${globalConfig.passwordBot}`);
        setTimeout(() => {
          if (!bot) return;
          bot.chat(`/register ${globalConfig.passwordBot}`);
          setTimeout(() => {
            if (bot && !isAuthenticated) {
              bot.chat(`/login ${globalConfig.passwordBot}`);
            }
          }, rand(1500, 3000));
        }, rand(1500, 3000));
        isAuthenticated = true;
      }
      // FIX 6: timeout bypass ke normal 12-20s (was 8-15s)
      setTimeout(() => {
        if (bot && bypassActive) {
          logEvent(username, 'warn', 'Timeout bypass, paksa normal');
          stopSonarBypass();
          startNormalBehavior();
        }
      }, rand(12000, 20000));
    }, rand(3000, 6000));
  });

  bot.on('health', () => {
    updateBotInfo(username, { ...getBotInfo(bot), status: 'online' });
  });

  bot.on('chat', (sender, message) => {
    if (sender === bot.username) {
      // Broadcast bot's own chat to dashboard
      broadcast({
        type: 'botChat',
        data: {
          time: new Date().toLocaleTimeString('id-ID'),
          bot: bot.username,
          message: message
        }
      });
      return;
    }

    if (!message.startsWith(bot.username)) return;
    const commandPart = message.slice(bot.username.length).trim();
    if (!commandPart.startsWith('!')) return;
    const args = commandPart.split(' ');
    const cmd = args[0].toLowerCase();

    switch (cmd) {
      case '!pos':
        if (bot.entity) bot.chat(`[${bot.username}] X:${Math.floor(bot.entity.position.x)} Y:${Math.floor(bot.entity.position.y)} Z:${Math.floor(bot.entity.position.z)}`);
        break;
      case '!ikut':
        if (args[1]) {
          const target = bot.players[args[1]]?.entity;
          if (target) {
            bot.chat(`ikut ${args[1]}`);
            const iv = setInterval(() => {
              if (!bot || !bot.players[args[1]]?.entity) { clearInterval(iv); if (bot) bot.clearControlStates(); return; }
              bot.lookAt(target.position.offset(0, 1.6, 0));
              bot.setControlState('forward', true);
            }, 500);
          } else bot.chat(`ga nemu ${args[1]}`);
        }
        break;
      case '!stop':
        bot.clearControlStates(); bot.chat('stop'); break;
      case '!lompat':
        bot.setControlState('jump', true);
        setTimeout(() => { if (bot) bot.setControlState('jump', false); }, 500);
        break;
      case '!pukul':
        const musuh = bot.nearestEntity((e) => e.type === 'mob' || e.type === 'player');
        if (musuh) {
          setTimeout(() => { if (bot) { bot.attack(musuh); bot.chat(`nyerang ${musuh.name || musuh.username}`); } }, rand(200, 800));
        } else bot.chat('ga ada musuh');
        break;
      case '!bunuh':
        bot.chat('mode bunuh');
        const killIv = setInterval(() => {
          if (!bot || !bot.entity) { clearInterval(killIv); return; }
          const enemy = bot.nearestEntity((e) => e.type === 'mob' || e.type === 'player');
          if (enemy) bot.attack(enemy);
        }, rand(250, 600));
        setTimeout(() => { clearInterval(killIv); if (bot) bot.chat('selesai'); }, 30000);
        break;
      case '!help':
        bot.chat('!pos !ikut <p> !stop !lompat !pukul !bunuh'); break;
    }
  });

  // FIX 4: Better error handling
  bot.on('error', (err) => {
    const msg = (err.message || '').substring(0, 120);
    if (err.code === 'ECONNRESET') logEvent(username, 'warn', 'ECONNRESET - server nge-reject');
    else if (err.code === 'ETIMEDOUT') logEvent(username, 'warn', 'ETIMEDOUT - server unreachable');
    else logEvent(username, 'error', msg);
  });

  // FIX 4: Parse kicked reason JSON, deteksi throttled & Internal Exception
  bot.on('kicked', (reason) => {
    let reasonStr;
    try {
      const parsed = typeof reason === 'string' ? JSON.parse(reason) : reason;
      reasonStr = parsed.text || parsed.translate || parsed.extra?.[0]?.text || JSON.stringify(parsed);
    } catch (e) {
      reasonStr = String(reason);
    }
    reasonStr = reasonStr.substring(0, 120);

    const lower = reasonStr.toLowerCase();
    if (lower.includes('throttl') || lower.includes('wait before reconnect')) {
      logEvent(username, 'warn', `⚠️ Connection throttled! Server rate-limit aktif — delay reconnect diperpanjang`);
      // tambah extra delay untuk throttle
      reconnectCount = Math.max(reconnectCount, 2);
    } else if (lower.includes('internal exception')) {
      logEvent(username, 'warn', `⚠️ Internal Exception! Kemungkinan: versi MC salah atau fakeHost tidak sesuai`);
    } else {
      logEvent(username, 'error', 'Kicked: ' + reasonStr);
    }

    clearAllIntervals();
    reconnectCount++;
    updateBotInfo(username, { status: 'offline', reconnectCount });
  });

  bot.on('end', () => {
    clearAllIntervals();
    if (stoppedBots.has(username)) {
      stoppedBots.delete(username);
      logEvent(username, 'warn', 'Bot dihentikan');
      return;
    }
    logEvent(username, 'warn', 'Koneksi putus');
    const delay = getReconnectDelay(reconnectCount, schedule);
    logEvent(username, 'info', `Reconnect dalam ${(delay/1000).toFixed(1)}s (fail #${reconnectCount})`);
    updateBotInfo(username, { status: 'offline', reconnectCount });
    activeBots.delete(username);
    broadcast({ type: 'remove', username });
    const tid = setTimeout(() => {
      pendingReconnects.delete(username);
      createBotInstance(username);
    }, delay);
    pendingReconnects.set(username, tid);
  });
}

// ========== HTTP SERVER ==========
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(200); res.end(); return;
  }

  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(HTML_PAGE);
    return;
  }

  if (req.method === 'GET' && req.url === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });
    clients.push(res);
    const bots = [];
    for (const [username, data] of activeBots) {
      bots.push({ username, info: { ...data.info, status: data.status, reconnectCount: data.reconnectCount } });
    }
    res.write(`data: ${JSON.stringify({ type: 'init', bots })}\n\n`);
    req.on('close', () => { clients = clients.filter(c => c !== res); });
    return;
  }

  if (req.method === 'POST' && req.url === '/stop') {
    stopAllBots();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, message: 'Semua bot dihentikan' }));
    return;
  }

  // ========== /control — Remote Control ==========
  if (req.method === 'POST' && req.url === '/control') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const { target, action, value, yaw, pitch } = data;

        const botEntry = activeBots.get(target);
        if (!botEntry || !botEntry.bot || botEntry.status !== 'online') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'Bot tidak online' }));
          return;
        }

        const bot = botEntry.bot;
        const MOVE_KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];

        try {
          if (action === 'stop') {
            bot.clearControlStates();
            botEntry.manualMode = false;
          } else if (action === 'look' && yaw !== undefined && pitch !== undefined) {
            bot.look(yaw, pitch, false);
          } else if (action === 'attack') {
            const enemy = bot.nearestEntity(e => e.type === 'mob' || e.type === 'player');
            if (enemy) bot.attack(enemy);
          } else if (MOVE_KEYS.includes(action) && value !== undefined) {
            bot.setControlState(action, !!value);
            // Aktifkan manual mode saat ada input — pause AI random move
            if (value) {
              botEntry.manualMode = true;
              botEntry.manualTimeout && clearTimeout(botEntry.manualTimeout);
              // Auto-release manual mode setelah 3s tidak ada input
              botEntry.manualTimeout = setTimeout(() => {
                botEntry.manualMode = false;
              }, 3000);
            }
          }
        } catch (e) {}

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/chat') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const target = data.target;
        const message = data.message;

        if (!message || message.trim() === '') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'Pesan tidak boleh kosong' }));
          return;
        }

        let sentCount = 0;

        if (target === '__all__') {
          for (const [username, botData] of activeBots) {
            if (botData.bot && botData.status === 'online') {
              try {
                botData.bot.chat(message);
                sentCount++;
              } catch (e) {}
            }
          }
        } else {
          const botData = activeBots.get(target);
          if (botData && botData.bot && botData.status === 'online') {
            try {
              botData.bot.chat(message);
              sentCount++;
            } catch (e) {}
          }
        }

        if (sentCount > 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, message: `Chat terkirim ke ${sentCount} bot` }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'Tidak ada bot online' }));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/check') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        const host = data.host;
        let port = data.port ? parseInt(data.port) : null;

        if (!host) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'Host wajib diisi' }));
          return;
        }

        let srvUsed = false;
        if (!port) {
          const resolved = await resolveMinecraftHost(host);
          port = resolved.port;
          srvUsed = resolved.srv;
        }

        const result = await pingServer(host, port, 5000);

        let motd = '';
        if (typeof result.description === 'string') motd = result.description;
        else if (result.description?.text) motd = result.description.text;
        else motd = JSON.stringify(result.description);
        motd = motd.replace(/§[0-9a-fk-or]/gi, '');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          online: true,
          host: host,
          port: port,
          srv: srvUsed,
          latency: result.latency,
          version: result.version?.name || 'Unknown',
          protocol: result.version?.protocol || '?',
          players: {
            online: result.players?.online || 0,
            max: result.players?.max || 0
          },
          motd: motd
        }));
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          online: false,
          message: err.message
        }));
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/start') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        // FIX 2: version boleh 'auto' atau kosong
        if (!data.host || !data.port || !data.passwordBot) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, message: 'Field wajib belum diisi (host/port/password)' }));
          return;
        }

        stopAllBots();

        // FIX 2: handle 'auto' version — simpan string 'auto', nanti dihandle di createBotInstance
        let version;
        const rawVersion = (data.version || '').trim();
        if (!rawVersion || rawVersion === 'auto') {
          version = 'auto';
        } else if (!isNaN(rawVersion)) {
          version = parseInt(rawVersion);
        } else {
          version = rawVersion;
        }

        let usernames = [];
        if (data.mode === 'multi') {
          const base = data.baseUsername || 'bot';
          const count = Math.min(parseInt(data.jumlah) || 1, 50);
          for (let i = 1; i <= count; i++) usernames.push(`${base}${i}`);
        } else {
          usernames.push(data.username || 'GazccBot');
        }

        globalConfig = {
          host: data.host,
          port: data.port,
          passwordBot: data.passwordBot,
          version: version,
          auth: data.auth || 'offline',
          fakeHost: data.fakeHost || '',
          usernames: usernames
        };

        // FIX 1: Join delay default 15s, minimum 8s (was default 3s, min 1s)
        const jd = Math.max(8, parseInt(data.joinDelay) || 15) * 1000;
        usernames.forEach((uname, i) => {
          const delay = (jd * i) + rand(500, 2000);
          const tid = setTimeout(() => {
            pendingReconnects.delete('join_' + uname);
            createBotInstance(uname);
          }, delay);
          pendingReconnects.set('join_' + uname, tid);
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          message: `${usernames.length} bot dijadwalkan (join delay: ${jd/1000}s)`,
          bots: usernames
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, message: err.message }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

const PORT = process.env.PORT || 3000;

// ========== ANTI-SLEEP RENDER ==========
// Self-ping tiap 10 menit biar Render gak sleep (timeout 15 menit)
const RENDER_URL = process.env.RENDER_URL || '';
if (RENDER_URL) {
  setInterval(() => {
    http.get(RENDER_URL, (res) => {
      console.log(`[KEEP-ALIVE] Ping OK - status ${res.statusCode}`);
    }).on('error', (e) => {
      console.log(`[KEEP-ALIVE] Ping gagal: ${e.message}`);
    });
  }, 10 * 60 * 1000); // 10 menit
  console.log(`[KEEP-ALIVE] Anti-sleep aktif → ${RENDER_URL}`);
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n👿 GAZCC V1 WEB CONTROLLER`);
  console.log(`🌐 Buka browser: http://localhost:${PORT}`);
  console.log(`📱 Atau di HP: http://<IP_LU>:${PORT}\n`);
});
