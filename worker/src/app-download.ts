import { Hono } from 'hono';
import { DownloadEntry } from '../../schema/src/site-config';
import { resolveDownloadUrl } from '../../src/lib/download-policy';
import { safeDownloadUrl } from '../../src/lib/distribution';
import type { Env } from './env';

export const appDownloadRoutes = new Hono<{ Bindings: Env }>();

const emptyLinks = { ios: '', android: '' };

async function readA3Links(env: Env, edgeCountry: string | undefined) {
  const apiBase = env.PUBLIC_WEBSITE_API_BASE || (env.ENVIRONMENT === 'production'
    ? 'https://api.uvel.ai' : 'https://api-test.uvel.ai');
  const upstream = new URL('/api/config/platform', apiBase);
  // The AWS website gateway replaces CF-IPCountry with verified edge metadata.
  // Carry it through the private hop to Java, as the public API gateway does.
  const headers = upstream.hostname === '127.0.0.1' && edgeCountry
    ? { 'X-Nexion-Edge-Country': edgeCountry, 'CF-IPCountry': edgeCountry }
    : undefined;
  const response = await fetch(upstream, {
    headers,
    cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('A3 configuration unavailable');
  const { code, data } = await response.json() as {
    code: number;
    data?: { share?: { appDownload?: { source: string; iosUrl?: unknown; androidUrl?: unknown } } };
  };
  if (code !== 0 || !data?.share?.appDownload) throw new Error('A3 configuration unavailable');
  const { source, iosUrl, androidUrl } = data.share.appDownload;
  if (source !== 'official') return emptyLinks;
  return {
    ios: safeDownloadUrl(typeof iosUrl === 'string' ? iosUrl : undefined),
    android: safeDownloadUrl(typeof androidUrl === 'string' ? androidUrl : undefined),
  };
}

appDownloadRoutes.all('/:platform', async (c) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return c.json({ error: 'method-not-allowed' }, 405, { Allow: 'GET, HEAD' });
  }
  const platform = c.req.param('platform');
  if (platform !== 'config.json' && platform !== 'ios' && platform !== 'android') {
    return c.json({ error: 'not-found' }, 404);
  }

  try {
    // Unbound local Worker instances also serve older, CMS-only snapshots.
    if (platform === 'config.json' || c.env.PUBLIC_WEBSITE_API_BASE || c.env.ENVIRONMENT === 'production') {
      const links = await readA3Links(c.env, c.req.header('CF-IPCountry'));
      if (platform === 'config.json') return c.json(links);
      return links[platform]
        ? c.redirect(links[platform], 302)
        : c.json({ error: 'download-unavailable' }, 503, { 'Retry-After': '5' });
    }
    const live = await c.env.DB.prepare("SELECT payload FROM config_versions WHERE status='live' ORDER BY id DESC LIMIT 1")
      .first<string>('payload');
    if (live) {
      const entry = DownloadEntry.parse(JSON.parse(live).downloads?.[platform]);
      const target = resolveDownloadUrl(entry);
      if (target) return c.redirect(target, 302);
    }
  } catch {
    // Missing or unreadable published configuration has the same public response as a disabled download.
  }
  if (platform === 'config.json') return c.json(emptyLinks);
  return c.json({ error: 'download-unavailable' }, 503, { 'Retry-After': '5' });
});
