import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { extractPlainFile, openArchive, packEntries, sealArchive, sealFiles, unsealToFile, unpackEntries } from './cloudflare-backup-format.mjs';

test('backup archive round-trip is authenticated and rejects tampering or unsafe paths', () => {
  const key = Buffer.alloc(32, 7), packed = packEntries({ 'manifest.json': Buffer.from('{}'), 'objects/one.bin': Buffer.from([0, 1, 2]) });
  const reopened = unpackEntries(openArchive(sealArchive(packed, key), key));
  assert.equal(reopened['manifest.json'].toString(), '{}');
  assert.deepEqual(reopened['objects/one.bin'], Buffer.from([0, 1, 2]));
  const tampered = sealArchive(packed, key); tampered[tampered.length - 1] ^= 1;
  assert.throws(() => openArchive(tampered, key));
  assert.throws(() => packEntries({ '../escape': Buffer.from('x') }), /unsafe/);
  assert.throws(() => unpackEntries(Buffer.concat([packEntries({ a: Buffer.from('') }), Buffer.from('x') ])), /trailing/);
});

test('file-backed authenticated archive round-trip does not require one plaintext buffer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vv-backup-format-')), key = Buffer.alloc(32, 9);
  try {
    await writeFile(join(root, 'large.bin'), Buffer.alloc(256 * 1024, 3));
    await sealFiles([{name:'large.bin',path:join(root,'large.bin')}], join(root,'sealed'), key);
    await unsealToFile(join(root,'sealed'), join(root,'plain'), key);
    const out = join(root, 'entries'); await extractPlainFile(join(root,'plain'), out);
    assert.deepEqual(await readFile(join(out,'large.bin')), Buffer.alloc(256 * 1024, 3));
  } finally { await rm(root, {recursive:true,force:true}); }
});

test('streamed decryption rejects altered/truncated ciphertext, removes unauthenticated plaintext, preserves an existing target', async () => {
  const root=await mkdtemp(join(tmpdir(),'vv-backup-auth-')), key=Buffer.alloc(32,4);
  try {
    const sealed=sealArchive(packEntries({'manifest.json':Buffer.from('{}')}),key);
    for(const bytes of [sealed.subarray(0,sealed.length-1),Buffer.from(sealed)]) {
      if(bytes.length===sealed.length) bytes[20]^=1;
      await writeFile(join(root,'bad'),bytes);
      await assert.rejects(unsealToFile(join(root,'bad'),join(root,'plain'),key));
      await assert.rejects(access(join(root,'plain')));
    }
    await writeFile(join(root,'sealed'),sealed); await writeFile(join(root,'existing'),'keep');
    await assert.rejects(unsealToFile(join(root,'sealed'),join(root,'existing'),key));
    assert.equal(await readFile(join(root,'existing'),'utf8'),'keep');
    await writeFile(join(root,'short'),sealed.subarray(0,35));
    await assert.rejects(unsealToFile(join(root,'short'),join(root,'short-out'),key), /truncated backup/);
  } finally { await rm(root,{recursive:true,force:true}); }
});
