// Groceries API: a small Cloudflare Worker in front of Kroger's public Product + Locations APIs.
//
//   GET /stores?zip=40475                 -> [{ locationId, name, chain, address }]
//   GET /search?q=milk&locationId=…       -> [{ productId, upc, name, brand, size, price, promo, image, imageUrl }]
//   GET /img?u=<https://…kroger.com/…>    -> the image bytes (kroger.com hosts only)
//
// Secrets (never sent to the browser): KROGER_CLIENT_ID, KROGER_CLIENT_SECRET.
// Vars: ALLOWED_ORIGIN (comma-separated; "*" may stand for a port, e.g. http://localhost:*).
//       KROGER_BASE (optional, only for local tests against a mock).

import indexHtml from '../../site/index.html';
import manifest from '../../site/manifest.webmanifest';
import iconSvg from '../../site/icon.svg';
import icon192 from '../../site/icon-192.png';
import icon512 from '../../site/icon-512.png';
import iconMask from '../../site/icon-maskable-512.png';
import touchIcon from '../../site/apple-touch-icon.png';
import swJs from '../../site/sw.js';

// The app's own files, served from the Worker's URL.
// A short fingerprint of the app page, so open copies can tell when a newer version is live.
const BUILD = (() => { let h = 0; for (let i = 0; i < indexHtml.length; i++) h = (h * 31 + indexHtml.charCodeAt(i)) | 0; return (h >>> 0).toString(36); })();
const PAGE = indexHtml.replace("'__BUILD__'", `'${BUILD}'`);
const SITE = {
  '/': [PAGE, 'text/html; charset=utf-8', 0],
  '/index.html': [PAGE, 'text/html; charset=utf-8', 0],
  '/manifest.webmanifest': [manifest, 'application/manifest+json', 86400],
  '/icon.svg': [iconSvg, 'image/svg+xml', 86400],
  '/icon-192.png': [icon192, 'image/png', 86400],
  '/icon-512.png': [icon512, 'image/png', 86400],
  '/icon-maskable-512.png': [iconMask, 'image/png', 86400],
  '/apple-touch-icon.png': [touchIcon, 'image/png', 86400],
  '/sw.js': [swJs, 'text/javascript; charset=utf-8', 0],
};

const DEFAULT_BASE = 'https://api.kroger.com/v1';
const SCOPE = 'product.compact';
const SEARCH_TTL = 6 * 3600;   // seconds
const STORES_TTL = 24 * 3600;
const IMG_TTL = 30 * 86400;

let token = null;              // { value, exp } kept for the life of this isolate
const mem = new Map();         // small in-isolate result cache: key -> { exp, data }

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin');
    const allowed = matchOrigin(origin, env.ALLOWED_ORIGIN);

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: allowed ? 204 : 403, headers: corsHeaders(allowed) });
    }
    const isSync = url.pathname.startsWith('/sync/');
    if (req.method !== 'GET' && req.method !== 'HEAD' && !(isSync && req.method === 'PUT')) return json({ error: 'Method not allowed' }, 405, allowed);
    // Browsers always send Origin on cross-site fetch(); block other sites. <img> loads send none.
    if (origin && !allowed && url.pathname !== '/img') return json({ error: 'Origin not allowed' }, 403, null);

    const file = SITE[url.pathname];
    if (file && req.method === 'GET') return new Response(file[0], { headers: { 'Content-Type': file[1], 'Cache-Control': file[2] ? `public, max-age=${file[2]}` : 'no-cache' } });

    if (url.pathname === '/version') return json({ build: BUILD }, 200, allowed);

    try {
      if (isSync) return await syncRoute(req, url, env, allowed);
      switch (url.pathname) {
        case '/api': return json({ ok: true, routes: ['/stores?zip=', '/search?q=&locationId=', '/img?u=', '/recipes/ideas?i=', '/recipes/search?q=', '/recipes/one?id='] }, 200, allowed);
        case '/stores': return await stores(url, env, ctx, allowed);
        case '/search': return await search(url, env, ctx, allowed);
        case '/product': return await product(url, env, ctx, allowed);
        case '/off/search': return await offSearch(url, env, ctx, allowed);
        case '/off/product': return await offProduct(url, env, ctx, allowed);
        case '/img': return await image(url);
        case '/recipes/ideas': return await recipeIdeas(url, env, ctx, allowed);
        case '/recipes/search': return await recipeSearch(url, env, ctx, allowed);
        case '/recipes/one': return await recipeOne(url, env, ctx, allowed);
        default: return json({ error: 'Not found' }, 404, allowed);
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 502;
      const msg = e instanceof HttpError ? e.message : 'Something went wrong talking to Kroger';
      if (!(e instanceof HttpError)) console.error(e && e.stack || e);
      return json({ error: msg }, status, allowed);
    }
  },
};

/* ---------------- routes ---------------- */

