// D1 query endpoint fails on some trigger-containing migration batches. The
// file import endpoint preserves each complete migration and its history row.
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { descriptor, maintenance, root, runWrangler } from './cloudflare-backup-common.mjs';
process.umask(0o077);
const args=process.argv.slice(2), index=args.indexOf('--source');
if(index<0 || !args[index+1]) throw new Error('Use --source with a resource descriptor.');
const skipMaintenance=args.includes('--skip-maintenance-check');
const source=await descriptor(resolve(args[index+1]));
if(source.origin && !skipMaintenance) await maintenance(source.origin);
const execute=sql=>JSON.parse(runWrangler('D1 migration query',['d1','execute',source.database,'--remote','--config',source.config,'--json','--command',sql]));
execute('CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
const applied=new Set(execute('SELECT name FROM d1_migrations ORDER BY id')[0].results.map(row=>row.name));
await mkdir(join(root,'artifacts/private'),{recursive:true,mode:0o700});
const work=await mkdtemp(join(root,'artifacts/private/cf-migrate-'));
try {
  const files=(await readdir(join(root,'db/migrations'))).filter(name=>/^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
  for(const name of applied) if(!files.includes(name)) throw new Error('Remote migration history is not present in this checkout.');
  for(const name of files) {
    if(applied.has(name)) continue;
    const sql=await readFile(join(root,'db/migrations',name),'utf8'), file=join(work,name);
    const body=sql.trimEnd(), stripped=body.replace(/(?:--[^\n]*|\s)+$/g,'');
    await writeFile(file,`${stripped.endsWith(';')?body:`${body}\n;`}\nINSERT INTO d1_migrations(name) VALUES('${name}');\n`,{mode:0o600});
    runWrangler('D1 migration file import',['d1','execute',source.database,'--remote','--config',source.config,'--file',file,'--yes']);
    console.log(JSON.stringify({migration:name,status:'applied'}));
  }
} finally { await rm(work,{recursive:true,force:true}); }
