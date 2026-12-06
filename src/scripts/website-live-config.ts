/**
 * 官网前端运行时动态配置引擎（对接 PC 管理端 I8 官网管理）。
 *
 * 运行时拉取公开接口 GET /api/content/website/config（可通过 PUBLIC_WEBSITE_CONFIG_URL 配置），
 * 在完全不改动官网现有 UI 结构与样式的前提下，即时更新：
 * 1. 顶部导航栏时钟（时区/标签/12h-24h/显隐，默认支持越南时间）
 * 2. 5 项展示数字（支持国家数如 "10+" 文本）与统计日期
 * 3. E1 已上架产品卡片（价格、算力倍率、官网 9 语独立图片与简短文案）
 * 4. A3 下载链接（iOS / Android / H5）
 * 5. 方案 A 品牌发展历程（#history，多语言）
 * 6. 顶部公告条（多语言）
 * 7. 首页常见问题 FAQ（多语言增删与重编号）
 * 8. 页脚联系邮箱
 *
 * 容错原则：接口超时或异常时静默保留静态首屏内容，永不白屏。
 */

interface WebsitePublicPayload {
  code?: number;
  data?: {
    version?: number;
    enabledLocales?: string[];
    clock?: {
      enabled?: boolean;
      timeZone?: string;
      label?: string;
      format?: '12h' | '24h';
    };
    stats?: {
      activeDevices?: number;
      activeJobs?: number;
      nodes?: number;
      countries?: string | number;
      uptime?: number;
      asOf?: string;
    };
    downloads?: Record<string, { url?: string; enabled?: boolean }>;
    skus?: Array<{
      skuId?: string;
      name?: string;
      priceUsd?: number;
      hashRate?: string;
      multiplierDisplay?: string;
      i18n?: Record<string, { tagline?: string; stdImageUrl?: string; wideImageUrl?: string }>;
    }>;
    brandHistory?: {
      enabled?: boolean;
      i18n?: Record<string, {
        eyebrow?: string;
        title?: string;
        body?: string;
        milestones?: Array<{ date?: string; title?: string; desc?: string }>;
      }>;
    };
    announcement?: {
      enabled?: boolean;
      href?: string;
      i18n?: Record<string, string>;
    };
    faqs?: {
      i18n?: Record<string, Array<{ q?: string; a?: string }>>;
    };
    seo?: {
      contactEmail?: string;
    };
  };
}

const DEFAULT_API_BASE =
  (import.meta.env.PUBLIC_WEBSITE_API_BASE as string | undefined)?.replace(/\/+$/, '') ||
  'https://api-test.uvel.ai';

const CONFIG_ENDPOINT =
  (import.meta.env.PUBLIC_WEBSITE_CONFIG_URL as string | undefined) ||
  `${DEFAULT_API_BASE}/api/content/website/config`;

let clockTimer = 0;

function currentLocale(): string {
  return (document.documentElement.lang || 'en').toLowerCase().split('-')[0];
}

function resolveMediaUrl(url: string | undefined): string {
  if (!url) return '';
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  if (url.startsWith('/api/content/website/media')) return `${DEFAULT_API_BASE}${url}`;
  return url;
}

function applyClock(clock: NonNullable<WebsitePublicPayload['data']>['clock']) {
  if (!clock) return;
  const el = document.getElementById('x-clock');
  if (!el) return;
  if (clockTimer) {
    window.clearInterval(clockTimer);
    clockTimer = 0;
  }
  if (clock.enabled === false) {
    el.style.display = 'none';
    return;
  }
  el.style.display = '';
  const tz = clock.timeZone || 'Asia/Ho_Chi_Minh';
  const label = clock.label || 'VN';
  const hour12 = clock.format !== '24h';

  const hEl = document.createElement('span');
  const colon = document.createElement('span');
  colon.className = 'colon';
  colon.textContent = ':';
  const mEl = document.createElement('span');
  const apEl = document.createElement('span');

  if (hour12) {
    el.replaceChildren(`${label}\u00a0`, hEl, colon, mEl, '\u00a0', apEl);
  } else {
    el.replaceChildren(`${label}\u00a0`, hEl, colon, mEl);
  }

  const tick = () => {
    const now = new Date();
    const opts: Intl.DateTimeFormatOptions = {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12,
    };
    if (tz !== 'LOCAL') opts.timeZone = tz;
    let hh = '00';
    let mm = '00';
    let ss = 0;
    let dp = '';
    try {
      for (const part of new Intl.DateTimeFormat('en-US', opts).formatToParts(now)) {
        if (part.type === 'hour') hh = part.value;
        else if (part.type === 'minute') mm = part.value;
        else if (part.type === 'second') ss = Number(part.value) || 0;
        else if (part.type === 'dayPeriod') dp = part.value.toUpperCase();
      }
    } catch {
      hh = String(now.getUTCHours()).padStart(2, '0');
      mm = String(now.getUTCMinutes()).padStart(2, '0');
      ss = now.getUTCSeconds();
    }
    hEl.textContent = hh;
    mEl.textContent = mm;
    if (hour12) apEl.textContent = dp;
    colon.style.opacity = ss % 2 === 0 ? '1' : '0';
  };

  tick();
  clockTimer = window.setInterval(tick, 1000);
}