async function stores(url, env, ctx, allowed) {
  const zip = (url.searchParams.get('zip') || '').trim();
  if (!/^\d{5}$/.test(zip)) throw new HttpError(400, 'Enter a 5-digit ZIP code');
  const data = await cached(`stores:${zip}`, STORES_TTL, url, ctx, async () => {
    const r = await kroger(env, ctx, '/locations', { 'filter.zipCode.near': zip, 'filter.limit': '10' });
    return (r.data || []).map(l => ({
      locationId: l.locationId,
      name: l.name || '',
      chain: l.chain || '',
      address: fmtAddress(l.address),
    }));
  });
  return json(data, 200, allowed, STORES_TTL);
}

async function search(url, env, ctx, allowed) {
  const q = cleanTerm(url.searchParams.get('q'));
  if (q.length < 2) throw new HttpError(400, 'Type at least 2 letters to search');
  const loc = (url.searchParams.get('locationId') || '').trim();
  if (loc && !/^[A-Za-z0-9]{1,16}$/.test(loc)) throw new HttpError(400, 'Bad locationId');
  let limit = parseInt(url.searchParams.get('limit') || '20', 10);
  limit = Math.min(50, Math.max(1, Number.isFinite(limit) ? limit : 20));
  let start = parseInt(url.searchParams.get('start') || '0', 10);
  start = Math.min(250, Math.max(0, Number.isFinite(start) ? start : 0));   // Kroger pages up to 250 results

  const data = await cached(`search4:${loc}:${limit}:${start}:${q.toLowerCase()}`, SEARCH_TTL, url, ctx, async () => {
    const params = { 'filter.term': q, 'filter.limit': String(limit) };
    if (start) params['filter.start'] = String(start);
    if (loc) params['filter.locationId'] = loc;
    const r = await kroger(env, ctx, '/products', params);
    return (r.data || []).map(p => mapProduct(p, url.origin)).filter(p => p.productId && p.name);
  });
  return json(data, 200, allowed, SEARCH_TTL);
}

// Full details for one product: rating, stock, aisle, nutrition, all photos.
async function product(url, env, ctx, allowed) {
  const id = (url.searchParams.get('id') || '').trim();
  if (!/^[0-9A-Za-z]{1,20}$/.test(id)) throw new HttpError(400, 'Bad product id');
  const loc = (url.searchParams.get('locationId') || '').trim();
  if (loc && !/^[A-Za-z0-9]{1,16}$/.test(loc)) throw new HttpError(400, 'Bad locationId');
  const data = await cached(`product2:${loc}:${id}`, SEARCH_TTL, url, ctx, async () => {
    const r = await kroger(env, ctx, `/products/${encodeURIComponent(id)}`, loc ? { 'filter.locationId': loc } : {});
    const p = r.data;
    if (!p) throw new HttpError(404, 'Kroger has no details for that product');
    return mapDetails(p, url.origin);
  });
  return json(data, 200, allowed, SEARCH_TTL);
}

const UNIT = { GRM: 'g', MGM: 'mg', MC: 'mcg', ME: 'mcg', E14: 'cal', KCAL: 'cal', MLT: 'ml', LTR: 'L', ONZ: 'oz' };
function mapDetails(p, origin) {
  const base = mapProduct(p, origin);
  const item = (Array.isArray(p.items) && p.items[0]) || {};
  const n = (p.nutritionInformation || [])[0];
  const proxied = u => `${origin}/img?u=${encodeURIComponent(u)}`;
  const images = (p.images || []).map(i => {
    const sz = (i.sizes || []).find(x => x.size === 'large') || (i.sizes || []).find(x => x.size === 'xlarge') || (i.sizes || [])[0];
    return sz && sz.url ? { perspective: i.perspective || '', featured: !!i.featured, url: proxied(sz.url) } : null;
  }).filter(Boolean).sort((a, b) => (b.featured - a.featured) || ((b.perspective === 'front') - (a.perspective === 'front')));
  const rr = p.ratingsAndReviews || {};
  const unit = u => (u && (u.abbreviation || UNIT[u.code] || (u.name || '').toLowerCase())) || '';
  return {
    ...base,
    soldBy: item.soldBy || '',
    promoEnds: base.promo && item.price && item.price.expirationDate && !/^9999/.test(item.price.expirationDate.value) ? item.price.expirationDate.value.slice(0, 10) : null,
    stock: (item.inventory && item.inventory.stockLevel) || null,
    fulfillment: item.fulfillment || null,
    rating: num(rr.averageOverallRating),
    reviews: num(rr.totalReviewCount),
    categories: p.categories || [],
    countryOrigin: p.countryOrigin || '',
    temperature: (p.temperature && p.temperature.indicator) || '',
    snap: !!p.snapEligible,
    organic: !!p.organicClaimName && p.organicClaimName !== 'NO',
    netWeight: (p.itemInformation && p.itemInformation.netWeight) ? String(p.itemInformation.netWeight).replace(/\s*\[([a-z]+?)(_av)?\]/i, ' $1') : '',
    pageUrl: p.productPageURI ? 'https://www.kroger.com' + String(p.productPageURI).split('?')[0] : null,
    images,
    nutrition: n ? {
      servingSize: n.servingSize ? `${n.servingSize.quantity ?? ''} ${unit(n.servingSize.unitOfMeasure)}`.trim() : '',
      servings: n.servingsPerPackage ? (n.servingsPerPackage.description || String(n.servingsPerPackage.value || '')) : '',
      ingredients: n.ingredientStatement || '',
      score: n.nutritionalRating != null ? String(n.nutritionalRating) : '',
      nutrients: (n.nutrients || []).filter(x => x.quantity != null).map(x => ({ name: x.displayName || x.description || x.code, quantity: x.quantity, unit: unit(x.unitOfMeasure), dv: x.percentDailyIntake ?? null })),
    } : null,
  };
}

