// 任意: Gemini API キーをブラウザに置かないための最小プロキシ（Cloudflare Workers）
// 環境変数: GEMINI_API_KEY（secret）, ALLOWED_ORIGIN（例 http://127.0.0.1:5173）, PROXY_TOKEN（任意の合言葉・secret）

const API = 'https://generativelanguage.googleapis.com/v1beta';

export default {
  async fetch(req, env) {
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '',
      'Access-Control-Allow-Headers': 'Content-Type, x-proxy-token',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: cors });
    if (env.ALLOWED_ORIGIN && req.headers.get('Origin') !== env.ALLOWED_ORIGIN) return new Response('Forbidden', { status: 403, headers: cors });
    if (env.PROXY_TOKEN && req.headers.get('x-proxy-token') !== env.PROXY_TOKEN) return new Response('Unauthorized', { status: 401, headers: cors });

    const { endpoint, model, body } = await req.json();
    let url;
    if (endpoint === 'interactions') url = `${API}/interactions`;
    else if (endpoint === 'generateContent' && /^[\w.-]+$/.test(model || '')) url = `${API}/models/${model}:generateContent`;
    else return new Response('Bad endpoint', { status: 400, headers: cors });

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify(body),
    });
    return new Response(res.body, { status: res.status, headers: { ...cors, 'Content-Type': 'application/json' } });
  },
};
