import { readdir, readFile, writeFile } from 'node:fs/promises';
const run = process.argv[2] || 'final';
const files = (await readdir('artifacts/tests')).filter(f => f.startsWith(`a17-${run}-`) && f.endsWith('.json') && !f.includes('summary'));
const reports = await Promise.all(files.map(async file => ({ file, ...JSON.parse(await readFile(`artifacts/tests/${file}`, 'utf8')) })));
const result = { run, reports: reports.length, states: reports.reduce((n, r) => n + r.records.length, 0),
  violations: reports.flatMap(r => r.records.flatMap(s => s.violations.map(v => ({ viewport: `${r.theme}-${r.width}`, state: s.state, ...v })))),
  overflows: reports.flatMap(r => r.records.filter(s => s.layout.scrollWidth > s.layout.width).map(s => ({ viewport: `${r.theme}-${r.width}`, state: s.state, ...s.layout }))),
  runtimeErrors: reports.flatMap(r => r.errors.map(error => ({ viewport: `${r.theme}-${r.width}`, error }))),
  manualReview: reports.flatMap(r => r.records.filter(s => s.incomplete.length).map(s => ({ viewport: `${r.theme}-${r.width}`, state: s.state, incomplete: s.incomplete }))),
  coverage: reports.map(r => ({ viewport: `${r.theme}-${r.width}`, states: r.records.map(s => s.state) })) };
await writeFile(`artifacts/tests/a17-${run}-summary.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ...result, coverage: result.coverage.map(c => ({ viewport: c.viewport, states: c.states.length })), manualReview: result.manualReview.length }, null, 2));
