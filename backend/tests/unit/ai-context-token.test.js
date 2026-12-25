/* globals describe, it, expect, beforeEach, afterEach, vi */
const config = require('../../src/config/env');
const { issueAiContextToken, verifyAiContextToken } = require('../../src/lib/ai-context-token');

describe('signed AI context capability', () => {
  const original = config.aiService.token;
  const scope = {
    incidentId: 'f468afb2-a9ac-4d16-8233-5a3e28edc021',
    ownerUserId: 'a468afb2-a9ac-4d16-8233-5a3e28edc022',
  };
  beforeEach(() => {
    vi.useFakeTimers();
    config.aiService.token = 'test-only-context-secret';
  });
  afterEach(() => {
    config.aiService.token = original;
    vi.useRealTimers();
  });

  it('round trips the exact incident and owner', () => {
    expect(verifyAiContextToken(issueAiContextToken(scope))).toEqual(scope);
  });

  it('rejects missing, forged and expired capabilities', () => {
    const token = issueAiContextToken(scope);
    const [payload, signature] = token.split('.');
    const changed = Buffer.from(JSON.stringify({
      ...JSON.parse(Buffer.from(payload, 'base64url').toString()),
      ownerUserId: scope.incidentId,
    })).toString('base64url');
    for (const invalid of [undefined, '', 'fake', `${changed}.${signature}`, token + 'x']) {
      expect(() => verifyAiContextToken(invalid)).toThrow('Invalid or expired');
    }
    vi.advanceTimersByTime(Math.max(60_000, config.aiService.timeoutMs) + 30_001);
    expect(() => verifyAiContextToken(token)).toThrow('Invalid or expired');
  });

  it('fails closed when service secret changes or scope is missing', () => {
    expect(() => issueAiContextToken({ incidentId: scope.incidentId })).toThrow('Missing AI investigation scope');
    const token = issueAiContextToken(scope);
    config.aiService.token = 'different-secret';
    expect(() => verifyAiContextToken(token)).toThrow('Invalid or expired');
    config.aiService.token = '';
    expect(() => issueAiContextToken(scope)).toThrow('Missing AI investigation scope');
    expect(() => verifyAiContextToken(token)).toThrow('Invalid or expired');
  });
});
