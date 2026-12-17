const mongoose = require('mongoose');

const DeviceCommandSchema = new mongoose.Schema(
  {
    deviceId: { type: String, default: 'esp32-cam-01', index: true },
    type: { type: String, enum: ['RELAY', 'FLASH', 'CAPTURE', 'PING', 'SET_RESOLUTION'], required: true },
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['PENDING', 'SENT', 'DONE', 'FAILED'], default: 'PENDING', index: true },
    source: { type: String, default: 'operator' },
    error: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
    sentAt: { type: Date, default: null },
    doneAt: { type: Date, default: null },
    expiresAt: { type: Date, default: () => new Date(Date.now() + 5 * 60 * 1000) }
  },
  { timestamps: true }
);

DeviceCommandSchema.index({ deviceId: 1, status: 1, createdAt: 1 });

module.exports = mongoose.model('DeviceCommand', DeviceCommandSchema);
