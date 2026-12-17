const mongoose = require('mongoose');

const CameraSettingsSchema = new mongoose.Schema(
  {
    deviceId: { type: String, required: true, unique: true, index: true },
    // Feature 1
    resolution: { type: String, default: 'VGA' }, // ESP32 frame size name
    jpegQuality: { type: Number, default: 12, min: 10, max: 63 },
    // Feature 3 (mobile motion detection config)
    motionDetection: {
      enabled: { type: Boolean, default: false },
      sensitivity: { type: Number, default: 45, min: 1, max: 100 }, // threshold 0-100 UI scale
      minChangedRatio: { type: Number, default: 0.015, min: 0.001, max: 1 },
      cooldownMs: { type: Number, default: 3000, min: 500, max: 60000 },
      recordClip: { type: Boolean, default: true },
      clipMs: { type: Number, default: 5000, min: 1000, max: 15000 },
      zone: {
        enabled: { type: Boolean, default: false },
        // normalized 0..1 rectangle relative to frame
        x: { type: Number, default: 0 },
        y: { type: Number, default: 0 },
        w: { type: Number, default: 1 },
        h: { type: Number, default: 1 }
      }
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('CameraSettings', CameraSettingsSchema);
