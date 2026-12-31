require('dotenv').config();

const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');
const { ExpressPeerServer } = require('peer');

const { connectDB } = require('./config/db');
const DeviceState = require('./models/DeviceState');
const SecurityEvent = require('./models/SecurityEvent');
const AutomationRule = require('./models/AutomationRule');
const DeviceCommand = require('./models/DeviceCommand');
const { createEvent } = require('./services/eventService');
const { captureSnapshot, getBaseUrl } = require('./services/esp32Service');
const { requireAuth, requireAuthPage, requireCsrf, issueCsrfCookie, COOKIE_NAME } = require('./middleware/auth');
const { router: authRouter, ensureAdminUser } = require('./routes/auth');
const cameraRouter = require('./routes/camera');
const mobileCameraRouter = require('./routes/mobileCamera');
const cameraMediaRouter = require('./routes/cameraMedia');
const camerasRouter = require('./routes/cameras');
const settingsRouter = require('./routes/settings');
const retentionRouter = require('./routes/retention');
const { startRetentionScheduler } = require('./services/retentionService');
const { getSystemSettings, updateSystemSettings } = require('./services/settingsService');

const devicesRouter = require('./routes/devices');
const eventsRouter = require('./routes/events');
const esp32Router = require('./routes/esp32');
const automationsRouter = require('./routes/automations');

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/aegis_command';
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: PUBLIC_ORIGIN || true,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH']
  }
});

app.set('io', io);
app.set('trust proxy', 1);

// Socket.IO auth (session cookie)
io.use(async (socket, next) => {
  try {
    const cookieHeader = socket.request.headers.cookie || '';
    const cookies = Object.fromEntries(cookieHeader.split(';').map(v => v.trim()).filter(Boolean).map(kv => {
      const i = kv.indexOf('=');
      return i === -1 ? [kv, ''] : [decodeURIComponent(kv.slice(0,i)), decodeURIComponent(kv.slice(i+1))];
    }));
    const token = cookies[COOKIE_NAME];
    if (!token) return next(new Error('auth required'));
    const jwt = require('jsonwebtoken');
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type !== 'session') return next(new Error('auth required'));
    const User = require('./models/User');
    const user = await User.findById(payload.sub).lean();
    if (!user || (payload.tv ?? 0) !== (user.tokenVersion ?? 0)) return next(new Error('auth required'));
    socket.data.user = { id: String(user._id), username: user.username, role: user.role };
    next();
  } catch (e) {
    next(new Error('auth required'));
  }
});

// Self-hosted PeerJS signaling server (WebRTC signaling only; media stays peer-to-peer)
const peerServer = ExpressPeerServer(server, {
  path: '/',
  proxied: true,
  allow_discovery: false,
  alive_timeout: 60000
});
app.use('/peerjs', requireAuthPeerOrTokenFriendly, peerServer);

// Allow peerjs signaling clients (dashboard has session cookie; sender page uses token-gated flow but peerjs needs ws access).
// We keep this middleware permissive for /peerjs only because token is verified at app layer and Peer IDs are random.
// The sender page itself is token-gated; dashboard is auth-gated.
function requireAuthPeerOrTokenFriendly(req, res, next) {
  // PeerServer uses /peerjs/peerjs/id etc; allow through. Security relies on random peer IDs + short-lived QR flow.
  // Optionally tighten by checking Origin/Referer matches our host.
  const origin = req.headers.origin || '';
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  if (origin) {
    try {
      const o = new URL(origin);
      if (host && o.host !== host) return res.status(403).send('Forbidden origin');
    } catch (_) { return res.status(403).send('Forbidden origin'); }
  }
  return next();
}



