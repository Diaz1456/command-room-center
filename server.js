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
app.use(express.json({ limit: '2mb' }));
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

// Snapshot capture:
// - LAN mode: backend pulls a frame from ESP32 and saves it
// - Cloud mode (Render): backend queues a CAPTURE command for ESP32 to upload
app.post('/api/devices/:deviceId/snapshot', async (req, res) => {
  const deviceId = req.params.deviceId;
  const device = await DeviceState.findOne({ deviceId });
  if (!device) return res.status(404).json({ error: 'Device not found' });

  const ip = (device.ip || process.env.ESP32_IP || '').trim();
  const local = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|127\.|localhost)/.test(ip);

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

  // Cloud mode: queue command for ESP32 to capture+upload
  const cmd = await DeviceCommand.create({
    deviceId,
    type: 'CAPTURE',
    payload: { reason: 'manual_snapshot' },
    source: 'operator',
    status: 'PENDING'
  });

  const event = await createEvent(req, {
    type: 'INFO',
    category: 'CAMERA',
    message: 'Snapshot requested (queued for ESP32 upload)',
    source: 'operator',
    deviceId,
    metadata: { commandId: String(cmd._id), mode: 'cloud-queue' }
  });

  res.json({ ok: true, queued: true, commandId: String(cmd._id), event });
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
  const thresholdMs = 30000;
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
    }, 10000);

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
