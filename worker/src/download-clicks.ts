import { Hono } from 'hono';
import { timingSafeEqualHex } from './auth';
import type { Env } from './env';
import { DOWNLOAD_CLICK_BUCKET_MS } from './rollup';

const MAX_RANGE_MS = 400 * 86_400_000;
const BEARER_HEADER = /^Bearer [A-Za-z0-9._~+/-]+=*$/;

function utcBucketBoundary(value: string | undefined): number {
  const dateMinute = /^(\d{4}-\d{2}-\d{2}T\d{2}:(?:00|30))(?::00(?:\.0{1,9})?)?(?:Z|\+00:00)$/.exec(value ?? '')?.[1];
  if (!dateMinute) return NaN;
  const iso = `${dateMinute}:00.000Z`;
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString() === iso ? time : NaN;
}

interface BucketRow {
  started_at: number;
  covered_until: number;
  bucket_start: number | null;
  ios: number;
  android: number;
  web_app: number;
}

export const downloadClickRoutes = new Hono<{ Bindings: Env }>();

downloadClickRoutes.get('/', async (c) => {
  c.header('Cache-Control', 'no-store');
  const secret = c.env.DOWNLOAD_CLICKS_READ_TOKEN ?? '';
  const expected = `Bearer ${secret}`;
  const supplied = c.req.header('authorization') ?? '';
  if (secret.length < 32 || secret === c.env.PUBLISH_RUNNER_TOKEN || supplied.length > 1024 ||
      !BEARER_HEADER.test(expected) || !BEARER_HEADER.test(supplied) || !timingSafeEqualHex(supplied, expected)) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  const from = utcBucketBoundary(c.req.query('from'));
  const to = utcBucketBoundary(c.req.query('to'));
  if (!(from < to) || to - from > MAX_RANGE_MS) return c.json({ error: 'invalid-range' }, 400);

  // Read the counts and their watermark from the same SQLite snapshot.
  const { results } = await c.env.DB.prepare(`
    SELECT state.started_at, state.covered_until, bucket.bucket_start,
      bucket.ios, bucket.android, bucket.web_app
    FROM download_click_rollup_state AS state
    LEFT JOIN download_click_buckets AS bucket
      ON bucket.bucket_start >= ?1 AND bucket.bucket_start < MIN(?2, state.covered_until)
    WHERE state.id = 1
  `).bind(from, to).all<BucketRow>();
  const state = results[0];
  if (!state) return c.json({ error: 'not-ready' }, 503);

  const startedAt = Math.floor(state.started_at / DOWNLOAD_CLICK_BUCKET_MS) * DOWNLOAD_CLICK_BUCKET_MS;
  const counts = new Map(results.map((row) => [row.bucket_start, row]));
  const buckets = [];
  for (let start = Math.max(from, startedAt); start < Math.min(to, state.covered_until); start += DOWNLOAD_CLICK_BUCKET_MS) {
    const row = counts.get(start);
    buckets.push({ start: new Date(start).toISOString(), ios: row?.ios ?? 0,
      android: row?.android ?? 0, webApp: row?.web_app ?? 0 });
  }
  return c.json({
    startedAt: new Date(startedAt).toISOString(),
    coveredUntil: new Date(state.covered_until).toISOString(),
    buckets,
  });
});
