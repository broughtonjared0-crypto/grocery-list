// A stand-in for api.kroger.com, shaped like the documented responses, for local tests only.
//   node test/mock-kroger.mjs            (listens on :8789)
//   wrangler dev --var KROGER_BASE:http://127.0.0.1:8789/v1
// Accepts client "test-id" / "test-secret". The first token it hands out is rejected once
// by /products, so the Worker's refresh-and-retry path gets exercised.
import http from 'node:http';

const PORT = +process.env.PORT || 8789;
const IMG = upc => ['thumbnail', 'small', 'medium', 'large', 'xlarge']
  .map(size => ({ size, url: `https://www.kroger.com/product/images/${size}/front/${upc}` }));

const PRODUCTS = [
  { productId: '0001111041700', upc: '0001111041700', brand: 'Kroger', description: 'Kroger® 2% Reduced Fat Milk', size: '1 gal', regular: 3.49, promo: 2.99 },
  { productId: '0001111041600', upc: '0001111041600', brand: 'Kroger', description: 'Kroger® Vitamin D Whole Milk', size: '1 gal', regular: 3.59, promo: 0 },
  { productId: '0007225003706', upc: '0007225003706', brand: 'Fairlife', description: 'fairlife® 2% Reduced Fat Ultra-Filtered Milk', size: '52 fl oz', regular: 4.99, promo: 0, badImage: true, stock: 'TEMPORARILY_OUT_OF_STOCK' },
  { productId: '0001111008741', upc: '0001111008741', brand: 'Kroger', description: 'Kroger® Round Top White Bread', size: '20 oz', regular: 1.79, promo: 1.25, noImage: true },
  { productId: '0001111097975', upc: '0001111097975', brand: 'Kroger', description: 'Kroger® Thick Cut Bacon', size: '16 oz', regular: 6.99, promo: 5.49 },
  { productId: '0004470036245', upc: '0004470036245', brand: 'Oscar Mayer', description: 'Oscar Mayer Original Bacon', size: '16 oz', regular: 7.49, promo: 0 },
];

const meal = (idMeal, strMeal, cat, list, text, src) => { const m = { idMeal, strMeal, strCategory: cat, strArea: 'American', strMealThumb: `https://www.themealdb.com/images/media/meals/${idMeal}.jpg`, strInstructions: text, strSource: src, strYoutube: '' };
  list.forEach(([n, q], i) => { m['strIngredient' + (i + 1)] = n; m['strMeasure' + (i + 1)] = q; }); for (let i = list.length + 1; i <= 20; i++) { m['strIngredient' + i] = ''; m['strMeasure' + i] = ''; } return m; };
const MEALS = [
  meal('90001', 'Garlic Chicken and Rice', 'Chicken', [['Chicken Breast', '2'], ['Rice', '1 cup'], ['Garlic', '3 cloves'], ['Olive Oil', '2 tbsp'], ['Salt', 'pinch']],
    'STEP 1\r\nHeat the oil in a skillet.\r\nSTEP 2\r\nBrown the chicken and garlic.\r\nSTEP 3\r\nAdd rice and water, cover and simmer 20 minutes.', 'https://example.com/garlic-chicken'),
  meal('90002', 'Baked Egg Cups', 'Breakfast', [['Eggs', '6'], ['Cheddar Cheese', '1 cup'], ['Bacon', '4 slices']],
    'Preheat the oven to 375F. Grease a muffin tin. Crack an egg into each cup. Top with cheese and bacon. Bake for 15 minutes until set. Let cool for a minute before serving. Serve warm with toast or fruit on the side for breakfast.', ''),
  meal('90003', 'Chicken Noodle Soup', 'Chicken', [['Chicken', '1 lb'], ['Egg Noodles', '8 oz'], ['Carrots', '2'], ['Chicken Stock', '6 cups']],
    '1. Simmer the stock.\n2. Add chicken and carrots and cook 15 minutes.\n3. Add the noodles and cook 8 minutes more.', 'https://example.com/soup'),
];
const ings = m => Object.keys(m).filter(k => /^strIngredient\d+$/.test(k) && m[k]).map(k => m[k].toLowerCase());

let issued = 0;
const rejectedOnce = new Set();

