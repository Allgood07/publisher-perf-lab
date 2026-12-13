import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { analyze } from './report.mjs';

// Only the checked-in capture. No Docker, k6, git, or network access.
const dir = new URL('../phase-results-01/', import.meta.url);
const read = file => readFile(new URL(file, dir));
const expectedFiles = new Set([
  'control.json', 'control.log', 'control.tsv.gz', 'mixed.json', 'mixed.log', 'mixed.tsv.gz', 'phases.json', 'plan.json',
]);
for (const line of (await read('SHA256SUMS')).toString('utf8').trimEnd().split(/\r?\n/)) {
  const entry = /^([0-9a-f]{64}) {2}([\w.]+)$/.exec(line);
  assert(entry, `Invalid SHA256SUMS entry: ${line}`);
  const [, want, file] = entry;
  assert(expectedFiles.delete(file), `Unexpected or duplicate entry: ${file}`);
  assert.equal(createHash('sha256').update(await read(file)).digest('hex'), want, `SHA-256 mismatch: ${file}`);
}
assert.equal(expectedFiles.size, 0, 'Incomplete SHA256SUMS');

const result = await analyze(fileURLToPath(dir));
// Verify the historical summary, but print from the freshly computed result.
assert.deepEqual(result, JSON.parse(await read('phases.json')));
assert.equal(result.mixed.phases.length, 4);
const labels = { before: 'До серии', series: 'Серия', first_5s_after: 'Первые 5 с после', rest_after: 'Остаток окна' };
const ms = n => n === null ? '—' : n.toFixed(3).replace('.', ',');
const count = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f');
const fmtReads = p => `${count(p.started)} / ${count(p.completed)}`;
const fmtLatency = p => `${ms(p.p95Ms)} / ${ms(p.p99Ms)}`;
const errors = p => p.httpErrors + p.versionMismatches;
console.log(`Подтверждение V4: ${ms(result.lastConfirmationElapsedMs / 1000)} с от старта reader; после — ${ms(result.postWindowMs / 1000)} с.\n`);
console.log('Числа в парных столбцах: с автором · без автора.');
console.log('| Фаза | Длительность, с | План GET на прогон | Начаты / завершены | Пропуски k6 | Ошибки | p95 / p99, мс с автором | p95 / p99, мс без автора |');
console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
for (const [i, a] of result.mixed.phases.entries()) {
  const b = result.control.phases[i];
  console.log(`| ${labels[a.name]} | ${ms(a.durationMs / 1000)} | ${count(a.planned)} | ${fmtReads(a)} · ${fmtReads(b)} | ${a.dropped} · ${b.dropped} | ${errors(a)} · ${errors(b)} | ${fmtLatency(a)} | ${fmtLatency(b)} |`);
}
console.log(`\nВне четырёх фаз (начаты / завершены): ${fmtReads(result.mixed.outside)} · ${fmtReads(result.control.outside)}.`);
console.log(`За весь reader (начаты / завершены): ${fmtReads(result.mixed.totals)} · ${fmtReads(result.control.totals)}.`);