// Security headers (CSP tuned for self-hosted assets + PeerJS websockets)
app.use((req, res, next) => {
  // Allow PeerJS websocket to same host (+ TURN/STUN endpoints are not constrained by CSP connect-src except ws/wss origins)
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const wsOrigin = (proto === 'https' ? 'wss://' : 'ws://') + host;
  const httpOrigin = proto + '://' + host;
  const connectSrc = ["'self'", wsOrigin, httpOrigin];
  // Allow configured TURN host if it uses https/wss for TURN-over-TLS/TCP signaling endpoints (not required for TURN UDP, but harmless)
  const turnUrl = process.env.TURN_URL || '';
  const turnHostMatch = turnUrl.match(/^(?:turns?|stuns?):([^:?]+)/i);
  if (turnHostMatch && turnHostMatch[1]) {
    // no-op for CSP; TURN relay is negotiated via ICE, not fetch/websocket
  }

  res.locals.csp = [
    "default-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "style-src 'self' 'self' https://fonts.googleapis.com",
    "style-src-elem 'self' https://fonts.googleapis.com",
    "script-src 'self'",
    "font-src 'self' data: https://fonts.gstatic.com",
    `connect-src ${connectSrc.join(' ')}`,
    "worker-src 'self' blob:",
    "form-action 'self'"
  ].join('; ');
  next();
});

app.use(helmet({
  contentSecurityPolicy: false, // set manually per-request above to include ws origin
  crossOriginEmbedderPolicy: false
}));
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', res.locals.csp);
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

// Middleware
app.use(cors({
  origin: PUBLIC_ORIGIN ? [PUBLIC_ORIGIN] : true, // allow localhost/dev; production should set PUBLIC_ORIGIN
  credentials: true
}));
app.use(express.json({ limit: '6mb' }));
app.use(cookieParser());
app.use(morgan('dev'));

// Rate limit for API auth endpoints (applied in router too)
const apiLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false });
app.use('/api/', apiLimiter);

// Static files are mounted after auth/page routes (see below)

// Latest frame endpoint (cloud mode)
app.get('/api/latest-frame', requireAuth, async (req, res) => {
  const deviceId = req.query.deviceId || 'esp32-cam-01';
  const latestPath = path.join(__dirname, 'uploads', `latest_${deviceId}.jpg`);
  if (!fs.existsSync(latestPath)) return res.status(404).json({ error: 'No frame yet' });
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  fs.createReadStream(latestPath).pipe(res);
});

// Health
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'aegis-command', time: new Date().toISOString() });
});

function getIceServers() {
  const iceServers = [];
  const stunUrls = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:global.stun.twilio.com:3478')
    .split(',').map(s => s.trim()).filter(Boolean);
  if (stunUrls.length) iceServers.push({ urls: stunUrls });

  const turnUrl = (process.env.TURN_URL || '').trim();
  const turnUser = (process.env.TURN_USERNAME || '').trim();
  const turnPass = (process.env.TURN_PASSWORD || '').trim();
  if (turnUrl) {
    const turn = { urls: turnUrl.split(',').map(s => s.trim()).filter(Boolean) };
    if (turnUser) turn.username = turnUser;
    if (turnPass) turn.credential = turnPass;
    iceServers.push(turn);
  }
  return iceServers;
}