const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

http.createServer((req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  // A stand-in for TheMealDB:  wrangler dev --var MEALDB_BASE:http://127.0.0.1:8789/mealdb
  if (u.pathname.startsWith('/mealdb/')) {
    const f = u.pathname.slice(8), q = (u.searchParams.get('i') || u.searchParams.get('s') || '').toLowerCase();
    if (f === 'filter.php') return send(res, 200, { meals: MEALS.filter(m => ings(m).some(n => n.includes(q.replace(/_/g, ' ')))).map(m => ({ idMeal: m.idMeal, strMeal: m.strMeal, strMealThumb: m.strMealThumb })) || null });
    if (f === 'lookup.php') return send(res, 200, { meals: MEALS.filter(m => m.idMeal === u.searchParams.get('i')) });
    if (f === 'search.php') { const m = MEALS.filter(m => m.strMeal.toLowerCase().includes(q)); return send(res, 200, { meals: m.length ? m : null }); }
    return send(res, 404, {});
  }
  const auth = req.headers.authorization || '';
  if (req.method === 'POST' && u.pathname === '/v1/connect/oauth2/token') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      const ok = auth === 'Basic ' + Buffer.from('test-id:test-secret').toString('base64');
      if (!ok) return send(res, 401, { error: 'invalid_client' });
      if (!/grant_type=client_credentials/.test(body) || !/scope=product\.compact/.test(body)) return send(res, 400, { error: 'invalid_request' });
      issued++;
      console.log('token issued #' + issued);
      send(res, 200, { access_token: 'tok' + issued, expires_in: 1800, token_type: 'bearer' });
    });
    return;
  }
  const tok = auth.replace(/^Bearer /, '');
  if (!/^tok\d+$/.test(tok)) return send(res, 401, { error: 'unauthorized' });

  if (u.pathname === '/v1/locations') {
    const zip = u.searchParams.get('filter.zipCode.near');
    console.log('locations', zip);
    return send(res, 200, {
      data: [
        { locationId: '02400752', storeNumber: '00752', divisionNumber: '024', chain: 'KROGER', name: 'Kroger - Richmond Centre', phone: '8596240000',
          address: { addressLine1: '1001 Eastern Bypass', city: 'Richmond', state: 'KY', zipCode: '40475', county: 'Madison' } },
        { locationId: '02400388', chain: 'KROGER', name: 'Kroger - Berea',
          address: { addressLine1: '305 Plaza Dr', city: 'Berea', state: 'KY', zipCode: '40403' } },
      ],
      meta: { pagination: { start: 0, limit: 10, total: 2 } },
    });
  }
  if (u.pathname === '/v1/products') {
    if (tok === 'tok1' && !rejectedOnce.has(tok)) { rejectedOnce.add(tok); console.log('rejecting tok1 once'); return send(res, 401, { error: 'expired' }); }
    const term = (u.searchParams.get('filter.term') || '').toLowerCase();
    const loc = u.searchParams.get('filter.locationId');
    const limit = +u.searchParams.get('filter.limit') || 10;
    console.log('products', JSON.stringify(term), loc, limit);
    const words = term.split(/\s+/).filter(w => w.length > 1 && !/%/.test(w));
    const hits = PRODUCTS.filter(p => words.some(w => p.description.toLowerCase().includes(w)));
    return send(res, 200, {
      data: hits.slice(0, limit).map(p => ({
        productId: p.productId, upc: p.upc, brand: p.brand, description: p.description,
        categories: ['Dairy'],
        images: p.noImage ? [] : [
          { perspective: 'back', sizes: IMG('0000000000000') },
          { perspective: 'front', featured: true, sizes: IMG(p.badImage ? '0009999999999' : p.upc) },
        ],
        items: [{ itemId: p.upc, size: p.size, soldBy: 'UNIT', ...(loc ? { price: { regular: p.regular, promo: p.promo }, inventory: { stockLevel: p.stock || 'HIGH' } } : {}) }],
      })),
      meta: { pagination: { start: 0, limit, total: hits.length } },
    });
  }
  send(res, 404, { error: 'not found' });
}).listen(PORT, () => console.log('mock kroger on :' + PORT));
