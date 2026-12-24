// Disposable integration test. Only HTTP responses + Git metadata are synthetic;
// Express, PostgreSQL, Redis/BullMQ, alert/incident/investigation/verify workers,
// mock-mode AI process and a local SMTP receiver are real.
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
for (const key of ['DATABASE_URL', 'REDIS_URL']) {
  if (!process.env[key] || !LOOPBACK.has(new URL(process.env[key]).hostname)) {
    throw new Error('Run lifecycle smoke against disposable loopback PostgreSQL and Redis only');
  }
}
if (new URL(process.env.REDIS_URL).pathname !== '/14') {
  throw new Error('Use isolated disposable Redis database 14');
}
Object.assign(process.env, {
  NODE_ENV: 'production', FRONTEND_URL: 'http://127.0.0.1:4601',
  JWT_SECRET: 'synthetic-test-only-jwt-secret-0123456789',
  JWT_REFRESH_SECRET: 'synthetic-refresh-only-secret-0123456789',
  SMTP_HOST: '127.0.0.1', SMTP_PORT: '14625',
  SMTP_USER: 'fixture', SMTP_PASS: 'fixture-only',
  SMTP_FROM_EMAIL: 'alerts@example.invalid',
  AI_SERVICE_URL: 'http://127.0.0.1:8003', AI_SERVICE_TOKEN: 'local-lifecycle-token',
  AI_API_KEY: '', AI_BASE_URL: '', GITHUB_TOKEN: '', GITHUB_APP_ID: '',
});
const axios = require('axios');
const { createApp } = require('../src/app');
const prisma = require('../src/lib/prisma');
const { initPingWorker } = require('../src/workers/ping.worker');
const { initAlertWorker } = require('../src/workers/alert.worker');
const { initInvestigationWorker } = require('../src/workers/investigation.worker');
const { initVerificationWorker } = require('../src/workers/verify.worker');
const { pingQueue } = require('../src/queues/ping.queue');
const { QueueEvents } = require('bullmq');
const redis = require('../src/lib/redis');
const constants = require('../src/constants');

