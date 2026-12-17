const express = require('express');
const fs = require('fs');
const path = require('path');
const DeviceState = require('../models/DeviceState');
const DeviceCommand = require('../models/DeviceCommand');
const { createEvent } = require('../services/eventService');
const { evaluateRules } = require('../services/automationService');
const { normalizeMotionPayload, saveImageFromBase64, createMotionEvent } = require('../services/motionService');
const { getCameraSettings } = require('../services/settingsService');

const router = express.Router();

// Simple API key guard for ESP32 -> backend calls
function requireApiKey(req, res, next) {
  const configured = process.env.API_KEY;
  if (!configured) return next(); // allow in dev if not set
  const provided = req.header('x-api-key') || req.query.api_key;
  if (provided !== configured) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

async function getOrCreateDevice(deviceId) {
  let device = await DeviceState.findOne({ deviceId });
  if (!device) {
    device = await DeviceState.create({
      deviceId,
      ip: process.env.ESP32_IP || '',
      streamUrl: process.env.ESP32_STREAM_URL || (process.env.ESP32_IP ? `http://${process.env.ESP32_IP}:81/stream` : '')
    });
  }
  return device;
}

// POST /api/esp32/heartbeat
// Body: { deviceId, ip, rssi, uptimeSec, firmwareVersion, armed, relay1, streamPort }
router.post('/heartbeat', requireApiKey, async (req, res) => {
  const body = req.body || {};
  const deviceId = body.deviceId || 'esp32-cam-01';
  const device = await getOrCreateDevice(deviceId);

  const wasOffline = !device.online;
  device.online = true;
  device.lastHeartbeat = new Date();
  if (body.ip) device.ip = body.ip;
  if (body.firmwareVersion) device.firmwareVersion = body.firmwareVersion;
  if (typeof body.rssi === 'number') device.rssi = body.rssi;
  if (typeof body.uptimeSec === 'number') device.uptimeSec = body.uptimeSec;
  if (typeof body.armed === 'boolean') device.armed = body.armed;
  if (body.relay1 && typeof body.relay1 === 'object') {
    if (body.relay1.state) device.relay1.state = body.relay1.state;
  }
  // Derive URLs from reported IP when not explicitly configured
  if (body.ip && !device.streamUrl) {
    const port = body.streamPort || 81;
    device.streamUrl = `http://${body.ip}:${port}/stream`;
    device.captureUrl = `http://${body.ip}/capture`;
  }

  await device.save();
  req.app.get('io')?.emit('device:update', device);

  if (wasOffline) {
    await createEvent(req, {
      type: 'INFO',
      category: 'SYSTEM',
      message: `Device ${device.name} (${device.deviceId}) came online`,
      source: 'esp32',
      deviceId: device.deviceId,
      metadata: { ip: device.ip, rssi: device.rssi }
    });
  }

  res.json({ ok: true, deviceId: device.deviceId, armed: device.armed, relay1: device.relay1.state });
});

// POST /api/esp32/alert
// Body: { deviceId, type, category, message, snapshotBase64? }
router.post('/alert', requireApiKey, async (req, res) => {
  const body = req.body || {};
  const deviceId = body.deviceId || 'esp32-cam-01';
  const device = await getOrCreateDevice(deviceId);

  // Refresh heartbeat on alert too
  device.online = true;
  device.lastHeartbeat = new Date();
  await device.save();
  req.app.get('io')?.emit('device:update', device);

  const event = await createEvent(req, {
    type: body.type || 'WARN',
    category: body.category || 'MOTION',
    message: body.message || 'Alert received from ESP32',
    source: 'esp32',
    deviceId,
    metadata: {
      rssi: body.rssi,
      uptimeSec: body.uptimeSec,
      ...(body.metadata || {})
    }
  });

  // Run automation rules (e.g. CRITICAL -> relay ON)
  const triggered = await evaluateRules(req, event).catch(err => {
    console.error('[Automation] error:', err.message);
    return [];
  });

  res.status(201).json({ ok: true, eventId: event._id, triggeredRules: triggered });
});

// GET /api/esp32/config?deviceId=esp32-cam-01
// ESP32 polls on boot to restore persisted server-side settings (resolution/quality).
router.get('/config', requireApiKey, async (req, res) => {
  const deviceId = req.query.deviceId || 'esp32-cam-01';
  const cam = await getCameraSettings(deviceId);
  res.json({
    ok: true,
    deviceId,
    resolution: cam.resolution || 'VGA',
    jpegQuality: cam.jpegQuality ?? 12
  });
});

module.exports = router;


// GET /api/esp32/commands/next?deviceId=esp32-cam-01
// ESP32 polls this endpoint to receive pending commands (cloud/Render mode).
router.get('/commands/next', requireApiKey, async (req, res) => {
  const deviceId = req.query.deviceId || 'esp32-cam-01';
  const now = new Date();

  const cmd = await DeviceCommand.findOneAndUpdate(
    { deviceId, status: 'PENDING', $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
    { $set: { status: 'SENT', sentAt: now } },
    { sort: { createdAt: 1 }, new: true }
  ).lean();

  if (!cmd) return res.json({ ok: true, command: null });

  res.json({
    ok: true,
    command: {
      id: String(cmd._id),
      type: cmd.type,
      payload: cmd.payload || {}
    }
  });
});

// POST /api/esp32/commands/:id/ack
// ESP32 reports command execution result.
router.post('/commands/:id/ack', requireApiKey, async (req, res) => {
  const { ok, error, result, relay1, flashOn } = req.body || {};
  const cmd = await DeviceCommand.findById(req.params.id);
  if (!cmd) return res.status(404).json({ error: 'Command not found' });

  cmd.status = ok === false ? 'FAILED' : 'DONE';
  cmd.error = ok === false ? String(error || 'Command failed') : '';
  cmd.doneAt = new Date();
  await cmd.save();

  // Reconcile device state from command result (cloud mode)
  // Commands may be executed by a separate relay controller (NodeMCU).
  // Update both the reporting device and the main camera device's relay state.
  const device = await getOrCreateDevice(cmd.deviceId);
  const mainDeviceId = (cmd.payload && cmd.payload.cameraDeviceId) || process.env.MAIN_DEVICE_ID || 'esp32-cam-01';
  const mainDevice = (cmd.deviceId === mainDeviceId) ? device : await getOrCreateDevice(mainDeviceId);

  if (cmd.type === 'RELAY' && ok !== false) {
    const p = cmd.payload || {};
    const applyRelay = (targetDev) => {
      if (!targetDev.relay1) targetDev.relay1 = {};
      if (p.state === 'on') {
        targetDev.relay1.state = 'ON';
        targetDev.relay1.lastChanged = new Date();
        targetDev.relay1.triggeredBy = `${cmd.source} (ack)`;
      } else if (p.state === 'off') {
        targetDev.relay1.state = 'OFF';
        targetDev.relay1.lastChanged = new Date();
        targetDev.relay1.triggeredBy = `${cmd.source} (ack)`;
      } else if (p.state === 'pulse') {
        // pulse completed on device -> ends OFF
        targetDev.relay1.state = 'OFF';
        targetDev.relay1.lastChanged = new Date();
        targetDev.relay1.triggeredBy = `${cmd.source} (pulse complete)`;
      }
    };
    applyRelay(device);
    if (mainDevice._id.toString() !== device._id.toString()) applyRelay(mainDevice);
  }
  if (cmd.type === 'FLASH' && ok !== false) {
    const p = cmd.payload || {};
    if (p.state === 'on' || p.state === 'off') {
      device.flashOn = p.state === 'on';
      if (mainDevice._id.toString() !== device._id.toString()) mainDevice.flashOn = p.state === 'on';
    }
  }
  if (typeof relay1 === 'string') {
    device.relay1.state = relay1;
    if (mainDevice._id.toString() !== device._id.toString()) mainDevice.relay1.state = relay1;
  }
  if (typeof flashOn === 'boolean') {
    device.flashOn = flashOn;
    if (mainDevice._id.toString() !== device._id.toString()) mainDevice.flashOn = flashOn;
  }
  device.online = true;
  device.lastHeartbeat = new Date();
  await device.save();
  if (mainDevice._id.toString() !== device._id.toString()) {
    await mainDevice.save();
    req.app.get('io')?.emit('device:update', mainDevice);
  }
  req.app.get('io')?.emit('device:update', device);

  await createEvent(req, {
    type: ok === false ? 'WARN' : 'INFO',
    category: cmd.type === 'RELAY' ? 'RELAY' : (cmd.type === 'CAPTURE' ? 'CAMERA' : 'SYSTEM'),
    message: ok === false
      ? `ESP32 reported command ${cmd.type} failed: ${cmd.error}`
      : `ESP32 executed command ${cmd.type}`,
    source: 'esp32',
    deviceId: cmd.deviceId,
    metadata: { commandId: String(cmd._id), type: cmd.type, payload: cmd.payload, result: result || null }
  });

  req.app.get('io')?.emit('command:update', { id: String(cmd._id), status: cmd.status });
  res.json({ ok: true });
});

// POST /api/esp32/snapshot
// ESP32 uploads a JPEG snapshot (base64 in JSON or raw body) for cloud mode.
router.post('/snapshot', requireApiKey, express.json({ limit: '6mb' }), async (req, res) => {
  const body = req.body || {};
  const deviceId = body.deviceId || 'esp32-cam-01';
  const device = await getOrCreateDevice(deviceId);

  const imageBase64 = body.imageBase64 || body.jpegBase64;
  if (!imageBase64) return res.status(400).json({ error: 'imageBase64 is required' });

  const buffer = Buffer.from(String(imageBase64).replace(/^data:image\/\w+;base64,/, ''), 'base64');
  if (!buffer.length) return res.status(400).json({ error: 'Invalid image data' });

  const filename = `snap_${deviceId}_${Date.now()}.jpg`;
  const filepath = path.join(__dirname, '..', 'uploads', filename);
  fs.writeFileSync(filepath, buffer);
  const snapshotUrl = `/uploads/${filename}`;

  // Also update latest frame for near-live view on Render
  const latestPath = path.join(__dirname, '..', 'uploads', `latest_${deviceId}.jpg`);
  const tmpPath = `${latestPath}.tmp`;
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, latestPath);
  device.lastFrameAt = new Date();
  device.online = true;
  device.lastHeartbeat = new Date();
  await device.save();
  req.app.get('io')?.emit('device:update', device);

  const event = await createEvent(req, {
    type: 'INFO',
    category: 'CAMERA',
    message: body.message || 'Snapshot uploaded by ESP32',
    source: 'esp32',
    deviceId,
    snapshotUrl,
    metadata: { filename, size: buffer.length, uploaded: true }
  });

  res.json({ ok: true, snapshotUrl, eventId: String(event._id) });
});

// POST /api/esp32/frame
// ESP32 uploads periodic JPEG frames for cloud "live" view (Render mode).
router.post('/frame', requireApiKey, express.json({ limit: '6mb' }), async (req, res) => {
  const body = req.body || {};
  const deviceId = body.deviceId || 'esp32-cam-01';
  const device = await getOrCreateDevice(deviceId);

  const imageBase64 = body.imageBase64 || body.jpegBase64;
  if (!imageBase64) return res.status(400).json({ error: 'imageBase64 is required' });

  const buffer = Buffer.from(String(imageBase64).replace(/^data:image\/\w+;base64,/, ''), 'base64');
  if (!buffer.length) return res.status(400).json({ error: 'Invalid image data' });

  const latestPath = path.join(__dirname, '..', 'uploads', `latest_${deviceId}.jpg`);
  const tmpPath = `${latestPath}.tmp`;
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, latestPath);

  device.lastFrameAt = new Date();
  device.online = true;
  device.lastHeartbeat = new Date();
  if (body.rssi !== undefined) device.rssi = Number(body.rssi);
  if (body.uptimeSec !== undefined) device.uptimeSec = Number(body.uptimeSec);
  await device.save();

  // Emit lightweight update (throttled by client polling anyway)
  req.app.get('io')?.emit('frame:update', { deviceId, lastFrameAt: device.lastFrameAt });

  res.json({ ok: true, lastFrameAt: device.lastFrameAt });
});

