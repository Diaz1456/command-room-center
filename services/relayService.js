const DeviceState = require('../models/DeviceState');
const DeviceCommand = require('../models/DeviceCommand');
const { getSystemSettings } = require('./settingsService');
const { createEvent } = require('./eventService');
const { sendRelayCommand } = require('./esp32Service');

function isLocalEsp32(device) {
  const cloudMode = process.env.CLOUD_MODE === 'true' || process.env.RENDER === 'true' || process.env.RENDER_EXTERNAL_URL;
  if (cloudMode) return false;
  if (process.env.ESP32_DIRECT_MODE === 'cloud') return false;
  if (process.env.ESP32_DIRECT_MODE === 'lan') return true;
  const ip = (device?.ip || process.env.ESP32_IP || '').trim();
  if (!ip) return false;
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|127\.|localhost)/.test(ip);
}

function sourceAllowed(sourceSetting, cameraId, sourceType = 'motion') {
  // Manual/operator actions are not blocked by motion-source selection.
  if (sourceType === 'operator' || sourceType === 'automation' || sourceType === 'system') return sourceSetting !== 'none' ? true : (sourceType === 'operator');
  // Motion-origin events: enforce selected camera source.
  if (sourceSetting === 'none') return false;
  if (sourceSetting === 'both') return cameraId === 'esp32-cam-01' || String(cameraId).startsWith('mobile');
  if (sourceSetting === 'esp32') return cameraId === 'esp32-cam-01';
  if (sourceSetting === 'mobile') return String(cameraId).startsWith('mobile');
  return false;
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

/**
 * Single relay trigger service.
 * @param {object} req - express req (for io + event logging)
 * @param {object} opts
 * @param {string} opts.reason
 * @param {string} opts.cameraId
 * @param {string} opts.source  - 'esp32' | 'mobile' | 'automation' | 'operator'
 * @param {string} [opts.action='pulse'] - 'on'|'off'|'pulse'
 * @param {number} [opts.durationMs]
 */
async function triggerRelay(req, opts) {
  const reason = opts.reason || 'motion';
  const cameraId = opts.cameraId || 'esp32-cam-01';
  const source = opts.source || 'system';
  const action = (opts.action || 'pulse').toLowerCase();
  const durationMs = Math.min(Math.max(Number(opts.durationMs || 5000), 250), 30000);

  const settings = await getSystemSettings();
  const enforceSource = opts.enforceSource !== undefined ? !!opts.enforceSource : (source === 'esp32' || source === 'mobile' || source === 'motion');
  const allowed = enforceSource ? sourceAllowed(settings.relayTriggerSource, cameraId, 'motion') : sourceAllowed(settings.relayTriggerSource, cameraId, source);

  if (!allowed) {
    return { ok: false, skipped: true, reason: 'source_not_allowed', relayTriggerSource: settings.relayTriggerSource };
  }

  const now = Date.now();
  const last = settings.lastRelayTriggerAt ? settings.lastRelayTriggerAt.getTime() : 0;
  const debounceMs = Number(settings.relayDebounceMs || 3000);
  if (now - last < debounceMs) {
    return { ok: false, skipped: true, reason: 'debounced', retryAfterMs: debounceMs - (now - last), relayTriggerSource: settings.relayTriggerSource };
  }

  const device = await getOrCreateDevice('esp32-cam-01'); // relay state tracked on primary device
  const relayDeviceId = process.env.RELAY_DEVICE_ID || device.relayDeviceId || 'nodemcu-relay-01';
  const local = isLocalEsp32(device);

  let commandResult = { ok: false, queued: false, simulated: false };
  if (local) {
    if (action === 'pulse') {
      commandResult = await sendRelayCommand(device, { state: 'on' });
      setTimeout(async () => {
        try {
          const fresh = await DeviceState.findOne({ deviceId: device.deviceId });
          if (!fresh) return;
          await sendRelayCommand(fresh, { state: 'off' });
          fresh.relay1.state = 'OFF';
          fresh.relay1.lastChanged = new Date();
          fresh.relay1.triggeredBy = `${source}:${cameraId} (pulse auto-off)`;
          await fresh.save();
          req?.app?.get('io')?.emit('device:update', fresh);
        } catch (err) {
          console.error('[RelayService] auto-off failed:', err.message);
        }
      }, durationMs);
    } else {
      commandResult = await sendRelayCommand(device, { state: action });
    }
  } else {
    const cmd = await DeviceCommand.create({
      deviceId: relayDeviceId,
      type: 'RELAY',
      payload: { state: action, pulseMs: durationMs, target: 'relay1', reason, cameraId, source },
      source: `${source}:${cameraId}`,
      status: 'PENDING'
    });
    commandResult = { ok: true, queued: true, commandId: String(cmd._id), relayDeviceId };
  }

  // optimistic relay state
  if (action === 'on' || action === 'pulse') {
    device.relay1.state = 'ON';
    device.relay1.lastChanged = new Date();
    device.relay1.triggeredBy = `${source}:${cameraId}${action === 'pulse' ? ` (pulse ${durationMs}ms)` : ''}`;
    await device.save();
    if (action === 'pulse' && !local) {
      setTimeout(async () => {
        try {
          const fresh = await DeviceState.findOne({ deviceId: device.deviceId });
          if (!fresh) return;
          fresh.relay1.state = 'OFF';
          fresh.relay1.lastChanged = new Date();
          fresh.relay1.triggeredBy = `${source}:${cameraId} (pulse auto-off)`;
          await fresh.save();
          req?.app?.get('io')?.emit('device:update', fresh);
        } catch (_) {}
      }, durationMs + 1500);
    }
  } else if (action === 'off') {
    device.relay1.state = 'OFF';
    device.relay1.lastChanged = new Date();
    device.relay1.triggeredBy = `${source}:${cameraId}`;
    await device.save();
  }

  settings.lastRelayTriggerAt = new Date();
  settings.lastRelayTriggerBy = `${source}:${cameraId}`;
  await settings.save();

  await createEvent(req, {
    type: 'INFO',
    category: 'RELAY',
    message: `Relay ${action.toUpperCase()} triggered by ${source} (${cameraId}) - ${reason}`,
    source,
    deviceId: 'esp32-cam-01',
    metadata: { reason, cameraId, triggerSourceSetting: settings.relayTriggerSource, action, durationMs, commandResult, relayDeviceId }
  });

  req?.app?.get('io')?.emit('device:update', device);
  return { ok: true, triggered: true, action, durationMs, cameraId, source, relayTriggerSource: settings.relayTriggerSource, commandResult };
}

module.exports = { triggerRelay, sourceAllowed, getOrCreateDevice };
