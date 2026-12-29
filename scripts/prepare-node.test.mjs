import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const script = resolve('scripts/prepare-node.mjs');
test('new private config parses with Node, keys differ, permissions are private and rerun preserves all secrets', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'verify-prepare-'));
  try {
    const dir = join(parent, 'node with spaces'), args = [script, '--directory', dir, '--origin', 'http://127.0.0.1:18799', '--domains', 'mail.example.org'];
    const first = spawnSync(process.execPath, args, { encoding: 'utf8' }); assert.equal(first.status, 0, first.stderr);
    const values = await Promise.all(['master_key','ingest_token','owner_password'].map(n => readFile(join(dir,'.secrets',n),'utf8')));
    assert.match(values[0].trim(), /^[a-f0-9]{64}$/); assert.match(values[1].trim(), /^[a-f0-9]{64}$/); assert.notEqual(values[0], values[1]);
    for (const value of values) assert.ok(!first.stdout.includes(value.trim()));
    assert.equal((await lstat(dir)).mode & 0o777, 0o700);
    assert.equal((await lstat(join(dir,'.secrets/master_key'))).mode & 0o777, 0o600);
    const env = spawnSync(process.execPath, ['--env-file',join(dir,'.env'),'-e', 'console.log(JSON.stringify({origin:process.env.APP_ORIGIN,domains:JSON.parse(process.env.DOMAINS),data:process.env.DATA_DIR}))'], {encoding:'utf8'});
    assert.equal(env.status,0); assert.deepEqual(JSON.parse(env.stdout), {origin:'http://127.0.0.1:18799',domains:['mail.example.org'],data:join(dir,'data')});
    assert.equal(spawnSync(process.execPath,args,{encoding:'utf8'}).status,1);
    assert.deepEqual(await Promise.all(['master_key','ingest_token','owner_password'].map(n=>readFile(join(dir,'.secrets',n),'utf8'))),values);
  } finally { await rm(parent,{recursive:true,force:true}); }
});
test('unsafe origin and invalid domain are rejected before creating a directory', async () => {
  const parent=await mkdtemp(join(tmpdir(),'verify-prepare-'));
  try {
    for (const [origin,domains] of [['http://public.example.org','mail.example.org'],['https://public.example.org/path','mail.example.org'],['https://public.example.org','bad..domain.org']]) {
      const dir=join(parent,'new'); assert.equal(spawnSync(process.execPath,[script,'--directory',dir,'--origin',origin,'--domains',domains],{encoding:'utf8'}).status,1);
      await assert.rejects(lstat(dir),{code:'ENOENT'});
    }
  } finally {await rm(parent,{recursive:true,force:true});}
});
