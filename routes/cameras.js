const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const DeviceState = require('../models/DeviceState');
const DeviceCommand = require('../models/DeviceCommand');
const { requireAuth, requireCsrf } = require('../middleware/auth');
const { getCameraSettings, updateCameraSettings, getSystemSettings } = require('../services/settingsService');
const { createEvent } = require('../services/eventService');
const { normalizeMotionPayload, saveUploadedImageFile, saveUploadedClipFile, createMotionEvent } = require('../services/motionService');
const { absUploadPath, safeName } = require('../services/mediaService');

const router = express.Router();

// ---------- multer for mobile motion uploads ----------
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(__dirname, '..', 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const deviceId = safeName(req.params.id || 'mobile-cam');
    const ext = (path.extname(file.originalname || '').toLowerCase() || (file.mimetype === 'video/webm' ? '.webm' : '.jpg')).replace(/[^a-z0-9.]/g, '');
    const prefix = file.fieldname === 'clip' ? 'clip_mobile' : 'motion_mobile';
    cb(null, `${prefix}_${deviceId}_${Date.now()}_${Math.random().toString(16).slice(2,8)}${ext || '.bin'}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: Number(process.env.MAX_MOTION_UPLOAD_BYTES || 30 * 1024 * 1024) },
  fileFilter: (req, file, cb) => {
    const ok = /^(image\/jpeg|image\/png|image\/webp|video\/webm|video\/mp4|application\/octet-stream)$/.test(file.mimetype);
    cb(ok ? null : new Error('Unsupported upload type'), ok);
  }
});

function isLocalEsp32(device) {
  const cloudMode = process.env.CLOUD_MODE === 'true' || process.env.RENDER === 'true' || process.env.RENDER_EXTERNAL_URL;
  if (cloudMode) return false;
  if (process.env.ESP32_DIRECT_MODE === 'cloud') return false;
  if (process.env.ESP32_DIRECT_MODE === 'lan') return true;
  const ip = (device?.ip || process.env.ESP32_IP || '').trim();
  if (!ip) return false;
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|127\.|localhost)/.test(ip);
}

async function getOrCreateDevice(deviceId = 'esp32-cam-01') {
  let device = await DeviceState.findOne({ deviceId });
  if (!device) {
    device = await DeviceState.create({
      deviceId,
      ip: process.env.ESP32_IP || '',
      streamUrl: process.env.ESP32_STREAM_URL || (process.env.ESP32_IP ? `http://${process.env.ESP32_IP}:81/stream` : ''),
      captureUrl: process.env.ESP32_IP ? `http://${process.env.ESP32_IP}/capture` : ''
    });
  }
  return device;
}

