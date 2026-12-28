// Stream Scout site: serves the clip API and accepts new clips from the
// laptop. Files in public/ are served by Cloudflare before this code runs.

const PAGE_SIZE = 24;
const CACHE_SECONDS = 60;
const MAX_INGEST_CLIPS = 100;
const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const RETENTION_BATCH = 5000;

// Must match INTENSITY_LEVELS in public/static/app.js and the tier_counts rows.
const TIERS = [11, 15, 19];
const DEFAULT_TIER = 15;

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers });
}

// The tier is one of TIERS, never user text. It is a literal so that SQLite
// can use the partial indexes.
function pageSql(tier, hasCursor) {
  return `
    SELECT id, broadcaster_id, clip_id, embed_url, thumbnail_url,
           detected_at, created_at, intensity, streamer_login
    FROM clips
    WHERE intensity >= ${tier}
      ${hasCursor ? 'AND (detected_at, id) < (?1, ?2)' : ''}
    ORDER BY detected_at DESC, id DESC
    LIMIT ${PAGE_SIZE + 1}`;
}

// A cursor is "<detected_at>_<id>" of the last clip shown.
function parseCursor(text) {
  const match = /^(\d{1,15})_(\d{1,15})$/.exec(text);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

async function getClips(url, env, ctx) {
  const tierText = url.searchParams.get('min_intensity');
  const tier = tierText ? Number(tierText) : DEFAULT_TIER;
  if (!TIERS.includes(tier)) {
    return json({ error: `min_intensity must be one of ${TIERS.join(', ')}` }, 400);
  }

  const before = url.searchParams.get('before');
  const cursor = before ? parseCursor(before) : null;
  if (before && !cursor) {
    return json({ error: 'Invalid before parameter' }, 400);
  }

  // Built from the parsed values, so unknown parameters cannot skip the cache.
  const cacheKey = new URL('/v1.0/clip', url.origin);
  cacheKey.searchParams.set('min_intensity', tier);
  if (cursor) cacheKey.searchParams.set('before', cursor.join('_'));

  const cached = await caches.default.match(cacheKey);
  if (cached) return cached;

  const page = env.DB.prepare(pageSql(tier, cursor !== null));
  const [pageResult, countResult] = await env.DB.batch([
    cursor ? page.bind(...cursor) : page,
    env.DB.prepare('SELECT clips FROM tier_counts WHERE tier = ?').bind(tier),
  ]);

  // One extra row is fetched only to learn whether another page exists.
  const rows = pageResult.results.slice(0, PAGE_SIZE);
  const hasMore = pageResult.results.length > PAGE_SIZE;
  const last = rows.at(-1);

  const response = json(
    {
      clips: rows.map((row) => ({
        ...row,
        detected_at: new Date(row.detected_at).toISOString(),
        created_at: new Date(row.created_at).toISOString(),
      })),
      count: rows.length,
      total_count: countResult.results[0].clips,
      has_more: hasMore,
      next_cursor: hasMore ? `${last.detected_at}_${last.id}` : null,
    },
    200,
    {
      'Cache-Control': `public, max-age=${CACHE_SECONDS}`,
      'Access-Control-Allow-Origin': '*',
    },
  );
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

async function isAuthorized(request, env) {
  if (!env.INGEST_TOKEN) return false;
  const digest = (text) =>
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const [given, expected] = await Promise.all([
    digest(request.headers.get('Authorization') ?? ''),
    digest(`Bearer ${env.INGEST_TOKEN}`),
  ]);
  return crypto.subtle.timingSafeEqual(given, expected);
}

function clipProblem(clip) {
  if (typeof clip.clip_id !== 'string' || !clip.clip_id) return 'clip_id is missing';
  if (!Number.isSafeInteger(clip.broadcaster_id)) return 'broadcaster_id is not an integer';
  if (!Number.isSafeInteger(clip.detected_at) || clip.detected_at <= 0) {
    return 'detected_at is not epoch milliseconds';
  }
  if (!Number.isFinite(clip.intensity)) return 'intensity is not a number';
  if (typeof clip.embed_url !== 'string' || !clip.embed_url.startsWith('https://')) {
    return 'embed_url is not an https URL';
  }
  if (typeof clip.thumbnail_url !== 'string') return 'thumbnail_url is not text';
  return null;
}

async function ingestClips(request, env) {
  if (!(await isAuthorized(request, env))) return json({ error: 'Unauthorized' }, 401);

  let clips;
  try {
    ({ clips } = await request.json());
  } catch {
    return json({ error: 'Body is not a JSON object' }, 400);
  }
  if (!Array.isArray(clips) || clips.length > MAX_INGEST_CLIPS) {
    return json({ error: `clips must be a list of at most ${MAX_INGEST_CLIPS}` }, 400);
  }

  // Bad clips are reported one by one, so one cannot block the rest.
  const accepted = [];
  const rejected = [];
  for (const clip of clips) {
    const problem = clip && typeof clip === 'object' ? clipProblem(clip) : 'not an object';
    if (problem) rejected.push({ clip_id: clip?.clip_id ?? null, error: problem });
    else accepted.push(clip);
  }

  if (accepted.length > 0) {
    // A resent clip is ignored, so the sender can retry safely.
    await env.DB.prepare(`
      INSERT INTO clips (clip_id, broadcaster_id, streamer_login, embed_url,
                         thumbnail_url, detected_at, created_at, intensity,
                         duration, vod_offset)
      SELECT value ->> 'clip_id', value ->> 'broadcaster_id',
             value ->> 'streamer_login', value ->> 'embed_url',
             value ->> 'thumbnail_url', value ->> 'detected_at', ?2,
             value ->> 'intensity', value ->> 'duration', value ->> 'vod_offset'
      FROM json_each(?1)
      WHERE true
      ON CONFLICT (clip_id) DO NOTHING
    `).bind(JSON.stringify(accepted), Date.now()).run();
  }

  return json({ accepted: accepted.map((clip) => clip.clip_id), rejected });
}

async function deleteOldClips(env) {
  const cutoff = Date.now() - RETENTION_MS;
  const { meta } = await env.DB.prepare(`
    DELETE FROM clips WHERE id IN (
      SELECT id FROM clips WHERE detected_at < ? ORDER BY detected_at LIMIT ${RETENTION_BATCH}
    )
  `).bind(cutoff).run();
  console.log(`Retention finished, rows changed: ${meta.changes}`);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    try {
      if (route === 'GET /v1.0/clip') return await getClips(url, env, ctx);
      if (route === 'POST /internal/clips') return await ingestClips(request, env);
      return json({ error: 'Not found' }, 404);
    } catch (error) {
      console.error(`${route} failed:`, error);
      return json({ error: 'Internal server error' }, 500);
    }
  },

  async scheduled(controller, env) {
    await deleteOldClips(env);
  },
};
