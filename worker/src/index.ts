import { Hono } from 'hono';
import { appDownloadRoutes } from './app-download';
import type { Env } from './env';
import { auditRoutes } from './audit';
import { authRoutes, requireAuth, timingSafeEqualHex } from './auth';
import { aiRoutes } from './ai-routes';
import { getAiConnectionState } from './ai-connection';
import { translationsRoutes, drainTranslations } from './translations';
import { configRoutes } from './config';
import { dashRoutes } from './dash';
import { downloadClickRoutes } from './download-clicks';
import { bypassExchange, geoMiddleware, geoRoutes } from './geo';
import { gateMiddleware, gateRoutes } from './gate-middleware';
import { ingestRoutes } from './ingest';
import { publishRoutes, maintainPublishing } from './publish';
import { requirePublishIdentity } from './publish-executor';
import { createLimiter } from './ratelimit';
import { dailyJob, isUtcDay, rollupDownloadClicks, runDailyRollup } from './rollup';
import { isBotUserAgent } from './bot';
import { METRIC_TEXT_BYTES } from '../../schema/src/event-contract';
import { truncateUtf8 } from '../../schema/src/utf8';
import { pathLocale, publishedLocales } from './published-locales';
import { isLocale } from '../../schema/src/locales';

/** 404 计数节流:同采集/拦截统计同档,防扫描器把 raw_events 写爆(计数因此为下限,面板标注) */
const notFoundLimiter = createLimiter(60_000, 120);

export const app = new Hono<{ Bindings: Env }>();

// Disabled locale paths stay unavailable even if an older asset remains during a local swap.
app.use('*', async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (path === '/admin' || path.startsWith('/admin/') || path === '/api' || path.startsWith('/api/')) return next();
  const locale = pathLocale(path);
  if (locale !== 'en' && !(await publishedLocales(c.env)).includes(locale)) return c.text('Not found', 404);
  return next();
});
// 🔴 区域屏蔽中间件(/admin 与 /api 前缀在中间件内豁免——自锁保护)
app.use('*', geoMiddleware);
// 🔴 挑战闸中间件(FEAT-ANTIBOT01):豁免路径直通;monitor 只记不拦,enforce 下 block/challenge
app.use('*', gateMiddleware);

app.get('/api/health', (c) =>
  c.json({ ok: true, service: 'nexgrid-site-worker', environment: c.env.ENVIRONMENT }),
);

// Older download links resolve against the current published website configuration.
app.route('/api/app-download', appDownloadRoutes);

// 挑战闸通行证校验(公开;token 由挑战页获取,siteverify 通过后签发 cookie)
app.route('/__gate', gateRoutes);

// 认证(CON01):/api/auth/setup · /login · /logout
app.route('/api/auth', authRoutes);

// 会话探针(受保护路由样板;控制台壳用它探登录态)
app.get('/api/me', requireAuth, (c) => c.json({ ok: true, actor: 'admin' }));

// 审计(CON14):只读;append-only,无任何变更路由
app.use('/api/audit', requireAuth);
app.use('/api/audit/*', requireAuth);
app.route('/api/audit', auditRoutes);

// 匿名埋点采集(CON15):公开端点,限速+schema 校验在内
app.route('/api/e', ingestRoutes);

// 直通兑换(公开;令牌由控制台登录态签发)+ 屏蔽规则面(受保护)
app.route('/api/bypass', bypassExchange);
app.use('/api/geo', requireAuth);
app.use('/api/geo/*', requireAuth);
app.route('/api/geo', geoRoutes);

// 驾驶舱(CON03):只读聚合,受保护
app.use('/api/dash', requireAuth);
app.route('/api/dash', dashRoutes);
app.route('/api/internal/download-clicks', downloadClickRoutes);

// 发布流水线(CON13):🔴 上新的唯一路径,内部必经「前置校验→物化→站上全部机器门→构建→原子切换」
app.use('/api/publish', requirePublishIdentity);
app.use('/api/publish/*', requirePublishIdentity);
app.route('/api/publish', publishRoutes);

