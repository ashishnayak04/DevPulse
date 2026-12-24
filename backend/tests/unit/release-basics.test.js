const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createReadinessCheck } = require('../../src/lib/readiness');
const { isValidHttpTarget, resolvePublicHttpTarget } = require('../../src/lib/public-http-target');
const { isVerificationResendCoolingDown } = require('../../src/modules/auth/verification-cooldown');
const { tokens } = require('../../src/constants');

describe('release readiness', () => {
  it('checks dashboard assets and recovers after a database or Redis failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'devpulse-ready-'));
    const redis = { status: 'ready' };
    const prisma = { $queryRaw: async () => 1 };
    const ready = createReadinessCheck({ prisma, redis, requireClient: true, clientBuildPath: dir });
    try {
      expect(await ready()).toBe(false);
      writeFileSync(join(dir, 'index.html'), '<title>DevPulse</title>');
      expect(await ready()).toBe(true);
      redis.status = 'reconnecting';
      expect(await ready()).toBe(false);
      redis.status = 'ready';
      prisma.$queryRaw = async () => { throw new Error('unavailable'); };
      expect(await ready()).toBe(false);
      prisma.$queryRaw = async () => 1;
      expect(await ready()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds slow probes and shares a single database check', async () => {
    let resolveCheck;
    let probes = 0;
    const check = new Promise((resolve) => { resolveCheck = resolve; });
    const ready = createReadinessCheck({
      prisma: { $queryRaw: () => { probes++; return check; } },
      redis: { status: 'ready' },
      timeoutMs: 10,
    });
    expect(await Promise.all([ready(), ready()])).toEqual([false, false]);
    expect(probes).toBe(1);
    resolveCheck(1);
    expect(await ready()).toBe(true);
  });
});

describe('public monitoring and webhook destinations', () => {
  it('accepts ordinary HTTP and HTTPS URLs; rejects unsupported protocols and private literals', () => {
    expect(isValidHttpTarget('https://example.com/health')).toBe(true);
    expect(isValidHttpTarget('http://example.com/status')).toBe(true);
    expect(isValidHttpTarget('ftp://example.com/health')).toBe(false);
    expect(isValidHttpTarget('http://10.0.0.12/status')).toBe(false);
  });

  it('passes the same public DNS decision to the HTTP client without redirects', async () => {
    const address = { address: '93.184.216.34', family: 4 };
    const resolve = async (hostname, options) => {
      expect(hostname).toBe('example.com');
      expect(options.all).toBe(true);
      return [address];
    };
    const target = await resolvePublicHttpTarget('https://example.com/status', resolve);
    expect(target.url.pathname).toBe('/status');
    expect(target.requestOptions.maxRedirects).toBe(0);
    expect(target.requestOptions.proxy).toBe(false);
    target.requestOptions.lookup('example.com', { all: true }, (error, records) => {
      expect(error).toBeNull();
      expect(records).toEqual([address]);
    });
  });
});

describe('verification resend cooldown', () => {
  it('allows a resend exactly at the configured boundary', () => {
    const issuedAt = Date.UTC(2026, 0, 1);
    const expiresAt = new Date(issuedAt + tokens.emailVerifyTtlHours * 3600000);
    const cooldown = tokens.resendVerificationCooldownSeconds * 1000;
    expect(isVerificationResendCoolingDown(expiresAt, issuedAt + cooldown - 1)).toBe(true);
    expect(isVerificationResendCoolingDown(expiresAt, issuedAt + cooldown)).toBe(false);
    expect(isVerificationResendCoolingDown(null, issuedAt)).toBe(false);
  });
});
