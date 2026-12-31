const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const DeviceState = require('../models/DeviceState');
const { requireAuth, requireCsrf } = require('../middleware/auth');
const { createEvent } = require('../services/eventService');
const { normalizeMotionPayload, createMotionEvent } = require('../services/motionService');
const { ensureUploads, saveThumbnailFromJpeg, safeName, UPLOADS } = require('../services/mediaService');

const router = express.Router();

const MAX_SNAPSHOT_BYTES = Math.min(Math.max(Number(process.env.MAX_MOBILE_SNAPSHOT_BYTES || 1024 * 1024), 16 * 1024), 1024 * 1024);
const SNAPSHOT_DIR = path.join(UPLOADS, 'snapshots');
const ALLOWED_MIME = new Map([
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp']
]);

const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;

function hashDeviceToken(token) {
  const secret = process.env.CAMERA_SECRET || process.env.JWT_SECRET || 'aegis-device-token-salt';
  return crypto.createHmac('sha256', secret).update(String(token)).digest('hex');
}

function isApiKeyAuthorized(req) {
  const configured = process.env.API_KEY;
  if (!configured) return false;
  const supplied = req.headers['x-api-key'] || req.body?.apiKey || req.query?.apiKey;
  return typeof supplied === 'string' && supplied.length === configured.length &&
    crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(configured));
}

function cleanText(value, max = 80, fallback = '') {
  return String(value ?? '').replace(/[\u0000-\u001f<>"'`\\]/g, '').trim().slice(0, max) || fallback;
}

function validDeviceId(value) {
  return typeof value === 'string' && DEVICE_ID_RE.test(value.trim());
}

function getDeviceId(req) {
  const raw = req.body?.deviceId || req.params?.deviceId || req.query?.deviceId;
  return typeof raw === 'string' ? raw.trim() : '';
}

async function loadDevice(deviceId) {
  return DeviceState.findOne({ deviceId }).select('+deviceToken');
}

async function authenticateDevice(req, res, next) {
  const deviceId = getDeviceId(req);
  if (!validDeviceId(deviceId)) return res.status(400).json({ error: 'Invalid deviceId.' });

  const suppliedToken = req.headers['x-device-token'] || req.body?.deviceToken || req.body?.token;
  const device = await loadDevice(deviceId);

  if (suppliedToken && device && device.kind === 'mobile' && device.deviceToken) {
    const suppliedHash = hashDeviceToken(suppliedToken);
    const stored = Buffer.from(device.deviceToken, 'hex');
    const candidate = Buffer.from(suppliedHash, 'hex');
    if (stored.length === candidate.length && crypto.timingSafeEqual(stored, candidate)) {
      req.mobileDevice = device;
      return next();
    }
    return res.status(401).json({ error: 'Invalid device token.' });
  }

  if (isApiKeyAuthorized(req)) {
    req.mobileDevice = device || null;
    return next();
  }

  return res.status(401).json({ error: 'Valid deviceToken or API key required.' });
}

function optionalOperatorAuth(req, res, next) {
  const cookie = req.cookies?.[require('../middleware/auth').COOKIE_NAME];
  if (cookie || isApiKeyAuthorized(req) || (req.headers['x-device-token'] || req.body?.deviceToken || req.body?.token)) {
    return authenticateDevice(req, res, next);
  }
  return requireAuth(req, res, next);
}

const snapshotUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_SNAPSHOT_BYTES, files: 1, fields: 20 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) return cb(new Error('Unsupported snapshot MIME type'));
    cb(null, true);
  }
}).single('snapshot');

function parseMultipart(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  snapshotUpload(req, res, (err) => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.message });
    next();
  });
}