/* ---------------- Open Food Facts (every store that isn't Kroger) ---------------- */
// Free, open product database: names, photos, nutrition. No prices. No key needed, but they ask for a named User-Agent.
const OFF_UA = 'GroceriesApp/1.0 (personal grocery list)';
async function offFetch(u) {
  const r = await fetch(u, { headers: { 'User-Agent': OFF_UA, Accept: 'application/json' } });
  if (r.status === 429) throw new HttpError(429, 'Open Food Facts is busy. Try again in a minute.');
  if (r.status === 404) throw new HttpError(404, 'Open Food Facts has no details for that product');
  if (!r.ok) throw new HttpError(502, `Open Food Facts answered ${r.status}`);
  return r.json();
}
const offBrand = b => { const x = (Array.isArray(b) ? b : String(b || '').split(',')).map(x => String(x).replace(/^[a-z]{2}:/, '').trim()).filter(Boolean)[0] || '';
  return /^[a-z0-9]+(-[a-z0-9]+)+$/.test(x) ? x.split('-').map(w => w[0].toUpperCase() + w.slice(1)).join(' ') : x; };
const offProxied = (origin, u) => u ? `${origin}/img?u=${encodeURIComponent(u)}` : null;

// Stores Open Food Facts knows well enough to filter by. [tag in Open Food Facts, word in Open Prices store names, display name]
const OFF_STORES = { costco: ['costco', 'costco', 'Costco'], aldi: ['aldi', 'aldi', 'ALDI'], target: ['target', 'target', 'Target'], walmart: ['walmart', 'walmart', 'Walmart'],
  meijer: ['meijer', 'meijer', 'Meijer'], publix: ['publix', 'publix', 'Publix'], walgreens: ['walgreens', 'walgreens', 'Walgreens'], 'whole foods': ['whole foods', 'whole foods', 'Whole Foods'] };
const storeInfo = name => { const e = OFF_STORES[String(name || '').toLowerCase().replace(/\s+market$/, '').trim()]; return e ? { tag: e[0], kw: e[1], label: e[2] } : null; };

// Shopper-reported prices (Open Prices, a sister project of Open Food Facts). Newest USD price per product at that store.
async function storePrices(codes, kw) {
  if (!codes.length) return {};
  const u = new URL('https://prices.openfoodfacts.org/api/v1/prices');
  u.searchParams.set('product_code__in', codes.join(','));
  u.searchParams.set('currency', 'USD');
  u.searchParams.set('size', '100');
  u.searchParams.set('order_by', '-date');
  let r; try { r = await offFetch(u); } catch { return {}; }
  const out = {};
  for (const p of r.items || []) {
    const loc = p.location || {};
    if (p.currency !== 'USD' || out[p.product_code]) continue;
    if (kw && !String(loc.osm_name || '').toLowerCase().includes(kw)) continue;
    out[p.product_code] = priceOf(p);
  }
  return out;
}
function priceOf(p) {
  const loc = p.location || {}, was = num(p.price_without_discount), now = num(p.price);
  return { price: p.price_is_discounted && was > now ? was : now, promo: p.price_is_discounted && was > now ? now : null,
    priceDate: p.date || null, priceStore: loc.osm_name || '', priceCity: loc.osm_address_city || '', pricePer: p.price_per || null };
}

// Kroger product IDs are the barcode without its check digit, padded to 13 digits.
const krogerId = code => { const d = String(code || '').replace(/\D/g, ''); return d.length >= 12 ? d.slice(0, -1).padStart(13, '0').slice(-13) : null; };
// Shopper ratings for products from other stores, borrowed from Kroger when it sells the same barcode.
async function krogerRatings(env, ctx, codes) {
  const ids = [...new Set(codes.map(krogerId).filter(Boolean))].slice(0, 50);
  if (!ids.length || !env.KROGER_CLIENT_ID) return {};
  try {
    const r = await kroger(env, ctx, '/products', { 'filter.productId': ids.join(','), 'filter.limit': '50' });
    const out = {};
    for (const p of r.data || []) {
      const rr = p.ratingsAndReviews || {};
      if (num(rr.averageOverallRating)) out[p.productId] = { rating: num(rr.averageOverallRating), reviews: num(rr.totalReviewCount) || 0, ratingSource: 'Kroger' };
    }
    return out;
  } catch { return {}; }
}

