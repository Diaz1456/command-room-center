const mongoose = require('mongoose');

const UserSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, trim: true, lowercase: true, minlength: 3, maxlength: 64 },
    email: { type: String, trim: true, lowercase: true, default: '' },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['admin', 'operator'], default: 'admin' },
    tokenVersion: { type: Number, default: 0 }, // increment to invalidate all sessions
    failedLoginAttempts: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },
    lastLoginAt: { type: Date, default: null },
    passwordChangedAt: { type: Date, default: null }
  },
  { timestamps: true }
);

UserSchema.methods.isLocked = function () {
  return !!(this.lockUntil && this.lockUntil.getTime() > Date.now());
};

UserSchema.methods.toSafeJSON = function () {
  return {
    id: String(this._id),
    username: this.username,
    email: this.email,
    role: this.role,
    lastLoginAt: this.lastLoginAt,
    passwordChangedAt: this.passwordChangedAt
  };
};

module.exports = mongoose.model('User', UserSchema);