function detectImageExt(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function decodeSnapshotBody(body) {
  const raw = typeof body.snapshot === 'string' ? body.snapshot.trim() : '';
  if (!raw) return { error: 'snapshot is required (base64 image or multipart file).' };
  const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i.exec(raw);
  if (!match) return { error: 'Invalid snapshot format. Expected data:image/...;base64.' };
  const mime = match[1].toLowerCase();
  const encoded = match[2];
  if (encoded.length > Math.ceil(MAX_SNAPSHOT_BYTES * 1.4) + 8) return { status: 413, error: 'Snapshot too large.' };
  const buf = Buffer.from(encoded, 'base64');
  if (!buf.length || buf.length > MAX_SNAPSHOT_BYTES) return { status: 413, error: 'Snapshot too large.' };
  const ext = detectImageExt(buf);
  if (!ext || !ALLOWED_MIME.has(mime)) return { error: 'Snapshot content is not a valid image.' };
  return { buffer: buf, ext };
}

async function saveSnapshot(buffer, ext, deviceId) {
  ensureUploads();
  if (!fs.existsSync(SNAPSHOT_DIR)) fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const filename = `mobile_${safeName(deviceId)}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${safeName(ext)}`;
  const filePath = path.join(SNAPSHOT_DIR, filename);
  fs.writeFileSync(filePath, buffer);
  const thumb = await saveThumbnailFromJpeg(filePath, { width: 320, quality: 60 });
  return {
    imagePath: filePath,
    imageUrl: `/uploads/snapshots/${filename}`,
    thumbnailPath: thumb?.filePath || '',
    thumbnailUrl: thumb?.url || '',
    size: buffer.length
  };
}

function safePublicDevice(device) {
  return {
    _id: device._id,
    deviceId: device.deviceId,
    kind: device.kind,
    name: device.name,
    capabilities: device.capabilities,
    mobileSettings: device.mobileSettings,
    online: Boolean(device.online),
    lastHeartbeat: device.lastHeartbeat,
    armed: device.armed,
    relay1: device.relay1,
    relayDeviceId: device.relayDeviceId,
    createdAt: device.createdAt,
    updatedAt: device.updatedAt
  };
}

// Idempotent registration: same deviceId + token refreshes metadata, never duplicates.
router.post('/register', async (req, res) => {
  try {
    const body = req.body || {};
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    if (!validDeviceId(deviceId)) return res.status(400).json({ error: 'Valid deviceId is required.' });

    const operator = isApiKeyAuthorized(req);
    let device = await loadDevice(deviceId);
    const suppliedToken = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : null;

    if (device && device.kind !== 'mobile' && !operator) {
      return res.status(409).json({ error: 'deviceId belongs to a non-mobile device.' });
    }

    let deviceToken = suppliedToken;
    if (device && device.deviceToken) {
      if (!operator) {
        if (!suppliedToken) return res.status(401).json({ error: 'deviceToken is required to re-register an existing device.' });
        const stored = Buffer.from(device.deviceToken, 'hex');
        const candidate = Buffer.from(hashDeviceToken(suppliedToken), 'hex');
        if (stored.length !== candidate.length || !crypto.timingSafeEqual(stored, candidate)) {
          return res.status(401).json({ error: 'Invalid device token.' });
        }
      } else if (suppliedToken && hashDeviceToken(suppliedToken) !== device.deviceToken) {
        return res.status(401).json({ error: 'Invalid device token.' });
      }
    } else if (!deviceToken) {
      deviceToken = crypto.randomBytes(32).toString('hex');
    }

    const name = cleanText(body.name, 80, `Mobile Camera ${deviceId.slice(-6)}`);
    const capabilities = {
      motion: body.capabilities?.motion !== false,
      facing: Array.isArray(body.capabilities?.facing)
        ? body.capabilities.facing.filter(x => x === 'user' || x === 'environment').slice(0, 2)
        : ['user', 'environment'],
      resolution: Array.isArray(body.capabilities?.resolution)
        ? body.capabilities.resolution.filter(x => /^\d{3,4}x\d{3,4}$/.test(String(x))).slice(0, 6)
        : ['640x480', '1280x720', '1920x1080']
    };
    const settings = body.settings && typeof body.settings === 'object' ? body.settings : {};
    const mobileSettings = sanitizeSettings(settings, device?.mobileSettings?.toObject?.() || {});

    if (!device) {
      device = new DeviceState({
        deviceId,
        kind: 'mobile',
        name,
        deviceToken: hashDeviceToken(deviceToken),
        capabilities,
        mobileSettings,
        online: false,
        lastHeartbeat: null
      });
    } else {
      device.kind = 'mobile';
      device.name = name;
      device.deviceToken = hashDeviceToken(deviceToken);
      device.capabilities = capabilities;
      device.mobileSettings = mobileSettings;
    }
    await device.save();

    req.app.get('io')?.emit('device:update', safePublicDevice(device));
    await createEvent(req, {
      type: 'INFO',
      category: 'SYSTEM',
      message: `Mobile camera registered: ${name} (${deviceId})`,
      source: 'mobile',
      deviceId
    }).catch(() => {});

    res.json({
      ok: true,
      deviceId,
      deviceToken,
      device: safePublicDevice(device),
      serverTime: new Date().toISOString()
    });
  } catch (err) {
    console.error('[mobile-camera] register error:', err.message);
    res.status(500).json({ error: 'Registration failed.' });
  }
});

function sanitizeSettings(input, current = {}) {
  const out = { ...current };
  if (input.facingMode === 'user' || input.facingMode === 'environment') out.facingMode = input.facingMode;
  if (/^\d{3,4}x\d{3,4}$/.test(String(input.resolution || ''))) out.resolution = String(input.resolution);
  if ([15, 24, 30].includes(Number(input.frameRate))) out.frameRate = Number(input.frameRate);
  if (typeof input.motionEnabled === 'boolean') out.motionEnabled = input.motionEnabled;
  if (input.sensitivity != null) out.sensitivity = Math.min(100, Math.max(1, Number(input.sensitivity) || 50));
  if (input.pixelDiffThreshold != null) out.pixelDiffThreshold = Math.min(255, Math.max(1, Number(input.pixelDiffThreshold) || 28));
  if (input.minBlobArea != null) out.minBlobArea = Math.min(5000, Math.max(1, Number(input.minBlobArea) || 18));
  if (input.cooldownSec != null) out.cooldownSec = Math.min(300, Math.max(1, Number(input.cooldownSec) || 5));
  if (input.roi && typeof input.roi === 'object') {
    const r = input.roi;
    const keys = ['x', 'y', 'w', 'h'];
    if (keys.every(k => Number.isFinite(Number(r[k])))) {
      out.roi = {
        x: Math.min(1, Math.max(0, Number(r.x))),
        y: Math.min(1, Math.max(0, Number(r.y))),
        w: Math.min(1, Math.max(0.01, Number(r.w))),
        h: Math.min(1, Math.max(0.01, Number(r.h)))
      };
    }
  } else if (input.roi === null) {
    out.roi = null;
  }
  return out;
}

router.post('/heartbeat', authenticateDevice, async (req, res) => {
  try {
    const device = req.mobileDevice;
    if (!device) return res.status(404).json({ error: 'Device not registered.' });
    device.online = true;
    device.lastHeartbeat = new Date();
    await device.save();
    req.app.get('io')?.emit('device:update', safePublicDevice(device));
    res.json({ ok: true, deviceId: device.deviceId, online: true, serverTime: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: 'Heartbeat failed.' });
  }
});

router.post('/alert', authenticateDevice, parseMultipart, async (req, res) => {
  try {
    const device = req.mobileDevice;
    if (!device) return res.status(404).json({ error: 'Device not registered.' });

    let image = null;
    if (req.file) {
      if (req.file.size > MAX_SNAPSHOT_BYTES) return res.status(413).json({ error: 'Snapshot too large.' });
      const ext = detectImageExt(req.file.buffer);
      if (!ext) return res.status(400).json({ error: 'Snapshot content is not a valid image.' });
      image = await saveSnapshot(req.file.buffer, ext, device.deviceId);
    } else {
      const decoded = decodeSnapshotBody(req.body || {});
      if (decoded.error) return res.status(decoded.status || 400).json({ error: decoded.error });
      image = await saveSnapshot(decoded.buffer, decoded.ext, device.deviceId);
    }

    const body = req.body || {};
    const clientTimestamp = body.timestamp ? new Date(body.timestamp) : null;
    const confidence = body.confidence != null ? Number(body.confidence) : (body.score != null ? Number(body.score) : null);
    const message = cleanText(body.message, 200, `Motion detected by ${device.name}`);
    const payload = normalizeMotionPayload({
      deviceId: device.deviceId,
      type: body.type || 'WARN',
      category: body.category || 'MOTION',
      message,
      source: 'mobile',
      motionScore: Number.isFinite(confidence) ? confidence : null,
      timestamp: new Date(),
      metadata: {
        ...(body.metadata && typeof body.metadata === 'object' ? body.metadata : {}),
        ...(clientTimestamp && !Number.isNaN(clientTimestamp.getTime()) ? { clientTimestamp: clientTimestamp.toISOString() } : {}),
        deviceKind: 'mobile',
        trigger: 'phone-motion'
      }
    }, { deviceId: device.deviceId, source: 'mobile', message });

    device.online = true;
    device.lastHeartbeat = new Date();
    device.lastFrameAt = new Date();
    await device.save();
    req.app.get('io')?.emit('device:update', safePublicDevice(device));

    const result = await createMotionEvent(req, { payload, image });
    res.status(201).json({
      ok: true,
      event: result.event,
      triggered: result.triggered,
      relayResult: result.relayResult,
      serverTime: new Date().toISOString()
    });
  } catch (err) {
    console.error('[mobile-camera] alert error:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Alert failed.' });
  }
});

