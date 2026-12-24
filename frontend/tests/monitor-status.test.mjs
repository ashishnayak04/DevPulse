import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monitorStatus, countMonitorStatuses, lastCheck } from '../src/utils/monitor-status.js';

test('new monitors are pending until an actual first check, not operational', () => {
  assert.equal(monitorStatus({ status: 'UP', pingLogs: [] }), 'PENDING');
  assert.equal(monitorStatus({ status: 'DOWN', pingLogs: [] }), 'PENDING');
  assert.equal(monitorStatus({ status: 'DOWN', lastChecked: '2026-01-01' }), 'DOWN');
});
test('persisted and realtime checks both drive the dashboard', () => {
  const checkedAt = '2026-01-01';
  assert.equal(lastCheck({ pingLogs: [{ checkedAt }] }), checkedAt);
  assert.deepEqual(countMonitorStatuses([
    { status: 'UP', pingLogs: [{ checkedAt }] }, { status: 'DOWN', lastChecked: checkedAt }, { status: 'UP' },
  ]), { up: 1, down: 1, pending: 1, total: 3 });
});
