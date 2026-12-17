const SystemSettings = require('../models/SystemSettings');
const CameraSettings = require('../models/CameraSettings');

async function getSystemSettings() {
  let doc = await SystemSettings.findOne({ key: 'default' });
  if (!doc) {
    doc = await SystemSettings.create({ key: 'default' });
  }
  return doc;
}

async function updateSystemSettings(patch = {}) {
  const doc = await getSystemSettings();
  const allowed = ['relayTriggerSource', 'relayDebounceMs', 'retentionDays', 'retentionEnabled', 'retentionDryRunDefault', 'siteName'];
  for (const k of allowed) {
    if (patch[k] !== undefined) doc[k] = patch[k];
  }
  await doc.save();
  return doc;
}

async function getCameraSettings(deviceId) {
  let doc = await CameraSettings.findOne({ deviceId });
  if (!doc) {
    doc = await CameraSettings.create({ deviceId });
  }
  return doc;
}

async function updateCameraSettings(deviceId, patch = {}) {
  const doc = await getCameraSettings(deviceId);
  if (patch.resolution !== undefined) {
    const r = String(patch.resolution).toUpperCase();
    const allowed = ['QQVGA','HQVGA','QVGA','CIF','VGA','SVGA','XGA','SXGA','UXGA'];
    if (!allowed.includes(r)) throw Object.assign(new Error(`Invalid resolution. Allowed: ${allowed.join(', ')}`), { status: 400 });
    doc.resolution = r;
  }
  if (patch.jpegQuality !== undefined) {
    const q = Number(patch.jpegQuality);
    if (!Number.isFinite(q) || q < 10 || q > 63) throw Object.assign(new Error('jpegQuality must be 10-63'), { status: 400 });
    doc.jpegQuality = q;
  }
  if (patch.motionDetection && typeof patch.motionDetection === 'object') {
    doc.motionDetection = { ...(doc.motionDetection?.toObject?.() || doc.motionDetection || {}), ...patch.motionDetection };
    if (patch.motionDetection.zone && typeof patch.motionDetection.zone === 'object') {
      doc.motionDetection.zone = { ...(doc.motionDetection.zone?.toObject?.() || doc.motionDetection.zone || {}), ...patch.motionDetection.zone };
    }
  }
  await doc.save();
  return doc;
}

module.exports = { getSystemSettings, updateSystemSettings, getCameraSettings, updateCameraSettings };
