const crypto = require('crypto');
const config = require('../config/env');
const HttpError = require('./http-error');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function sign(payload) {
  return crypto.createHmac('sha256', config.aiService.token)
    .update(`devpulse:ai-context:v1:${payload}`)
    .digest('base64url');
}

// Only the trusted Node job issues this capability. It travels through the
// AI service outside model prompts, tool arguments, and tool-call audit rows.
function issueAiContextToken({ incidentId, ownerUserId }) {
  if (!config.aiService.token || !UUID.test(incidentId) || !UUID.test(ownerUserId)) {
    throw new Error('Missing AI investigation scope');
  }
  const payload = Buffer.from(JSON.stringify({
    incidentId,
    ownerUserId,
    expiresAt: Date.now() + Math.max(60_000, config.aiService.timeoutMs) + 30_000,
  })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function verifyAiContextToken(token) {
  const invalid = () => new HttpError('Invalid or expired investigation context', {
    statusCode: 403, code: 'AI_CONTEXT_SCOPE_REQUIRED',
  });
  if (!config.aiService.token || typeof token !== 'string' || token.length > 1024) throw invalid();
  const parts = token.split('.');
  if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) throw invalid();
  const [payload, signature] = parts;
  const actual = Buffer.from(signature);
  const expected = Buffer.from(sign(payload));
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw invalid();
  let scope;
  try {
    scope = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!scope || typeof scope.incidentId !== 'string' || typeof scope.ownerUserId !== 'string'
      || !UUID.test(scope.incidentId) || !UUID.test(scope.ownerUserId)
      || !Number.isSafeInteger(scope.expiresAt) || scope.expiresAt <= Date.now()) {
    throw invalid();
  }
  return { incidentId: scope.incidentId, ownerUserId: scope.ownerUserId };
}

module.exports = { issueAiContextToken, verifyAiContextToken };
