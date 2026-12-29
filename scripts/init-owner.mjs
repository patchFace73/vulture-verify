import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
// Pipe a password over stdin; do not put it in process argv or shell history.
let input = '';
for await (const chunk of process.stdin) input += chunk;
const password = input.replace(/\r?\n$/, '');
if (password.length < 12 || password.length > 1024) throw new Error('密码长度必须为 12–1024 字符');
const salt = randomBytes(32).toString('hex');
const hash = `pbkdf2-sha256:100000:${salt}:${pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex')}`;
const output = process.argv[2];
if (!output) throw new Error('指定输出 SQL 文件路径（应放入 artifacts/private）');
await writeFile(output, `INSERT INTO vv_owner(id,password_hash,created_at) VALUES(1,'${hash}',${Date.now()});\n`, { mode: 0o600, flag: 'wx' });
console.log('所有者初始化 SQL 已生成；不会覆盖已有所有者。');
