const prisma = require('../../lib/prisma');
const HttpError = require('../../lib/http-error');
const constants = require('../../constants');
const { buildTimelineForIncident, findSimilarForIncident } = require('../incidents/incident.service');
const { getFileContent } = require('../../services/github.service');

const MINUTE_MS = 60 * 1000;

function tokenize(value) {
  return String(value || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

async function resolveIncident({ incidentId, ownerUserId }) {
  const incident = await prisma.incident.findFirst({
    where: { id: incidentId, endpoint: { userId: ownerUserId } },
    include: {
      endpoint: { select: { id: true, name: true, url: true, userId: true } },
      updates: { orderBy: { createdAt: 'asc' } },
    },
  });
  if (!incident) {
    throw new HttpError('Incident not found', { statusCode: 404, code: 'NOT_FOUND' });
  }
  return incident;
}

async function resolveRepoForIncident(repositoryId, incident) {
  if (typeof repositoryId !== 'string' || !repositoryId) {
    throw new HttpError('Repository not found', { statusCode: 404, code: 'NOT_FOUND' });
  }
  const repo = await prisma.gitRepository.findFirst({
    where: { id: repositoryId, userId: incident.endpoint.userId },
    select: { id: true, userId: true, owner: true, name: true, fullName: true, defaultBranch: true },
  });
  if (!repo) {
    throw new HttpError('Repository not found', { statusCode: 404, code: 'NOT_FOUND' });
  }
  return repo;
}

async function resolveDeployment(deploymentId, incident) {
  if (typeof deploymentId !== 'string' || !deploymentId) return null;
  return prisma.deployment.findFirst({
    where: {
      id: deploymentId,
      userId: incident.endpoint.userId,
      OR: [{ repositoryId: null }, { repository: { userId: incident.endpoint.userId } }],
    },
    include: {
      repository: { select: { id: true, fullName: true } },
      commits: {
        where: { commit: { repository: { userId: incident.endpoint.userId } } },
        include: {
          commit: {
            select: { id: true, sha: true, message: true, author: true, authorEmail: true, authorDate: true, url: true },
          },
        },
      },
    },
  });
}

const resolvers = {
  async get_incident(_args, incident) {
    const investigation = await prisma.investigation.findUnique({
      where: { incidentId: incident.id },
      select: { id: true, status: true, summary: true, rootCause: true },
    });
    const failureZoom = new Date(incident.startedAt).getTime() - constants.intelligence.preRollMinutes * MINUTE_MS;
    const pings = await prisma.pingLog.findMany({
      where: { endpointId: incident.endpointId, checkedAt: { gte: new Date(failureZoom) }, isUp: false },
      orderBy: { checkedAt: 'asc' },
    });
    return {
      incident: {
        id: incident.id,
        endpointId: incident.endpointId,
        endpoint: incident.endpoint,
        status: incident.resolvedAt ? 'resolved' : 'open',
        startedAt: incident.startedAt,
        resolvedAt: incident.resolvedAt,
        acknowledged: incident.acknowledged,
      },
      samples: {
        downSinceStart: pings.length,
        uptimeWindowStart: new Date(failureZoom).toISOString(),
      },
      investigation: investigation || null,
    };
  },

  async get_ping_logs({ start, end, limit }, incident) {
    const clamp = Math.min(Math.max(parseInt(limit, 10) || 300, 1), 500);
    const windowStart = start ? new Date(start) : new Date(new Date(incident.startedAt).getTime() - constants.intelligence.preRollMinutes * MINUTE_MS);
    const windowEnd = end ? new Date(end) : incident.resolvedAt || new Date();
    const logs = await prisma.pingLog.findMany({
      where: { endpointId: incident.endpointId, checkedAt: { gte: windowStart, lte: windowEnd } },
      orderBy: { checkedAt: 'asc' },
      take: clamp,
    });
    return {
      items: logs,
      truncated: logs.length === clamp,
    };
  },

  async get_alerts(_args, incident) {
    const windowStart = new Date(new Date(incident.startedAt).getTime() - constants.intelligence.preRollMinutes * MINUTE_MS);
    const windowEnd = incident.resolvedAt || new Date();
    const alerts = await prisma.alert.findMany({
      where: { endpointId: incident.endpointId, sentAt: { gte: windowStart, lte: windowEnd } },
      orderBy: { sentAt: 'asc' },
    });
    return {
      items: alerts.map((a) => ({
        id: a.id,
        type: a.type,
        sentAt: a.sentAt,
        incidentId: a.incidentId,
      })),
    };
  },

  async get_timeline(_args, incident) {
    return buildTimelineForIncident(incident);
  },

  async get_deployment({ deploymentId }, incident) {
    const deployment = await resolveDeployment(deploymentId, incident);
    if (!deployment) {
      throw new HttpError('Deployment not found', { statusCode: 404, code: 'NOT_FOUND' });
    }
    return deployment;
  },

  async get_git_commit({ repositoryId, sha }, incident) {
    await resolveRepoForIncident(repositoryId, incident);
    const commit = await prisma.gitCommit.findUnique({
      where: { repositoryId_sha: { repositoryId, sha } },
      select: { id: true, sha: true, message: true, author: true, authorEmail: true, authorDate: true, url: true },
    });
    if (!commit) {
      throw new HttpError('Commit not found', { statusCode: 404, code: 'NOT_FOUND' });
    }
    return { repositoryId, commit };
  },

  async get_git_diff({ repositoryId, sha }, incident) {
    await resolveRepoForIncident(repositoryId, incident);
    const commit = await prisma.gitCommit.findUnique({
      where: { repositoryId_sha: { repositoryId, sha } },
      include: {
        fileChanges: { orderBy: { filename: 'asc' } },
        deploymentLinks: {
          where: { deployment: { userId: incident.endpoint.userId } },
          include: { deployment: { select: { id: true, environment: true, deployedAt: true } } },
        },
      },
    });
    if (!commit) {
      throw new HttpError('Commit not found', { statusCode: 404, code: 'NOT_FOUND' });
    }
    return {
      commit: {
        sha: commit.sha,
        message: commit.message,
        author: commit.author,
        authorDate: commit.authorDate,
        url: commit.url,
      },
      files: commit.fileChanges,
      deployments: commit.deploymentLinks.map((l) => l.deployment),
    };
  },

  async get_changed_files({ repositoryId, sha, baseSha }, incident) {
    await resolveRepoForIncident(repositoryId, incident);
    const commits = await prisma.gitCommit.findMany({
      where: { repositoryId },
      orderBy: { authorDate: 'desc' },
      take: 50,
      include: { fileChanges: { select: { filename: true, status: true, additions: true, deletions: true } } },
    });

    const anchored = sha ? commits.filter((c) => c.sha === sha) : [];
    const targetSha = sha || (commits[0] && commits[0].sha) || null;
    if (!targetSha) {
      return { repositoryId, baseSha: null, targetSha: null, signalAt: null, files: [] };
    }
    if (sha && anchored.length === 0) {
      throw new HttpError('Commit not found', { statusCode: 404, code: 'NOT_FOUND' });
    }

    const targetIndex = commits.findIndex((c) => c.sha === targetSha);
    if (targetIndex === -1) {
      throw new HttpError('Commit not found', { statusCode: 404, code: 'NOT_FOUND' });
    }

    const range = baseSha
      ? commits.filter((c) => c.sha !== baseSha && commits.findIndex((x) => x.sha === baseSha) <= commits.indexOf(c))
      : commits.slice(0, Math.min(targetIndex + 1, 10));

    const files = new Map();
    for (const commit of range) {
      const touch = commit.authorDate ? new Date(commit.authorDate).getTime() : null;
      for (const change of commit.fileChanges) {
        const row = files.get(change.filename) || {
          filename: change.filename,
          status: change.status,
          additions: 0,
          deletions: 0,
          changedBy: null,
          changedAt: null,
        };
        row.additions += change.additions || 0;
        row.deletions += change.deletions || 0;
        if (!row.changedAt || (touch !== null && touch > row.changedAt)) {
          row.changedAt = touch;
          row.changedBy = commit.sha;
          row.status = change.status;
        }
        files.set(change.filename, row);
      }
    }

    const signalAt = new Date(incident.startedAt).getTime();
    const signalTokens = tokenize(`endpoint ${incident.endpoint.url} ${incident.endpoint.name}`).join(' ');
    const ranked = Array.from(files.values())
      .map((file) => {
        const distMin = file.changedAt !== null ? Math.max(0, Math.abs(file.changedAt - signalAt)) / MINUTE_MS : null;
        let relevance = distMin === null ? 0 : 1 / (1 + distMin / 30);
        if (tokenize(file.filename).some((tok) => signalTokens.includes(tok))) {
          relevance = Math.min(1, relevance + 0.2);
        }
        return {
          filename: file.filename,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          changedBy: file.changedBy,
          minutesFromSignal: distMin === null ? null : Math.round(distMin),
          relevance: Math.round(relevance * 1000) / 1000,
        };
      })
      .sort((a, b) => b.relevance - a.relevance || a.filename.localeCompare(b.filename));

    return {
      repositoryId,
      targetSha,
      baseSha: baseSha || (range.length > 0 ? range[range.length - 1].sha : null),
      signalAt: new Date(signalAt).toISOString(),
      files: ranked,
    };
  },

  async inspect_source_file({ repositoryId, path, sha }, incident) {
    const repo = await resolveRepoForIncident(repositoryId, incident);
    return getFileContent({ owner: repo.owner, name: repo.name, path, ref: sha || repo.defaultBranch });
  },

  async search_similar_incidents({ limit }, incident) {
    return findSimilarForIncident(incident, {
      limit: Math.min(Math.max(parseInt(limit, 10) || constants.intelligence.similarDefaultLimit, 1), 10),
      ownerUserId: incident.endpoint.userId,
    });
  },

  async get_historical_resolution(_args, incident) {
    const similar = await findSimilarForIncident(incident, {
      limit: 5,
      ownerUserId: incident.endpoint.userId,
    });
    const ids = similar.items.map((i) => i.id);
    if (ids.length === 0) {
      return { resolution: null };
    }
    const prior = await prisma.investigation.findFirst({
      where: {
        incidentId: { in: ids },
        incident: { endpoint: { userId: incident.endpoint.userId } },
        status: 'COMPLETED',
        suggestedFix: { not: null },
      },
      orderBy: { completedAt: 'desc' },
      select: {
        id: true,
        incidentId: true,
        summary: true,
        rootCause: true,
        suggestedFix: true,
        risk: true,
        verificationPlan: true,
        confidence: true,
        completedAt: true,
      },
    });
    return { resolution: prior || null };
  },

  async list_recent_investigations({ count }, incident) {
    const limit = Math.min(Math.max(parseInt(count, 10) || 5, 1), 20);
    const items = await prisma.investigation.findMany({
      where: {
        status: 'COMPLETED',
        incidentId: { not: incident.id },
        incident: { endpoint: { userId: incident.endpoint.userId } },
      },
      orderBy: { completedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        incidentId: true,
        summary: true,
        rootCause: true,
        risk: true,
        confidence: true,
        completedAt: true,
        incident: { select: { endpoint: { select: { id: true, name: true } } } },
      },
    });
    return { items };
  },
};

async function runTool({ tool, arguments: args = {} }, scope) {
  if (typeof tool !== 'string' || tool.length === 0) {
    throw new HttpError('Tool name is required', { statusCode: 400, code: 'INVALID_TOOL' });
  }
  if (!Object.hasOwn(resolvers, tool)) {
    throw new HttpError(`Unknown tool: ${tool}`, { statusCode: 400, code: 'UNKNOWN_TOOL' });
  }
  if (!scope?.incidentId || !scope?.ownerUserId) {
    throw new HttpError('Investigation context required', { statusCode: 403, code: 'AI_CONTEXT_SCOPE_REQUIRED' });
  }
  // Legacy tool callers may specify the current incident ID. Never let model
  // arguments (including owner IDs) select or broaden the trusted job scope.
  if (args.incidentId !== undefined && args.incidentId !== '' && args.incidentId !== scope.incidentId) {
    throw new HttpError('Incident not found', { statusCode: 404, code: 'NOT_FOUND' });
  }
  const incident = await resolveIncident(scope);
  return resolvers[tool](args, incident);
}

module.exports = { runTool };
