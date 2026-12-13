import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { analyze } from './report.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [context, imageRef, dir] = process.argv.slice(2);
assert(process.argv.length === 5 && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(context ?? '') && /^[a-z0-9][a-z0-9-]*$/.test(dir ?? ''),
  'Usage: node phase-pilot/run.mjs <local-docker-context> <image:tag-or-digest> <new-output-dir>');
const explicitImage = /@sha256:[a-f0-9]{64}$/.test(imageRef) || /:[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(imageRef.split('/').at(-1));
assert(explicitImage && !/:latest(?:@|$)/i.test(imageRef) && !imageRef.startsWith('-'), 'Select a local image by explicit tag or digest, not latest');
const out = join(root, dir);
let image;
const abort = new AbortController();
const stop = () => abort.abort(new Error('Interrupted'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
const exec = promisify(execFile);
const cmd = async (command, args, opts) => (await exec(command, args, { cwd: root, timeout: 15_000, maxBuffer: 16 * 1024 * 1024, ...opts })).stdout.trimEnd();
const git = (...args) => cmd('git', args);
const docker = (args, opts) => cmd('docker', ['--context', context, ...args], opts);
const save = (name, data) => writeFile(join(out, name), data, { mode: 0o600, flag: 'wx' });
const json = (name, data) => save(name, `${JSON.stringify(data, null, 2)}\n`);
const mount = (from, to) => ['--mount', `type=bind,source=${join(root, from)},target=${to},readonly`];
const flags = cpus => ['--cpus', cpus, '--memory', '384m', '--pids-limit', '128', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m', '--init'];
const order = ['mixed', 'control'];
const shell = `set -eu
fifo=/tmp/pilot-metrics
mkfifo "$fifo"
exec 3<> "$fifo"
awk -f /app/phase-pilot/capture.awk < "$fifo" 3>&- &
filter=$!
set +e
K6_CSV_TIME_FORMAT=unix_milli K6_CSV_SAVE_INTERVAL=200ms k6 run --no-color --quiet --out "csv=$fifo" /app/phase-pilot/measure.js 3>&-
code=$?
exec 3>&-
wait "$filter" || exit 2
exit "$code"`;

async function check(name, network, cpus) {
  const h = JSON.parse(await docker(['inspect', '--format', '{{json .HostConfig}}', name]));
  assert.equal(h.NetworkMode, network);
  assert.equal(h.NanoCpus, cpus * 1e9);
  assert.equal(h.Memory, 384 * 1024 * 1024);
  assert.equal(h.PidsLimit, 128);
  assert(h.ReadonlyRootfs && !h.PublishAllPorts && !Object.keys(h.PortBindings ?? {}).length);
}
async function remove(name) {
  try { await docker(['rm', '-f', name]); }
  catch (error) { if (!String(error.stderr).includes('No such container')) throw error; }
}
async function trial(mode) {
  abort.signal.throwIfAborted();
  const tag = `publisher-phase-pilot-${randomUUID()}`;
  const server = `${tag}-server`, load = `${tag}-k6`;
  try {
    const beginUtc = new Date().toISOString();
    const serverId = await docker(['run', '-d', '--name', server, '--pull', 'never', '--network', 'none', ...flags('1'),
      ...mount('publisher/src', '/publisher/src'), '--entrypoint', 'node', image, '/publisher/src/server.ts']);
    await check(server, 'none', 1);
    let port;
    for (let i = 0; i < 50 && !port; i++) {
      abort.signal.throwIfAborted();
      port = /^Editor: http:\/\/127\.0\.0\.1:(\d{1,5})\/editor$/m.exec(await docker(['logs', server]))?.[1];
      if (!port) await sleep(100);
    }
    assert(Number(port) > 0 && Number(port) < 65536, 'Local Publisher did not become ready');
    abort.signal.throwIfAborted();
    const network = `container:${serverId}`;
    await docker(['run', '-d', '--name', load, '--pull', 'never', '--network', network, ...flags('2'),
      ...mount('phase-pilot', '/app/phase-pilot'), '-e', 'HOME=/tmp', '-e', `PUBLISHER_PORT=${port}`, '-e', `PILOT_MODE=${mode}`,
      '--entrypoint', '/bin/sh', image, '-c', shell]);
    await check(load, network, 2);
    const k6Exit = Number(await docker(['wait', load], { timeout: 75_000, signal: abort.signal }));
    const { stdout, stderr } = await exec('docker', ['--context', context, 'logs', load], {
      cwd: root, timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
    });
    const logLines = `${stdout}\n${stderr}`.trimEnd().split('\n');
    const rows = logLines.filter(l => l.startsWith('PHASE\t')).map(l => l.slice(6));
    await save(`${mode}.tsv.gz`, gzipSync(`metric\ttimestampUnixMs\tvalue\tscenario\ttags\n${rows.join('\n')}\n`));
    await save(`${mode}.log`, `${logLines.filter(l => !l.startsWith('PHASE\t')).join('\n')}\n`);
    const lines = logLines.filter(l => l.startsWith('SUMMARY '));
    assert.equal(lines.length, 1, `${mode}: missing summary (exit ${k6Exit})`);
    await json(`${mode}.json`, { beginUtc, endUtc: new Date().toISOString(), k6Exit, ...JSON.parse(lines[0].slice(8)) });
    assert.equal(k6Exit, 0, `${mode}: incomplete k6 capture`);
  } finally {
    try { await remove(load); } finally { await remove(server); }
  }
}

try {
  const endpoint = JSON.parse(await docker(['context', 'inspect', context]))[0].Endpoints.docker.Host;
  assert(endpoint.startsWith('unix:///'), 'Only a local Unix-socket Docker daemon is allowed');
  const stand = await git('rev-parse', 'HEAD');
  const publisher = await git('-C', 'publisher', 'rev-parse', 'HEAD');
  assert.equal(publisher, await git('rev-parse', 'HEAD:publisher'));
  assert.equal(await git('-C', 'publisher', 'status', '--porcelain', '--untracked-files=all'), '', 'Publisher is not clean');
  const imageInfo = await docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', imageRef]);
  // Use one immutable local image for both trials even if the input tag changes.
  [image] = imageInfo.split(' ');
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const versions = await docker(['run', '--rm', '--pull', 'never', '--network', 'none', ...flags('1'), '--entrypoint', '/bin/sh', image, '-c', 'node --version && k6 version']);
  const files = Object.fromEntries(await Promise.all(['run.mjs', 'measure.js', 'capture.awk', 'report.mjs'].map(async name => [name,
    createHash('sha256').update(await readFile(join(root, 'phase-pilot', name))).digest('hex')])));
  await mkdir(out, { mode: 0o700 });
  await json('plan.json', { stand, publisher, order, files, imageRef, image: imageInfo, versions,
    docker: await docker(['version', '--format', '{{.Server.Version}}']), context, execution: 'localhost-only, no published ports',
    cpu: { publisher: 1, k6: 2 }, memoryMiBEach: 384, pidsEach: 128, plannedPerSec: 600, warmupSeconds: 5,
    readerSeconds: 48, writerOffsetMsFromReader: 15100, writerSpacingMs: 3500 });
  for (const mode of order) {
    console.log(`Starting ${mode} on the local isolated fixture`);
    await trial(mode);
  }
  const result = await analyze(out);
  await json('phases.json', result);
  console.log(`Pair captured and analyzed in ${out}`);
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
