/**
 * STREET.SHOP — защищённый real-time прокси наличия, размеров и цен (Cloudflare Worker).
 *
 * Что гарантирует безопасность:
 * 1. URL поставщика и соответствия "артикул -> ID" хранятся ТОЛЬКО в Secrets / KV Cloudflare.
 *    В репозитории GitHub и в браузере посетителей нет ни домена поставщика, ни drop_price,
 *    ни контактов, ни внутренних UUID.
 * 2. Строгий CORS allowlist (только указанные домены в ALLOWED_ORIGINS).
 * 3. Кэширование на edge (по умолчанию 45 сек): даже тысячи посетителей не спамят API поставщика.
 * 4. Circuit breaker + строгая валидация: если API поставщика недоступен, вернул ошибку или
 *    подозрительно пустой список, отдаётся последний проверенный снимок (stale: true) — наличие
 *    на сайте никогда не обнуляется из-за сбоя.
 * 5. Ошибки никогда не раскрывают URL, стек или внутренние детали.
 *
 * Переменные окружения / Secrets в Cloudflare:
 *   SUPPLIER_API_URL   (Secret) — полный URL JSON API каталога поставщика
 *   ITEM_MAP_PART_1    (Secret) — JSON {"ST-001":"...", ...} (часть 1, до 5 КБ)
 *   ITEM_MAP_PART_2    (Secret) — JSON {"ST-085":"...", ...} (часть 2, до 5 КБ)
 *   (опционально ITEM_MAP_JSON или KV-байндинг SYNC_KV с ключом "item_map")
 *   PRICE_MARKUP       (Var)    — наценка в рублях, по умолчанию "400"
 *   ALLOWED_ORIGINS    (Var)    — разрешённые Origin через запятую
 *                                 пример: "https://mnemaxsimy111-spec.github.io"
 *   CACHE_TTL_SECONDS  (Var)    — свежесть снимка в секундах (по умолчанию "45", мин "15", макс "600")
 *   STRICT_ORIGIN      (Var)    — "true", чтобы требовать заголовок Origin из allowlist на /live
 */

const SAFE_SIZE_RE = /^[A-Za-z0-9А-Яа-яЁё().\s/-]+$/;
const SAFE_ART_RE = /^ST-\d{3,5}$/;
const MIN_PRICE = 500;
const MAX_PRICE = 150000;
const UPSTREAM_TIMEOUT_MS = 8000;
const FRESH_CACHE_KEY = 'https://internal.stshop.cache/live-fresh';
const STALE_CACHE_KEY = 'https://internal.stshop.cache/live-last-good';
const STALE_TTL_SECONDS = 86400; // 24 часа

let memLastGood = null; // fallback внутри текущего isolate

