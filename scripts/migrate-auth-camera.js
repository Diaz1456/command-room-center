/**
 * MongoDB "migration" for auth + camera sessions.
 * - Ensures indexes for User and CameraSession
 * - Optionally creates an admin user if ADMIN_PASSWORD is set and no admin exists
 *
 * Usage:
 *   node scripts/migrate-auth-camera.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const CameraSession = require('../models/CameraSession');

async function main() {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/aegis_command';
  await mongoose.connect(uri);
  console.log('[migrate] connected');

  await User.syncIndexes();
  await CameraSession.syncIndexes();
  console.log('[migrate] indexes synced (User, CameraSession)');

  const username = (process.env.ADMIN_USERNAME || 'admin').toLowerCase().trim();
  const existing = await User.findOne({ username });
  if (!existing && process.env.ADMIN_PASSWORD) {
    const passwordHash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
    await User.create({
      username,
      email: (process.env.ADMIN_EMAIL || '').toLowerCase().trim(),
      passwordHash,
      role: 'admin'
    });
    console.log(`[migrate] admin user created: ${username}`);
  } else if (existing) {
    console.log(`[migrate] admin user exists: ${username}`);
  } else {
    console.log('[migrate] no admin created (set ADMIN_PASSWORD to create one)');
  }

  await mongoose.disconnect();
  console.log('[migrate] done');
}

main().catch((err) => {
  console.error('[migrate] failed:', err);
  process.exit(1);
});
