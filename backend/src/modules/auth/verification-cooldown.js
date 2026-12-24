const { tokens } = require('../../constants');

function isVerificationResendCoolingDown(expiresAt, now) {
  if (!expiresAt) return false;
  const issuedAt = expiresAt.getTime() - tokens.emailVerifyTtlHours * 60 * 60 * 1000;
  return now < issuedAt + tokens.resendVerificationCooldownSeconds * 1000;
}

module.exports = { isVerificationResendCoolingDown };
