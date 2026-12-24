/* globals describe, it, expect, beforeAll, afterAll */
const { startServer, stopServer, request, createTestUser, cleanupUser, prisma } = require('../test-helper');

describe('public status pages', () => {
  let owner, outsider, pending, checked, username, slug, teamId;
  const sentinel = 'private-url-query-fixture';
  beforeAll(async () => {
    await startServer();
    username = 'status' + Date.now().toString().slice(-9);
    slug = username + '-team';
    owner = await createTestUser(username + '@example.invalid', username);
    outsider = await createTestUser('out' + username + '@example.invalid', 'out' + username);
    pending = await prisma.endpoint.create({ data: { userId: owner.userId, name: 'Pending service', url: 'https://example.invalid/?token=' + sentinel } });
    checked = await prisma.endpoint.create({ data: { userId: owner.userId, name: 'Checked service', url: 'https://example.invalid/private/' + sentinel, status: 'DOWN' } });
    await prisma.pingLog.create({ data: { endpointId: checked.id, isUp: false, responseTimeMs: 25, statusCode: 503 } });
    const response = await request('POST', '/api/teams', { name: 'Status test team', slug }, owner.token);
    expect(response.status).toBe(201);
    teamId = response.json.data.team.id;
    for (const ep of [pending, checked]) {
      const attached = await request('POST', '/api/teams/' + slug + '/endpoints', { endpointId: ep.id }, owner.token);
      expect(attached.status).toBeLessThan(300);
    }
  });
  afterAll(async () => {
    if (teamId) await prisma.team.delete({ where: { id: teamId } }).catch(() => {});
    await cleanupUser(owner?.userId);
    await cleanupUser(outsider?.userId);
    await stopServer();
  });
  it('only owner can retrieve private monitored URL; personal public page hides it', async () => {
    const own = await request('GET', '/api/endpoints/' + pending.id, null, owner.token);
    expect(own.status).toBe(200);
    expect(own.json.data.url).toContain(sentinel);
    const other = await request('GET', '/api/endpoints/' + pending.id, null, outsider.token);
    expect(other.status).toBe(404);
    const publicPage = await request('GET', '/api/status/' + username);
    expect(publicPage.status).toBe(200);
    expect(JSON.stringify(publicPage.json)).not.toContain(sentinel);
    expect(publicPage.json.data.endpoints.find(ep => ep.id === pending.id).lastChecked).toBeNull();
  });
  it('team page aggregates text IDs, does not report pending monitors as up or expose URLs', async () => {
    const response = await request('GET', '/api/status/team/' + slug);
    expect(response.status).toBe(200);
    expect(response.json.data.overall).toEqual({ up: 0, down: 1, pending: 1, total: 2 });
    const row = response.json.data.endpoints.find(ep => ep.id === checked.id);
    expect(row.uptime24h).toBe(0);
    expect(row.avgResponse24h).toBe(25);
    expect(JSON.stringify(response.json)).not.toContain(sentinel);
  });
});
