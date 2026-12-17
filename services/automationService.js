const AutomationRule = require('../models/AutomationRule');
const DeviceState = require('../models/DeviceState');
const DeviceCommand = require('../models/DeviceCommand');
const { createEvent } = require('./eventService');
const { sendRelayCommand } = require('./esp32Service');
const { getSystemSettings } = require('./settingsService');
const { sourceAllowed } = require('./relayService');

function isLocalEsp32(device) {
  const cloudMode = process.env.CLOUD_MODE === 'true' || process.env.RENDER === 'true' || process.env.RENDER_EXTERNAL_URL;
  if (cloudMode) return false;
  if (process.env.ESP32_DIRECT_MODE === 'cloud') return false;
  if (process.env.ESP32_DIRECT_MODE === 'lan') return true;

  const ip = (device?.ip || process.env.ESP32_IP || '').trim();
  if (!ip) return false;
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|127\.|localhost)/.test(ip);
}

/**
 * Evaluate automation rules against a newly created SecurityEvent.
 * Kept intentionally simple and deterministic for reliability.
 */
async function evaluateRules(req, event) {
  const rules = await AutomationRule.find({ enabled: true }).lean();
  const now = Date.now();
  const triggered = [];

  for (const rule of rules) {
    if (rule.trigger.eventType && rule.trigger.eventType !== event.type) continue;
    if (rule.trigger.category && rule.trigger.category !== 'ANY' && rule.trigger.category !== event.category) continue;

    const last = rule.lastTriggeredAt ? new Date(rule.lastTriggeredAt).getTime() : 0;
    if (rule.cooldownMs && now - last < rule.cooldownMs) continue;

    const device = await DeviceState.findOne({ deviceId: event.deviceId || 'esp32-cam-01' });
    if (!device) continue;

    const action = rule.action || {};
    const target = action.target || 'relay1';
    const durationMs = Number(action.durationMs || 10000);

    let commandResult = { ok: false, simulated: true };
    const local = isLocalEsp32(device);
    try {
      // Respect Feature 2 global relay-source setting.
      // Motion-driven events are governed by triggerRelay() in motionService; automation rules are admin-configured
      // and are blocked only when relay source is fully OFF.
      const settings = await getSystemSettings();
      const motionSourceBlocked = event?.category === 'MOTION' && (event?.source === 'esp32' || event?.source === 'mobile')
        ? !sourceAllowed(settings.relayTriggerSource, event.deviceId, 'motion')
        : false;
      if (settings.relayTriggerSource === 'none' || motionSourceBlocked) {
        await createEvent(req, {
          type: 'INFO',
          category: 'AUTOMATION',
          message: `Rule "${rule.name}" matched but relay source is OFF; no relay action taken`,
          source: 'automation',
          deviceId: device.deviceId,
          metadata: { ruleId: rule._id, eventId: event._id, actionType: action.type }
        });
        continue;
      }

      const relayDeviceId = process.env.RELAY_DEVICE_ID || device.relayDeviceId || 'nodemcu-relay-01';
      if (action.type === 'RELAY_ON') {
        if (local) {
          commandResult = await sendRelayCommand(device, { state: 'on' });
        } else {
          const cmd = await DeviceCommand.create({ deviceId: relayDeviceId, type: 'RELAY', payload: { state: 'on', target }, source: `rule:${rule.name}`, status: 'PENDING' });
          commandResult = { ok: true, queued: true, commandId: String(cmd._id), relayDeviceId };
        }
        device[target] = { ...device[target].toObject?.() || device[target], state: 'ON', lastChanged: new Date(), triggeredBy: `rule:${rule.name}` };
      } else if (action.type === 'RELAY_OFF') {
        if (local) {
          commandResult = await sendRelayCommand(device, { state: 'off' });
        } else {
          const cmd = await DeviceCommand.create({ deviceId: relayDeviceId, type: 'RELAY', payload: { state: 'off', target }, source: `rule:${rule.name}`, status: 'PENDING' });
          commandResult = { ok: true, queued: true, commandId: String(cmd._id), relayDeviceId };
        }
        device[target] = { ...device[target].toObject?.() || device[target], state: 'OFF', lastChanged: new Date(), triggeredBy: `rule:${rule.name}` };
      } else {
        // RELAY_PULSE
        if (local) {
          commandResult = await sendRelayCommand(device, { state: 'on' });
          device[target] = { ...device[target].toObject?.() || device[target], state: 'ON', lastChanged: new Date(), triggeredBy: `rule:${rule.name}` };
          await device.save();
          // schedule auto-off (best-effort, in-memory; also logged)
          setTimeout(async () => {
            try {
              const fresh = await DeviceState.findOne({ deviceId: device.deviceId });
              if (!fresh) return;
              await sendRelayCommand(fresh, { state: 'off' });
              fresh[target] = { ...fresh[target].toObject?.() || fresh[target], state: 'OFF', lastChanged: new Date(), triggeredBy: `rule:${rule.name}:auto-off` };
              await fresh.save();
              const io = req.app.get('io');
              if (io) io.emit('device:update', fresh);
              await createEvent(req, {
                type: 'INFO',
                category: 'AUTOMATION',
                message: `Rule "${rule.name}" auto-restored ${target} to OFF after ${durationMs}ms`,
                source: 'automation',
                deviceId: fresh.deviceId,
                metadata: { ruleId: rule._id, target, durationMs }
              });
            } catch (err) {
              console.error('[Automation] auto-off error:', err.message);
            }
          }, durationMs);
        } else {
          // Cloud mode: queue a single PULSE command for the NodeMCU relay controller.
          const cmd = await DeviceCommand.create({
            deviceId: relayDeviceId,
            type: 'RELAY',
            payload: { state: 'pulse', pulseMs: durationMs, target },
            source: `rule:${rule.name}`,
            status: 'PENDING'
          });
          commandResult = { ok: true, queued: true, commandId: String(cmd._id), relayDeviceId };
          device[target] = { ...device[target].toObject?.() || device[target], state: 'ON', lastChanged: new Date(), triggeredBy: `rule:${rule.name}` };
          await device.save();
          // Optimistic auto-off in UI/state after pulse duration (NodeMCU will perform actual pulse)
          setTimeout(async () => {
            try {
              const fresh = await DeviceState.findOne({ deviceId: device.deviceId });
              if (!fresh) return;
              fresh[target] = { ...fresh[target].toObject?.() || fresh[target], state: 'OFF', lastChanged: new Date(), triggeredBy: `rule:${rule.name}:auto-off` };
              await fresh.save();
              const io = req.app.get('io');
              if (io) io.emit('device:update', fresh);
            } catch (err) {
              console.error('[Automation] cloud auto-off state error:', err.message);
            }
          }, durationMs + 1500);
        }
      }

      if (action.type !== 'RELAY_PULSE') await device.save();

      await AutomationRule.updateOne({ _id: rule._id }, { $set: { lastTriggeredAt: new Date() } });

      const io = req.app.get('io');
      if (io) io.emit('device:update', device);

      const actionEvent = await createEvent(req, {
        type: 'INFO',
        category: 'AUTOMATION',
        message: `Rule "${rule.name}" executed ${action.type} on ${target}`,
        source: 'automation',
        deviceId: device.deviceId,
        metadata: { ruleId: rule._id, action, commandResult }
      });
      triggered.push({ rule: rule.name, action: action.type, eventId: actionEvent._id });
    } catch (err) {
      console.error('[Automation] rule execution failed:', err.message);
      await createEvent(req, {
        type: 'WARN',
        category: 'AUTOMATION',
        message: `Rule "${rule.name}" failed: ${err.message}`,
        source: 'automation',
        deviceId: event.deviceId,
        metadata: { ruleId: rule._id }
      });
    }
  }

  return triggered;
}

module.exports = { evaluateRules };
