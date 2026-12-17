const mongoose = require('mongoose');

const pendingUserSchema = new mongoose.Schema({
  name: { type: String, required: true },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  otp: { type: String, required: true, select: false },
  otpExpires: { type: Date, required: true },
  createdAt: { type: Date, default: Date.now },
});

pendingUserSchema.set('toJSON', {
  transform: (_doc, ret) => {
    delete ret.otp;
    delete ret.otpExpires;
    return ret;
  },
});

pendingUserSchema.index({ otpExpires: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('PendingUser', pendingUserSchema);