function clampInt(val, fallback, min, max) {
  const n = Number.parseInt(String(val ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parseAllowedOrigins(env) {
  const raw = String(env.ALLOWED_ORIGINS || '').trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function getCorsHeaders(request, allowedOrigins) {
  const origin = (request.headers.get('Origin') || '').replace(/\/+$/, '');
  const isAllowed = origin && allowedOrigins.includes(origin);
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Vary': 'Origin',
  };
  if (isAllowed) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Accept';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return { headers, origin, isAllowed };
}

function jsonResponse(body, status, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

async function loadItemMap(env) {
  const merged = {};
  const addChunk = (raw) => {
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [art, uid] of Object.entries(parsed)) {
      if (SAFE_ART_RE.test(art) && typeof uid === 'string' && uid.trim().length > 0) {
        merged[art] = uid.trim();
      }
    }
  };

  if (env.SYNC_KV && typeof env.SYNC_KV.get === 'function') {
    const kvRaw = await env.SYNC_KV.get('item_map');
    if (kvRaw) addChunk(kvRaw);
  }
  if (!Object.keys(merged).length) {
    if (env.ITEM_MAP_JSON) addChunk(env.ITEM_MAP_JSON);
    for (let i = 1; i <= 10; i++) {
      const part = env[`ITEM_MAP_PART_${i}`];
      if (part) addChunk(part);
    }
  }
  return merged;
}

function sanitizeSizes(rawSizes) {
  if (!Array.isArray(rawSizes)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of rawSizes) {
    if (!entry || entry.available !== true) continue;
    const s = String(entry.size ?? '').trim();
    if (!s || s.length > 20 || !SAFE_SIZE_RE.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 24) break;
  }
  return out;
}

function buildSafeSnapshot(rawPayload, artToUid, markup) {
  const list = Array.isArray(rawPayload)
    ? rawPayload
    : (rawPayload && Array.isArray(rawPayload.items) ? rawPayload.items : null);
  if (!list || list.length === 0) return null;

  const byUid = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
    byUid.set(item.id.trim(), item);
  }

  const items = {};
  let count = 0;
  let inStockCount = 0;
  for (const [art, uid] of Object.entries(artToUid)) {
    const src = byUid.get(uid);
    if (!src) continue;
    const rawDrop = Number(src.drop_price);
    if (!Number.isFinite(rawDrop) || rawDrop <= 0) continue;
    const price = Math.round(rawDrop) + markup;
    if (price < MIN_PRICE || price > MAX_PRICE) continue;
    const stock = src.is_in_stock === true;
    const sizes = stock ? sanitizeSizes(src.sizes) : [];
    items[art] = { stock, sizes, price };
    count++;
    if (stock) inStockCount++;
  }

  const expected = Object.keys(artToUid).length;
  const minValid = Math.max(10, Math.floor(expected * 0.65));
  if (expected === 0 || count < minValid) return null;

  // Защита от аномального "обнуления" всего наличия при сбое API
  if (inStockCount === 0 && expected >= 20) return null;

  return {
    updatedAt: new Date().toISOString(),
    stale: false,
    count,
    inStock: inStockCount,
    items,
  };
}

async function readCacheJson(cache, key) {
  try {
    const res = await cache.match(new Request(key));
    if (!res) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function writeCacheJson(cache, key, data, ttlSeconds) {
  try {
    const res = new Response(JSON.stringify(data), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${ttlSeconds}`,
      },
    });
    await cache.put(new Request(key), res);
  } catch {
    // ignore cache errors
  }
}

async function readLastGood(env, cache) {
  if (memLastGood) return memLastGood;
  const cached = await readCacheJson(cache, STALE_CACHE_KEY);
  if (cached) {
    memLastGood = cached;
    return cached;
  }
  if (env.SYNC_KV && typeof env.SYNC_KV.get === 'function') {
    try {
      const kvData = await env.SYNC_KV.get('last_good_snapshot', 'json');
      if (kvData) {
        memLastGood = kvData;
        return kvData;
      }
    } catch {
      // ignore KV read errors
    }
  }
  return null;
}

async function writeLastGood(env, cache, snapshot, ctx) {
  memLastGood = snapshot;
  ctx.waitUntil(writeCacheJson(cache, STALE_CACHE_KEY, snapshot, STALE_TTL_SECONDS));
  if (env.SYNC_KV && typeof env.SYNC_KV.put === 'function') {
    ctx.waitUntil(
      env.SYNC_KV.put('last_good_snapshot', JSON.stringify(snapshot), {
        expirationTtl: STALE_TTL_SECONDS,
      }).catch(() => {})
    );
  }
}

async function fetchUpstreamSnapshot(env, artToUid, markup) {
  const apiUrl = String(env.SUPPLIER_API_URL || '').trim();
  if (!apiUrl || !apiUrl.startsWith('https://')) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const resp = await fetch(apiUrl, {
      method: 'GET',
      signal: ctrl.signal,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'STShop-Sync-Proxy/1.0',
      },
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    if (!resp.ok) return null;
    const raw = await resp.json();
    return buildSafeSnapshot(raw, artToUid, markup);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const allowedOrigins = parseAllowedOrigins(env);
    const { headers: corsHeaders, origin, isAllowed } = getCorsHeaders(request, allowedOrigins);

    if (request.method === 'OPTIONS') {
      if (origin && !isAllowed && allowedOrigins.length > 0) {
        return new Response(null, { status: 403, headers: corsHeaders });
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, corsHeaders);
    }

    // Проверка Origin для браузерных запросов
    if (allowedOrigins.length > 0 && origin && !isAllowed) {
      return jsonResponse({ error: 'forbidden_origin' }, 403, corsHeaders);
    }

    if (url.pathname === '/health') {
      const configured = Boolean(env.SUPPLIER_API_URL);
      return jsonResponse({ ok: true, configured }, 200, {
        ...corsHeaders,
        'Cache-Control': 'no-store',
      });
    }

    if (url.pathname !== '/live') {
      return jsonResponse({ error: 'not_found' }, 404, corsHeaders);
    }

    if (String(env.STRICT_ORIGIN).toLowerCase() === 'true' && allowedOrigins.length > 0 && !isAllowed) {
      return jsonResponse({ error: 'origin_required' }, 403, corsHeaders);
    }

    const ttl = clampInt(env.CACHE_TTL_SECONDS, 45, 15, 600);
    const markup = clampInt(env.PRICE_MARKUP, 400, 0, 50000);
    const cache = caches.default;

    // 1. Свежий edge-кэш
    const fresh = await readCacheJson(cache, FRESH_CACHE_KEY);
    if (fresh) {
      return jsonResponse(fresh, 200, {
        ...corsHeaders,
        'Cache-Control': `public, max-age=${Math.min(30, ttl)}, s-maxage=${ttl}`,
        'X-Sync-Cache': 'HIT',
      });
    }

    // 2. Загружаем карту соответствий (только из Secrets / KV)
    let artToUid;
    try {
      artToUid = await loadItemMap(env);
    } catch {
      return jsonResponse({ error: 'config_error' }, 500, corsHeaders);
    }
    if (!Object.keys(artToUid).length) {
      return jsonResponse({ error: 'map_not_configured' }, 500, corsHeaders);
    }

    // 3. Свежий запрос к поставщику с таймаутом и проверкой целостности
    const freshSnapshot = await fetchUpstreamSnapshot(env, artToUid, markup);
    if (freshSnapshot) {
      ctx.waitUntil(writeCacheJson(cache, FRESH_CACHE_KEY, freshSnapshot, ttl));
      await writeLastGood(env, cache, freshSnapshot, ctx);
      return jsonResponse(freshSnapshot, 200, {
        ...corsHeaders,
        'Cache-Control': `public, max-age=${Math.min(30, ttl)}, s-maxage=${ttl}`,
        'X-Sync-Cache': 'MISS',
      });
    }

    // 4. Circuit breaker: при сбое поставщика возвращаем последний проверенный снимок
    const lastGood = await readLastGood(env, cache);
    if (lastGood) {
      const stalePayload = { ...lastGood, stale: true };
      // Короткий кэш на 15 сек, чтобы не добивать упавший API
      ctx.waitUntil(writeCacheJson(cache, FRESH_CACHE_KEY, stalePayload, 15));
      return jsonResponse(stalePayload, 200, {
        ...corsHeaders,
        'Cache-Control': 'public, max-age=10, s-maxage=15',
        'X-Sync-Cache': 'STALE',
      });
    }

    return jsonResponse({ error: 'upstream_unavailable' }, 502, {
      ...corsHeaders,
      'Cache-Control': 'no-store',
    });
  },
};