// POST /api/esp32/motion
// ESP32 uploads a motion snapshot (saves image + creates event). Uses shared motion pipeline (same as mobile).
// Feature 2: server decides whether relay should trigger; response includes relay decision for firmware.
router.post('/motion', requireApiKey, express.json({ limit: '6mb' }), async (req, res) => {
  const body = req.body || {};
  const deviceId = body.deviceId || 'esp32-cam-01';
  const device = await getOrCreateDevice(deviceId);

  const imageBase64 = body.imageBase64 || body.jpegBase64;
  if (!imageBase64) return res.status(400).json({ error: 'imageBase64 is required' });

  // Refresh latest frame too
  const buffer = Buffer.from(String(imageBase64).replace(/^data:image\/\w+;base64,/, ''), 'base64');
  if (!buffer.length) return res.status(400).json({ error: 'Invalid image data' });
  const latestPath = path.join(__dirname, '..', 'uploads', `latest_${deviceId}.jpg`);
  const tmpPath = `${latestPath}.tmp`;
  fs.mkdirSync(path.dirname(latestPath), { recursive: true });
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, latestPath);

  device.lastFrameAt = new Date();
  device.online = true;
  device.lastHeartbeat = new Date();
  if (body.rssi !== undefined) device.rssi = Number(body.rssi);
  if (body.uptimeSec !== undefined) device.uptimeSec = Number(body.uptimeSec);
  await device.save();
  req.app.get('io')?.emit('device:update', device);

  const payload = normalizeMotionPayload({
    ...body,
    deviceId,
    source: 'esp32',
    category: body.category || 'MOTION',
    type: body.type || 'WARN',
    message: body.message || 'Motion detected by ESP32-CAM',
    metadata: { ...(body.metadata || {}), rssi: body.rssi, uptimeSec: body.uptimeSec, motion: true }
  }, { source: 'esp32', deviceId, message: 'Motion detected by ESP32-CAM' });

  const image = await saveImageFromBase64({ snapshotBase64: imageBase64, deviceId, prefix: 'motion' });
  const result = await createMotionEvent(req, {
    payload,
    image,
    clip: null,
    triggerRelayOnMotion: true
  });

  const relayDecision = result.relayResult;
  const shouldTriggerRelay = !!(relayDecision && relayDecision.ok && relayDecision.triggered);

  res.status(201).json({
    ok: true,
    eventId: String(result.event._id),
    snapshotUrl: result.event.snapshotUrl || image?.imageUrl || '',
    thumbnailUrl: result.event.thumbnailUrl || image?.thumbnailUrl || '',
    triggeredRules: result.triggered,
    relay: relayDecision,
    triggerRelay: shouldTriggerRelay // firmware uses this when RELAY_SERVER_DECIDES is enabled
  });
});
