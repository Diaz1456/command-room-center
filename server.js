require('dotenv').config();

const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const { Server } = require('socket.io');

const { connectDB } = require('./config/db');
const DeviceState = require('./models/DeviceState');
const SecurityEvent = require('./models/SecurityEvent');
const AutomationRule = require('./models/AutomationRule');
const DeviceCommand = require('./models/DeviceCommand');
const { createEvent } = require('./services/eventService');
const { captureSnapshot, getBaseUrl } = require('./services/esp32Service');

const devicesRouter = require('./routes/devices');
const eventsRouter = require('./routes/events');
const esp32Router = require('./routes/esp32');
const automationsRouter = require('./routes/automations');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST', 'PATCH'] }
});

app.set('io', io);

const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/aegis_command';

// Middleware
app.use(cors());
app.use(express.json({ limit: '6mb' }));
app.use(morgan('dev'));

// Static files
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Latest frame endpoint (cloud mode)
app.get('/api/latest-frame', async (req, res) => {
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

// Config endpoint (safe values for frontend)
app.get('/api/config', async (req, res) => {
  const device = await DeviceState.findOne({ deviceId: 'esp32-cam-01' }).lean();
  const cloudMode = process.env.CLOUD_MODE === 'true' || process.env.RENDER === 'true' || !!process.env.RENDER_EXTERNAL_URL;
  res.json({
    deviceId: 'esp32-cam-01',
    streamUrl: device?.streamUrl || (process.env.ESP32_IP ? `http://${process.env.ESP32_IP}:81/stream` : ''),
    esp32Configured: !!(device?.ip || process.env.ESP32_IP),
    cloudMode,
    pollIntervalMs: 5000
  });
});

// MJPEG stream proxy: GET /api/stream
// - LAN mode: proxy ESP32 MJPEG stream
// - Cloud mode: serve latest uploaded frame as MJPEG (ESP32 pushes frames)
app.get('/api/stream', async (req, res) => {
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
app.post('/api/devices/:deviceId/snapshot', async (req, res) => {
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

// API routes
app.use('/api/devices', devicesRouter);
app.use('/api/events', eventsRouter);
app.use('/api/esp32', esp32Router);
app.use('/api/automations', automationsRouter);

// SPA-ish fallback
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Socket.IO
io.on('connection', (socket) => {
  console.log('[WS] client connected', socket.id);
  socket.on('disconnect', () => console.log('[WS] client disconnected', socket.id));
});

// Background job: mark devices offline if heartbeat stale
async function markStaleDevicesOffline() {
  const thresholdMs = 60000; // allow for Render/HTTPS frame upload delays
  const cutoff = new Date(Date.now() - thresholdMs);
  const stale = await DeviceState.find({ online: true, lastHeartbeat: { $lt: cutoff } });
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
    await ensureDefaults();

    setInterval(() => {
      markStaleDevicesOffline().catch(err => console.error('[HeartbeatMonitor]', err.message));
    }, 15000);

    setInterval(() => {
      pruneOldData().catch(err => console.error('[Prune]', err.message));
    }, 30 * 60 * 1000);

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
