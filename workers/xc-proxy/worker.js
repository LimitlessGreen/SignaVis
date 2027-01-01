// xc-proxy — forwards Xeno-canto audio downloads to SignaVis.
//
// Xeno-canto's download endpoint sends no CORS headers, so the browser (and the
// Lite webview) cannot read it. This worker fetches exactly one recording,
// GET /xc/<number>  →  https://xeno-canto.org/<number>/download
// and only answers the SignaVis origins. It is not a general proxy and logs nothing.

const ALLOWED_ORIGINS = new Set([
  'https://limitlessgreen.github.io',
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
]);
/** Local dev servers; Vite moves to the next free port. */
const DEV_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/;

const USER_AGENT = 'SignaVis-xc-proxy/1 (+https://github.com/LimitlessGreen/SignaVis)';

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Type',
    'Vary': 'Origin',
  };
}

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    if (!ALLOWED_ORIGINS.has(origin) && !DEV_ORIGIN.test(origin)) return new Response('Forbidden', { status: 403 });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors(origin), 'Access-Control-Max-Age': '86400' } });
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: cors(origin) });

    const m = new URL(request.url).pathname.match(/^\/xc\/(\d{1,9})$/);
    if (!m) return new Response('Not found', { status: 404, headers: cors(origin) });

    let upstream;
    try {
      upstream = await fetch(`https://xeno-canto.org/${m[1]}/download`, {
        headers: { 'User-Agent': USER_AGENT },
        redirect: 'follow',
        // Keep audio for a day so popular files are not fetched again; never keep errors for long.
        cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 86400, '300-499': 60, '500-599': 0 } },
      });
    } catch {
      return new Response('Xeno-canto unreachable', { status: 502, headers: cors(origin) });
    }
    const headers = new Headers(cors(origin));
    for (const h of ['Content-Type', 'Content-Length', 'Content-Disposition']) {
      const v = upstream.headers.get(h);
      if (v) headers.set(h, v);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