// Public (no auth) config for camera sender page - only ICE/peer config, no sensitive app state
app.get('/api/camera/public-config', (req, res) => {
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const secure = proto === 'https';
  const port = secure ? 443 : (Number((req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[1]) || 80);
  res.json({
    peer: {
      host,
      port,
      path: '/peerjs',
      secure
    },
    iceServers: getIceServers()
  });
});
// Config endpoint (safe values for frontend)
app.get('/api/config', requireAuth, async (req, res) => {
  const device = await DeviceState.findOne({ deviceId: 'esp32-cam-01' }).lean();
  const cloudMode = process.env.CLOUD_MODE === 'true' || process.env.RENDER === 'true' || !!process.env.RENDER_EXTERNAL_URL;
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const secure = proto === 'https';
  const port = secure ? 443 : (Number((req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[1]) || 80);
  res.json({
    deviceId: 'esp32-cam-01',
    streamUrl: device?.streamUrl || (process.env.ESP32_IP ? `http://${process.env.ESP32_IP}:81/stream` : ''),
    esp32Configured: !!(device?.ip || process.env.ESP32_IP),
    cloudMode,
    pollIntervalMs: 5000,
    peer: { host, port, path: '/peerjs', secure },
    iceServers: getIceServers(),
    user: req.user ? req.user.toSafeJSON() : null
  });
});

// MJPEG stream proxy: GET /api/stream
// - LAN mode: proxy ESP32 MJPEG stream
// - Cloud mode: serve latest uploaded frame as MJPEG (ESP32 pushes frames)
app.get('/api/stream', requireAuth, async (req, res) => {
  const device = await DeviceState.findOne({ deviceId: 'esp32-cam-01' }).lean();
  const cloudMode = process.env.CLOUD_MODE === 'true' || process.env.RENDER === 'true' || process.env.RENDER_EXTERNAL_URL;
  const ip = (device?.ip || process.env.ESP32_IP || '').trim();
  const local = !cloudMode && process.env.ESP32_DIRECT_MODE !== 'cloud' && (process.env.ESP32_DIRECT_MODE === 'lan' || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|127\.|localhost)/.test(ip));

  if (local) {
    const base = getBaseUrl(device);
    const streamUrl = process.env.ESP32_STREAM_URL || (base ? `${base}:81/stream` : null);

    if (!streamUrl) {
      return res.status(503).json({ error: 'ESP32 stream not configured' });
    }

    try {
      const controller = new AbortController();
      req.on('close', () => controller.abort());
      const upstream = await fetch(streamUrl, {
        signal: controller.signal,
        headers: { 'X-API-Key': process.env.API_KEY || '' }
      });
      if (!upstream.ok || !upstream.body) {
        return res.status(502).json({ error: 'Stream unavailable', status: upstream.status });
      }
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'multipart/x-mixed-replace; boundary=frame');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');

      const reader = upstream.body.getReader();
      const pump = async () => {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.writableEnded) res.write(Buffer.from(value));
        }
        if (!res.writableEnded) res.end();
      };
      pump().catch(() => { if (!res.writableEnded) res.end(); });
      return;
    } catch (err) {
      if (!res.headersSent) {
        return res.status(502).json({ error: 'Stream proxy failed', detail: err.message });
      }
      return;
    }
  }

  // Cloud mode: MJPEG from latest uploaded frame
  const latestPath = path.join(__dirname, 'uploads', `latest_${(device?.deviceId || 'esp32-cam-01')}.jpg`);
  if (!fs.existsSync(latestPath)) {
    return res.status(503).json({ error: 'No frame uploaded yet' });
  }

  res.setHeader('Content-Type', 'multipart/x-mixed-replace; boundary=frame');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Connection', 'close');

  let closed = false;
  req.on('close', () => { closed = true; });

  const sendFrame = () => {
    if (closed || res.writableEnded) return;
    try {
      if (!fs.existsSync(latestPath)) return;
      const img = fs.readFileSync(latestPath);
      res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${img.length}\r\n\r\n`);
      res.write(img);
      res.write('\r\n');
    } catch (_) {
      // ignore transient read errors
    }
  };

  sendFrame();
  const timer = setInterval(sendFrame, 1000); // ~1 fps (ESP32 upload rate controls actual freshness)
  req.on('close', () => clearInterval(timer));
});

function saveSnapshotFromLatest(deviceId, reason = 'manual') {
  const latestPath = path.join(__dirname, 'uploads', `latest_${deviceId}.jpg`);
  if (!fs.existsSync(latestPath)) return null;
  const buf = fs.readFileSync(latestPath);
  if (!buf || buf.length < 100) return null;
  const filename = `snap_${deviceId}_${Date.now()}.jpg`;
  const filepath = path.join(__dirname, 'uploads', filename);
  fs.writeFileSync(filepath, buf);
  return { filename, filepath, snapshotUrl: `/uploads/${filename}`, size: buf.length, reason };
}

function listSnapshotFiles() {
  const dir = path.join(__dirname, 'uploads');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(name => name.startsWith('snap_') && name.endsWith('.jpg'))
    .map(name => {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      return { name, full, mtimeMs: st.mtimeMs, size: st.size };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function pruneSnapshots(maxFiles = 200, maxTotalBytes = 80 * 1024 * 1024) {
  const files = listSnapshotFiles();
  let total = files.reduce((s, f) => s + f.size, 0);
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const tooMany = files.length - i > maxFiles;
    const tooBig = total > maxTotalBytes;
    if (!tooMany && !tooBig) break;
    // delete oldest (end of list) by iterating from end
  }
  // delete from oldest end
  const oldestFirst = [...files].reverse();
  let keptCount = files.length;
  let keptTotal = total;
  for (const f of oldestFirst) {
    if (keptCount <= maxFiles && keptTotal <= maxTotalBytes) break;
    try { fs.unlinkSync(f.full); keptCount--; keptTotal -= f.size; } catch (_) {}
  }
}

// Snapshot capture:
// - Uses latest uploaded frame when available (best for Render/cloud + motion frames)
// - Falls back to direct LAN capture only when local mode and no frame exists
app.post('/api/devices/:deviceId/snapshot', requireAuth, requireCsrf, async (req, res) => {
  const deviceId = req.params.deviceId;
  const device = await DeviceState.findOne({ deviceId });
  if (!device) return res.status(404).json({ error: 'Device not found' });

  const cloudMode = process.env.CLOUD_MODE === 'true' || process.env.RENDER === 'true' || process.env.RENDER_EXTERNAL_URL;
  const ip = (device.ip || process.env.ESP32_IP || '').trim();
  const local = !cloudMode && process.env.ESP32_DIRECT_MODE !== 'cloud' && (process.env.ESP32_DIRECT_MODE === 'lan' || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|127\.|localhost)/.test(ip));

  const fromLatest = saveSnapshotFromLatest(deviceId, 'manual_snapshot');
  if (fromLatest) {
    pruneSnapshots();
    const event = await createEvent(req, {
      type: 'INFO',
      category: 'CAMERA',
      message: 'Manual snapshot captured',
      source: 'operator',
      deviceId,
      snapshotUrl: fromLatest.snapshotUrl,
      metadata: { filename: fromLatest.filename, size: fromLatest.size, mode: cloudMode ? 'cloud-latest-frame' : 'latest-frame' }
    });
    return res.json({ ok: true, snapshotUrl: fromLatest.snapshotUrl, event });
  }

  if (local) {
    const result = await captureSnapshot(device);
    if (!result.ok) {
      await createEvent(req, {
        type: 'WARN',
        category: 'CAMERA',
        message: `Snapshot capture failed: ${result.error || result.reason || 'unknown error'}`,
        source: 'operator',
        deviceId,
        metadata: { result }
      });
      return res.status(502).json({ error: 'Snapshot capture failed', detail: result.error || result.reason });
    }

    const filename = `snap_${deviceId}_${Date.now()}.jpg`;
    const filepath = path.join(__dirname, 'uploads', filename);
    fs.writeFileSync(filepath, result.buffer);
    pruneSnapshots();
    const snapshotUrl = `/uploads/${filename}`;

    const event = await createEvent(req, {
      type: 'INFO',
      category: 'CAMERA',
      message: 'Manual snapshot captured by operator',
      source: 'operator',
      deviceId,
      snapshotUrl,
      metadata: { filename, size: result.buffer.length, mode: 'direct-lan' }
    });

    return res.json({ ok: true, snapshotUrl, event });
  }

  await createEvent(req, {
    type: 'WARN',
    category: 'CAMERA',
    message: 'Snapshot failed: no frame available yet (wait for ESP32 to come online)',
    source: 'operator',
    deviceId,
    metadata: { mode: cloudMode ? 'cloud' : 'unknown' }
  });
  return res.status(503).json({ error: 'No frame available yet. Wait for ESP32 to upload a frame.' });
});

// Auth (CSRF protected for state-changing cookie-auth requests; login exempted)
app.use('/api/auth', (req, res, next) => {
  if (req.method === 'POST' && (req.path === '/login' || req.path === '/logout')) return next();
  // /me is GET anyway
  return requireCsrf(req, res, next);
}, authRouter);

// API routes (dashboard/operator APIs require auth + CSRF for state changes)
app.use('/api/devices', requireAuth, requireCsrf, devicesRouter);
app.use('/api/events', requireAuth, requireCsrf, eventsRouter);
app.use('/api/esp32', esp32Router); // ESP32 uses API key; also allow operator use
app.use('/api/automations', requireAuth, requireCsrf, automationsRouter);
app.use('/api/camera', cameraRouter); // /session protected inside; /verify is public but token-gated
app.use('/api/mobile-camera', mobileCameraRouter); // long-lived deviceToken/API_KEY auth handled per-route
app.use('/api/camera-media', requireAuth, cameraMediaRouter); // snapshot/clip uploads from dashboard
app.use('/api/cameras', camerasRouter); // auth handled per-route (ESP32-safe where needed)
app.use('/api/settings', settingsRouter);
app.use('/api/admin/retention', retentionRouter);

app.put('/api/sites/:id/relay-source', requireAuth, requireCsrf, async (req, res, next) => {
  try {
    const source = String(req.body?.relaySource || '').toLowerCase();
    if (!['esp32', 'mobile', 'both', 'none'].includes(source)) return res.status(400).json({ error: 'relaySource must be esp32, mobile, both, or none' });
    const settings = await updateSystemSettings({ relayTriggerSource: source });
    return res.json({ ok: true, siteId: req.params.id, relayTriggerSource: settings.relayTriggerSource });
  } catch (err) {
    return next(err);
  }
});

// Page routes
app.get('/login.html', (req, res) => {
  // if already logged in, go to dashboard
  if (req.cookies && req.cookies.aegis_session) return res.redirect('/');
  return res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/index.html', requireAuthPage, (req, res) => {
  if (!req.cookies || !req.cookies.aegis_csrf) issueCsrfCookie(res);
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/camera.html', (req, res) => {
  // Sender page is token-gated by /api/camera/verify client-side and token is single-use server-side.
  res.sendFile(path.join(__dirname, 'public', 'camera.html'));
});
app.get('/camera', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'camera.html'));
});
app.get('/', requireAuthPage, (req, res) => {
  // Issue CSRF cookie for dashboard session if missing
  if (!req.cookies || !req.cookies.aegis_csrf) issueCsrfCookie(res);
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Static files (after route guards for root/login/camera)
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res, filePath) => {
    // No aggressive caching for app scripts/html
    if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));
app.use('/uploads', requireAuth, express.static(path.join(__dirname, 'uploads')));

// Fallback
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  // protect unknown pages by default
  return res.redirect('/');
});

// Socket.IO
io.on('connection', (socket) => {
  console.log('[WS] client connected', socket.id);
  socket.on('disconnect', () => console.log('[WS] client disconnected', socket.id));
});

// Background job: mark devices offline if heartbeat stale
async function markStaleDevicesOffline() {
  const now = Date.now();
  const esp32Cutoff = new Date(now - 60000); // allow for Render/HTTPS frame upload delays
  const mobileCutoff = new Date(now - 25000); // mobile heartbeat every 10s; stale after 25s
  const stale = await DeviceState.find({
    online: true,
    $or: [
      { kind: 'mobile', lastHeartbeat: { $lt: mobileCutoff } },
      { kind: { $ne: 'mobile' }, lastHeartbeat: { $lt: esp32Cutoff } }
    ]
  });
  for (const device of stale) {
    device.online = false;
    await device.save();
    io.emit('device:update', device);
    await SecurityEvent.create({
      type: 'WARN',
      category: 'SYSTEM',
      message: `Device ${device.name} (${device.deviceId}) went offline (heartbeat timeout)`,
      source: 'system',
      deviceId: device.deviceId,
      timestamp: new Date()
    }).then((event) => io.emit('event:new', event)).catch(() => {});
  }
}

async function pruneOldData() {
  // Keep DB small (Atlas free tier 512MB)
  const maxEvents = Number(process.env.MAX_EVENTS || 1000);
  const maxCommands = Number(process.env.MAX_COMMANDS || 500);
  const eventRetentionDays = Number(process.env.EVENT_RETENTION_DAYS || 14);

  // Delete old events by age
  const cutoff = new Date(Date.now() - eventRetentionDays * 24 * 60 * 60 * 1000);
  await SecurityEvent.deleteMany({ timestamp: { $lt: cutoff }, acknowledged: true }).catch(() => {});

  // Cap events collection by count (delete oldest)
  const eventCount = await SecurityEvent.countDocuments().catch(() => 0);
  if (eventCount > maxEvents) {
    const toDelete = eventCount - maxEvents;
    const old = await SecurityEvent.find({}, { _id: 1 }).sort({ timestamp: 1 }).limit(toDelete).lean();
    if (old.length) await SecurityEvent.deleteMany({ _id: { $in: old.map(o => o._id) } });
  }

  // Cap commands collection
  const cmdCount = await DeviceCommand.countDocuments().catch(() => 0);
  if (cmdCount > maxCommands) {
    const toDelete = cmdCount - maxCommands;
    const old = await DeviceCommand.find({}, { _id: 1 }).sort({ createdAt: 1 }).limit(toDelete).lean();
    if (old.length) await DeviceCommand.deleteMany({ _id: { $in: old.map(o => o._id) } });
  }

  // Prune snapshot files on disk (Render disk is ephemeral but keep it tidy)
  try { pruneSnapshots(Number(process.env.MAX_SNAPSHOTS || 200), Number(process.env.MAX_SNAPSHOT_BYTES || 80 * 1024 * 1024)); } catch (_) {}
}

async function ensureDefaults() {
  // Ensure default device exists
  const existing = await DeviceState.findOne({ deviceId: 'esp32-cam-01' });
  if (!existing) {
    await DeviceState.create({
      deviceId: 'esp32-cam-01',
      name: 'AEGIS-CAM-01',
      ip: process.env.ESP32_IP || '',
      streamUrl: process.env.ESP32_STREAM_URL || (process.env.ESP32_IP ? `http://${process.env.ESP32_IP}:81/stream` : ''),
      captureUrl: process.env.ESP32_IP ? `http://${process.env.ESP32_IP}/capture` : '',
      armed: true,
      online: false
    });
    console.log('[BOOT] Default device created');
  }

  // Ensure default automation rule exists
  const ruleCount = await AutomationRule.countDocuments();
  if (ruleCount === 0) {
    await AutomationRule.create({
      name: 'Critical Alert -> Relay Pulse 10s',
      enabled: true,
      trigger: { eventType: 'CRITICAL', category: 'ANY' },
      action: { type: 'RELAY_PULSE', target: 'relay1', durationMs: 10000 },
      cooldownMs: 30000,
      createdBy: 'system'
    });
    console.log('[BOOT] Default automation rule created');
  }

  // Boot event
  await SecurityEvent.create({
    type: 'INFO',
    category: 'SYSTEM',
    message: 'AEGIS // COMMAND server started',
    source: 'system',
    deviceId: 'esp32-cam-01',
    timestamp: new Date()
  });
}

async function start() {
  try {
    await connectDB(MONGODB_URI);
    await ensureAdminUser().catch(err => console.error('[AUTH] ensureAdminUser failed:', err.message));
    await ensureDefaults();

    setInterval(() => {
      markStaleDevicesOffline().catch(err => console.error('[HeartbeatMonitor]', err.message));
    }, 15000);

    setInterval(() => {
      pruneOldData().catch(err => console.error('[Prune]', err.message));
    }, 30 * 60 * 1000);

    startRetentionScheduler();

    server.listen(PORT, () => {
      console.log(`[AEGIS] Command server listening on http://localhost:${PORT}`);
    });
  } catch (err) {
    console.error('[BOOT] Failed to start server:', err.message);
    console.error('[BOOT] Make sure MongoDB is running and MONGODB_URI is correct.');
    process.exit(1);
  }
}

start();