router.get('/:deviceId', optionalOperatorAuth, async (req, res) => {
  const device = req.mobileDevice || await loadDevice(getDeviceId(req));
  if (!device || device.kind !== 'mobile') return res.status(404).json({ error: 'Mobile camera not found.' });
  res.json({
    ok: true,
    device: safePublicDevice(device),
    online: Boolean(device.online) && !device.isStale(25000),
    serverTime: new Date().toISOString()
  });
});

router.patch('/:deviceId/settings', authenticateDevice, async (req, res) => {
  try {
    const device = req.mobileDevice;
    if (!device) return res.status(404).json({ error: 'Device not registered.' });
    device.mobileSettings = sanitizeSettings(req.body || {}, device.mobileSettings?.toObject?.() || {});
    if (req.body?.name) device.name = cleanText(req.body.name, 80, device.name);
    await device.save();
    req.app.get('io')?.emit('device:update', safePublicDevice(device));
    res.json({ ok: true, device: safePublicDevice(device) });
  } catch (err) {
    res.status(500).json({ error: 'Could not save settings.' });
  }
});

router.post('/:deviceId/disconnect', authenticateDevice, async (req, res) => {
  try {
    const device = req.mobileDevice;
    if (!device) return res.status(404).json({ error: 'Device not registered.' });
    device.online = false;
    await device.save();
    req.app.get('io')?.emit('device:update', safePublicDevice(device));
    await createEvent(req, {
      type: 'INFO',
      category: 'SYSTEM',
      message: `Mobile camera disconnected: ${device.name} (${device.deviceId})`,
      source: 'mobile',
      deviceId: device.deviceId
    }).catch(() => {});
    res.json({ ok: true, deviceId: device.deviceId, online: false });
  } catch (err) {
    res.status(500).json({ error: 'Disconnect failed.' });
  }
});

module.exports = router;
