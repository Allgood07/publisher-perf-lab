import { sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';

const port = Number(__ENV.PUBLISHER_PORT);
const mode = __ENV.PILOT_MODE;
if (!Number.isInteger(port) || port < 1 || port > 65535 || !['mixed', 'control'].includes(mode)) throw new Error('Invalid local pilot configuration');
const origin = `http://127.0.0.1:${port}`;
const rate = 600;
const durationSeconds = 48;
const planned = rate * durationSeconds;
const writerSpacingMs = 3500;
const getOptions = { redirects: 0, timeout: '2s' };
const postOptions = { redirects: 0, timeout: '500ms' };
const versions = Array.from({ length: 4 }, (_, n) => ({ title: `Phase pilot V${n + 1}`, body: `phase-pilot-marker-${n + 1}` }));
const readerOrigin = new Counter('pilot_reader_origin');
const started = new Counter('pilot_started');
const done = new Trend('pilot_done', true);
const guarded = new Counter('pilot_guarded');
const writeStart = new Counter('pilot_write');
const writeAck = new Counter('pilot_ack');
const seen = new Counter('pilot_seen');
const writerFailure = new Counter('pilot_writer_failure');

const arrival = (exec, startTime, duration, rate, preAllocatedVUs, maxVUs, gracefulStop) => ({
  executor: 'constant-arrival-rate', exec, startTime, duration, rate, timeUnit: '1s', preAllocatedVUs, maxVUs, gracefulStop,
});
export const options = {
  setupTimeout: '5s', systemTags: ['scenario'], summaryTrendStats: ['count', 'p(95)', 'p(99)'],
  scenarios: {
    warmup: arrival('warmup', '0s', '5s', 50, 4, 4, '0s'),
    reader: arrival('reader', '5s', `${durationSeconds}s`, rate, 64, 96, '3s'),
    // Allow 100 ms of scheduler skew while reserving at least 15 s before the writer.
    ...(mode === 'mixed' ? { writer: { executor: 'per-vu-iterations', exec: 'writer', startTime: '20100ms', vus: 1, iterations: 1, maxDuration: '13s', gracefulStop: '0s' } } : {}),
  },
  thresholds: { 'iterations{scenario:reader}': ['count>=0'], 'dropped_iterations{scenario:reader}': ['count>=0'] },
};

function guest(options = getOptions) { return http.get(`${origin}/p/pilot-page`, options); }
function versionOf(response) {
  if (response.status !== 200) return -1;
  const html = response.html();
  const title = html.find('article h1').text();
  const body = html.find('article p').text();
  return versions.findIndex(v => v.title === title && v.body === body);
}
function save(index) { return http.post(`${origin}/draft`, versions[index], postOptions); }
function publish() { return http.post(`${origin}/publish`, null, postOptions); }
export function setup() {
  if (save(0).status !== 303 || publish().status !== 303) throw new Error('Setup did not publish V1');
}
export function warmup() { guest({ ...getOptions, responseType: 'none' }); }
export function reader() {
  const id = exec.scenario.iterationInTest;
  if (id === 0) readerOrigin.add(exec.scenario.startTime);
  if (id >= planned) { guarded.add(1); return; }
  started.add(1, { rid: `${id}` }); // Timestamp immediately before calling GET.
  const response = guest();
  done.add(response.timings.duration, { rid: `${id}`, status: `${response.status}`, version: `${versionOf(response)}` });
}
export function writer() {
  for (let index = 1; index <= 3; index++) {
    const wait = exec.scenario.startTime + (index - 1) * writerSpacingMs - Date.now();
    if (wait > 0) sleep(wait / 1000);
    writeStart.add(index); // Timestamp immediately before calling POST /draft.
    const draft = save(index);
    if (draft.status !== 303) { writerFailure.add(index, { reason: 'draft', status: `${draft.status}` }); return; }
    const response = publish();
    const ack = Date.now();
    writeAck.add(index, { status: `${response.status}` });
    if (response.status !== 303) { writerFailure.add(index, { reason: 'publish' }); return; }
    let confirmed = false;
    while (Date.now() - ack < 2000) {
      const remaining = ack + 2000 - Date.now();
      if (remaining <= 0) break;
      const observed = guest({ ...getOptions, timeout: `${remaining}ms`, jar: new http.CookieJar(), headers: { Connection: 'close' } });
      if (versionOf(observed) === index && Date.now() <= ack + 2000) { seen.add(index); confirmed = true; break; }
      const pause = Math.min(50, ack + 2000 - Date.now());
      if (pause > 0) sleep(pause / 1000);
    }
    if (!confirmed) { writerFailure.add(index, { reason: 'visibility' }); return; }
  }
}
export function handleSummary({ metrics }) {
  const value = (metric, key) => metrics[metric]?.values[key] ?? 0;
  return { stdout: `SUMMARY ${JSON.stringify({ mode, rate, durationSeconds, planned,
    readerIterations: value('iterations{scenario:reader}', 'count'),
    started: value('pilot_started', 'count'), completed: value('pilot_done', 'count'),
    dropped: value('dropped_iterations{scenario:reader}', 'count'), guarded: value('pilot_guarded', 'count'),
    readP95: value('pilot_done', 'p(95)'), readP99: value('pilot_done', 'p(99)'),
  })}\n` };
}
