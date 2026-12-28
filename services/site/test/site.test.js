// Runs the real Worker in `wrangler dev` against a throwaway local database.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token';
const WRANGLER = join(import.meta.dirname, '../node_modules/.bin/wrangler');
const CWD = join(import.meta.dirname, '..');
const NOW = Date.now();
const YEAR = 365 * 24 * 3600 * 1000;

let state;
let server;

before(async () => {
  state = mkdtempSync(join(tmpdir(), 'streamscout-site-'));
  const env = { ...process.env, CI: '1', WRANGLER_HIDE_BANNER: 'true' };
  execFileSync(WRANGLER,
    ['d1', 'migrations', 'apply', 'streamscout', '--local', '--persist-to', state],
    { cwd: CWD, env, stdio: 'pipe' });
  server = spawn(WRANGLER,
    ['dev', '--local', '--persist-to', state, '--port', String(PORT),
      '--test-scheduled', '--var', `INGEST_TOKEN:${TOKEN}`],
    { cwd: CWD, env, stdio: 'ignore', detached: true });
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(BASE)).ok) return;
    } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('wrangler dev did not start');
});

after(() => {
  if (server) process.kill(-server.pid, 'SIGTERM');
  rmSync(state, { recursive: true, force: true });
});

function clip(id, overrides = {}) {
  return {
    clip_id: id,
    broadcaster_id: 123,
    streamer_login: 'a_streamer',
    embed_url: `https://clips.twitch.tv/embed?clip=${id}`,
    thumbnail_url: 'https://example.com/t.jpg',
    detected_at: NOW,
    intensity: 11.5,
    duration: 30,
    vod_offset: null,
    ...overrides,
  };
}

function send(clips, token = TOKEN) {
  return fetch(`${BASE}/internal/clips`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ clips }),
  });
}

async function list(query) {
  const response = await fetch(`${BASE}/v1.0/clip?${query}`);
  return { status: response.status, body: await response.json() };
}

// Lookups are cached for a minute. A different far-future cursor each time is
// a new cache key that still starts from the newest clip.
let farFuture = NOW + YEAR;
const fresh = (tier) => list(`min_intensity=${tier}&before=${farFuture++}_1`);
const counts = async () =>
  Promise.all([11, 15, 19].map(async (tier) => (await fresh(tier)).body.total_count));

test('serves the page and its scripts', async () => {
  assert.match(await (await fetch(BASE)).text(), /StreamScout/);
  assert.equal((await fetch(`${BASE}/static/app.js`)).status, 200);
  assert.equal((await fetch(`${BASE}/nope`)).status, 404);
});

test('refuses clips without the right token', async () => {
  assert.equal((await send([clip('x')], 'wrong')).status, 401);
  assert.equal((await fetch(`${BASE}/internal/clips`, { method: 'POST' })).status, 401);
  assert.deepEqual(await counts(), [0, 0, 0]);
});

test('counts each clip in its tier and every lower one', async () => {
  const response = await send([
    clip('t11', { intensity: 11 }),
    clip('t15', { intensity: 15 }),
    clip('t19', { intensity: 19.2 }),
    clip('below-every-tier', { intensity: 10.9 }),
  ]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accepted: ['t11', 't15', 't19', 'below-every-tier'], rejected: [] });
  assert.deepEqual(await counts(), [3, 2, 1]);
});

test('a resent clip is accepted but not counted or stored twice', async () => {
  const response = await send([clip('t15', { intensity: 15 })]);
  assert.deepEqual((await response.json()).accepted, ['t15']);
  assert.deepEqual(await counts(), [3, 2, 1]);
  assert.equal((await fresh(15)).body.count, 2);
});

test('one bad clip does not block the others', async () => {
  const response = await send([
    clip('bad', { intensity: null }), null, clip('good', { intensity: 12 }),
  ]);
  const body = await response.json();
  assert.deepEqual(body.accepted, ['good']);
  assert.deepEqual(body.rejected.map((r) => r.clip_id), ['bad', null]);
  assert.deepEqual(await counts(), [4, 2, 1]);
});

test('shows the lowest tier by default', async () => {
  const { body } = await list(`before=${farFuture++}_1`);
  assert.equal(body.total_count, (await fresh(11)).body.total_count);
  assert.notEqual(body.total_count, (await fresh(15)).body.total_count);
});

test('rejects malformed requests', async () => {
  assert.equal((await list('min_intensity=9')).status, 400);
  assert.equal((await list('min_intensity=11&before=abc')).status, 400);
  assert.equal((await send('not a list')).status, 400);
  assert.equal((await send(Array(101).fill(clip('many')))).status, 400);
});

test('returns the fields the page uses', async () => {
  const [first] = (await fresh(19)).body.clips;
  assert.equal(first.clip_id, 't19');
  assert.equal(first.streamer_login, 'a_streamer');
  assert.equal(first.detected_at, new Date(NOW).toISOString());
});

test('pages show every clip once, even with equal times and new arrivals', async () => {
  // 60 clips sharing 6 timestamps, older than everything above.
  await send(Array.from({ length: 60 }, (_, i) =>
    clip(`p${i}`, { detected_at: NOW - 60_000 - (i % 6) })));

  const seen = [];
  let query = `min_intensity=11&before=${farFuture++}_1`;
  for (let page = 0; ; page++) {
    const { body } = await list(query);
    seen.push(...body.clips.map((c) => c.clip_id));
    if (page === 0) {
      assert.equal(body.count, 24);
      await send([clip('late-arrival', { detected_at: NOW + 1 })]);
    }
    if (!body.has_more) {
      assert.equal(body.next_cursor, null);
      break;
    }
    query = `min_intensity=11&before=${body.next_cursor}`;
  }
  assert.equal(seen.length, 64);
  assert.equal(new Set(seen).size, 64);
});

test('caches a lookup, ignoring unknown parameters', async () => {
  const first = await fetch(`${BASE}/v1.0/clip?min_intensity=19`);
  assert.equal(first.headers.get('cache-control'), 'public, max-age=60');
  const before = (await first.json()).total_count;
  await send([clip('after-cache', { intensity: 20 })]);
  assert.equal((await list('min_intensity=19&junk=1')).body.total_count, before);
  assert.equal((await fresh(19)).body.total_count, before + 1);
});

test('the daily job deletes clips older than a year and lowers the counts', async () => {
  const [low, middle, top] = await counts();
  await send([
    clip('ancient', { intensity: 16, detected_at: NOW - YEAR - 60_000 }),
    clip('almost', { intensity: 16, detected_at: NOW - YEAR + 3_600_000 }),
  ]);
  assert.deepEqual(await counts(), [low + 2, middle + 2, top]);
  assert.equal((await fetch(`${BASE}/__scheduled?cron=17+10+*+*+*`)).status, 200);
  assert.deepEqual(await counts(), [low + 1, middle + 1, top]);
  // The deletion must be reflected in the list too, not only in the counts.
  const { body } = await list(`min_intensity=15&before=${NOW - YEAR + 7_200_000}_1`);
  assert.deepEqual(body.clips.map((c) => c.clip_id), ['almost']);
});
