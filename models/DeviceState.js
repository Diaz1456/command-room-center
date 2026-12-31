const mongoose = require('mongoose');

const RelaySchema = new mongoose.Schema(
  {
    name: { type: String, default: 'Relay 1' },
    state: { type: String, enum: ['ON', 'OFF'], default: 'OFF' },
    lastChanged: { type: Date, default: Date.now },
    triggeredBy: { type: String, default: 'system' }
  },
  { _id: false }
);

const DeviceStateSchema = new mongoose.Schema(
  {
    deviceId: { type: String, unique: true, default: 'esp32-cam-01' },
    kind: { type: String, enum: ['esp32', 'mobile'], default: 'esp32', index: true },
    name: { type: String, default: 'AEGIS-CAM-01' },
    deviceToken: { type: String, default: null, select: false },
    capabilities: {
      motion: { type: Boolean, default: false },
      facing: { type: [String], default: [] },
      resolution: { type: [String], default: [] }
    },
    mobileSettings: {
      facingMode: { type: String, enum: ['user', 'environment'], default: 'environment' },
      resolution: { type: String, default: '1280x720' },
      frameRate: { type: Number, default: 30 },
      motionEnabled: { type: Boolean, default: true },
      sensitivity: { type: Number, default: 50 },
      pixelDiffThreshold: { type: Number, default: 28 },
      minBlobArea: { type: Number, default: 18 },
      cooldownSec: { type: Number, default: 5 },
      roi: { type: mongoose.Schema.Types.Mixed, default: null }
    },
    ip: { type: String, default: '' },
    streamUrl: { type: String, default: '' },
    captureUrl: { type: String, default: '' },
    online: { type: Boolean, default: false },
    lastHeartbeat: { type: Date, default: null },
    armed: { type: Boolean, default: true },
    flashOn: { type: Boolean, default: false },
    relay1: { type: RelaySchema, default: () => ({}) },
    relayDeviceId: { type: String, default: 'nodemcu-relay-01' },
    firmwareVersion: { type: String, default: '' },
    rssi: { type: Number, default: null },
    uptimeSec: { type: Number, default: null },
    lastFrameAt: { type: Date, default: null },
    notes: { type: String, default: '' }
  },
  { timestamps: true }
);

DeviceStateSchema.index({ kind: 1, lastHeartbeat: -1 });
DeviceStateSchema.index({ timestamp: -1 });

DeviceStateSchema.methods.isStale = function (thresholdMs = 30000) {
  if (!this.lastHeartbeat) return true;
  return Date.now() - new Date(this.lastHeartbeat).getTime() > thresholdMs;
};

module.exports = mongoose.model('DeviceState', DeviceStateSchema);