// 配置模型(CON04/13):草稿/校验/版本,全部受保护
app.use('/api/config', requireAuth);
app.use('/api/config/*', requireAuth);
app.route('/api/config', configRoutes);

app.route('/api/ai', aiRoutes);
app.route('/api/translations', translationsRoutes);

// The local supervisor has its own narrowly scoped credential. Production uses cron.
app.use('/api/internal/translations/*', async (c, next) => {
  if (c.env.ENVIRONMENT !== 'dev') return c.json({ error: 'not-found' }, 404);
  const secret = c.env.AI_TICK_TOKEN ?? '';
  const supplied = c.req.header('authorization') ?? '';
  if (secret.length < 32 || supplied.length > 1100 || !timingSafeEqualHex(supplied, `Bearer ${secret}`)) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  await next();
});
app.get('/api/internal/translations/bootstrap', async (c) => {
  const state = await getAiConnectionState(c.env);
  return c.json({ initialized: state.rootInitialized, hasCredential: state.configured, encryptionReady: state.encryptionReady });
});
app.post('/api/internal/translations/tick', async (c) => {
  if ((await c.req.text()).length) return c.json({ error: 'empty-body-required' }, 400);
  return c.json(await drainTranslations(c.env));
});

// 手动汇总/回填(运维面,审计留痕;日常由 cron 驱动)
app.post('/api/admin/rollup', requireAuth, async (c) => {
  const body = await c.req.json<{ date?: string }>().catch(() => null);
  if (!body?.date || !isUtcDay(body.date)) return c.json({ error: 'bad-date' }, 400);
  const result = await runDailyRollup(c.env.DB, body.date, { action: 'admin.rollup', target: body.date });
  return c.json({
    ok: true,
    status: result.rejectedEvents > 0 ? 'completed-with-rejections' : 'completed',
    ...result,
  });
});

// API 界域封口:未知 /api/* 返回 JSON 404,绝不落到静态层吐 HTML
app.all('/api/*', (c) => c.json({ error: 'not-found' }, 404));

// 控制台 SPA(V1-dev 同域 /admin 路径;Phase C 迁子域):深链回退到 admin/index.html
// ⚠️ 区域屏蔽(T15)必须豁免本段(CON12-E1 自锁保护)
app.get('/admin', (c) => c.redirect('/admin/'));
app.get('/admin/*', async (c) => {
  const res = await c.env.ASSETS.fetch(assetRequest(c.req.url, c.req.raw.headers));
  if (res.status !== 404) return res;
  return c.env.ASSETS.fetch(assetRequest(new URL('/admin/index.html', c.req.url).toString(), c.req.raw.headers));
});

/* 交给资产层的请求一律**重新构造成裸 GET**,不转发原始 Request。
   🔴 为什么(2026-09-01 复验 P1-6):原先把 `c.req.raw` 直接丢给 ASSETS,而带 body 的非 GET 请求
   会让底层抛 `Can't read from request stream after response has been sent` —— 本机 dev 下两发即
   **打死整个 worker 进程**(验收方路由审计时无意触发,当场掐断了一次正在跑的发布);
   生产上虽不至于拖垮 isolate,但所有带 body 的非 GET 静态请求都会变 5xx。
   静态资产本来就只该响应 GET/HEAD,所以下面对其余方法直接回 405,连碰都不碰资产层。 */
/* 🔴 只丢 body 和方法,**请求头必须原样带上**(2026-09-01 第四轮 P1-1)。
   第一版图省事写成「裸 GET」,连一个头都不带,于是 `If-None-Match` / `If-Modified-Since` / `Range`
   全部丢失:站上每个文件都是 must-revalidate,304 这条路被封死 → 回访用户每次导航都全站重下
   (光非指纹资产就 74 个文件 / 3.4 MB)。修一个崩溃顺手造一个性能回归,是「改窄一点」没做到位。 */
const assetRequest = (url: string, headers?: Headers) => new Request(url, { method: 'GET', headers });

