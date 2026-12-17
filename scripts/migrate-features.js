const mongoose = require('mongoose');
require('dotenv').config();

const SystemSettings = require('../models/SystemSettings');
const CameraSettings = require('../models/CameraSettings');
const DeviceCommand = require('../models/DeviceCommand');
const SecurityEvent = require('../models/SecurityEvent');

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is required');
  await mongoose.connect(uri);

  const system = await SystemSettings.findOneAndUpdate(
    { key: 'default' },
    { $setOnInsert: { key: 'default' } },
    { new: true, upsert: true }
  ).lean();

  const source = String(process.env.RELAY_TRIGGER_SOURCE || '').toLowerCase();
  if (['esp32', 'mobile', 'both', 'none'].includes(source) && source !== system.relayTriggerSource) {
    await SystemSettings.updateOne({ key: 'default' }, { $set: { relayTriggerSource: source } });
  }

  for (const deviceId of ['esp32-cam-01', 'mobile-cam-01']) {
    await CameraSettings.findOneAndUpdate({ deviceId }, { $setOnInsert: { deviceId } }, { new: true, upsert: true });
  }

  await Promise.all([
    DeviceCommand.init(),
    SecurityEvent.init(),
    SystemSettings.init(),
    CameraSettings.init()
  ]);

  const legacy = await SecurityEvent.updateMany(
    { status: { $exists: false } },
    { $set: { status: 'recorded', deletedAt: null, deleteReason: '' } }
  );

  console.log(JSON.stringify({
    ok: true,
    systemSettingsKey: system.key || 'default',
    relayTriggerSource: source || system.relayTriggerSource || 'esp32',
    legacyStatusBackfilled: legacy.modifiedCount || 0
  }, null, 2));
}

main()
  .then(async () => mongoose.disconnect())
  .catch(async (err) => {
    console.error(err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