async function offSearch(url, env, ctx, allowed) {
  const q = cleanTerm(url.searchParams.get('q'));
  if (q.length < 2) throw new HttpError(400, 'Type at least 2 letters to search');
  const info = storeInfo(url.searchParams.get('store'));
  let start = parseInt(url.searchParams.get('start') || '0', 10);
  start = Math.min(980, Math.max(0, Number.isFinite(start) ? start : 0));
  const page = Math.floor(start / 20) + 1;
  const data = await cached(`off4:${info ? info.tag : '*'}:${page}:${q.toLowerCase()}`, SEARCH_TTL, url, ctx, async () => {
    const u = new URL('https://search.openfoodfacts.org/search');
    u.searchParams.set('q', `${q.replace(/["\\]/g, ' ')}${info ? ` stores:"${info.tag}"` : ''} countries:"en:united-states"`);
    u.searchParams.set('langs', 'en');
    u.searchParams.set('sort_by', '-unique_scans_n');
    u.searchParams.set('page', String(page));
    u.searchParams.set('page_size', '20');
    u.searchParams.set('fields', 'code,product_name,product_name_en,brands,quantity,image_front_small_url,image_front_url,nutriscore_grade,stores');
    const r = await offFetch(u);
    const hits = (r.hits || []).map(h => {
      const name = h.product_name_en || h.product_name || '';
      const img = h.image_front_small_url || h.image_front_url || null;
      return name && img ? { productId: 'off:' + h.code, upc: h.code, name, brand: offBrand(h.brands), size: h.quantity || '', price: null, promo: null,
        image: offProxied(url.origin, img), imageUrl: img, rating: null, reviews: null, nutriscore: h.nutriscore_grade || null, source: 'off',
        store: info ? info.label : null } : null;
    }).filter(Boolean);
    const [prices, ratings] = await Promise.all([info ? storePrices(hits.map(h => h.upc), info.kw) : {}, krogerRatings(env, ctx, hits.map(h => h.upc))]);
    hits.forEach(h => { if (prices[h.upc]) Object.assign(h, prices[h.upc]); const rt = ratings[krogerId(h.upc)]; if (rt) Object.assign(h, rt); });
    return { items: hits, more: page < (r.page_count || 0), store: info ? info.label : null };
  });
  return json(data, 200, allowed, SEARCH_TTL);
}

const OFF_NUT = [['energy-kcal', 'Calories', ''], ['fat', 'Total Fat', 'g'], ['saturated-fat', 'Saturated Fat', 'g'], ['trans-fat', 'Trans Fat', 'g'], ['cholesterol', 'Cholesterol', 'mg'],
  ['sodium', 'Sodium', 'mg'], ['carbohydrates', 'Total Carbohydrate', 'g'], ['fiber', 'Dietary Fiber', 'g'], ['sugars', 'Sugar', 'g'], ['added-sugars', 'Added Sugars', 'g'], ['proteins', 'Protein', 'g']];
