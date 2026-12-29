// Synthetic probe only. Status-only output; never reads production credentials.
import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {descriptor,secretToken} from './cloudflare-backup-common.mjs';
const args=process.argv.slice(2), option=name=>args.includes(name)?args[args.indexOf(name)+1]:undefined;
for(const name of ['--resource','--token-file','--phase','--report']) if(!option(name)) throw new Error(`Missing ${name}`);
const phase=option('--phase');if(!['seed','verify'].includes(phase))throw new Error('Phase must be seed or verify.');
const resource=await descriptor(resolve(option('--resource'))), token=await secretToken(resolve(option('--token-file')));
const denied=await fetch(resource.origin+'/'+phase,{method:'POST',headers:{Authorization:'Bearer deliberately-invalid'},redirect:'error',signal:AbortSignal.timeout(15000)});
if(denied.status!==401)throw new Error('Probe authentication check failed.');
const response=await fetch(resource.origin+'/'+phase,{method:'POST',headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(60000)});
const data=await response.json();
const result={at:new Date().toISOString(),runtime:'remote-Cloudflare-D1-R2',phase,http:response.status,unauthorized_http:denied.status,
  status:data.status==='ok'?'ok':'failed',checks:Array.isArray(data.checks)?data.checks.filter(value=>typeof value==='string' && /^[a-z0-9_]+$/.test(value)):undefined};
for(const name of ['mail_count','object_count','encrypted_credentials','otp_entries']) if(Number.isSafeInteger(data[name]))result[name]=data[name];
await writeFile(resolve(option('--report')),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
if(response.status!==200 || result.status!=='ok')process.exitCode=1;
