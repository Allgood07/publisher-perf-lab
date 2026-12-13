import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const percentile = (samples, p) => {
  if (!samples.length) return null;
  const a = [...samples].sort((a, b) => a - b);
  const i = p * (a.length - 1), lo = Math.floor(i), hi = Math.ceil(i);
  return a[lo] + (i - lo) * (a[hi] - a[lo]);
};

async function load(dir, mode) {
  const summary = JSON.parse(await readFile(join(dir, `${mode}.json`), 'utf8'));
  assert.equal(summary.mode, mode);
  const raw = gunzipSync(await readFile(join(dir, `${mode}.tsv.gz`))).toString();
  const [header, ...lines] = raw.trimEnd().split('\n');
  assert.equal(header, 'metric\ttimestampUnixMs\tvalue\tscenario\ttags');
  const byMetric = {};
  for (const line of lines) {
    const [metric, time, value, scenario, tags = ''] = line.split('\t');
    const t = Number(time), n = Number(value);
    assert(Number.isSafeInteger(t) && t > 1e12 && Number.isFinite(n) && n >= 0, `Malformed sample: ${line}`);
    (byMetric[metric] ??= []).push({ t, n, scenario, tags: Object.fromEntries(new URLSearchParams(tags)) });
  }
  const rows = key => byMetric[key] ?? [];
  const anchor = rows('pilot_reader_origin');
  assert.equal(anchor.length, 1);
  const origin = anchor[0].n;
  assert(Number.isSafeInteger(origin) && origin <= anchor[0].t);
  const keyed = key => {
    const map = new Map();
    for (const row of rows(key)) {
      const rid = Number(row.tags.rid);
      assert(row.scenario === 'reader' && /^\d+$/.test(row.tags.rid) && rid < summary.planned && !map.has(rid), `${key}: invalid or duplicate reader ID`);
      map.set(rid, row);
    }
    return map;
  };
  const starts = keyed('pilot_started');
  const dones = keyed('pilot_done');
  assert.equal(starts.size, summary.started);
  assert.equal(dones.size, summary.completed);
  const sum = name => rows(name).reduce((total, row) => total + row.n, 0);
  const drops = rows('dropped_iterations');
  assert.equal(sum('dropped_iterations'), summary.dropped);
  assert.equal(sum('pilot_guarded'), summary.guarded);
  assert.equal(summary.readerIterations, dones.size + summary.guarded,
    `${mode}: complete reader iterations vs complete measured GETs plus guarded calls`);
  const durations = [];
  for (const [id, done] of dones) {
    assert(starts.has(id) && done.t >= starts.get(id).t, `${mode}: completion without start: ${id}`);
    assert(/^\d+$/.test(done.tags.status) && /^-?\d+$/.test(done.tags.version), `${mode}: missing response status/version`);
    durations.push(done.n);
  }
  for (const [q, key] of [[0.95, 'readP95'], [0.99, 'readP99']]) {
    assert(Math.abs(percentile(durations, q) - summary[key]) < 0.000002, `${mode}: ${key} differs between individual samples and k6 summary`);
  }
  const writer = ['pilot_write', 'pilot_ack', 'pilot_seen', 'pilot_writer_failure']
    .flatMap(event => rows(event).map(({ t, n, tags, scenario }) => {
      assert.equal(scenario, 'writer');
      return { event, elapsedMs: t - origin, timestampUnixMs: t, version: n + 1, ...tags };
    })).sort((a, b) => a.elapsedMs - b.elapsedMs || ['pilot_write', 'pilot_ack', 'pilot_seen', 'pilot_writer_failure'].indexOf(a.event) - ['pilot_write', 'pilot_ack', 'pilot_seen', 'pilot_writer_failure'].indexOf(b.event));
  return { summary, origin, starts, dones, drops, writer };
}