function applyStats(stats: NonNullable<WebsitePublicPayload['data']>['stats']) {
  if (!stats) return;
  const tag = document.getElementById('stats')?.dataset.locale || 'en-US';
  const rows: Array<[string, string | number | undefined, number, string]> = [
    ['activeDevices', stats.activeDevices, 0, ''],
    ['activeJobs', stats.activeJobs, 0, ''],
    ['nodes', stats.nodes, 0, ''],
    ['countries', stats.countries, -1, ''],
    ['uptime', stats.uptime, 1, '%'],
  ];

  for (const [key, raw, decimals, suffix] of rows) {
    if (raw === undefined || raw === null || raw === '') continue;
    const el = document.querySelector<HTMLElement>(`#stats .num[data-key="${key}"]`);
    if (!el) continue;
    if (decimals === -1) {
      const text = String(raw).trim();
      const m = text.match(/^(\d+(?:\.\d+)?)(.*)$/);
      if (m) {
        const numVal = Number(m[1]);
        const suf = m[2] || '';
        el.dataset.target = String(numVal);
        el.dataset.suffix = suf;
        el.textContent = numVal.toLocaleString(tag) + suf;
      } else {
        delete el.dataset.target;
        el.dataset.suffix = '';
        el.textContent = text;
      }
      continue;
    }
    const num = Number(raw);
    if (!Number.isFinite(num)) continue;
    el.dataset.target = String(num);
    el.textContent =
      (decimals > 0
        ? num.toLocaleString(tag, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
        : Math.round(num).toLocaleString(tag)) + suffix;
  }

  if (stats.asOf) {
    const asOfEl = document.querySelector<HTMLElement>('#stats .asof');
    if (asOfEl) {
      const prefix = (asOfEl.textContent || 'DATA AS OF ').replace(/\S+$/, '');
      asOfEl.textContent = `${prefix}${stats.asOf}`;
    }
  }
  document.dispatchEvent(new CustomEvent('x:stats-update', { detail: { ...stats, source: 'i8' } }));
}

function pickFallbackTemplate(
  sku: NonNullable<NonNullable<WebsitePublicPayload['data']>['skus']>[number],
  templates: HTMLElement[],
  idx: number,
): HTMLElement {
  const key = `${sku.skuId || ''} ${sku.name || ''}`.toLowerCase();
  const findBy = (patterns: string[]) =>
    templates.find((card) => {
      const title = (card.querySelector('h3')?.textContent || '').toLowerCase();
      return patterns.some((p) => title.includes(p));
    });

  if (key.includes('cloud') || key.includes('share')) {
    const hit = findBy(['cloud', 'share']);
    if (hit) return hit;
  }
  if (key.includes('rack') || key.includes('p100') || key.includes('p1') || key.includes('p2')) {
    const hit = findBy(['rack']);
    if (hit) return hit;
  }
  if (key.includes('s300') || key.includes('pro')) {
    const hit = findBy(['pro']);
    if (hit) return hit;
  }
  if (key.includes('s100') || key.includes('s1')) {
    const hit = findBy(['s1']);
    if (hit) return hit;
  }
  return templates[idx % templates.length] || templates[0];
}

function applySkus(skus: NonNullable<WebsitePublicPayload['data']>['skus'], locale: string) {
  if (!Array.isArray(skus) || skus.length === 0) return;
  const stage = document.querySelector<HTMLElement>('#devices .stage');
  if (!stage) return;

  const existingCards = Array.from(stage.querySelectorAll<HTMLElement>('[data-deck-card]'));
  if (existingCards.length < 2) return;

  // 固定保留第 1 张免费 Phone 卡片，后面的硬件/算力卡片完全按 PC 管理端 E1 已上架列表动态渲染
  const phoneCard = existingCards[0];
  const templates = existingCards.slice(1).map((c) => c.cloneNode(true) as HTMLElement);

  const nextCards: HTMLElement[] = [phoneCard];
  phoneCard.style.setProperty('--i', '0');

  skus.forEach((sku, idx) => {
    const card = pickFallbackTemplate(sku, templates, idx).cloneNode(true) as HTMLElement;
    card.classList.remove('coming');
    card.style.setProperty('--i', String(idx + 1));
    card.style.transform = '';
    card.dataset.skuId = sku.skuId || '';

    card.querySelectorAll('.chip').forEach((chip) => chip.remove());

    const serialEl = card.querySelector<HTMLElement>('.serial');
    if (serialEl) serialEl.textContent = `NX-${String(idx + 2).padStart(2, '0')}`;

    const h3 = card.querySelector<HTMLElement>('h3');
    if (h3 && sku.name) h3.textContent = sku.name;

    if (typeof sku.priceUsd === 'number' && sku.priceUsd > 0) {
      const priceEl = card.querySelector<HTMLElement>('.price');
      if (priceEl) {
        const formatted = Number.isInteger(sku.priceUsd)
          ? sku.priceUsd.toLocaleString('en-US')
          : sku.priceUsd.toLocaleString('en-US', { maximumFractionDigits: 2 });
        priceEl.textContent = `$${formatted}`;
      }
    }

    const multEl = card.querySelector<HTMLElement>('.mult b');
    if (multEl) {
      if (sku.multiplierDisplay && sku.multiplierDisplay.trim()) {
        multEl.textContent = sku.multiplierDisplay.trim();
      } else if (typeof sku.priceUsd === 'number' && sku.priceUsd > 0) {
        multEl.textContent = `${Math.max(1, Math.round(sku.priceUsd / 5))}×`;
      }
    }

    // 官网专属简介与图片（9 语独立，完全与 App 端图片分离）
    const locData = sku.i18n?.[locale] ?? sku.i18n?.en;
    const enData = sku.i18n?.en;
    const tagline = (locData?.tagline || enData?.tagline || '').trim();
    if (tagline) {
      const cols = card.querySelectorAll<HTMLElement>('.body .col');
      if (cols[1]) cols[1].textContent = tagline;
    }

    const stdImg = resolveMediaUrl(locData?.stdImageUrl || enData?.stdImageUrl);
    if (stdImg) {
      const img = card.querySelector<HTMLImageElement>('.media img');
      if (img) img.src = stdImg;
    }
    const wideImg = resolveMediaUrl(locData?.wideImageUrl || enData?.wideImageUrl || stdImg);
    if (wideImg) {
      const source = card.querySelector<HTMLSourceElement>('.media source');
      if (source) source.srcset = wideImg;
    }

    nextCards.push(card);
  });

  stage.replaceChildren(...nextCards);
  document.dispatchEvent(new CustomEvent('x:deck-updated'));
}

function applyBrandHistory(
  brandHistory: NonNullable<WebsitePublicPayload['data']>['brandHistory'],
  locale: string,
) {
  const sec = document.getElementById('history');
  if (!sec || !brandHistory) return;
  if (brandHistory.enabled === false) {
    sec.hidden = true;
    return;
  }
  sec.hidden = false;
  const copy = brandHistory.i18n?.[locale] ?? brandHistory.i18n?.en;
  if (!copy) return;

  const eyebrowEl = sec.querySelector<HTMLElement>('[data-history-eyebrow]');
  const titleEl = sec.querySelector<HTMLElement>('[data-history-title]');
  const bodyEl = sec.querySelector<HTMLElement>('[data-history-body]');
  const stepsEl = sec.querySelector<HTMLElement>('[data-history-steps]');

  if (eyebrowEl && copy.eyebrow) eyebrowEl.textContent = copy.eyebrow;
  if (titleEl && copy.title) titleEl.textContent = copy.title;
  if (bodyEl && copy.body) bodyEl.textContent = copy.body;
  if (stepsEl && Array.isArray(copy.milestones) && copy.milestones.length > 0) {
    const existing = Array.from(stepsEl.querySelectorAll<HTMLElement>('.step'));
    copy.milestones.forEach((m, idx) => {
      const node = existing[idx];
      if (!node) return;
      const dateEl = node.querySelector<HTMLElement>('.date');
      const stitleEl = node.querySelector<HTMLElement>('.stitle');
      const sdescEl = node.querySelector<HTMLElement>('.sdesc');
      if (dateEl && m.date) dateEl.textContent = m.date;
      if (stitleEl && m.title) stitleEl.textContent = m.title;
      if (sdescEl && m.desc) sdescEl.textContent = m.desc;
    });
  }
}

function applyAnnouncement(
  announcement: NonNullable<WebsitePublicPayload['data']>['announcement'],
  locale: string,
) {
  if (!announcement) return;
  const text = (announcement.i18n?.[locale] || announcement.i18n?.en || '').trim();
  let bar = document.getElementById('x-announcement');
  if (!announcement.enabled || !text) {
    if (bar) bar.hidden = true;
    return;
  }
  if (!bar) {
    bar = document.createElement('aside');
    bar.id = 'x-announcement';
    bar.className = 'announcement';
    bar.style.cssText =
      'position:fixed;top:0;left:0;right:0;z-index:50;background:var(--x-accent);color:var(--x-on-accent);font-family:var(--x-font-mono);font-size:12px;font-weight:700;text-align:center;padding:8px 16px;';
    document.body.prepend(bar);
  }
  bar.hidden = false;
  const msg = bar.querySelector<HTMLElement>('.message');
  if (msg) {
    msg.textContent = text;
  } else if (announcement.href && announcement.href.startsWith('https://')) {
    const a = document.createElement('a');
    a.className = 'message';
    a.href = announcement.href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.cssText = 'color:inherit;text-decoration:none;';
    a.textContent = `${text} ↗`;
    bar.replaceChildren(a);
  } else {
    bar.textContent = text;
  }
}

function applyFaqs(faqs: NonNullable<WebsitePublicPayload['data']>['faqs'], locale: string) {
  const list = faqs?.i18n?.[locale];
  if (!Array.isArray(list) || list.length === 0) return;
  const panel = document.querySelector<HTMLElement>('#faq .panel');
  const template = panel?.querySelector<HTMLDetailsElement>('.item');
  if (!panel || !template) return;

  const proto = template.cloneNode(true) as HTMLDetailsElement;
  panel.innerHTML = '';
  list.forEach((item, idx) => {
    const node = proto.cloneNode(true) as HTMLDetailsElement;
    node.classList.add('rv-done');
    const idxEl = node.querySelector<HTMLElement>('.idx');
    const qEl = node.querySelector<HTMLElement>('.q');
    const aEl = node.querySelector<HTMLElement>('p');
    if (idxEl) idxEl.textContent = `Q${idx + 1}`;
    if (qEl) qEl.textContent = item.q || '';
    if (aEl) aEl.textContent = item.a || '';
    panel.appendChild(node);
  });
}

function applyEmail(email: string | undefined) {
  if (!email) return;
  document.querySelectorAll<HTMLAnchorElement>('a[href^="mailto:"]').forEach((a) => {
    a.href = `mailto:${email}`;
    if (a.textContent?.includes('@')) a.textContent = email;
  });
}

async function hydrateLiveWebsiteConfig() {
  const isEphemeralTestOrigin =
    (location.hostname === '127.0.0.1' || location.hostname === 'localhost') &&
    !['4173', '4321', '4399'].includes(location.port) &&
    !import.meta.env.PUBLIC_WEBSITE_CONFIG_URL;
  if (isEphemeralTestOrigin) return;

  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    const res = await fetch(CONFIG_ENDPOINT, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    window.clearTimeout(timer);
    if (!res.ok) return;
    const payload = (await res.json()) as WebsitePublicPayload;
    if (!payload || payload.code !== 0 || !payload.data) return;

    const locale = currentLocale();
    applyClock(payload.data.clock);
    applyStats(payload.data.stats);
    applySkus(payload.data.skus, locale);
    applyBrandHistory(payload.data.brandHistory, locale);
    applyAnnouncement(payload.data.announcement, locale);
    applyFaqs(payload.data.faqs, locale);
    applyEmail(payload.data.seo?.contactEmail);
  } catch {
    // 静默兜底：保持静态首屏渲染，不影响访客浏览
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    void hydrateLiveWebsiteConfig();
  });
} else {
  void hydrateLiveWebsiteConfig();
}
