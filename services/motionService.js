const path = require('path');
const SecurityEvent = require('../models/SecurityEvent');
const { createEvent } = require('./eventService');
const { evaluateRules } = require('./automationService');
const { triggerRelay } = require('./relayService');
const { ensureUploads, saveBuffer, saveThumbnailFromJpeg, absUploadPath, safeName } = require('./mediaService');

function normalizeMotionPayload(body = {}, defaults = {}) {
  return {
    deviceId: body.deviceId || defaults.deviceId || 'esp32-cam-01',
    type: body.type || 'WARN',
    category: body.category || 'MOTION',
    message: body.message || defaults.message || 'Motion detected',
    source: body.source || defaults.source || 'esp32',
    motionScore: body.motionScore != null ? Number(body.motionScore) : (body.score != null ? Number(body.score) : null),
    timestamp: body.timestamp ? new Date(body.timestamp) : new Date(),
    metadata: {
      ...(defaults.metadata || {}),
      ...(body.metadata || {})
    }
  };
}

async function saveImageFromBase64({ snapshotBase64, deviceId, prefix = 'motion' }) {
  if (!snapshotBase64 || typeof snapshotBase64 !== 'string') return null;
  const clean = snapshotBase64.replace(/^data:image\/\w+;base64,/, '');
  const buf = Buffer.from(clean, 'base64');
  if (!buf.length) return null;
  const maxBytes = Number(process.env.MAX_SNAPSHOT_BYTES || 200 * 1024);
  const finalBuf = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf; // should already be sized; defensive
  if (buf.length > maxBytes) {
    // too large - reject rather than store corrupt jpeg
    const err = new Error('snapshot too large');
    err.status = 413;
    throw err;
  }
  const saved = saveBuffer(finalBuf, { prefix, ext: 'jpg', deviceId });
  const thumb = await saveThumbnailFromJpeg(saved.filePath, { width: 320, quality: 60 });
  return {
    imagePath: saved.filePath,
    imageUrl: saved.url,
    thumbnailPath: thumb?.filePath || '',
    thumbnailUrl: thumb?.url || '',
    size: saved.size
  };
}

async function saveUploadedImageFile(file, { deviceId, prefix = 'motion' }) {
  if (!file) return null;
  // multer already saved to disk; normalize into our metadata shape
  const thumb = await saveThumbnailFromJpeg(file.path, { width: 320, quality: 60 });
  return {
    imagePath: file.path,
    imageUrl: `/uploads/${path.basename(file.path)}`,
    thumbnailPath: thumb?.filePath || '',
    thumbnailUrl: thumb?.url || '',
    size: file.size
  };
}

async function saveUploadedClipFile(file) {
  if (!file) return null;
  return {
    clipPath: file.path,
    clipUrl: `/uploads/${path.basename(file.path)}`,
    clipSize: file.size
  };
}

async function createMotionEvent(req, {
  payload,
  image,   // {imagePath,imageUrl,thumbnailPath,thumbnailUrl,size}
  clip,    // {clipPath,clipUrl,clipSize}
  triggerRelayOnMotion = true
}) {
  ensureUploads();
  const event = await createEvent(req, {
    type: payload.type,
    category: payload.category,
    message: payload.message,
    source: payload.source,
    deviceId: payload.deviceId,
    snapshotUrl: image?.imageUrl || image?.thumbnailUrl || '',
    metadata: {
      ...payload.metadata,
      motionScore: payload.motionScore,
      imageUrl: image?.imageUrl || '',
      thumbnailUrl: image?.thumbnailUrl || '',
      clipUrl: clip?.clipUrl || '',
      fileSize: image?.size || null,
      clipSize: clip?.clipSize || null
    }
  });

  // Patch motion-specific fields onto the saved event
  event.imagePath = image?.imagePath || '';
  event.imageUrl = image?.imageUrl || '';
  event.thumbnailPath = image?.thumbnailPath || '';
  event.thumbnailUrl = image?.thumbnailUrl || '';
  event.clipPath = clip?.clipPath || '';
  event.clipUrl = clip?.clipUrl || '';
  event.motionScore = payload.motionScore;
  event.status = 'recorded';
  event.timestamp = payload.timestamp || event.timestamp;
  if (image?.imageUrl && !event.snapshotUrl) event.snapshotUrl = image.imageUrl;
  await event.save();

  // Evaluate automation rules (existing behavior)
  const triggered = await evaluateRules(req, event).catch(err => {
    console.error('[motion] evaluateRules error:', err.message);
    return [];
  });

  // Feature 2: server-side relay decision (mobile/esp32 source-aware)
  let relayResult = null;
  if (triggerRelayOnMotion && payload.category === 'MOTION') {
    relayResult = await triggerRelay(req, {
      reason: payload.message || 'motion detected',
      cameraId: payload.deviceId,
      source: payload.source === 'mobile' ? 'mobile' : 'esp32',
      action: 'pulse',
      durationMs: 5000,
      enforceSource: true
    }).catch(err => {
      console.error('[motion] triggerRelay error:', err.message);
      return { ok: false, error: err.message };
    });
  }

  return { event, triggered, relayResult };
}

module.exports = {
  normalizeMotionPayload,
  saveImageFromBase64,
  saveUploadedImageFile,
  saveUploadedClipFile,
  createMotionEvent
};
