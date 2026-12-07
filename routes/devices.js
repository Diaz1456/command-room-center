const express = require('express');
const DeviceState = require('../models/DeviceState');
const DeviceCommand = require('../models/DeviceCommand');
const { createEvent } = require('../services/eventService');
const { sendRelayCommand, sendFlashCommand } = require('../services/esp32Service');

const router = express.Router();

function isLocalEsp32(device) {
  // On Render/cloud, the server cannot reach private LAN IPs reported by ESP32.
  const cloudMode = process.env.CLOUD_MODE === 'true' || process.env.RENDER === 'true' || process.env.RENDER_EXTERNAL_URL;
  if (cloudMode) return false;
  if (process.env.ESP32_DIRECT_MODE === 'cloud') return false;
  if (process.env.ESP32_DIRECT_MODE === 'lan') return true;

  const ip = (device?.ip || process.env.ESP32_IP || '').trim();
  if (!ip) return false;
  // Treat private LAN/local addresses as directly reachable by this server.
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

// GET /api/devices - list devices
router.get('/', async (req, res) => {
  const devices = await DeviceState.find().sort({ updatedAt: -1 });
  res.json(devices);
});

// GET /api/devices/:deviceId - get one
router.get('/:deviceId', async (req, res) => {
  const device = await getOrCreateDevice(req.params.deviceId);
  res.json(device);
});

// PATCH /api/devices/:deviceId - update metadata (ip, streamUrl, name)
router.patch('/:deviceId', async (req, res) => {
  const device = await getOrCreateDevice(req.params.deviceId);
  const allowed = ['name', 'ip', 'streamUrl', 'captureUrl', 'notes'];
  for (const k of allowed) {
    if (req.body[k] !== undefined) device[k] = req.body[k];
  }
  await device.save();
  req.app.get('io')?.emit('device:update', device);
  res.json(device);
});

// POST /api/devices/:deviceId/arm - arm/disarm
router.post('/:deviceId/arm', async (req, res) => {
  const device = await getOrCreateDevice(req.params.deviceId);
  const { armed } = req.body;
  if (typeof armed !== 'boolean') return res.status(400).json({ error: 'armed (boolean) is required' });

  device.armed = armed;
  await device.save();

  await createEvent(req, {
    type: armed ? 'INFO' : 'WARN',
    category: 'SYSTEM',
    message: `System ${armed ? 'ARMED' : 'DISARMED'} by operator`,
    source: 'operator',
    deviceId: device.deviceId,
    metadata: { armed }
  });

  req.app.get('io')?.emit('device:update', device);
  res.json(device);
});

// POST /api/devices/:deviceId/relay - control relay
router.post('/:deviceId/relay', async (req, res) => {
  const device = await getOrCreateDevice(req.params.deviceId);
  const { state, pulseMs, triggeredBy } = req.body || {};
  const action = (state || '').toLowerCase();

  if (!['on', 'off', 'pulse'].includes(action)) {
    return res.status(400).json({ error: 'state must be one of: on, off, pulse' });
  }

  const who = triggeredBy || 'operator';
  const duration = Math.min(Math.max(Number(pulseMs) || 3000, 250), 30000);

  // Optimistic state update for ON/OFF; pulse handled as ON then scheduled OFF
  if (action === 'on') {
    device.relay1.state = 'ON';
    device.relay1.lastChanged = new Date();
    device.relay1.triggeredBy = who;
  } else if (action === 'off') {
    device.relay1.state = 'OFF';
    device.relay1.lastChanged = new Date();
    device.relay1.triggeredBy = who;
  } else if (action === 'pulse') {
    device.relay1.state = 'ON';
    device.relay1.lastChanged = new Date();
    device.relay1.triggeredBy = `${who} (pulse ${duration}ms)`;
  }

  await device.save();

  const local = isLocalEsp32(device);
  let commandResult = { ok: false, queued: false, simulated: false };

  if (local) {
    // Direct LAN control (local server mode)
    if (action === 'pulse') {
      commandResult = await sendRelayCommand(device, { state: 'on' });
      // Schedule OFF
      setTimeout(async () => {
        try {
          const fresh = await DeviceState.findOne({ deviceId: device.deviceId });
          if (!fresh) return;
          await sendRelayCommand(fresh, { state: 'off' });
          fresh.relay1.state = 'OFF';
          fresh.relay1.lastChanged = new Date();
          fresh.relay1.triggeredBy = `${who} (pulse auto-off)`;
          await fresh.save();
          req.app.get('io')?.emit('device:update', fresh);
          await createEvent(req, {
            type: 'INFO',
            category: 'RELAY',
            message: `Relay 1 pulse completed (auto-off after ${duration}ms)`,
            source: who,
            deviceId: fresh.deviceId,
            metadata: { action: 'pulse_auto_off', durationMs: duration }
          });
        } catch (err) {
          console.error('[Relay] pulse auto-off failed:', err.message);
        }
      }, duration);
    } else {
      commandResult = await sendRelayCommand(device, { state: action });
    }
  } else {
    // Cloud mode (Render): queue command for relay controller (NodeMCU) to poll
    const relayDeviceId = process.env.RELAY_DEVICE_ID || device.relayDeviceId || 'nodemcu-relay-01';
    const cmd = await DeviceCommand.create({
      deviceId: relayDeviceId,
      type: 'RELAY',
      payload: { state: action, pulseMs: duration, target: 'relay1' },
      source: who,
      status: 'PENDING'
    });
    commandResult = { ok: true, queued: true, commandId: String(cmd._id), relayDeviceId };
  }

  await createEvent(req, {
    type: 'INFO',
    category: 'RELAY',
    message: `Relay 1 ${local ? 'commanded' : 'queued'} ${action.toUpperCase()}${action === 'pulse' ? ` (${duration}ms)` : ''} by ${who}`,
    source: who,
    deviceId: device.deviceId,
    metadata: { action, durationMs: action === 'pulse' ? duration : undefined, commandResult, mode: local ? 'direct-lan' : 'cloud-queue' }
  });

  req.app.get('io')?.emit('device:update', device);
  res.json({ device, commandResult });
});

// POST /api/devices/:deviceId/flash
router.post('/:deviceId/flash', async (req, res) => {
  const device = await getOrCreateDevice(req.params.deviceId);
  const { state } = req.body || {};
  if (!['on', 'off'].includes((state || '').toLowerCase())) {
    return res.status(400).json({ error: 'state must be "on" or "off"' });
  }
  const on = state.toLowerCase() === 'on';
  const local = isLocalEsp32(device);
  let commandResult;

  if (local) {
    commandResult = await sendFlashCommand(device, { state: on ? 'on' : 'off' });
  } else {
    const cmd = await DeviceCommand.create({
      deviceId: device.deviceId,
      type: 'FLASH',
      payload: { state: on ? 'on' : 'off' },
      source: 'operator',
      status: 'PENDING'
    });
    commandResult = { ok: true, queued: true, commandId: String(cmd._id) };
  }

  device.flashOn = on;
  await device.save();

  await createEvent(req, {
    type: 'INFO',
    category: 'CAMERA',
    message: `Flash LED ${local ? 'turned' : 'queued'} ${on ? 'ON' : 'OFF'}`,
    source: 'operator',
    deviceId: device.deviceId,
    metadata: { commandResult, mode: local ? 'direct-lan' : 'cloud-queue' }
  });

  req.app.get('io')?.emit('device:update', device);
  res.json({ device, commandResult });
});

module.exports = router;
