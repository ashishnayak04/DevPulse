export function lastCheck(endpoint) {
  return endpoint.lastChecked ?? endpoint.lastCheckedAt ?? endpoint.pingLogs?.[0]?.checkedAt ?? null;
}
export function monitorStatus(endpoint) {
  if (!lastCheck(endpoint)) return 'PENDING';
  return endpoint.status === 'UP' ? 'UP' : 'DOWN';
}
export function countMonitorStatuses(endpoints) {
  const counts = { up: 0, down: 0, pending: 0, total: endpoints.length };
  for (const endpoint of endpoints) counts[monitorStatus(endpoint).toLowerCase()]++;
  return counts;
}