// 静态产物兜底(T3;区域屏蔽中间件 T15 已插在一切之前)
  // 404 命中计数(CON03-③ 质量卡):服务端侧记,比页内埋点准；爬虫保留 raw 证据但不进真人质量卡
app.all('*', async (c) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return c.json({ error: 'method-not-allowed' }, 405, { Allow: 'GET, HEAD' });
  }
  // Keep previously shared token links usable without emitting duplicate pages into the site build.
  const url = new URL(c.req.url);
  const legacyToken = /^\/(?:(?<locale>[a-z]{2})\/)?(?<page>nex|learn\/staking-nex)\/?$/.exec(url.pathname);
  if (legacyToken && (!legacyToken.groups?.locale || isLocale(legacyToken.groups.locale))) {
    const locale = legacyToken.groups?.locale;
    const prefix = locale && locale !== 'en' ? `/${locale}` : '';
    const page = legacyToken.groups?.page === 'nex' ? '/uvt/' : '/learn/staking-uvt/';
    return c.redirect(`${prefix}${page}${url.search}`, 301);
  }
  /* 🔴 上线印记不对公网开放(2026-09-01 第六轮 P1-7):它里面装着**当前仍然有效**的一次性口令,
     而 PRD CON13-④ 明写那枚口令「只经领单接口交给执行器」。它同时还泄露内部版本号与配置摘要。
     worker 自己读它走的是资产绑定(不经过本路由),所以这里挡掉不影响核验。 */
  if (new URL(c.req.url).pathname === '/.publish-stamp.json') return c.notFound();
  const res = await c.env.ASSETS.fetch(assetRequest(c.req.url, c.req.raw.headers));
  if (res.status === 404 && (c.req.header('accept') ?? '').includes('text/html')) {
    const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
    if (!notFoundLimiter.hit(ip)) {
      const payload = {
        t: 'e404',
        path: truncateUtf8(new URL(c.req.url).pathname, METRIC_TEXT_BYTES.path),
        bot: isBotUserAgent(c.req.header('user-agent') ?? '') ? 1 : 0,
      };
      const log = c.env.DB.prepare('INSERT INTO raw_events (ts, type, uid, payload) VALUES (?1, ?2, NULL, ?3)')
        .bind(Date.now(), 'e404', JSON.stringify(payload))
        .run()
        .then(() => {})
        .catch(() => {});
      try {
        c.executionCtx.waitUntil(log);
      } catch {
        await log;
      }
    }
  }
  return res;
});

/* 定时任务登记表(cron 表达式 → 处理函数)。
   🔴 单一真源:`gate-config-consistency.mjs` 双向比对本表的键与 wrangler.jsonc 的 triggers.crons——
   声明了没人处理、或代码处理了没声明,都会红(复测 O11:此前用三元兜底,「6h 那条」在代码里
   根本没出现过,门只能靠硬编码断言咬住,换个合法频率就会为错误的理由变红)。 */
const CRON_JOBS: Record<string, (env: Env, scheduledTime: number) => Promise<void>> = {
  '* * * * *': async (env) => {
    const results = await Promise.allSettled([maintainPublishing(env), drainTranslations(env)]);
    for (const [index, result] of results.entries()) {
      // Do not log thrown provider responses or credentials.
      if (result.status === 'rejected') console.error(index === 0 ? 'publish-maintenance-failed' : 'translation-maintenance-failed');
    }
  },
  // 每日 00:10 UTC:汇总昨日 + 原始事件 90 天滚动清理(PRD §5.3)
  '10 0 * * *': (env) => dailyJob(env),
  '*/10 * * * *': (env, scheduledTime) => rollupDownloadClicks(env.DB, scheduledTime),
};

const worker = {
  fetch: app.fetch,
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    const job = CRON_JOBS[event.cron];
    if (job) ctx.waitUntil(job(env, event.scheduledTime));
  },
} satisfies ExportedHandler<Env>;

export default worker;