async function offProduct(url, env, ctx, allowed) {
  const code = (url.searchParams.get('code') || '').replace(/^off:/, '').trim();
  if (!/^\d{6,14}$/.test(code)) throw new HttpError(400, 'Bad product code');
  const info = storeInfo(url.searchParams.get('store'));
  const data = await cached(`offp4:${info ? info.tag : '*'}:${code}`, SEARCH_TTL, url, ctx, async () => {
    const r = await offFetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=code,product_name,product_name_en,brands,quantity,image_front_url,image_ingredients_url,image_nutrition_url,image_packaging_url,nutriments,serving_size,nutrition_data_per,ingredients_text_en,ingredients_text,nutriscore_grade,nova_group,categories,labels,stores,origins`);
    const p = r.product;
    if (!p) throw new HttpError(404, 'Open Food Facts has no details for that product');
    const n = p.nutriments || {}, per = n['energy-kcal_serving'] != null ? 'serving' : '100g';
    // Shopper-entered data: hide values that can't be real (e.g. milligrams typed as grams).
    const MAX100 = { cholesterol: 1.5, sodium: 8, 'trans-fat': 50 };
    let dubious = false;
    const nutrients = OFF_NUT.map(([k, name, unit]) => {
      let v = n[`${k}_${per}`]; if (v == null || v === '') return null;
      const v100 = Number(n[`${k}_100g`]);
      if (k !== 'energy-kcal' && (v100 > (MAX100[k] ?? 100) || Number(v) > 1000)) { dubious = true; return null; }
      v = Number(v); if (!Number.isFinite(v)) return null;
      if (unit === 'mg') v = v * 1000;   // Open Food Facts stores these in grams
      return { name, quantity: Math.round(v * 10) / 10, unit, dv: null };
    }).filter(Boolean);
    const imgs = [p.image_front_url, p.image_nutrition_url, p.image_ingredients_url, p.image_packaging_url].filter(Boolean)
      .map((u, i) => ({ perspective: ['front', 'nutrition', 'ingredients', 'packaging'][i], featured: i === 0, url: offProxied(url.origin, u) }));
    const img = p.image_front_url || null;
    // Prices: newest at the selected store, plus a few recent ones from other stores for comparison.
    let here = null; const elsewhere = [];
    try {
      const pr = await offFetch(`https://prices.openfoodfacts.org/api/v1/prices?product_code=${code}&currency=USD&size=30&order_by=-date`);
      const seen = new Set();
      for (const x of pr.items || []) {
        if (x.currency !== 'USD') continue;
        const nm = String((x.location || {}).osm_name || '');
        if (info && !here && nm.toLowerCase().includes(info.kw)) { here = priceOf(x); continue; }
        if (elsewhere.length < 3 && nm && !seen.has(nm.toLowerCase()) && !(info && nm.toLowerCase().includes(info.kw))) { seen.add(nm.toLowerCase()); elsewhere.push(priceOf(x)); }
      }
    } catch { /* prices are a bonus */ }
    const rt = (await krogerRatings(env, ctx, [p.code]))[krogerId(p.code)] || {};
    return {
      ...(here || {}), store: info ? info.label : null, otherPrices: elsewhere,
      productId: 'off:' + p.code, upc: p.code, name: p.product_name_en || p.product_name || '', brand: offBrand(p.brands), size: p.quantity || '',
      price: here ? here.price : null, promo: here ? here.promo : null, image: offProxied(url.origin, img), imageUrl: img, rating: rt.rating || null, reviews: rt.reviews || null, ratingSource: rt.ratingSource || null, source: 'off',
      nutriscore: p.nutriscore_grade && /^[a-e]$/.test(p.nutriscore_grade) ? p.nutriscore_grade : null,
      nova: p.nova_group || null,
      labels: String(p.labels || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 6),
      stores: String(p.stores || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 6),
      categories: String(p.categories || '').split(',').map(x => x.trim()).filter(Boolean).slice(-2),
      countryOrigin: p.origins || '',
      images: imgs,
      pageUrl: `https://world.openfoodfacts.org/product/${p.code}`,
      nutrition: (nutrients.length || p.ingredients_text_en || p.ingredients_text) ? {
        servingSize: per === 'serving' ? (p.serving_size || '1 serving') : '100 g', servings: '',
        ingredients: p.ingredients_text_en || p.ingredients_text || '', score: '', nutrients, dubious,
      } : null,
    };
  });
  return json(data, 200, allowed, SEARCH_TTL);
}