// POST /api/cameras/:id/esp32/resolution
// Proxies to ESP32 in LAN mode, or queues command in cloud mode.
router.post('/:id/esp32/resolution', requireAuth, requireCsrf, async (req, res) => {
  const deviceId = req.params.id;
  const body = req.body || {};
  const requested = body.frameSize || body.resolution;
  const requestedQuality = body.quality !== undefined ? body.quality : body.jpegQuality;
  const jpeg = body.jpeg;
  const allowed = ['QQVGA','HQVGA','QVGA','CIF','VGA','SVGA','XGA','SXGA','UXGA'];
  const fsName = String(requested || '').toUpperCase();
  if (!allowed.includes(fsName)) {
    return res.status(400).json({ error: `Invalid resolution. Allowed: ${allowed.join(', ')}` });
  }
  const q = requestedQuality === undefined ? undefined : Number(requestedQuality);
  if (q !== undefined && (!Number.isFinite(q) || q < 10 || q > 63)) {
    return res.status(400).json({ error: 'quality must be a number between 10 and 63' });
  }

  const device = await getOrCreateDevice(deviceId);
  const settings = await updateCameraSettings(deviceId, { resolution: fsName, jpegQuality: q ?? (await getCameraSettings(deviceId)).jpegQuality });
  const local = isLocalEsp32(device);

  if (local) {
    const ip = (device.ip || process.env.ESP32_IP || '').trim();
    if (!ip) return res.status(503).json({ error: 'ESP32 IP not configured' });
    const base = ip.startsWith('http') ? ip : `http://${ip}`;
    const url = `${base}/setResolution`;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const query = new URLSearchParams({ resolution: fsName, quality: String(q ?? settings.jpegQuality), persist: jpeg === false ? 'false' : 'true' });
      const upstream = await fetch(`${url}?${query.toString()}`, {
        method: 'GET',
        headers: { 'X-API-Key': process.env.API_KEY || '', 'Accept': 'application/json' },
        signal: controller.signal
      });
      clearTimeout(timeout);
      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        return res.status(upstream.status).json({ error: data.error || 'ESP32 rejected resolution change', detail: data, queued: false });
      }
      const applied = { frameSize: data.resolution || fsName, quality: data.jpegQuality ?? q ?? settings.jpegQuality };
      await createEvent(req, {
        type: 'INFO', category: 'CAMERA', source: 'operator', deviceId,
        message: `ESP32 resolution changed to ${applied.frameSize} (q=${applied.quality})`,
        metadata: { requested: { resolution: fsName, jpegQuality: q }, applied, mode: 'direct-lan' }
      });
      return res.json({ ok: true, mode: 'direct-lan', requested: { resolution: fsName, jpegQuality: q }, applied, settings, upstream: data });
    } catch (err) {
      return res.status(502).json({ error: 'Failed to reach ESP32', detail: err.message, mode: 'direct-lan' });
    }
  }

  // Cloud mode: queue command for ESP32 to poll
  const cmd = await DeviceCommand.create({
    deviceId,
    type: 'SET_RESOLUTION',
    payload: { resolution: fsName, jpegQuality: q ?? settings.jpegQuality },
    source: 'operator',
    status: 'PENDING'
  });

  await createEvent(req, {
    type: 'INFO', category: 'CAMERA', source: 'operator', deviceId,
    message: `ESP32 resolution change queued: ${fsName} (q=${q ?? settings.jpegQuality})`,
    metadata: { requested: { resolution: fsName, jpegQuality: q ?? settings.jpegQuality }, commandId: String(cmd._id), mode: 'cloud-queue' }
  });

  res.json({
    ok: true,
    mode: 'cloud-queue',
    queued: true,
    commandId: String(cmd._id),
    requested: { resolution: fsName, jpegQuality: q ?? settings.jpegQuality },
    settings,
    note: 'Command queued. ESP32 will apply it on next command poll/reboot config fetch.'
  });
});

// GET /api/cameras/:id/settings (convenience)
router.get('/:id/settings', requireAuth, async (req, res) => {
  const settings = await getCameraSettings(req.params.id);
  const device = await DeviceState.findOne({ deviceId: req.params.id }).lean();
  const system = await getSystemSettings();
  res.json({ settings, device, relayTriggerSource: system.relayTriggerSource });
});

// POST /api/cameras/:id/motion
// Shared motion upload endpoint (mobile uses multipart; ESP32 can also post JSON/base64).
router.post('/:id/motion', requireAuth, requireCsrf, upload.fields([{ name: 'image', maxCount: 1 }, { name: 'clip', maxCount: 1 }]), async (req, res) => {
  try {
    const deviceId = req.params.id;
    const body = req.body || {};
    let metadata = {};
    try { metadata = body.metadata ? JSON.parse(body.metadata) : {}; } catch (_) { metadata = {}; }

    const payload = normalizeMotionPayload({
      ...body,
      deviceId,
      source: body.source || (String(deviceId).startsWith('mobile') ? 'mobile' : 'esp32'),
      message: body.message || `Motion detected on ${deviceId}`,
      metadata: { ...metadata, userAgent: req.headers['user-agent'] || '' }
    }, { source: String(deviceId).startsWith('mobile') ? 'mobile' : 'esp32' });

    const imageFile = req.files?.image?.[0] || null;
    const clipFile = req.files?.clip?.[0] || null;

    // Also support base64 JSON fallback
    let image = null;
    if (imageFile) {
      image = await saveUploadedImageFile(imageFile, { deviceId, prefix: 'motion' });
    } else if (body.snapshotBase64) {
      const { saveImageFromBase64 } = require('../services/motionService');
      image = await saveImageFromBase64({ snapshotBase64: body.snapshotBase64, deviceId, prefix: 'motion' });
    }

    let clip = null;
    if (clipFile) {
      clip = await saveUploadedClipFile(clipFile);
    }

    if (!image && !clip) {
      return res.status(400).json({ error: 'No image or clip provided' });
    }

    const result = await createMotionEvent(req, {
      payload,
      image,
      clip,
      triggerRelayOnMotion: true
    });

    res.status(201).json({
      ok: true,
      event: result.event,
      triggeredRules: result.triggered,
      relay: result.relayResult
    });
  } catch (err) {
    console.error('[camera motion] error:', err);
    res.status(err.status || 500).json({ error: err.message || 'Motion upload failed' });
  }
});

module.exports = router;
