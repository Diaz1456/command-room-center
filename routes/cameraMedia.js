const express = require('express');
const fs = require('fs');
const path = require('path');
const { requireAuth, requireCsrf } = require('../middleware/auth');
const { createEvent } = require('../services/eventService');

const router = express.Router();
const UPLOADS = path.join(__dirname, '..', 'uploads');

function safeName(part) {
  return String(part || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
}

function ensureUploads() {
  if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });
}

// Save a snapshot frame (data URL or raw JPEG) from receiver
router.post('/snapshot', requireAuth, requireCsrf, express.json({ limit: '8mb' }), async (req, res) => {
  try {
    ensureUploads();
    const { imageDataUrl, sourcePeerId, deviceId, label } = req.body || {};
    if (typeof imageDataUrl !== 'string' || !imageDataUrl.startsWith('data:image/')) {
      return res.status(400).json({ error: 'imageDataUrl is required.' });
    }
    const m = imageDataUrl.match(/^data:(image\/jpeg|image\/png);base64,(.+)$/);
    if (!m) return res.status(400).json({ error: 'Unsupported image format.' });
    const ext = m[1] === 'image/png' ? 'png' : 'jpg';
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length || buf.length > 6 * 1024 * 1024) return res.status(400).json({ error: 'Snapshot too large.' });

    const name = `mobile_${safeName(deviceId || 'mobile-cam')}_${Date.now()}.${ext}`;
    const filePath = path.join(UPLOADS, name);
    fs.writeFileSync(filePath, buf);
    const snapshotUrl = `/uploads/${name}`;

    const event = await createEvent(req, {
      type: 'INFO',
      category: 'CAMERA',
      message: `Mobile camera snapshot saved${label ? ` (${label})` : ''}`,
      source: 'operator',
      deviceId: safeName(deviceId || 'mobile-cam'),
      snapshotUrl,
      metadata: { sourcePeerId: sourcePeerId || null, size: buf.length, filename: name }
    });

    res.json({ ok: true, snapshotUrl, event });
  } catch (err) {
    console.error('[cameraMedia] snapshot error:', err.message);
    res.status(500).json({ error: 'Failed to save snapshot.' });
  }
});

// Save a recorded clip (webm) uploaded as raw body
router.post('/clip', requireAuth, requireCsrf, (req, res) => {
  try {
    ensureUploads();
    const sourcePeerId = safeName(req.query.sourcePeerId || 'mobile');
    const deviceId = safeName(req.query.deviceId || 'mobile-cam');
    const name = `clip_${deviceId}_${Date.now()}.webm`;
    const filePath = path.join(UPLOADS, name);
    const maxBytes = Number(process.env.MAX_CLIP_BYTES || 25 * 1024 * 1024); // 25MB
    let size = 0;
    const out = fs.createWriteStream(filePath, { flags: 'wx' });
    let aborted = false;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        req.destroy();
        out.destroy();
        try { fs.unlinkSync(filePath); } catch (_) {}
      }
    });
    req.pipe(out);

    out.on('finish', async () => {
      if (aborted) return;
      const clipUrl = `/uploads/${name}`;
      try {
        const event = await createEvent(req, {
          type: 'INFO',
          category: 'CAMERA',
          message: 'Mobile camera clip saved',
          source: 'operator',
          deviceId,
          snapshotUrl: clipUrl, // reuse field for media link
          metadata: { sourcePeerId, size, filename: name, mime: req.headers['content-type'] || 'video/webm' }
        });
        res.json({ ok: true, clipUrl, event });
      } catch (err) {
        console.error('[cameraMedia] clip event error:', err.message);
        res.status(500).json({ error: 'Clip saved but event logging failed.' });
      }
    });

    out.on('error', (err) => {
      if (aborted) return;
      console.error('[cameraMedia] clip write error:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Failed to save clip.' });
    });

    req.on('aborted', () => {
      aborted = true;
      out.destroy();
      try { fs.unlinkSync(filePath); } catch (_) {}
      if (!res.headersSent) res.status(413).json({ error: 'Clip too large or upload aborted.' });
    });
  } catch (err) {
    console.error('[cameraMedia] clip error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to save clip.' });
  }
});

module.exports = router;
