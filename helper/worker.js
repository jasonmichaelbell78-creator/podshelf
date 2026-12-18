// Podshelf sign-in helper (a Cloudflare Worker).
// Google only gives a long-lived "refresh" pass to an app that can keep a secret, and a web page can't.
// This tiny helper keeps the app's Google client secret and does three things for Podshelf:
//   POST /exchange {code}           first sign-in: trade Google's one-time code for passes
//   POST /refresh  {refresh_token}  get a new 1-hour pass without asking you again
//   POST /revoke   {token}          sign out for good
// It stores nothing. Settings (Cloudflare > the worker > Settings > Variables and secrets):
//   CLIENT_ID       (text)   the same Client ID Podshelf uses
//   CLIENT_SECRET   (secret) that client's secret from Google Cloud; type it there yourself
//   ALLOWED_ORIGIN  (text)   https://jasonmichaelbell78-creator.github.io

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
    const ok = allowed.includes(origin);
    const cors = ok ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' } : {};
    const send = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors } });
    if (req.method === 'OPTIONS') return new Response(null, { status: ok ? 204 : 403, headers: cors });
    if (!ok) return send({ error: 'origin_not_allowed' }, 403);
    if (req.method !== 'POST') return send({ error: 'post_only' }, 405);
    let body; try { body = await req.json(); } catch { return send({ error: 'bad_json' }, 400); }
    const path = new URL(req.url).pathname;

    const google = async (params) => {
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET, ...params })
      });
      const j = await r.json().catch(() => ({ error: 'bad_reply' }));
      // pass back only what the app needs
      const out = {};
      for (const k of ['access_token', 'expires_in', 'refresh_token', 'scope', 'error', 'error_description']) if (j[k] !== undefined) out[k] = j[k];
      return send(out, r.ok ? 200 : 400);
    };

    if (path === '/exchange' && typeof body.code === 'string')
      return google({ code: body.code, grant_type: 'authorization_code', redirect_uri: 'postmessage' });
    if (path === '/refresh' && typeof body.refresh_token === 'string')
      return google({ refresh_token: body.refresh_token, grant_type: 'refresh_token' });
    if (path === '/revoke' && typeof body.token === 'string') {
      await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: body.token }) });
      return send({ ok: true });
    }
    return send({ error: 'not_found' }, 404);
  }
};