async function image(url) {
  const raw = url.searchParams.get('u') || '';
  let t;
  try { t = new URL(raw); } catch { t = null; }
  if (!t || t.protocol !== 'https:' || !isKrogerHost(t.hostname)) {
    return json({ error: 'Only Kroger and Open Food Facts images are allowed' }, 400, null);
  }
  const r = await fetch(t.toString(), {
    headers: { Accept: 'image/avif,image/webp,image/*,*/*;q=0.8', 'User-Agent': OFF_UA },
    cf: { cacheEverything: true, cacheTtl: IMG_TTL },
  });
  // Re-check where any redirect ended up.
  if (r.url && !isKrogerHost(new URL(r.url).hostname)) return new Response('Bad redirect', { status: 502 });
  if (!r.ok) return new Response('Image not found', { status: r.status === 404 ? 404 : 502 });
  const type = r.headers.get('Content-Type') || '';
  if (!type.startsWith('image/')) return new Response('Not an image', { status: 415 });
  return new Response(r.body, {
    headers: {
      'Content-Type': type,
      'Cache-Control': `public, max-age=${IMG_TTL}, immutable`,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/* ---------------- recipes (TheMealDB) ---------------- */
// Free recipe database. Every recipe keeps a link to the website it came from.
const MEAL_TTL = 7 * 86400;
const mealBase = env => (env.MEALDB_BASE || 'https://www.themealdb.com/api/json/v1/1').replace(/\/$/, '');
async function mealFetch(env, path) {
  const r = await fetch(mealBase(env) + path, { headers: { 'User-Agent': OFF_UA, Accept: 'application/json' } });
  if (!r.ok) throw new HttpError(502, `The recipe site answered ${r.status}`);
  const t = await r.text();
  try { return JSON.parse(t); } catch { return {}; }
}
const mealTerm = t => String(t || '').toLowerCase().replace(/[^a-z ]+/g, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 3).join(' ');
const safeUrl = u => { try { const x = new URL(String(u || '').trim()); return x.protocol === 'https:' || x.protocol === 'http:' ? x.toString() : ''; } catch { return ''; } };
// Instructions come as one block of text. Turn it into numbered steps.
function mealSteps(text) {
  let lines = String(text || '').replace(/\r/g, '').split(/\n+/).map(s => s.trim())
    .filter(s => s && !/^(step\s*)?\d+[.:)]?$/i.test(s))
    .map(s => s.replace(/^(step\s*\d+[.:)]?\s*|\d+[.)]\s+|[-•▢]\s*)/i, '').trim()).filter(Boolean);
  if (lines.length === 1 && lines[0].length > 160) {
    const sent = lines[0].match(/[^.!?]+[.!?]+["')]*\s*|[^.!?]+$/g) || [lines[0]];
    lines = [];
    for (let i = 0; i < sent.length; i += 2) lines.push(sent.slice(i, i + 2).join('').trim());
  }
  return lines.slice(0, 40);
}
function mapMeal(m) {
  if (!m || !m.idMeal || !m.strMeal) return null;
  const ing = [];
  for (let i = 1; i <= 20; i++) {
    const n = String(m['strIngredient' + i] || '').trim();
    if (n) ing.push({ n: n.slice(0, 60), q: String(m['strMeasure' + i] || '').trim().slice(0, 40) });
  }
  return { id: 'm' + String(m.idMeal).replace(/\D/g, ''), name: String(m.strMeal).slice(0, 100), img: safeUrl(m.strMealThumb), cat: m.strCategory || '', area: m.strArea || '',
    src: safeUrl(m.strSource), video: safeUrl(m.strYoutube), ing, steps: mealSteps(m.strInstructions) };
}
const mealLookup = (env, url, ctx, id) => cached(`meal1:${id}`, MEAL_TTL, url, ctx, async () => {
  const r = await mealFetch(env, `/lookup.php?i=${id}`);
  return mapMeal((r.meals || [])[0]);
});
const mealFilter = (env, url, ctx, t) => cached(`mealf1:${t}`, MEAL_TTL, url, ctx, async () => {
  const r = await mealFetch(env, `/filter.php?i=${encodeURIComponent(t.replace(/ /g, '_'))}`);
  return Array.isArray(r.meals) ? r.meals.map(m => String(m.idMeal || '').replace(/\D/g, '')).filter(Boolean) : [];
});
// ?i=chicken,rice,eggs&seed=2 -> recipes that use the most of those, with full steps
async function recipeIdeas(url, env, ctx, allowed) {
  const terms = [...new Set((url.searchParams.get('i') || '').split(',').map(mealTerm).filter(Boolean))].slice(0, 8);
  const seed = Math.max(0, Math.min(1e6, parseInt(url.searchParams.get('seed') || '0', 10) || 0));
  const want = Math.max(1, Math.min(12, parseInt(url.searchParams.get('n') || '8', 10) || 8));
  const use = terms.length ? terms : ['chicken', 'beef', 'pasta', 'egg', 'rice'];
  const hits = new Map();
  await Promise.all(use.map(async t => {
    let ids = await mealFilter(env, url, ctx, t);
    // "chicken breast" may not be listed; try its words alone
    if (!ids.length && t.includes(' ')) { const w = t.split(' '); ids = await mealFilter(env, url, ctx, w[w.length - 1]); if (!ids.length) ids = await mealFilter(env, url, ctx, w[0]); }
    ids.forEach(id => hits.set(id, (hits.get(id) || 0) + 1));
  }));
  // more of your ingredients first; within that, a seeded shuffle so Refresh shows others
  const mix = id => { let h = seed * 2654435761 + (+id); h = Math.imul(h ^ (h >>> 15), 2246822507); return (h ^ (h >>> 13)) >>> 0; };
  const pick = [...hits.entries()].sort((a, b) => (b[1] - a[1]) || (mix(a[0]) - mix(b[0]))).slice(0, want).map(x => x[0]);
  const meals = (await Promise.all(pick.map(id => mealLookup(env, url, ctx, id).catch(() => null)))).filter(Boolean);
  return json({ meals, total: hits.size }, 200, allowed, 600);
}
async function recipeSearch(url, env, ctx, allowed) {
  const q = cleanTerm(url.searchParams.get('q')).toLowerCase();
  if (q.length < 2) throw new HttpError(400, 'Type at least 2 letters to search');
  const meals = await cached(`meals1:${q}`, MEAL_TTL, url, ctx, async () => {
    const r = await mealFetch(env, `/search.php?s=${encodeURIComponent(q)}`);
    let list = (r.meals || []).map(mapMeal).filter(Boolean);
    if (!list.length) {   // try it as an ingredient: "chicken thighs"
      const ids = (await mealFilter(env, url, ctx, mealTerm(q))).slice(0, 12);
      list = (await Promise.all(ids.map(id => mealLookup(env, url, ctx, id).catch(() => null)))).filter(Boolean);
    }
    return list.slice(0, 12);
  });
  return json({ meals }, 200, allowed, 600);
}
async function recipeOne(url, env, ctx, allowed) {
  const id = String(url.searchParams.get('id') || '').replace(/^m/, '');
  if (!/^\d{1,9}$/.test(id)) throw new HttpError(400, 'Bad recipe id');
  const m = await mealLookup(env, url, ctx, id);
  if (!m) throw new HttpError(404, 'That recipe isn’t available anymore');
  return json(m, 200, allowed, 3600);
}

/* ---------------- sync ---------------- */
// One JSON document per sync code: { at: <ms of last change>, data: <app state> }. Last write wins.
const MAX_SYNC = 6 * 1024 * 1024;
// Once a day, before the first save of the day, the previous version is kept for 30 days
// under CODE:copy:YYYY-MM-DD, so a bad save (or a phone that linked the wrong way) can be undone.
const COPY_TTL = 30 * 86400;
const copyDay = new Map();   // code -> day already copied (per isolate; KV is checked too)
async function syncRoute(req, url, env, allowed) {
  if (!env.SYNC) throw new HttpError(500, 'Sync storage is not set up on the Worker');
  const [code, sub, day] = url.pathname.slice(6).split('/');
  if (!/^[A-Z2-9]{12}$/.test(code)) throw new HttpError(400, 'Bad sync code');
  if (sub !== undefined && sub !== 'copies') throw new HttpError(404, 'Not found');
  if (sub === 'copies') {
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    if (day === undefined || day === '') {
      const r = await env.SYNC.list({ prefix: `${code}:copy:` });
      const copies = r.keys.map(k => ({ day: k.name.slice(code.length + 6), ...(k.metadata || {}) })).sort((a, b) => b.day < a.day ? -1 : 1);
      return json({ copies }, 200, allowed);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, 'Bad day');
    const text = await env.SYNC.get(`${code}:copy:${day}`);
    if (!text) return json({ error: 'No copy saved for that day' }, 404, allowed);
    return new Response(text, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(allowed) } });
  }
  if (req.method === 'PUT') {
    const text = await req.text();
    if (text.length > MAX_SYNC) throw new HttpError(413, 'Your list is too big to sync — remove some photos');
    let body;
    try { body = JSON.parse(text); } catch { throw new HttpError(400, 'Bad sync data'); }
    if (!body || typeof body.at !== 'number' || !body.data || !Array.isArray(body.data.list)) throw new HttpError(400, 'Bad sync data');
    const today = new Date().toISOString().slice(0, 10);
    if (copyDay.get(code) !== today) {
      const ck = `${code}:copy:${today}`;
      const have = await env.SYNC.list({ prefix: ck, limit: 1 });
      if (!have.keys.length) {
        const prev = await env.SYNC.get(code);
        if (prev) {
          let meta = {};
          try { const d = JSON.parse(prev); meta = { at: d.at, n: (d.data.list || []).length, t: (d.data.trips || []).length }; } catch {}
          await env.SYNC.put(ck, prev, { expirationTtl: COPY_TTL, metadata: meta });
        }
      }
      if (copyDay.size > 2000) copyDay.clear();
      copyDay.set(code, today);
    }
    await env.SYNC.put(code, text);
    return json({ ok: true, at: body.at }, 200, allowed);
  }
  const text = await env.SYNC.get(code);
  if (!text) return json({ error: 'No list saved under that code' }, 404, allowed);
  return new Response(text, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(allowed) } });
}