const received = [];
function smtpSink() {
  return net.createServer(socket => {
    socket.setEncoding('utf8'); socket.write('220 fixture ESMTP\r\n');
    let buffer = '', data = null;
    socket.on('data', chunk => {
      buffer += chunk;
      while (buffer.includes('\r\n')) {
        const end = buffer.indexOf('\r\n');
        const line = buffer.slice(0,end); buffer = buffer.slice(end+2);
        if (data !== null) {
          if (line === '.') { received.push(data); data = null; socket.write('250 queued\r\n'); }
          else data += line + '\n';
        } else if (/^(EHLO|HELO)/i.test(line)) socket.write('250-fixture\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH PLAIN /i.test(line)) socket.write('235 authenticated\r\n');
        else if (/^AUTH PLAIN$/i.test(line)) socket.write('334 \r\n');
        else if (/^(MAIL FROM|RCPT TO|RSET|NOOP)/i.test(line)) socket.write('250 OK\r\n');
        else if (/^DATA$/i.test(line)) { data=''; socket.write('354 End data with <CRLF>.<CRLF>\r\n'); }
        else if (/^QUIT$/i.test(line)) { socket.end('221 Bye\r\n'); }
        else socket.write('250 OK\r\n');
      }
    });
  });
}

async function listen(server, port) {
  await new Promise((resolve,reject) => {server.once('error',reject);server.listen(port, '127.0.0.1',resolve);});
}
async function eventually(fn, description, timeout=25000) {
  const end = Date.now()+timeout;
  while(Date.now()<end) { const value=await fn(); if(value) return value; await new Promise(r=>setTimeout(r,150)); }
  throw new Error('Timeout: '+description);
}
const base='http://127.0.0.1:4601';
async function api(method, route, body, token, expected=200) {
  const res=await fetch(base+route,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
  const result=await res.json();
  assert.equal(res.status,expected,route+' '+JSON.stringify(result));
  return result.data;
}
async function main() {
  const smtp=smtpSink(); await listen(smtp,14625);
  const server=http.createServer(createApp()); await listen(server,4601);
  const aiDir=path.join(__dirname,'..','..','ai-service');
  const ai=spawn(path.join(aiDir,'.venv','bin','python'),['-m','uvicorn','app.main:app','--host','127.0.0.1','--port','8003'],{
    cwd:aiDir,env:{...process.env,AI_SERVICE_PORT:'8003',NODE_API_URL:base,AI_API_KEY:'',AI_BASE_URL:''},stdio:'ignore'
  });
  const workers=[]; let events; let userId;
  const originalRequest = axios.request;
  const fixtureUrl='http://1.1.1.1/devpulse-synthetic-fixture';
  let fixtureStatus=200;
  // Intercept the exact synthetic request before any socket is opened. The
  // monitor still runs its real public-target validation and response handling.
  axios.request = async config => {
    assert.equal(config.url,fixtureUrl,'unexpected synthetic monitor URL');
    return {status:fixtureStatus,data:fixtureStatus===200?'ok':'synthetic failure'};
  };
  try {
    await eventually(async()=>{try {const r=await fetch('http://127.0.0.1:8003/health',{headers:{'X-DevPulse-Token':'local-lifecycle-token'}});if(!r.ok)return false;const data=await r.json();assert.equal(data.mode,'mock');assert.equal(data.llmConfigured,false);return true;}catch{return false;}},'mock AI health');
    const name='lifecycle'+randomUUID().replace(/-/g,'').slice(0,8);
    const account=await api('POST','/api/auth/register',{email:name+'@example.invalid',username:name,password:'synthetic-only-password-321'},undefined,201);
    userId=account.user.id; const token=account.accessToken;
    // Fixtures represent Git metadata previously synchronized; never call the real provider.
    const repo=await prisma.gitRepository.create({data:{userId,fullName:name+'/web',owner:name,name:'web',defaultBranch:'main',url:'https://example.invalid/'+name+'/web'}});
    const brokenSha='a'.repeat(40),fixedSha='f'.repeat(40);
    for (const [sha,message,code] of [[brokenSha,'fixture: broken health handler','return 503'],[fixedSha,'fixture: restore health handler','return 200']]) {
      await prisma.gitCommit.create({data:{repositoryId:repo.id,sha,message,author:'Synthetic',authorDate:new Date(),url:'https://example.invalid/commit/'+sha,fileChanges:{create:{filename:'src/health.js',status:'modified',additions:1,deletions:1,patch:code}}}});
    }
    // Create the monitor record directly so no periodic job races its scheduled test checks.
    const endpoint=await prisma.endpoint.create({data:{userId,name:'Synthetic lifecycle',url:fixtureUrl,intervalMs:60000}});
    const broken=await api('POST','/api/deployments',{repositoryId:repo.id,commitSha:brokenSha,environment:'production',status:'completed',description:'Synthetic broken deploy'},token,201);
    await new Promise(r=>setTimeout(r,30));
    workers.push(initPingWorker(),initAlertWorker(),initInvestigationWorker(),initVerificationWorker());
    events=new QueueEvents('pingQueue',{connection:redis}); await events.waitUntilReady();
    async function ping(status) {
      fixtureStatus=status;
      const job=await pingQueue.add('ping',{endpointId:endpoint.id,userId,url:fixtureUrl});
      await job.waitUntilFinished(events,10000);
      await new Promise(r=>setTimeout(r,25));
    }
    await ping(200);
    for(let i=0;i<constants.monitoring.consecutiveFailuresThreshold;i++) await ping(503);
    const incident=await eventually(()=>prisma.incident.findFirst({where:{endpointId:endpoint.id,resolvedAt:null}}),'incident opens from actual ping queue');
    assert.equal((await prisma.endpoint.findUnique({where:{id:endpoint.id}})).status,'DOWN');
    const downAlert=await eventually(()=>prisma.alert.findFirst({where:{endpointId:endpoint.id,type:'DOWN'}}),'alert worker');
    assert.equal(downAlert.incidentId,incident.id);
    await eventually(()=>received.some(m=>m.includes('[ALERT] Synthetic lifecycle is DOWN')),'local SMTP DOWN delivery');
    console.log('PASS actual worker threshold creates DOWN incident, linked alert and local SMTP delivery');
    const report=await eventually(async()=>{const row=await prisma.investigation.findUnique({where:{incidentId:incident.id},include:{evidence:true,toolCalls:true}});if(row?.status==='FAILED')throw Error(row.error);return row?.status==='COMPLETED'?row:null;},'mock investigation queue completion');
    assert.ok(report.summary && report.rootCause && report.suggestedFix);
    assert.ok(report.confidence>=0 && report.confidence<=1);
    assert.ok(report.evidence.length>0 && report.toolCalls.length>0);
    assert.equal(report.relatedDeploymentId,broken.deployment.id);
    const linked=await api('GET','/api/deployments/'+broken.deployment.id,undefined,token);
    assert.ok(linked.deployment.commits.some(c=>c.commit.sha===brokenSha));
    const detail=await api('GET','/api/investigations/'+report.id,undefined,token);
    assert.ok(detail.investigation.suggestedFix);
    console.log('PASS mock investigation report persisted cause, evidence, confidence, suggested fix and broken deployment linked to Git commit');
    const fixed=await api('POST','/api/deployments',{repositoryId:repo.id,commitSha:fixedSha,environment:'production',status:'pending',description:'Synthetic fix'},token,201);
    await new Promise(r=>setTimeout(r,30));
    for(let i=0;i<3;i++) await ping(200);
    await eventually(()=>received.some(m=>m.includes('[RECOVERY] Synthetic lifecycle is back UP')),'local SMTP recovery delivery');
    assert.ok((await prisma.incident.findUnique({where:{id:incident.id}})).resolvedAt);
    const upAlert=await prisma.alert.findFirst({where:{endpointId:endpoint.id,type:'UP'}});
    assert.equal(upAlert.incidentId,incident.id);
    const counts=await prisma.alert.groupBy({by:['type'],where:{endpointId:endpoint.id},_count:true});
    assert.deepEqual(Object.fromEntries(counts.map(c=>[c.type,c._count])),{DOWN:1,UP:1});
    console.log('PASS actual worker recovery resolves same incident and sends one linked recovery alert');
    await api('PATCH','/api/deployments/'+fixed.deployment.id+'/status',{status:'completed'},token);
    const verified=await eventually(async()=>{const row=await prisma.fixVerification.findFirst({where:{incidentId:incident.id,deploymentId:fixed.deployment.id}});return row && ['PASS','FAILED','INCONCLUSIVE'].includes(row.status)?row:null;},'pending-to-completed deployment triggers verification');
    assert.equal(verified.status,'PASS',JSON.stringify(verified.evidence));
    assert.ok(verified.preMetrics.errorRate>0);
    assert.equal(verified.postMetrics.errorRate,0);
    assert.equal(verified.postMetrics.uptime,1);
    console.log('PASS completed fix deployment automatically verified: pre errors '+verified.preMetrics.errorRate+', post uptime '+verified.postMetrics.uptime);
  } finally {
    axios.request=originalRequest;
    await Promise.allSettled(workers.map(w=>w.close()));
    if(events)await events.close();
    if(userId)await prisma.user.delete({where:{id:userId}}).catch(()=>{});
    await prisma.$disconnect();
    ai.kill();server.close();smtp.close();
  }
}
main().then(()=>{console.log('RESULT: synthetic lifecycle PASS');process.exit(0);}).catch(err=>{console.error('LIFECYCLE FAILED:',err);process.exit(1);});
