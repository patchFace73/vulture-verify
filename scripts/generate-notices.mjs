import { spawnSync } from 'node:child_process';
import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
const result = spawnSync('pnpm', ['licenses', 'list', '--prod', '--json'], { encoding: 'utf8' });
if (result.status !== 0) throw new Error('无法读取运行依赖许可');
const source = JSON.parse(result.stdout);
await mkdir('artifacts/tests', { recursive: true });
await writeFile('artifacts/tests/runtime-licenses.json', result.stdout);
const table = ['# 运行依赖许可清单\n', '由 `node scripts/generate-notices.mjs` 按当前 pnpm-lock.yaml 生成，包含传递运行依赖。\n', '| 包 | 版本 | 许可 |', '|---|---|---|'];
const notices = ['# 第三方运行依赖许可文本\n'];
for (const [license, packages] of Object.entries(source)) {
  for (const pkg of packages) {
    table.push(`| ${pkg.name} | ${pkg.versions.join(', ')} | ${license} |`);
    notices.push(`\n## ${pkg.name} ${pkg.versions.join(', ')}\n`);
    let found = false;
    for (const path of pkg.paths) {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (!entry.isFile() || !/^(?:license|licence|copying|notice)(?:\.|$)/i.test(entry.name)) continue;
        notices.push(`\n\`\`\`text\n${await readFile(`${path}/${entry.name}`, 'utf8')}\n\`\`\`\n`); found = true;
      }
      if (found) break;
    }
    if (!found) notices.push(`安装包元数据声明许可：${license}；未附独立许可文件。\n`);
  }
}
// Shipped as a subset file, not as a package (frontend/scripts/display-font.mjs).
table.push('| Noto Sans SC（标题子集，非 npm 包） | — | OFL-1.1 |');
notices.push(`\n## Noto Sans SC（标题子集）\n\n\`\`\`text\n${await readFile('frontend/src/assets/fonts/NotoSansSC-OFL.txt', 'utf8')}\n\`\`\`\n`);
// Service icons, also shipped as files (frontend/scripts/vendor-icons.mjs).
table.push('| Lobe Icons（服务图标，非 npm 包） | 1.107.0 | MIT |', '| Simple Icons（服务图标，非 npm 包） | 16.41.0 / 9.21.0 | CC0-1.0 |');
notices.push(`\n## 服务图标（Lobe Icons、Simple Icons）\n\n图标所示商标归各自所有者，仅用于指明对应的服务。Simple Icons 以 CC0-1.0 发布；Lobe Icons：\n\n\`\`\`text\n${await readFile('frontend/scripts/lobe-icons-LICENSE.txt', 'utf8')}\n\`\`\`\n`);
await writeFile('docs/upstream/dependency-licenses.md', `${table.join('\n')}\n`);
await writeFile('THIRD_PARTY_NOTICES.md', notices.join('\n'));
console.log('已更新运行依赖许可清单与许可文本。');