/* ---------------- Kroger ---------------- */

async function kroger(env, ctx, path, params) {
  const base = (env.KROGER_BASE || DEFAULT_BASE).replace(/\/$/, '');
  const u = `${base}${path}?${new URLSearchParams(params)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 250 * attempt));
    const t = await getToken(env, ctx, attempt === 1);
    const r = await fetch(u, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' } });
    if ((r.status === 401 || r.status === 403) && attempt < 2) { if (attempt === 0) token = null; continue; }   // token revoked/expired early, or a passing Kroger hiccup: refresh once
    if (r.status === 400) throw new HttpError(400, 'Kroger didn’t accept that search. Try simpler words.');
    if (r.status === 429) throw new HttpError(429, 'Kroger is busy (daily limit). Try again later.');
    if (!r.ok) throw new HttpError(502, `Kroger answered ${r.status}`);
    return r.json();
  }
  throw new HttpError(502, 'Kroger rejected the access token');
}

async function getToken(env, ctx, force) {
  const now = Date.now();
  if (!force && token && token.exp - 60_000 > now) return token.value;

  const cache = globalThis.caches && caches.default;
  const key = new Request(`https://token.cache.internal/kroger?scope=${SCOPE}`);
  if (!force && cache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        const j = await hit.json();
        if (j && j.value && j.exp - 60_000 > now) { token = j; return j.value; }
      }
    } catch { /* cache is best-effort */ }
  }

  if (!env.KROGER_CLIENT_ID || !env.KROGER_CLIENT_SECRET) {
    throw new HttpError(500, 'Kroger credentials are not set on the Worker');
  }
  const base = (env.KROGER_BASE || DEFAULT_BASE).replace(/\/$/, '');
  const r = await fetch(`${base}/connect/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + btoa(`${env.KROGER_CLIENT_ID}:${env.KROGER_CLIENT_SECRET}`),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: `grant_type=client_credentials&scope=${encodeURIComponent(SCOPE)}`,
  });
  if (!r.ok) throw new HttpError(502, `Kroger sign-in failed (${r.status}). Check the Worker’s Kroger secrets.`);
  const j = await r.json();
  if (!j.access_token) throw new HttpError(502, 'Kroger sign-in returned no token');
  const ttl = Math.max(60, Number(j.expires_in) || 1800);
  token = { value: j.access_token, exp: now + ttl * 1000 };
  if (cache) {
    const res = new Response(JSON.stringify(token), { headers: { 'Cache-Control': `max-age=${ttl - 60}` } });
    ctx.waitUntil(cache.put(key, res).catch(() => {}));
  }
  return token.value;
}

/* ---------------- helpers ---------------- */

// In-isolate memory first, then the Cache API (shared per data centre). Either may miss; Kroger is the source of truth.
async function cached(name, ttl, url, ctx, load) {
  const now = Date.now();
  const m = mem.get(name);
  if (m && m.exp > now) return m.data;

  const cache = globalThis.caches && caches.default;
  const key = new Request(`${url.origin}/__cache/${encodeURIComponent(name)}`);
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) { const data = await hit.json(); remember(name, data, ttl); return data; }
    } catch { /* ignore */ }
  }
  const data = await load();
  remember(name, data, ttl);
  if (cache) {
    const res = new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttl}` } });
    ctx.waitUntil(cache.put(key, res).catch(() => {}));
  }
  return data;
}
function remember(name, data, ttl) {
  if (mem.size > 500) mem.delete(mem.keys().next().value);
  mem.set(name, { exp: Date.now() + ttl * 1000, data });
}

