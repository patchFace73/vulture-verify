import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,readdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {fileHash,root} from './cloudflare-backup-common.mjs';
import {validateBackup} from './cloudflare-backup-validate.mjs';

test('recovery validates D1 references against archived objects, migration history and checksums',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'vv-backup-validation-'));
  try {
    const database=new DatabaseSync(join(directory,'seed.sqlite'));
    database.exec('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY,name TEXT)');
    await mkdir(join(directory,'migrations')); await mkdir(join(directory,'objects'));
    const migrations=[];
    for(const name of (await readdir(join(root,'db/migrations'))).filter(name=>name.endsWith('.sql')).sort()) {
      const sql=await readFile(join(root,'db/migrations',name));database.exec(sql.toString());
      database.prepare('INSERT INTO d1_migrations(name) VALUES(?)').run(name);
      const path=join(directory,'migrations',name);await writeFile(path,sql);
      migrations.push({name,sha256:await fileHash(path),applied:true});
    }
    const key='msg_'+'a'.repeat(64)+'/'+'b'.repeat(36)+'/0-raw';
    const msgId='msg_'+'a'.repeat(64);
    database.exec("INSERT INTO vv_mailboxes(id,source,address,name,created_at) VALUES('mb','domain','test@example.test','test',0)");
    database.prepare("INSERT INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,raw_key,parse_status,created_at) VALUES(?,'mb','u1','domain','s','s@example.test','hi','',0,300,300000,?,'ok',0)").run(msgId,key);
    database.prepare("INSERT INTO vv_objects(key,message_id,kind,mime_type,size,created_at) VALUES(?,?,'raw','message/rfc822',4,0)").run(key,msgId);
    // Unlinked pre-registration row (message_id IS NULL) and soft-deleted tombstone objects must be ignored by backup inventory.
    database.prepare("INSERT INTO vv_objects(key,kind,mime_type,size,created_at) VALUES('orphan-staging','raw','message/rfc822',9,0)").run();
    const deadMsgId='msg_'+'c'.repeat(64);
    database.prepare("INSERT INTO vv_messages(id,mailbox_id,upstream_id,source,sender,sender_address,subject,summary,received_at,ttl_seconds,expires_at,parse_status,created_at,deleted_at) VALUES(?,'mb','u-dead','domain','','','','',0,300,300000,'ok',0,100)").run(deadMsgId);
    database.prepare("INSERT INTO vv_objects(key,message_id,kind,mime_type,size,created_at) VALUES('dead-cleaned-r2',?,'raw','message/rfc822',12,0)").run(deadMsgId);
    database.close();
    const dump=spawnSync('sqlite3',['-safe',join(directory,'seed.sqlite'),'.dump'],{encoding:'utf8'});
    assert.equal(dump.status,0);await writeFile(join(directory,'database.sql'),dump.stdout);
    await writeFile(join(directory,'deployment.toml'),'name = "fixture"\n');await writeFile(join(directory,'objects/00000000.bin'),'test');
    const object={path:'objects/00000000.bin',key,size:4,mime_type:'message/rfc822',sha256:await fileHash(join(directory,'objects/00000000.bin'))};
    const manifest={format:1,d1_sha256:await fileHash(join(directory,'database.sql')),deployment_sha256:await fileHash(join(directory,'deployment.toml')),objects:[object],migrations};
    await writeFile(join(directory,'manifest.json'),JSON.stringify(manifest));
    const entries=new Set(['database.sql','deployment.toml','manifest.json',object.path,...migrations.map(m=>'migrations/'+m.name)]);
    await validateBackup(directory,entries,join(directory,'valid.sqlite'));
    await writeFile(join(directory,'objects/00000000.bin'),'evil');
    await assert.rejects(validateBackup(directory,entries,join(directory,'bad.sqlite')),/checksum/);
    await writeFile(join(directory,'objects/00000000.bin'),'test');
    manifest.objects=[];await writeFile(join(directory,'manifest.json'),JSON.stringify(manifest));entries.delete(object.path);
    await assert.rejects(validateBackup(directory,entries,join(directory,'missing.sqlite')),/inventories differ/);
  } finally {await rm(directory,{recursive:true,force:true});}
});