function aggregate(trial, bounds) {
  const empty = (name, fromMs, toMs) => ({ name, fromMs, toMs, planned: 0, started: 0, completed: 0, dropped: 0, httpErrors: 0, versionMismatches: 0, samples: [] });
  const phases = bounds.map(([name, fromMs, toMs]) => empty(name, fromMs, toMs));
  const outside = empty('outside', null, null);
  const bucket = t => phases.find(p => p.fromMs <= t && t < p.toMs) ?? outside;
  for (let i = 0; i < trial.summary.planned; i++) bucket((i * 1000) / trial.summary.rate).planned++;
  let finishedInLaterBucket = 0;
  for (const [id, start] of trial.starts) {
    const p = bucket(start.t - trial.origin);
    p.started++;
    const done = trial.dones.get(id);
    if (!done) continue;
    p.completed++;
    p.samples.push(done.n);
    if (bucket(done.t - trial.origin) !== p) finishedInLaterBucket++;
    const status = Number(done.tags.status), version = Number(done.tags.version);
    if (status !== 200) p.httpErrors++;
    else if (version < 0 || version > (trial.summary.mode === 'mixed' ? 3 : 0)) p.versionMismatches++;
  }
  for (const event of trial.drops) bucket(event.t - trial.origin).dropped += event.n;
  const all = [...phases, outside];
  const totals = {};
  for (const key of ['planned', 'started', 'completed', 'dropped', 'httpErrors', 'versionMismatches']) {
    totals[key] = all.reduce((n, p) => n + p[key], 0);
    if (key in trial.summary) assert.equal(totals[key], trial.summary[key]);
  }
  const stats = ({ samples, ...p }) => ({ ...p, durationMs: p.toMs === null ? null : p.toMs - p.fromMs,
    p95Ms: percentile(samples, 0.95), p99Ms: percentile(samples, 0.99), maxMs: samples.length ? Math.max(...samples) : null });
  return { readerStartUnixMs: trial.origin, totals, finishedInLaterBucket,
    startedWithoutCompletion: totals.started - totals.completed, guarded: trial.summary.guarded,
    phases: phases.map(stats), outside: stats(outside), writer: trial.writer };
}

export async function analyze(dir) {
  const mixed = await load(dir, 'mixed');
  const control = await load(dir, 'control');
  assert.equal(control.writer.length, 0);
  assert.equal(mixed.summary.rate, control.summary.rate);
  assert.equal(mixed.summary.durationSeconds, control.summary.durationSeconds);
  const end = mixed.summary.durationSeconds * 1000;
  const first = mixed.writer.find(e => e.event === 'pilot_write' && e.version === 2)?.elapsedMs;
  const confirmed = mixed.writer.find(e => e.event === 'pilot_seen' && e.version === 4)?.elapsedMs;
  const before = first !== undefined && first >= 0 && first < end;
  const hasAfter = before && confirmed !== undefined && first < confirmed && confirmed < end;
  const validSequence = [2, 3, 4].every(version => {
    const events = mixed.writer.filter(e => e.version === version);
    return events.length === 3 && events[0].event === 'pilot_write' && events[1].event === 'pilot_ack'
      && events[1].status === '303' && events[2].event === 'pilot_seen';
  });
  const bounds = !before ? [['no_observed_writer_start', 0, end]]
    : !hasAfter ? [['before', 0, first], ['series_unconfirmed', first, end]]
    : [['before', 0, first], ['series', first, confirmed], ['first_5s_after', confirmed, Math.min(confirmed + 5000, end)],
       ['rest_after', Math.min(confirmed + 5000, end), end]];
  const postWindowMs = hasAfter ? end - confirmed : null;
  return { recoveryWindowProven: hasAfter && validSequence && postWindowMs >= 20_000,
    writerTimelineValid: validSequence, firstWriteElapsedMs: first ?? null, lastConfirmationElapsedMs: confirmed ?? null, postWindowMs,
    writerStartedAfter15s: before && first >= 15_000, confirmedWithin12s: hasAfter && confirmed - first <= 12_000,
    mixed: aggregate(mixed, bounds), control: aggregate(control, bounds) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await analyze(process.argv[2]), null, 2));
}