function mapProduct(p, origin) {
  const item = (Array.isArray(p.items) && p.items[0]) || {};
  const pr = item.price || {};
  const price = num(pr.regular);
  let promo = num(pr.promo);
  if (!(promo > 0 && price > 0 && promo < price)) promo = null;   // Kroger sends promo: 0 when there's no sale
  const imageUrl = pickImage(p.images);
  return {
    productId: p.productId || '',
    upc: p.upc || '',
    name: p.description || '',
    brand: p.brand || '',
    size: item.size || '',
    price,
    promo,
    image: imageUrl ? `${origin}/img?u=${encodeURIComponent(imageUrl)}` : null,
    imageUrl,
    rating: num(p.ratingsAndReviews && p.ratingsAndReviews.averageOverallRating),
    reviews: num(p.ratingsAndReviews && p.ratingsAndReviews.totalReviewCount),
    aisle: mapAisle(p.aisleLocations),
    stock: (item.inventory && item.inventory.stockLevel) || null,
  };
}
function mapAisle(list) {
  const a = Array.isArray(list) && list[0];
  return a ? { description: a.description || '', number: a.number || '', side: a.side || '', shelf: a.shelfNumber || '', bay: a.bayNumber || '' } : null;
}

const SIZE_PREF = ['medium', 'large', 'xlarge', 'small', 'thumbnail'];
function pickImage(images) {
  if (!Array.isArray(images) || !images.length) return null;
  const img = images.find(i => i.featured) || images.find(i => i.perspective === 'front') || images[0];
  const sizes = Array.isArray(img.sizes) ? img.sizes : [];
  for (const s of SIZE_PREF) {
    const hit = sizes.find(x => x.size === s && x.url);
    if (hit) return hit.url;
  }
  const any = sizes.find(x => x.url);
  return any ? any.url : null;
}

function fmtAddress(a) {
  if (!a) return '';
  const cityLine = [a.city, [a.state, a.zipCode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return [a.addressLine1, cityLine].filter(Boolean).join(', ');
}

// Kroger's term filter wants plain words (max 8).
function cleanTerm(q) {
  return String(q || '')
    .replace(/[^\p{L}\p{N}%'&.\- ]+/gu, ' ')
    .split(/\s+/).filter(Boolean).slice(0, 8).join(' ')
    .slice(0, 100);
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : (v != null && v !== '' && Number.isFinite(+v) ? +v : null));
const isKrogerHost = h => h === 'kroger.com' || h.endsWith('.kroger.com') || h === 'images.openfoodfacts.org' || h === 'static.openfoodfacts.org';

function matchOrigin(origin, list) {
  if (!origin || !list) return null;
  for (const pat of String(list).split(',').map(s => s.trim()).filter(Boolean)) {
    if (pat === origin) return origin;
    if (pat.includes('*')) {
      const re = new RegExp('^' + pat.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[0-9]+') + '$');
      if (re.test(origin)) return origin;
    }
  }
  return null;
}

function corsHeaders(origin) {
  const h = { Vary: 'Origin' };
  if (origin) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, PUT, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

function json(data, status, origin, maxAge = 0) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': status === 200 && maxAge ? `public, max-age=${Math.min(maxAge, 3600)}` : 'no-store',
      ...corsHeaders(origin),
    },
  });
}
