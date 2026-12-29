// Exercise the documented first-run path against a real local Node service.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { checkDeployment } from './lib/deployment-readiness.mjs';
const parent = await mkdtemp(resolve('artifacts/private/manual-node-'));
const dir = join(parent, 'deployment');
const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
const port = server.address().port; await new Promise(resolve => server.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const env = { ...process.env };
for (const key of ['APP_ORIGIN','HOST','PORT','DOMAINS','CATCH_ALL','DATA_DIR','MIGRATIONS_DIR','ASSETS_DIR','MASTER_KEY_FILE','OWNER_PASSWORD_FILE','INGEST_TOKEN_FILE','TRUSTED_PROXIES','MIN_ADDRESS_LEN','MAX_ADDRESS_LEN','ADDRESS_CHARSET','MAX_CONCURRENT_REQUESTS']) delete env[key];
let processHandle, exited;
const evidence = { at: new Date().toISOString(), environment: 'real Node HTTP; new isolated private directory', checks: [] };
function command(args) {
  const result = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, 'Documented command must succeed');
}
try {
  command(['scripts/prepare-node.mjs', '--directory', dir, '--origin', origin]);
  command(['--env-file', join(dir,'.env'), 'runtime/dist/cli.mjs', 'init']);
  evidence.checks.push({ operation: 'prepare_and_initialize_from_generated_env', passed: true });
  const second = spawnSync(process.execPath, ['--env-file', join(dir,'.env'), 'runtime/dist/cli.mjs', 'init'], {env, encoding:'utf8'});
  assert.equal(second.status,1); evidence.checks.push({operation:'existing_owner_not_overwritten',passed:true});
  processHandle=spawn(process.execPath,['--env-file',join(dir,'.env'),'runtime/dist/server.mjs'],{env,stdio:['ignore','ignore','ignore']});
  exited = new Promise((resolve,reject) => { processHandle.once('error',reject); processHandle.once('exit',(code,signal)=>resolve({code,signal})); });
  for(let attempt=0;;attempt++) {
    try { const r=await fetch(origin+'/health',{signal:AbortSignal.timeout(1000)}); await r.arrayBuffer(); if(r.ok)break; } catch {}
    if(attempt===39 || processHandle.exitCode!==null)throw new Error('readiness_failed');
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  evidence.management=await checkDeployment({origin,owner_password:(await readFile(join(dir,'.secrets/owner_password'),'utf8')).trim()});
  assert.equal(evidence.management.passed,true);
  assert.equal(evidence.management.configured_domain_count,0);
  evidence.passed=true;
} catch { evidence.passed=false;process.exitCode=1; }
finally {
  if(processHandle && processHandle.exitCode===null)processHandle.kill('SIGTERM');
  if(exited) {
    let timeout;
    const result=await Promise.race([exited,new Promise(resolve=>{timeout=setTimeout(()=>resolve(null),10000);})]);clearTimeout(timeout);
    if(!result) {processHandle.kill('SIGKILL');await exited;evidence.passed=false;process.exitCode=1;}
    else if(result.code!==0){evidence.passed=false;process.exitCode=1;}
    evidence.graceful_stop=Boolean(result && result.code===0);
  }
  await rm(parent,{recursive:true,force:true});
  evidence.synthetic_directory_removed=true;
  await writeFile('artifacts/tests/manual-readiness-node.json',JSON.stringify(evidence,null,2)+'\n');
  console.log(JSON.stringify(evidence));
}
