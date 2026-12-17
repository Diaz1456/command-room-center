const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UPLOADS = path.join(__dirname, '..', 'uploads');

function ensureUploads() {
  if (!fs.existsSync(UPLOADS)) fs.mkdirSync(UPLOADS, { recursive: true });
}

function safeName(part) {
  return String(part || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'file';
}

function publicUrlFor(filePath) {
  if (!filePath) return '';
  const name = path.basename(filePath);
  return `/uploads/${name}`;
}

function absUploadPath(filename) {
  ensureUploads();
  return path.join(UPLOADS, filename);
}

function saveBuffer(buffer, { prefix = 'file', ext = 'jpg', deviceId = 'device' } = {}) {
  ensureUploads();
  const name = `${safeName(prefix)}_${safeName(deviceId)}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${safeName(ext)}`;
  const filePath = absUploadPath(name);
  fs.writeFileSync(filePath, buffer);
  return { filePath, filename: name, url: publicUrlFor(filePath), size: buffer.length };
}

async function saveThumbnailFromJpeg(sourcePath, { width = 320, quality = 60 } = {}) {
  try {
    // sharp is optional at runtime in some environments; fail softly
    const sharp = require('sharp');
    if (!sourcePath || !fs.existsSync(sourcePath)) return null;
    const parsed = path.parse(sourcePath);
    const thumbName = `${parsed.name}_thumb.jpg`;
    const thumbPath = path.join(parsed.dir, thumbName);
    await sharp(sourcePath)
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .jpeg({ quality, mozjpeg: true })
      .toFile(thumbPath);
    const st = fs.statSync(thumbPath);
    return { filePath: thumbPath, filename: thumbName, url: publicUrlFor(thumbPath), size: st.size };
  } catch (err) {
    console.warn('[media] thumbnail generation skipped:', err.message);
    return null;
  }
}

async function deleteMediaFiles(paths = []) {
  let freedBytes = 0;
  let missing = 0;
  for (const p of paths) {
    if (!p) continue;
    try {
      if (!fs.existsSync(p)) { missing++; continue; }
      const st = fs.statSync(p);
      freedBytes += st.size || 0;
      fs.unlinkSync(p);
    } catch (err) {
      if (err && err.code === 'ENOENT') { missing++; continue; }
      throw err;
    }
  }
  return { freedBytes, missing };
}

function statSize(p) {
  try { return fs.existsSync(p) ? fs.statSync(p).size : 0; } catch (_) { return 0; }
}

function isFileRecent(p, seconds = 60) {
  try {
    if (!p || !fs.existsSync(p)) return false;
    const st = fs.statSync(p);
    return (Date.now() - st.mtimeMs) < seconds * 1000;
  } catch (_) {
    return false;
  }
}

module.exports = {
  UPLOADS,
  ensureUploads,
  safeName,
  publicUrlFor,
  absUploadPath,
  saveBuffer,
  saveThumbnailFromJpeg,
  deleteMediaFiles,
  statSize,
  isFileRecent
};
