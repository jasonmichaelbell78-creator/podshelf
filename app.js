'use strict';
const APP_VERSION = 67; // bumped on every release; must match version.json
// ---------- Health: remember the last few things that went wrong, for Settings > Health ----------
const healthErrors = (() => { try { return JSON.parse(localStorage.getItem('healthErrors') || '[]'); } catch { return []; } })();
function logHealthError(where, msg) {
  msg = String(msg || '').slice(0, 220); if (!msg) return;
  const last = healthErrors[healthErrors.length - 1];
  if (last && last.msg === msg && Date.now() - last.at < 60e3) return; // don't log the same thing over and over
  healthErrors.push({ at: Date.now(), where, msg, v: APP_VERSION });
  while (healthErrors.length > 25) healthErrors.shift();
  try { localStorage.setItem('healthErrors', JSON.stringify(healthErrors)); } catch {}
}
window.addEventListener('error', ev => logHealthError('page', ev.message + (ev.lineno ? ` (line ${ev.lineno})` : '')));
window.addEventListener('unhandledrejection', ev => logHealthError('background', (ev.reason && (ev.reason.message || ev.reason)) || 'unknown'));
{ const ce = console.error.bind(console); console.error = (...a) => { try { logHealthError('caught', a.map(x => (x && x.message) || String(x)).join(' ')); } catch {} ce(...a); }; }

/* ---------- Constants and storage ---------- */
const YT_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata'; // a hidden app-only folder in your Drive
const SCOPE = YT_SCOPE + ' ' + DRIVE_SCOPE;
const CLOUD_FILE = 'podshelf-state.json';
const API = 'https://www.googleapis.com/youtube/v3/';
const PAGE = 60;            // episodes rendered per "page"
const MAX_EPISODES = 6000;  // library cap kept on this device
const RECS_TTL = 12 * 3600e3;
const DEMO = new URLSearchParams(location.search).has('demo');

const $ = s => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem('ps.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ps.' + k, JSON.stringify(v)); return true; } catch (e) { console.warn('Save failed', k, e); toast('Storage is full. Lower "episodes per show" in Settings.'); return false; } },
  del(k) { try { localStorage.removeItem('ps.' + k); } catch {} }
};

// Built-in Google OAuth Client ID (not a secret; it only works from this site's address). Settings can override it.
const DEFAULT_CLIENT_ID = '296233777009-5fr0p8fmjurhm2jbbmcbu4fg37e8o0va.apps.googleusercontent.com';
const DISC_DEFAULTS = { finish: 2, partial: 0.5, skip: -1, star: 3, wordWeight: 0.5, decay: 2, fresh: 1, shuffle: 0.8, followAfter: 5, spacing: 90, maxAge: 30 };
const settings = Object.assign({ clientId: '', perChannel: 50, interests: '', discSearches: 5, discWild: 5 }, store.get('settings', {}));
settings.disc = Object.assign({}, DISC_DEFAULTS, settings.disc || {});
const DK = k => Number(settings.disc[k]);
// v2: check 50 uploads per channel (same API cost as 15) so YouTube and feed episodes line up for longer
if ((settings.v || 1) < 2) { if (settings.perChannel === 15) settings.perChannel = 50; settings.v = 2; store.set('settings', settings); }
if (!settings.clientId) settings.clientId = DEFAULT_CLIENT_ID;
let lib = Object.assign({ channels: {}, episodes: {}, lastSync: 0, quotaDay: '', quotaUsed: 0 }, store.get('lib', {}));
lib.disc = Object.assign({ items: {}, day: '', searches: 0, lastAt: 0, used: [] }, lib.disc || {});
// watched/saved hold "turned on" times; unwatched/unsaved hold "turned off" times, so devices can merge correctly.
let st = Object.assign({ watched: {}, saved: {}, unwatched: {}, unsaved: {}, progress: {}, hiddenRec: {}, showPrefs: {}, savedMeta: {}, feeds: {}, follows: {}, fav: {}, unfav: {}, favMeta: {}, favShows: {}, taste: { ch: {}, w: {}, at: 0, fin: {}, asked: {} }, audioTwins: {} }, store.get('state', {}));
let recs = store.get('recs', { items: [], at: 0 });
let auth = store.get('auth', { token: null, exp: 0 });
const ui = Object.assign({ q: '', kind: 'all', show: 'all', channel: '', len: 'noshorts', posted: 'all', sort: 'new' }, store.get('ui', {}));
let shown = PAGE;
let syncing = false;

const saveLib = () => store.set('lib', lib);
const saveState = () => { store.set('state', st); cloudDirty(); };
const saveUi = () => { const { q, ...rest } = ui; store.set('ui', rest); };

/* ---------- Helpers ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const thumbUrl = id => `https://i.ytimg.com/vi/${encodeURIComponent(id)}/mqdefault.jpg`;
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); // API quota resets at midnight Pacific

function parseDur(s) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(s || '');
  if (!m) return 0;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
}
function fmtDur(sec) {
  if (!sec) return '';
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = Math.floor(sec % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function ago(ts) {
  if (!ts) return '';
  const d = (Date.now() - ts) / 1000;
  if (d < 60) return 'just now';
  if (d < 3600) return `${Math.floor(d / 60)} min ago`;
  if (d < 86400) return `${Math.floor(d / 3600)} hr ago`;
  if (d < 86400 * 7) { const n = Math.floor(d / 86400); return n === 1 ? 'yesterday' : `${n} days ago`; }
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: new Date(ts).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}
let toastTimer;
function toast(msg, ms = 4000) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function setStatus(text) { $('#syncStatus').textContent = text; }
function idleStatus() {
  const n = Object.keys(lib.channels).filter(id => lib.channels[id].subscribed !== false).length;
  setStatus(lib.lastSync ? `${n} shows · synced ${ago(lib.lastSync)}` : (settings.clientId ? 'Not synced yet' : ''));
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

/* ---------- Google sign-in ---------- */
let tokenClient = null, tokenClientId = '';
const tokenValid = () => !!auth.token && Date.now() < auth.exp && store.get('scopes', '') === SCOPE;
function waitForGIS() {
  const ready = () => window.google && google.accounts && google.accounts.oauth2;
  if (ready()) return Promise.resolve();
  return new Promise((res, rej) => {
    let n = 0;
    const t = setInterval(() => {
      if (ready()) { clearInterval(t); res(); }
      else if (++n > 80) { clearInterval(t); rej(new Error('Google sign-in did not load. Check your connection and try again.')); }
    }, 100);
  });
}
/* Stay signed in: a small helper (helper/worker.js, on Cloudflare) holds the app's Google secret and trades a
   long-lived "refresh" pass for a new 1-hour pass whenever one runs out, so Google doesn't ask again.
   Without a helper set in Settings, the app uses Google's 1-hour sign-in as before. */
// Jason's helper; Settings can point somewhere else (or set it to "off" to use Google's 1-hour sign-in only)
const DEFAULT_HELPER = 'https://podshelf-signin.jasonmichaelbell78.workers.dev';
const helperUrl = () => { const v = (settings.tokenHelper == null ? DEFAULT_HELPER : settings.tokenHelper).trim(); return v === 'off' ? '' : v.replace(/\/+$/, ''); };
let helperBroken = false;
const hasRefresh = () => !!(helperUrl() && store.get('rt', ''));
async function helperCall(path, body) {
  let r; try { r = await fetch(helperUrl() + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
  catch (e) { e.fromHelper = true; throw e; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { const e = new Error(j.error_description || j.error || ('Sign-in helper ' + r.status)); e.code = j.error; e.fromHelper = true; throw e; }
  return j;
}
function takeTokens(j) {
  const scope = j.scope || store.get('rtScope', '');
  const drive = scope.split(' ').includes(DRIVE_SCOPE);
  if (j.refresh_token) { store.set('rt', j.refresh_token); store.set('rtScope', scope); }
  auth = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 - 60000, drive };
  store.set('auth', auth); store.set('everSigned', true); store.set('scopes', SCOPE);
  return auth.token;
}
// A new 1-hour pass without any Google window. Returns null if that isn't possible right now.
let silentBusy = null;
async function silentToken() {
  if (tokenValid()) return auth.token;
  if (!hasRefresh()) return null;
  if (!silentBusy) silentBusy = helperCall('/refresh', { refresh_token: store.get('rt', '') })
    .then(takeTokens)
    .catch(e => { if (e.code === 'invalid_grant') { store.del('rt'); store.del('rtScope'); } return null; })
    .finally(() => { silentBusy = null; });
  return silentBusy;
}
const signedIn = () => tokenValid() || hasRefresh();
// Sign in with a Google window, once; the helper keeps you signed in after that.
async function helperSignIn() {
  await waitForGIS();
  return new Promise((res, rej) => {
    const client = google.accounts.oauth2.initCodeClient({
      client_id: settings.clientId, scope: SCOPE, ux_mode: 'popup',
      callback: r => {
        if (r.error) return rej(new Error('Sign-in failed: ' + (r.error_description || r.error)));
        helperCall('/exchange', { code: r.code }).then(j => {
          const t = takeTokens(j);
          if (!auth.drive) toast('Drive access was not allowed, so watched and saved lists will stay on this device.', 6000);
          res(t);
        }, rej);
      },
      error_callback: e => rej(new Error(
        e && e.type === 'popup_closed' ? 'The sign-in window was closed.' :
        e && e.type === 'popup_failed_to_open' ? 'Your browser blocked the sign-in window. Allow pop-ups for this site.' :
        'Sign-in was cancelled.'))
    });
    // ask for the long-lived pass: Google only hands one out on the consent screen
    client.requestCode({ prompt: 'consent' });
  });
}

async function getToken() {
  if (tokenValid()) return auth.token;
  if (!settings.clientId) throw new Error('Add your Google OAuth Client ID first (Settings).');
  if (helperUrl() && !helperBroken) {
    const t = await silentToken(); if (t) return t;
    try { return await helperSignIn(); } catch (e) {
      if (!e.fromHelper) throw e; // the person closed the window, etc.
      // the helper itself failed: use Google's plain 1-hour sign-in for the rest of this visit
      helperBroken = true;
      throw new Error('The sign-in helper failed (' + e.message + '). Tap Sync again to sign in the usual way.');
    }
  }
  await waitForGIS();
  if (!tokenClient || tokenClientId !== settings.clientId) {
    tokenClient = google.accounts.oauth2.initTokenClient({ client_id: settings.clientId, scope: SCOPE, callback: () => {} });
    tokenClientId = settings.clientId;
  }
  return new Promise((res, rej) => {
    tokenClient.callback = r => {
      if (r.error) return rej(new Error('Sign-in failed: ' + (r.error_description || r.error)));
      let drive = false;
      try { drive = google.accounts.oauth2.hasGrantedAllScopes(r, DRIVE_SCOPE); } catch {}
      auth = { token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 - 60000, drive };
      store.set('auth', auth); store.set('everSigned', true); store.set('scopes', SCOPE);
      if (!drive) toast('Drive access was not allowed, so watched and saved lists will stay on this device.', 6000);
      res(auth.token);
    };
    tokenClient.error_callback = e => rej(new Error(
      e && e.type === 'popup_closed' ? 'The sign-in window was closed.' :
      e && e.type === 'popup_failed_to_open' ? 'Your browser blocked the sign-in window. Allow pop-ups for this site.' :
      'Sign-in was cancelled.'));
    const sameScopes = store.get('scopes', '') === SCOPE;
    tokenClient.requestAccessToken({ prompt: store.get('everSigned', false) && sameScopes ? '' : 'consent' });
  });
}
function signOut() {
  if (auth.token && window.google && google.accounts && google.accounts.oauth2) {
    try { google.accounts.oauth2.revoke(auth.token, () => {}); } catch {}
  }
  if (hasRefresh()) helperCall('/revoke', { token: store.get('rt', '') }).catch(() => {});
  store.del('rt'); store.del('rtScope');
  auth = { token: null, exp: 0 }; store.del('auth'); store.del('everSigned');
  toast('Signed out. Your library stays on this device.');
}

/* ---------- Cross-device sync (hidden file in your Google Drive) ---------- */
let cloudTimer = null, cloudBusy = false, cloudPending = false;
const later = (a, b) => (a || 0) > (b || 0);

function cloudDirty() {
  if (DEMO) return;
  cloudPending = true;
  clearTimeout(cloudTimer);
  cloudTimer = setTimeout(async () => { if (await silentToken() && auth.drive) cloudSync().catch(() => {}); }, 4000);
}

async function driveFetch(url, opts = {}) {
  const token = await getToken();
  const r = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + token, ...(opts.headers || {}) } });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    let msg = (j.error && j.error.message) || `Drive error ${r.status}`;
    if (/has not been used|is disabled/i.test(msg)) msg = 'Google Drive API is not enabled in your Google Cloud project.';
    const e = new Error(msg); e.status = r.status; throw e;
  }
  return r;
}

// Enough about an episode to show and play it on another device, even if that device doesn't follow the show.
function metaOf(e) {
  const m = { id: e.id, ch: e.ch, chTitle: e.chTitle || (lib.channels[e.ch] && lib.channels[e.ch].title) || '', title: e.title, at: e.at, dur: e.dur, live: e.live || '' };
  if (e.src === 'rss') Object.assign(m, { src: 'rss', media: e.media, kind: e.kind, img: e.img || '', link: e.link || '' });
  return m;
}
// The Drive copy as last read. Other PodShelf apps keep things in the shared file that this one doesn't know about
// (the Android app's health report, for one). They go back exactly as they came.
let cloudCopy = {};
function cloudPayload() {
  const savedMeta = {}, favMeta = {};
  for (const id in st.saved) { const e = lib.episodes[id] || st.savedMeta[id]; if (e) savedMeta[id] = metaOf(e); }
  for (const id in st.fav) { const e = lib.episodes[id] || st.favMeta[id]; if (e) favMeta[id] = metaOf(e); }
  // YouTube videos you're partway through, so the car can find their podcast copy and resume there
  const progressMeta = {};
  Object.keys(st.progress).filter(id => inProgress(id) && lib.episodes[id] && lib.episodes[id].src !== 'rss')
    .sort((a, b) => (st.progress[b].at || 0) - (st.progress[a].at || 0)).slice(0, 50)
    .forEach(id => { progressMeta[id] = metaOf(lib.episodes[id]); });
  return { ...cloudCopy, v: 1, at: Date.now(), watched: st.watched, unwatched: st.unwatched, saved: st.saved, unsaved: st.unsaved, fav: st.fav, unfav: st.unfav, favShows: st.favShows, favMeta, taste: st.taste, audioTwins: st.audioTwins, progress: st.progress, hiddenRec: st.hiddenRec, showPrefs: st.showPrefs, feeds: st.feeds, follows: st.follows, savedMeta, progressMeta, interests: settings.interests, interestsAt: settings.interestsAt || 0, health: { ...(cloudCopy.health || {}), app: appHealth() } };
}

// Resume spots hold the furthest point you reached, not the last one saved: {t furthest second, d length, at last played,
// r when it was last started over or finished}. The Android app does the same (its spec/STATE_FORMAT.md has the rules).
function spotReset(p) { return p.r !== undefined ? p.r : (p.t > 0 ? 0 : p.at || 0); }
function furthest(a, b) {
  if (!a) return b;
  const ra = spotReset(a), rb = spotReset(b);
  const win = (a.at || 0) < rb ? b : (b.at || 0) < ra ? a : b.t > a.t ? b : a;
  const out = { ...win, at: Math.max(a.at || 0, b.at || 0) }, reset = Math.max(ra, rb);
  if (reset) out.r = reset;
  return out;
}

// Merge another device's state into ours: for each item, the most recent change wins.
// Make sure every part of the saved state exists, so data from an older or partial copy can't crash anything.
function ensureStateShape() {
  for (const k of ['watched', 'saved', 'unwatched', 'unsaved', 'progress', 'hiddenRec', 'showPrefs', 'savedMeta', 'feeds', 'follows', 'fav', 'unfav', 'favMeta', 'favShows', 'audioTwins'])
    if (!st[k] || typeof st[k] !== 'object') st[k] = {};
}
ensureStateShape();
function mergeState(c) {
  if (!c || typeof c !== 'object') return;
  ensureStateShape();
  const pairs = [['watched', 'unwatched'], ['saved', 'unsaved'], ['fav', 'unfav']];
  for (const [on, off] of pairs) {
    const ids = new Set([...Object.keys(st[on]), ...Object.keys(st[off]), ...Object.keys(c[on] || {}), ...Object.keys(c[off] || {})]);
    for (const id of ids) {
      const onT = Math.max(st[on][id] || 0, (c[on] || {})[id] || 0);
      const offT = Math.max(st[off][id] || 0, (c[off] || {})[id] || 0);
      if (onT > offT) { st[on][id] = onT; delete st[off][id]; } else { st[off][id] = offT; delete st[on][id]; }
    }
  }
  for (const [id, p] of Object.entries(c.progress || {})) if (p && typeof p === 'object') st.progress[id] = furthest(st.progress[id], p);
  for (const [id, t] of Object.entries(c.hiddenRec || {})) if (!st.hiddenRec[id]) st.hiddenRec[id] = t;
  for (const [id, p] of Object.entries(c.showPrefs || {})) if (!st.showPrefs[id] || later(p.at, st.showPrefs[id].at)) st.showPrefs[id] = p;
  for (const [u, f] of Object.entries(c.feeds || {})) if (!st.feeds[u] || later(f.at, st.feeds[u].at)) st.feeds[u] = f;
  for (const [u, f] of Object.entries(c.follows || {})) if (!st.follows[u] || later(f.at, st.follows[u].at)) st.follows[u] = f;
  ensureFeedChannels(); ensureFollowChannels();
  for (const [id, p] of Object.entries(st.showPrefs)) if (lib.channels[id]) lib.channels[id].included = p.on;
  for (const [id, m] of Object.entries(c.savedMeta || {})) {
    st.savedMeta[id] = m;
    if (st.saved[id] && !lib.episodes[id]) lib.episodes[id] = { ...m };
  }
  for (const id of Object.keys(st.savedMeta)) if (!st.saved[id]) delete st.savedMeta[id];
  for (const [id, m] of Object.entries(c.favMeta || {})) { st.favMeta[id] = m; if (st.fav[id] && !lib.episodes[id]) lib.episodes[id] = { ...m }; }
  for (const id of Object.keys(st.favMeta)) if (!st.fav[id]) delete st.favMeta[id];
  for (const [id, f] of Object.entries(c.favShows || {})) if (!st.favShows[id] || later(f.at, st.favShows[id].at)) st.favShows[id] = f;
  if (c.taste && later(c.taste.at, (st.taste || {}).at)) st.taste = c.taste;
  for (const [id, t] of Object.entries(c.audioTwins || {})) if (!st.audioTwins[id] || later(t.at, st.audioTwins[id].at)) st.audioTwins[id] = t;
  if (later(c.interestsAt, settings.interestsAt)) { settings.interests = c.interests || ''; settings.interestsAt = c.interestsAt; store.set('settings', settings); }
  // keep tombstones from growing forever
  const cutoff = Date.now() - 180 * 864e5;
  for (const m of ['unwatched', 'unsaved']) for (const [id, t] of Object.entries(st[m])) if (t < cutoff) delete st[m][id];
}

async function cloudSync() {
  if (DEMO || !auth.drive || !tokenValid()) return;
  if (cloudBusy) { cloudPending = true; return; }
  cloudBusy = true; cloudPending = false;
  try {
    const q = encodeURIComponent(`name='${CLOUD_FILE}'`);
    const list = await (await driveFetch(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime)&orderBy=modifiedTime desc`)).json();
    let fileId = list.files && list.files[0] && list.files[0].id;
    if (fileId) {
      const remote = await (await driveFetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`)).json().catch(() => null);
      if (remote && typeof remote === 'object') {
        cloudCopy = remote;
        store.set('appHealth', (remote.health || {}).android || null); // for Settings > Health
      }
      mergeState(remote);
    }
    store.set('state', st); saveLib();
    const body = JSON.stringify(cloudPayload());
    if (fileId) {
      await driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
    } else {
      const boundary = 'ps' + Math.random().toString(36).slice(2);
      const multi = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: CLOUD_FILE, parents: ['appDataFolder'] })}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
      await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multi });
    }
    store.set('cloudAt', Date.now());
    prune(); fillChannelFilter(); render(); updatePlayerButtons();
    updateHealthDot();
    if (Object.entries(st.feeds).some(([u, f]) => f.on && !(lib.channels[feedChId(u)] || {}).lastFetch)) refreshFeeds(false).catch(() => {});
  } catch (e) {
    console.error(e); toast('Cross-device sync: ' + (e.message || e), 6000);
  } finally {
    cloudBusy = false;
    if (cloudPending) cloudDirty();
  }
}

/* ---------- YouTube API ---------- */
async function api(path, params, cost = 1, retry = true) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
  const token = await getToken();
  const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  if (lib.quotaDay !== today()) { lib.quotaDay = today(); lib.quotaUsed = 0; }
  lib.quotaUsed += cost;
  if (r.status === 401 && retry) { auth = { token: null, exp: 0 }; store.del('auth'); return api(path, params, cost, false); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const reason = j.error && j.error.errors && j.error.errors[0] ? j.error.errors[0].reason : '';
    let msg = (j.error && j.error.message) || `YouTube API error ${r.status}`;
    if (reason === 'quotaExceeded') msg = 'Daily YouTube API limit reached. It resets at midnight Pacific.';
    if (reason === 'accessNotConfigured' || /has not been used|is disabled/i.test(msg)) msg = 'YouTube Data API v3 is not enabled in your Google Cloud project.';
    const err = new Error(msg); err.status = r.status; err.reason = reason; throw err;
  }
  return j;
}

/* ---------- Sync ---------- */
async function sync() {
  if (DEMO) { toast('Demo mode: nothing to sync.'); return; }
  if (syncing) return;
  if (!settings.clientId) { openSettings(); return; }
  syncing = true; $('#syncBtn').disabled = true; setStatus('Signing in…');
  try {
    await getToken();
    setStatus('Syncing your other devices…');
    await cloudSync();

    // 1. Subscriptions
    const subs = []; let pageToken = '';
    do {
      const j = await api('subscriptions', { part: 'snippet', mine: 'true', maxResults: 50, order: 'alphabetical', pageToken });
      for (const it of j.items || []) {
        const sn = it.snippet;
        subs.push({ id: sn.resourceId.channelId, title: sn.title, thumb: (sn.thumbnails && sn.thumbnails.default && sn.thumbnails.default.url) || '' });
      }
      pageToken = j.nextPageToken || '';
      setStatus(`Found ${subs.length} subscriptions…`);
    } while (pageToken);

    const subIds = new Set(subs.map(s => s.id));
    for (const s of subs) {
      const prev = lib.channels[s.id];
      const pref = st.showPrefs[s.id];
      lib.channels[s.id] = { ...s, included: pref ? pref.on : (prev ? prev.included !== false : true), subscribed: true };
    }
    for (const id in lib.channels) if (!subIds.has(id) && !lib.channels[id].kind) lib.channels[id].subscribed = false;
    ensureFollowChannels();

    // 2. Latest uploads for each included show (a channel's uploads playlist is "UU" + the rest of its ID),
    //    plus playlists and channels you follow in the app without subscribing
    const jobs = subs.filter(s => lib.channels[s.id].included !== false).map(s => ({ cid: s.id, pl: 'UU' + s.id.slice(2) }))
      .concat(Object.values(lib.channels).filter(c => c.kind === 'yt' && c.subscribed !== false && c.included !== false).map(c => ({ cid: c.id, pl: c.playlistId })));
    const ids = jobs;
    const needDetails = []; let done = 0;
    await pool(jobs, 6, async job => {
      try { needDetails.push(...await fetchPlaylist(job.pl, job.cid)); }
      catch (e) { if (e.status !== 404) throw e; }
      setStatus(`Checking shows… ${++done}/${jobs.length}`);
    });

    // 3. Lengths and live/upcoming status for new episodes (50 per call)
    await fetchDetails(needDetails, true);

    setStatus('Checking podcast feeds…');
    await refreshFeeds(true);
    refreshTwinFeeds().catch(() => {}); // no need to wait for these
    markDupes();
    prune();
    lib.lastSync = Date.now();
    saveLib();
    fillChannelFilter(); render(); idleStatus();
    await cloudSync();
    toast(`Synced ${ids.length} shows.`);
    loadRecs(false).catch(() => {});
    refreshDiscover(false).catch(() => {});
    findAudioTwins().catch(() => {});
  } catch (e) {
    console.error(e); toast(e.message || String(e), 6000); idleStatus();
  } finally {
    syncing = false; $('#syncBtn').disabled = false;
  }
}

// Pull the newest items of a YouTube playlist into the library under channel id cid.
async function fetchPlaylist(playlistId, cid) {
  let j = await api('playlistItems', { part: 'snippet,contentDetails', playlistId, maxResults: 50 });
  // Some playlists add new videos at the bottom (oldest first). The API can only read from the top,
  // so for those, page through to the end and keep the newest ones.
  const when = it => Date.parse((it.contentDetails || {}).videoPublishedAt || (it.snippet || {}).publishedAt) || 0;
  const its = j.items || [];
  const oldestFirst = its.length > 1 && when(its[0]) && when(its[its.length - 1]) > when(its[0]);
  if (oldestFirst && j.nextPageToken) {
    let items = its, tok = j.nextPageToken, pages = 1;
    while (tok && pages < 40) {
      const nx = await api('playlistItems', { part: 'snippet,contentDetails', playlistId, maxResults: 50, pageToken: tok });
      items = items.concat(nx.items || []).slice(-150); tok = nx.nextPageToken; pages++;
    }
    j = { items };
  }
  j.items = (j.items || []).slice().sort((a, b) => when(b) - when(a)).slice(0, settings.perChannel);
  const need = [];
  const followed = cid.startsWith('yt:');
  for (const it of j.items || []) {
    const vid = it.contentDetails && it.contentDetails.videoId; const sn = it.snippet;
    if (!vid || sn.title === 'Private video' || sn.title === 'Deleted video') continue;
    const ex = lib.episodes[vid];
    // A followed playlist is more specific than the whole channel, so it keeps the episode.
    const ch = ex && !followed && String(ex.ch).startsWith('yt:') && lib.channels[ex.ch] && lib.channels[ex.ch].subscribed !== false ? ex.ch : cid;
    lib.episodes[vid] = {
      id: vid, ch, title: sn.title,
      desc: (sn.description || '').replace(/\s+/g, ' ').slice(0, 240),
      at: Date.parse(it.contentDetails.videoPublishedAt || sn.publishedAt) || Date.now(),
      dur: ex ? ex.dur : null, live: ex ? ex.live : ''
    };
    if (!ex || ex.dur == null || ex.live === 'upcoming' || ex.live === 'live') need.push(vid);
  }
  return need;
}
async function fetchDetails(ids, showStatus) {
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const j = await api('videos', { part: 'contentDetails,snippet', id: chunk.join(','), maxResults: 50 });
    const got = new Set();
    for (const v of j.items || []) {
      got.add(v.id);
      const e = lib.episodes[v.id]; if (!e) continue;
      e.dur = parseDur(v.contentDetails.duration);
      e.live = v.snippet.liveBroadcastContent === 'none' ? '' : v.snippet.liveBroadcastContent;
    }
    for (const id of chunk) if (!got.has(id) && !st.saved[id]) delete lib.episodes[id];
    if (showStatus) setStatus(`Getting episode lengths… ${Math.min(i + 50, ids.length)}/${ids.length}`);
  }
}

/* ---------- YouTube follows (a playlist or channel, without subscribing) ---------- */
// st.follows (synced across devices): playlistId -> { on, at, title, owner }. Channel id is yt:<playlistId>.
function ensureFollowChannels() {
  for (const [pl, f] of Object.entries(st.follows)) {
    const id = 'yt:' + pl, ch = lib.channels[id];
    if (f.on) {
      const pref = st.showPrefs[id];
      lib.channels[id] = { id, kind: 'yt', playlistId: pl, title: f.title || pl, owner: f.owner || '', thumb: f.thumb || (ch && ch.thumb) || '', included: pref ? pref.on : (ch ? ch.included !== false : true), subscribed: true };
    } else if (ch) ch.subscribed = false;
  }
}
// Read a YouTube link: a playlist (list=), a channel (@handle, /channel/UC…), or a single video's channel.
async function resolveYouTubeLink(link) {
  const u = new URL(link.startsWith('http') ? link : 'https://' + link);
  const list = u.searchParams.get('list');
  if (list && !/^(WL|LL|RD)/.test(list)) {
    const j = await api('playlists', { part: 'snippet,contentDetails', id: list });
    const p = (j.items || [])[0]; if (!p) throw new Error('That playlist is private or does not exist.');
    return { playlists: [{ id: p.id, title: p.snippet.title, owner: p.snippet.channelTitle, count: p.contentDetails.itemCount, thumb: thumbOf(p.snippet) }] };
  }
  let chId = '';
  const m = /\/channel\/(UC[\w-]{22})/.exec(u.pathname);
  const h = /\/(@[\w.-]+)/.exec(u.pathname);
  if (m) chId = m[1];
  else if (h) { const j = await api('channels', { part: 'id', forHandle: h[1] }); chId = j.items && j.items[0] && j.items[0].id; }
  if (!chId) throw new Error('Paste a YouTube playlist link or a channel link (like youtube.com/@name).');
  const cj = await api('channels', { part: 'snippet,contentDetails', id: chId });
  const ch = (cj.items || [])[0]; if (!ch) throw new Error('Could not find that channel.');
  const playlists = [{ id: 'UU' + chId.slice(2), title: 'All uploads', owner: ch.snippet.title, whole: true, thumb: thumbOf(ch.snippet) }];
  let pt = '', n = 0;
  do {
    const p = await api('playlists', { part: 'snippet,contentDetails', channelId: chId, maxResults: 50, pageToken: pt });
    for (const it of p.items || []) playlists.push({ id: it.id, title: it.snippet.title, owner: ch.snippet.title, count: it.contentDetails.itemCount, thumb: thumbOf(it.snippet) });
    pt = p.nextPageToken || ''; n++;
  } while (pt && n < 6);
  return { channel: ch.snippet.title, subscribed: !!(lib.channels[chId] && lib.channels[chId].subscribed !== false), playlists };
}
// Episode search across all podcasts (Apple's public directory; free, no YouTube allowance used).
async function searchEpisodes(term) {
  const r = await fetch(`https://itunes.apple.com/search?media=podcast&entity=podcastEpisode&limit=25&term=${encodeURIComponent(term)}`);
  if (!r.ok) throw new Error('Episode search is not responding. Try again in a minute.');
  const j = await r.json();
  return (j.results || []).filter(x => x.episodeUrl).map(x => ({
    id: 'ep:' + x.trackId, src: 'rss', media: x.episodeUrl,
    kind: /video/i.test(x.episodeContentType || '') || isVideo('', x.episodeUrl) ? 'video' : 'audio',
    title: x.trackName, chTitle: x.collectionName, feedUrl: x.feedUrl || '',
    at: Date.parse(x.releaseDate) || 0, dur: x.trackTimeMillis ? Math.round(x.trackTimeMillis / 1000) : null,
    img: x.artworkUrl160 || x.artworkUrl600 || x.artworkUrl60 || '', link: x.trackViewUrl || '', desc: stripHtml(x.shortDescription || x.description || '').slice(0, 200)
  }));
}
// YouTube name search: channels and playlists (costs 100 of the 10,000 daily API units).
async function searchYouTube(q) {
  const j = await api('search', { part: 'snippet', q, type: 'channel,playlist', maxResults: 10 }, 100);
  return (j.items || []).map(it => it.id.kind === 'youtube#channel'
    ? { type: 'channel', id: it.id.channelId, title: decodeHtml(it.snippet.title), thumb: thumbOf(it.snippet) }
    : { type: 'playlist', id: it.id.playlistId, title: decodeHtml(it.snippet.title), owner: decodeHtml(it.snippet.channelTitle), thumb: thumbOf(it.snippet) });
}
function thumbOf(sn) { const t = sn.thumbnails || {}; return (t.default || t.medium || {}).url || ''; }
// Verify, then follow: the playlist must exist and have videos.
async function followPlaylist(p) {
  if (st.follows[p.id] && st.follows[p.id].on) return { already: true };
  const need = await fetchPlaylist(p.id, 'yt:' + p.id).catch(e => { throw new Error(e.status === 404 ? 'That playlist is private or empty.' : e.message); });
  const title = p.whole ? p.owner : p.title;
  st.follows[p.id] = { on: true, at: Date.now(), title, owner: p.owner || '', thumb: p.thumb || '' };
  ensureFollowChannels();
  await fetchDetails(need, false);
  markDupes(); saveState(); saveLib(); fillChannelFilter(); render();
  return { added: true, title };
}
function unfollowPlaylist(pl) {
  st.follows[pl] = { ...(st.follows[pl] || {}), on: false, at: Date.now() };
  const ch = lib.channels['yt:' + pl]; if (ch) ch.subscribed = false;
  saveState(); prune(); saveLib(); fillChannelFilter(); render();
}

function prune() {
  for (const [id, e] of Object.entries(lib.episodes)) {
    const ch = lib.channels[e.ch];
    if ((!ch || ch.subscribed === false) && !st.saved[id] && !st.fav[id]) delete lib.episodes[id];
  }
  const all = Object.values(lib.episodes);
  if (all.length > MAX_EPISODES) {
    all.sort((a, b) => b.at - a.at);
    for (const e of all.slice(MAX_EPISODES)) if (!st.saved[e.id] && !st.fav[e.id] && !st.progress[e.id]) delete lib.episodes[e.id];
  }
  for (const id of Object.keys(st.progress)) if (!lib.episodes[id] && !st.saved[id]) delete st.progress[id];
  saveState();
}

/* ---------- Episode list ---------- */
const LEN_MIN = { any: 0, noshorts: 181, '10': 600, '20': 1200, '45': 2700, '90': 5400 };
function inProgress(id) { const p = st.progress[id]; return !!p && p.t > 30 && !isDone(id); }
// Finished, and not being played again since.
function isDone(id) { const p = st.progress[id]; return !!st.watched[id] && !(p && p.t > 0 && spotReset(p) >= st.watched[id]); }

/* ---------- Podcast vs. YouTube show labels ---------- */
// Each show is a "podcast" or a "youtube" show. You set it in Shows (synced); until then the app makes a guess.
let typeGuess = {};
function buildTypeGuess() {
  const durs = {};
  for (const e of Object.values(lib.episodes)) if (e.dur && e.dur > 180) (durs[e.ch] = durs[e.ch] || []).push(e.dur);
  const linkedYt = new Set(Object.values(lib.feedLinks || {}));
  typeGuess = {};
  for (const c of Object.values(lib.channels)) {
    let t = 'youtube';
    if (c.kind === 'rss' || c.kind === 'yt' || linkedYt.has(c.id) || /podcast|radio|\bshow\b|talk/i.test(c.title)) t = 'podcast';
    else { const d = (durs[c.id] || []).sort((a, b) => a - b); if (d.length >= 3 && d[d.length >> 1] >= 35 * 60) t = 'podcast'; }
    typeGuess[c.id] = t;
  }
}
function showType(id) { const p = st.showPrefs[id]; return (p && p.type) || typeGuess[id] || 'youtube'; }
function setShowType(id, type) {
  const p = st.showPrefs[id] || {};
  st.showPrefs[id] = { ...p, on: p.on !== undefined ? p.on : (lib.channels[id] ? lib.channels[id].included !== false : true), type, at: Date.now() };
  saveState();
}

/* ---------- Episodes | Clips when one show is picked (same rules as the Android app's Clips) ---------- */
// Under 10 minutes is a clip. An unknown length or a live stream counts as an episode.
const CLIP_MAX = 600;
const isClip = e => e.dur > 0 && e.dur < CLIP_MAX && e.live !== 'live';
let clipsTab = false; // Episodes opens first; picking another show or list goes back to it
// Whether the picked show gets the two tabs. Not when everything lands on one side, or when short is what the show normally is:
// a podcast feed that's mostly clips, or a channel with nothing of 20 minutes or more and few over 10.
function hasClipTabs() {
  if (!ui.channel || !['all', 'podcast', 'youtube'].includes(ui.kind)) return false;
  const all = Object.values(lib.episodes).filter(e => e.ch === ui.channel && !e.dup && !e.hid && e.live !== 'upcoming');
  const clips = all.filter(isClip).length, eps = all.length - clips;
  if (!clips || !eps) return false;
  if ((lib.channels[ui.channel] || {}).kind === 'rss') return eps >= clips;
  return all.some(e => e.dur >= 1200 || e.live === 'live') || eps * 4 >= all.length;
}

// [tab]: 'episodes' or 'clips' for one side of a show's list, '' for the whole list.
function filtered(tab = '') {
  if (ui.kind === 'discover') return discoverFeed();
  // In progress: anything you started (here or in the car) and haven't finished, most recently played first.
  if (ui.kind === 'progress') {
    const q = ui.q.trim().toLowerCase();
    return Object.values(lib.episodes).filter(e => inProgress(e.id) && !e.dup && (!ui.channel || e.ch === ui.channel)
      && (!q || e.title.toLowerCase().includes(q) || ((lib.channels[e.ch] || {}).title || '').toLowerCase().includes(q)))
      .sort((a, b) => (st.progress[b.id].at || 0) - (st.progress[a.id].at || 0));
  }
  const q = ui.q.trim().toLowerCase();
  // the Length filter is for episodes; "Hide Shorts" has nothing to do there, and would hide ones with no length yet
  const minLen = tab === 'clips' || (tab && ui.len === 'noshorts') ? 0 : LEN_MIN[ui.len] || 0;
  const maxAge = ui.posted === 'all' ? Infinity : Number(ui.posted) * 864e5;
  const now = Date.now();
  // A podcast episode that also exists on YouTube is shown as the video. If the podcast is the favorite
  // (or the starred copy), the video stands in for it on the Favorites tab.
  const favByTwin = new Set(), starByTwin = new Set();
  if (ui.kind === 'favorites') for (const f of Object.values(lib.episodes)) if (f.src === 'rss' && f.dup) {
    const fc = lib.channels[f.ch];
    if (fc && fc.subscribed !== false && fc.included !== false && isFavShow(f.ch)) favByTwin.add(f.dup);
    if (st.fav[f.id]) starByTwin.add(f.dup);
  }
  const arr = Object.values(lib.episodes).filter(e => {
    const ch = lib.channels[e.ch];
    const chOn = (ch && ch.included !== false && ch.subscribed !== false) || favByTwin.has(e.id);
    // Favorites tab: a feed of your favorite shows' episodes, plus any single episodes you starred.
    const favTab = ui.kind === 'favorites';
    const starred = !!st.fav[e.id] || starByTwin.has(e.id);
    if (favTab && !starred && !(chOn && (isFavShow(e.ch) || favByTwin.has(e.id)))) return false;
    if (!chOn && !(favTab && starred) && !(ui.show === 'saved' && st.saved[e.id])) return false;
    if (e.live === 'upcoming' || e.dup) return false;
    if (e.hid && !starred && !st.saved[e.id]) return false; // see hideExtraAudio
    if (ui.channel && e.ch !== ui.channel) return false;
    if (tab && isClip(e) !== (tab === 'clips')) return false;
    const isShort = e.src !== 'rss' && e.dur != null && e.dur > 0 && e.dur <= 180 && e.live !== 'live';
    if (ui.kind === 'shorts') { if (!isShort || !chOn) return false; }
    else if (!favTab && ui.kind !== 'all' && chOn && showType(e.ch) !== ui.kind) return false;
    // Favorites has no Length filter: it leaves Shorts out (they have their own tab) unless you starred one.
    if (favTab && !starred && isShort) return false;
    if (ui.kind !== 'shorts' && !favTab && minLen && e.live !== 'live' && e.dur != null && e.dur < minLen) return false;
    if (now - e.at > maxAge) return false;
    const w = !!st.watched[e.id];
    if (ui.show === 'unwatched' && w) return false;
    if (ui.show === 'progress' && !inProgress(e.id)) return false;
    if (ui.show === 'saved' && !st.saved[e.id]) return false;
    if (ui.show === 'watched' && !w) return false;
    if (q && !(e.title.toLowerCase().includes(q) || (ch && ch.title.toLowerCase().includes(q)) || (e.desc || '').toLowerCase().includes(q))) return false;
    return true;
  });
  const chName = e => (lib.channels[e.ch] ? lib.channels[e.ch].title : '').toLowerCase();
  const sorters = {
    new: (a, b) => b.at - a.at,
    old: (a, b) => a.at - b.at,
    creator: (a, b) => chName(a).localeCompare(chName(b)) || b.at - a.at,
    long: (a, b) => (b.dur || 0) - (a.dur || 0),
    short: (a, b) => (a.dur || 0) - (b.dur || 0)
  };
  return arr.sort(sorters[ui.sort] || sorters.new);
}

let lastItems = [];
// Some radio shows cut their broadcasts into topic clips that only live on the station's own site.
// Link out to them from those shows' episodes.
// 92.9 ESPN's station page has a "Featured Clips" row with the newest clips from all its shows.
const CLIP_PAGES = [
  [/memphis_wmfsfm-(the_gabe_kuhn_show|giannotto_&_jeffrey|jason_&_john)/, 'https://www.audacy.com/stations/929espn']
];
// Show a web page inside the app, full screen, with a way out to the real browser.
function openWeb(url, title) {
  $('#webTitle').textContent = title || '';
  $('#webOut').href = browserUrl(url);
  $('#webFrame').src = url;
  $('#webView').hidden = false; document.body.classList.add('noscroll');
  pushLayer('web');
}
function closeWeb(fromBack) {
  if (!fromBack) popLayer('web');
  $('#webView').hidden = true; $('#webFrame').src = 'about:blank'; document.body.classList.remove('noscroll');
}
// On Android, open the site in Chrome itself, not a station's app that may grab the link.
function browserUrl(url) {
  if (!/Android/i.test(navigator.userAgent)) return url;
  const u = new URL(url);
  return `intent://${u.host}${u.pathname}${u.search}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(url)};end`;
}
function clipsUrl(chId) { const c = lib.channels[chId]; if (!c || !c.url) return ''; const m = CLIP_PAGES.find(([re]) => re.test(c.url)); return m ? m[1] : ''; }
// YouTube thumbnails: sharp versions where the picture is big. Not every video has the full-HD one,
// so each image falls back step by step (maxres -> sd -> hq -> mq) if a size is missing.
const YT_SIZES = ['maxresdefault', 'sddefault', 'hqdefault', 'mqdefault'];
function ytThumbHtml(id) {
  const big = settings.layout === 'big';
  const first = big ? 0 : 2; // Large view starts at full HD; Grid starts at the 480px version
  const u = n => `https://i.ytimg.com/vi/${encodeURIComponent(id)}/${YT_SIZES[n]}.jpg`;
  return `<img loading="lazy" src="${u(first)}" data-yt="${esc(id)}" data-step="${first}" alt="" onerror="ytThumbFallback(this)" onload="ytThumbCheck(this)">`;
}
function ytThumbFallback(img) {
  const n = Number(img.dataset.step) + 1;
  if (n >= YT_SIZES.length) { img.classList.add('broken'); return; }
  img.dataset.step = n; img.src = `https://i.ytimg.com/vi/${encodeURIComponent(img.dataset.yt)}/${YT_SIZES[n]}.jpg`;
}
// YouTube answers a missing full-HD size with a tiny 120px gray image instead of an error; treat that as missing.
function ytThumbCheck(img) { if (img.naturalWidth && img.naturalWidth <= 120 && Number(img.dataset.step) < 3) ytThumbFallback(img); }
function shortCardHtml(e) {
  const ch = lib.channels[e.ch] || { title: e.chTitle || '' };
  return `<article class="short${st.watched[e.id] ? ' watched' : ''}" data-id="${esc(e.id)}">
    <button class="short-thumb" data-act="short" aria-label="Play ${esc(e.title)}">
      <img loading="lazy" src="https://i.ytimg.com/vi/${encodeURIComponent(e.id)}/oar2.jpg" alt="" onerror="if(!this.dataset.f){this.dataset.f=1;this.src='${thumbUrl(e.id)}'}else{this.classList.add('broken')}">
      ${e.src === 'disc' ? `<span class="new-tag">${e.wild ? 'Wildcard' : 'New for you'}</span>` : ''}
      <span class="short-cap"><b>${esc(e.title)}</b><small>${esc(ch.title)} · ${esc(ago(e.at))}</small></span>
    </button>
  </article>`;
}

/* ---------- Audio versions for the car app ---------- */
// For YouTube shows you've marked as podcasts, find the same show's podcast feed (Apple's free directory) so
// Podshelf Car can play it as audio. Found once, shared through Drive; misses are retried every 2 weeks.
const normName = t => (t || '').toLowerCase().replace(/&amp;/g, '&').replace(/\b(the|podcast|show|official|channel|pod)\b/g, '').replace(/[^a-z0-9]+/g, '');
const KNOWN_TWINS = [
  ["meidastouch", "https://rss.amperwave.net/v2/feed/audacynetwork/16aa3c6bf526fae9db63070c73cad09f"],
  ["ivehadit", "https://feeds.megaphone.fm/QCD4689752698"],
  ["bulwark", "https://audioboom.com/channels/5114286.rss"],
  ["bulwarktakes", "https://audioboom.com/channels/5149464.rss"],
  ["3legaciesrecoveryrecordings", "https://recoveryrecordings615.podomatic.com/rss2.xml"],
  ["roycasagranda", "https://rss.buzzsprout.com/2532863.rss"],
  ["fear", "https://feeds.megaphone.fm/QCD3550222091"],
  ["friendskeepsecrets", "https://www.omnycontent.com/d/playlist/685222fd-cb27-439e-9d8d-b42f0031c93c/9fd3cb4c-1728-4f0c-bd5a-b4340164edb4/686e1d40-cd99-4724-9c10-b4340164edcc/podcast.rss"],
  ["garyseconomics", "https://anchor.fm/s/fad5d8ec/podcast/rss"],
  ["goodhang", "https://feeds.megaphone.fm/good-hang-with-amy-poehler"],
  ["howiai", "https://anchor.fm/s/1035b1568/podcast/rss"],
  ["justhuman", "https://api.substack.com/feed/podcast/96127.rss"],
  ["matthewcox", "https://feeds.megaphone.fm/RHAPSODYVOICES9767353659"],
  ["mindthegame", "https://rss.art19.com/mind-the-game"],
  ["onwithkaraswisher", "https://feeds.megaphone.fm/VMP1684715893"],
  ["pivot", "https://feeds.megaphone.fm/pivot"],
  ["pivotwithkaraswisher", "https://feeds.megaphone.fm/pivot"],
  ["saveamerica", "https://audioboom.com/channels/5166624.rss"],
  ["ragingmoderates", "https://feeds.megaphone.fm/VMP7229898872"],
  ["scammerpayback", "https://anchor.fm/s/103582d44/podcast/rss"],
  ["startalk", "https://feeds.simplecast.com/4T39_jAj"],
  ["tetragrammaton", "https://feeds.megaphone.fm/tetragrammaton"],
  ["daily", "https://feeds.megaphone.fm/QCD2422844292"],
  ["dailyearsedition", "https://feeds.megaphone.fm/QCD2422844292"],
  ["diaryofaceo", "https://rss2.flightcast.com/xmsftuzjjykcmqwolaqn6mdn"],
  ["ezraklein", "https://feeds.simplecast.com/kEKXbjuJ"],
  ["jonstewart", "https://feeds.megaphone.fm/BVLLC2163264914"],
  ["whyfiles", "https://feeds.megaphone.fm/QCD2348265349"],
  ["zeteo", "https://rss.libsyn.com/shows/606295/destinations/5279730.xml"],
  ["mehdihasan", "https://rss.libsyn.com/shows/606295/destinations/5279730.xml"],
  ["aaronparnas", "https://rss.amperwave.net/v2/feed/audacynetwork/419b3f1f9c1da2d7eba34e445595e9dc"],
  ["parnasperspective", "https://rss.amperwave.net/v2/feed/audacynetwork/419b3f1f9c1da2d7eba34e445595e9dc"],
  ["behindheadlines", "https://dmheadlines.libsyn.com/rss"],
  ["briantylercohen", "https://rss.art19.com/no-lie"],
  ["clubshayshay", "https://www.omnycontent.com/d/playlist/e73c998e-6e60-432f-8610-ae210140c5b1/817afed1-6d6f-4567-815b-b06c00f6ca9b/4c89ab15-4df5-4d00-829a-b06c00f6caeb/podcast.rss"],
  ["coolworlds", "https://feed.podbean.com/coolworldslab/feed.xml"],
  ["garyparrish", "https://www.spreaker.com/show/5829714/episodes/feed"],
  ["lockedongrizzlies", "https://rss.pdrl.fm/c42961/feeds.simplecast.com/8F6g_qb5"],
  ["kyliekelce", "https://feeds.megaphone.fm/BSN1511786771"],
  ["starwarsexplained", "https://feeds.megaphone.fm/SBP1768354909"],
  ["chucktodd", "https://rss.pdrl.fm/1f200e/www.omnycontent.com/d/playlist/e73c998e-6e60-432f-8610-ae210140c5b1/c749d540-b5b7-42b1-a855-b33100f844fa/8e017e60-9c2d-418d-97bb-b33100f84504/podcast.rss"],
  ["liuniverse", "https://feed.podbean.com/theliuniverse/feed.xml"],
  ["supermassive", "https://feeds.acast.com/public/shows/67af33c006ec54e1d2363808"],
  ["chrisvernon", "https://www.spreaker.com/show/5717749/episodes/feed"],
  ["royalinstitution", "https://feeds.acast.com/public/shows/69721f218c404bc523823d33"],
  ["riscience", "https://feeds.acast.com/public/shows/69721f218c404bc523823d33"],
];
// A YouTube show that has a second podcast feed: both come into the car (stored as "<channel>~2").
const KNOWN_EXTRA = [["bulwark", "https://audioboom.com/channels/5149464.rss", "Bulwark Takes"]];
// Checked in the Dec 17 show audit: these YouTube channels have no podcast of their own (the automatic
// name match picked an unrelated or dead feed), so they never get car audio. Names as normName gives them.
const BLOCKED_TWINS = new Set(['startalkplus', 'edgeworksentertainment', 'tinahuang', 'sarthe', 'variety', 'hasanabi', 'bennyblanco',
  'pcbuilder', 'sabrinaramonov', 'sciencetime', 'selenagomez', 'historyofuniverse',
  'politico', 'vicenews', // Dec 27 health report: feeds that ended in 2015 and 2023
  'vanityfair']); // Dec 28: the name matched a feed of old audiobooks
// Podcast feeds that stay in the car only: their episodes never join the show's list on the phone or website.
// Club Shay Shay's feed is mostly Nightcap, about 25 parts a week, with its interviews cut in two (Jason, Dec 28).
const AUDIO_CAR_ONLY = ["https://www.omnycontent.com/d/playlist/e73c998e-6e60-432f-8610-ae210140c5b1/817afed1-6d6f-4567-815b-b06c00f6ca9b/4c89ab15-4df5-4d00-829a-b06c00f6caeb/podcast.rss"];
// A feed with nothing new in 6 months isn't used as a show's audio version (0 = no dates to judge by).
const deadFeed = (newest, now = Date.now()) => newest > 0 && now - newest > 180 * 864e5;
async function findAudioTwins() {
  if (DEMO) return;
  const now = Date.now();
  // v2 rules: retry earlier misses once
  if ((lib.twinsVer || 1) < 7) { lib.twinsVer = 7; lib.twinsAt = 0; lib.twinMiss = {}; }
  if (now - (lib.twinsAt || 0) < 6 * 3600e3) return;
  lib.twinsAt = now; lib.twinMiss = lib.twinMiss || {};
  buildTypeGuess();
  // Shows already paired with a feed you follow: that feed is their audio version.
  for (const [feedCh, ytCh] of Object.entries(lib.feedLinks || {})) {
    const fc = lib.channels[feedCh]; if (!fc || !fc.url) continue;
    if (!st.audioTwins[ytCh] || st.audioTwins[ytCh].url !== fc.url) st.audioTwins[ytCh] = { url: fc.url, title: (lib.channels[ytCh] || {}).title || fc.title, on: true, at: now, linked: true };
  }
  // Matches the audit found wrong or dead: switch them off, so they leave the car.
  for (const [id, t] of Object.entries(st.audioTwins)) {
    const c = lib.channels[id.split('~')[0]];
    if (c && t.on && BLOCKED_TWINS.has(normName(c.title))) { t.on = false; t.blocked = true; t.at = now; }
  }
  // Hand-checked pairs (YouTube name -> its podcast feed), compared and verified Dec 2026.
  for (const c of Object.values(lib.channels)) {
    if (c.kind === 'rss') continue;
    if (BLOCKED_TWINS.has(normName(c.title))) continue;
    const n = normName(c.title); const k = KNOWN_TWINS.find(([key]) => n === key || (key.length >= 8 && n.includes(key)));
    if (!k) continue; const cur = st.audioTwins[c.id];
    if (cur && (cur.linked || cur.url === k[1])) continue;
    st.audioTwins[c.id] = { url: k[1], title: c.title, on: true, at: now, known: true };
  }
  for (const c of Object.values(lib.channels)) {
    if (c.kind === 'rss') continue; const n = normName(c.title);
    for (const [key, url, title] of KNOWN_EXTRA) if (n === key && (!st.audioTwins[c.id + '~2'] || st.audioTwins[c.id + '~2'].url !== url))
      st.audioTwins[c.id + '~2'] = { url, title, on: true, at: now, known: true };
  }
  // A YouTube show you've unsubscribed from takes its audio version out of the car too.
  for (const [id, t] of Object.entries(st.audioTwins)) {
    const c = lib.channels[id.split('~')[0]];
    if (t.on && c && c.subscribed === false) { t.on = false; t.unsub = true; t.at = now; }
    else if (!t.on && t.unsub && c && c.subscribed !== false) { t.on = true; delete t.unsub; t.at = now; }
  }
  saveState(); // hand-checked matches go up to the car right away, before the slower directory search
  // Every YouTube show you follow (podcast-type first); any that also publish a podcast feed come into the car.
  const want = Object.values(lib.channels).filter(c => c.kind !== 'rss' && c.subscribed !== false && c.included !== false && !BLOCKED_TWINS.has(normName(c.title))
    && !st.audioTwins[c.id] && !(lib.twinMiss[c.id] > now - 14 * 864e5))
    .sort((a, b) => (showType(b.id) === 'podcast') - (showType(a.id) === 'podcast')).slice(0, 150);
  await pool(want, 4, async c => {
    const name = c.kind === 'yt' ? c.title : c.title;
    try {
      const res = await searchPodcasts(name);
      const n = normName(name);
      const hit = res.find(r => normName(r.title) === n) || res.find(r => n.length > 5 && (normName(r.title).includes(n) || n.includes(normName(r.title))) && normName(r.title).length > 5);
      if (!hit) { lib.twinMiss[c.id] = now; return; }
      // "Locked On Grizzlies" matches "Locked On Grizzlies - Daily Podcast On The Memphis Grizzlies"
      const exact = normName(hit.title) === n || (n.length > 8 && normName(hit.title).startsWith(n));
      let f = null, blocked = false;
      try { f = await verifyFeed(hit.url); } catch (e) { blocked = /blocks web apps/.test(e.message || ''); }
      // A host that blocks web apps still works in the car (a phone app isn't blocked), so trust an exact name match.
      if (!f && !(blocked && exact)) { lib.twinMiss[c.id] = now; return; }
      if (deadFeed(f ? Math.max(...f.items.map(i => i.at)) : hit.at)) { lib.twinMiss[c.id] = now; return; }
      st.audioTwins[c.id] = { url: hit.url, title: c.title, feedTitle: f ? f.title : hit.title, on: true, at: now };
    } catch { /* try again next time */ }
  });
  saveLib(); saveState();
  refreshTwinFeeds().catch(() => {}); // new matches join their show's list
}

/* ---------- Discover: a Shorts feed that learns from how you watch ---------- */
// Scores per channel and per title word. Finishing a Short adds points, a quick skip takes some away,
// starring adds a lot. Everything fades by about 2% a day, so old tastes drift out on their own.
// Always hand back a complete taste record, even if a synced copy arrived missing parts.
function taste() {
  const T = st.taste = (st.taste && typeof st.taste === 'object') ? st.taste : {};
  for (const k of ['ch', 'w', 'fin', 'asked']) if (!T[k] || typeof T[k] !== 'object') T[k] = {};
  return T;
}
function decayTaste() {
  const T = taste(), now = Date.now();
  const days = T.at ? (now - T.at) / 864e5 : 0;
  if (days > 0.04) {
    const k = Math.pow(1 - DK('decay') / 100, days);
    for (const m of [T.ch, T.w]) for (const key in m) { m[key] *= k; if (Math.abs(m[key]) < 0.05) delete m[key]; }
  }
  T.at = now;
}
function learn(e, pts) {
  if (!e || !e.ch) return;
  decayTaste(); const T = taste();
  T.ch[e.ch] = (T.ch[e.ch] || 0) + pts;
  [...titleWords(e.title)].filter(w => w.length > 3 && !STOP.has(w)).slice(0, 6).forEach(w => { T.w[w] = (T.w[w] || 0) + pts * DK('wordWeight'); });
  if (pts >= DK('finish') && pts > 0) { const a = (T.fin[e.ch] = (T.fin[e.ch] || []).filter(x => Date.now() - x < 14 * 864e5)); a.push(Date.now()); }
  if (e.chTitle && !lib.channels[e.ch]) (T.names = T.names || {})[e.ch] = e.chTitle;
  store.set('state', st); cloudPending = true;
}
const following = chId => (lib.channels[chId] && lib.channels[chId].subscribed !== false && lib.channels[chId].included !== false) ||
  (st.follows['UU' + chId.slice(2)] && st.follows['UU' + chId.slice(2)].on);
function discoverFeed() {
  const T = taste(), now = Date.now(), seen = new Set(), pool = [];
  const add = e => { if (seen.has(e.id) || st.watched[e.id] || st.hiddenRec[e.ch]) return; if ((T.ch[e.ch] || 0) < -4) return; seen.add(e.id); pool.push(e); };
  for (const e of Object.values(lib.episodes)) {
    if (e.src === 'rss' || !e.dur || e.dur > 180 || e.live === 'live' || now - e.at > DK('maxAge') * 864e5) continue;
    const c = lib.channels[e.ch]; if (!c || c.subscribed === false || c.included === false) continue;
    add(e);
  }
  for (const e of Object.values((lib.disc || {}).items || {})) add(e);
  const score = e => {
    let sc = (T.ch[e.ch] || 0);
    for (const w of titleWords(e.title)) sc += (T.w[w] || 0) * DK('wordWeight');
    const age = (now - e.at) / 864e5; sc += age < 2 ? DK('fresh') : age < 7 ? DK('fresh') / 2 : 0;
    if (e.src === 'disc' && !e.wild) sc += 0.3;
    return sc + Math.random() * DK('shuffle'); // a little shuffle so it never feels frozen
  };
  const wild = pool.filter(e => e.wild && !(T.ch[e.ch] > 0));
  const main = pool.filter(e => !wild.includes(e)).map(e => [score(e), e]).sort((a, b) => b[0] - a[0]).map(x => x[1]);
  wild.sort(() => Math.random() - 0.5);
  const every = Number(settings.discWild) || 0, out = [];
  for (let i = 0, wi = 0; i < main.length || (every && wi < wild.length && out.length < main.length + 10); ) {
    if (every && out.length % every === every - 1 && wi < wild.length) out.push(wild[wi++]);
    else if (i < main.length) out.push(main[i++]);
    else break;
  }
  return out;
}
function discStatus() {
  const n = Object.keys(taste().ch).length;
  return n ? `learning from ${n} channels` : 'watch a few Shorts and it starts learning';
}
// A few YouTube searches a day (100 units each) bring in Shorts from channels you don't follow.
async function refreshDiscover(force) {
  if (DEMO || !tokenValid() || !(Number(settings.discSearches) > 0)) return;
  const D = lib.disc;
  if (D.day !== today()) { D.day = today(); D.searches = 0; D.used = []; }
  if (D.searches >= Number(settings.discSearches)) return;
  if (!force && Date.now() - D.lastAt < DK('spacing') * 60e3) return;
  D.lastAt = Date.now();
  decayTaste();
  const T = taste(), used = new Set(D.used);
  const words = Object.entries(T.w).filter(([w, v]) => v > 0.4).sort((a, b) => b[1] - a[1]).map(x => x[0]);
  const tags = settings.interests.split(',').map(x => x.trim()).filter(Boolean);
  const chans = Object.entries(T.ch).filter(([c, v]) => v > 1).sort((a, b) => b[1] - a[1]).map(([c]) => (lib.channels[c] || {}).title || (T.names || {})[c]).filter(Boolean);
  // Main search: your strongest words (two at a time), then topics, then favorite channels' names
  const mainQ = [words.slice(0, 2).join(' '), words.slice(2, 4).join(' '), ...tags, ...chans].filter(q => q && !used.has(q))[0];
  // Wildcard: a topic or a weaker word you've shown some interest in, picked at random
  const wildPool = [...tags, ...words.slice(4, 15)].filter(q => q && !used.has(q) && q !== mainQ);
  const wildQ = Number(settings.discWild) ? wildPool[Math.floor(Math.random() * wildPool.length)] : '';
  const runs = [[mainQ, false], [wildQ, true]].filter(([q]) => q).slice(0, Number(settings.discSearches) - D.searches);
  for (const [q, wild] of runs) {
    try {
      const j = await api('search', { part: 'snippet', type: 'video', videoDuration: 'short', q, maxResults: 50, order: 'relevance', publishedAfter: new Date(Date.now() - 45 * 864e5).toISOString() }, 100);
      D.searches++; D.used.push(q);
      const found = (j.items || []).filter(it => it.id && it.id.videoId && it.snippet && !following(it.snippet.channelId) && !st.hiddenRec[it.snippet.channelId]);
      const ids = found.map(it => it.id.videoId).filter(id => !D.items[id] && !lib.episodes[id]);
      if (!ids.length) continue;
      const v = await api('videos', { part: 'contentDetails', id: ids.join(','), maxResults: 50 });
      const dur = Object.fromEntries((v.items || []).map(x => [x.id, parseDur(x.contentDetails.duration)]));
      for (const it of found) {
        const id = it.id.videoId, dd = dur[id]; if (!dd || dd > 180 || D.items[id]) continue;
        D.items[id] = { id, src: 'disc', ch: it.snippet.channelId, chTitle: decodeHtml(it.snippet.channelTitle), title: decodeHtml(it.snippet.title), at: Date.parse(it.snippet.publishedAt) || Date.now(), dur: dd, live: '', why: q, wild };
      }
    } catch (e) { console.warn('Discover search failed', e); break; }
  }
  // Keep the pool tidy: drop watched ones and anything older than 3 weeks in the pool
  const all = Object.values(D.items);
  for (const e of all) if (st.watched[e.id] || Date.now() - (e.found || e.at) > 60 * 864e5) delete D.items[e.id];
  const left = Object.values(D.items).sort((a, b) => b.at - a.at);
  for (const e of left.slice(600)) delete D.items[e.id];
  saveLib();
}
// Suggest following a channel you keep finishing Shorts from (an app-only follow; your YouTube account stays as is).
let promptFor = null, promptAt = 0, promptTimer = null;
function maybeSuggestFollow(e) {
  const T = taste(), ch = e.ch;
  if (!ch || following(ch)) return;
  const fins = (T.fin[ch] || []).filter(x => Date.now() - x < 7 * 864e5).length;
  if (!DK('followAfter') || fins < DK('followAfter')) return;
  if (T.asked[ch] && Date.now() - T.asked[ch] < 14 * 864e5) return;
  T.asked[ch] = Date.now(); store.set('state', st); cloudPending = true;
  promptFor = { ch, title: e.chTitle || (lib.channels[ch] || {}).title || 'this channel' };
  $('#followText').textContent = `You keep finishing Shorts from ${promptFor.title}. Follow them?`;
  $('#followPrompt').hidden = false; promptAt = Date.now();
  clearTimeout(promptTimer); promptTimer = setTimeout(hideFollowPrompt, 15000);
}
function hideFollowPrompt() { const p = $('#followPrompt'); if (p) p.hidden = true; }
async function acceptFollow() {
  if (!promptFor) return; const { ch, title } = promptFor; hideFollowPrompt();
  try {
    await followPlaylist({ id: 'UU' + ch.slice(2), title: 'All uploads', owner: title, whole: true });
    setShowType('yt:UU' + ch.slice(2), 'youtube');
    toast(`Following ${title} in Podshelf.`);
  } catch (err) { toast('Could not follow: ' + (err.message || err), 5000); }
}
function learnedSummary() {
  decayTaste();
  const T = taste(), name = c => (lib.channels[c] || {}).title || (T.names || {})[c] || 'a channel';
  const topC = Object.entries(T.ch).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([c]) => name(c));
  const topW = Object.entries(T.w).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([w]) => w);
  const lowC = Object.entries(T.ch).filter(([, v]) => v < -1).sort((a, b) => a[1] - b[1]).slice(0, 4).map(([c]) => name(c));
  return { topC, topW, lowC };
}

/* ---------- Shorts viewer (full-screen, swipe up for the next one) ---------- */
let shortsQ = [], shortsI = 0, shortsPlayer = null, shortsStart = 0, wheelLock = 0;
async function openShorts(id) {
  shortsQ = lastItems.slice(); shortsI = Math.max(0, shortsQ.findIndex(e => e.id === id));
  try { player && player.pauseVideo && player.pauseVideo(); media().pause(); } catch {}
  $('#shortsView').hidden = false; document.body.classList.add('noscroll'); pushLayer('shorts');
  await loadYT();
  showShort();
}
function showShort() {
  const e = shortsQ[shortsI]; if (!e) return closeShorts();
  const ch = lib.channels[e.ch];
  if (e.src === 'disc') extraMeta[e.id] = e;
  $('#shortTitle').textContent = e.title;
  $('#shortChannel').textContent = (ch ? ch.title : e.chTitle || '') + ' · ' + ago(e.at) + (e.src === 'disc' ? (e.wild ? ' · wildcard' : ' · new for you') : '') + `  (${shortsI + 1} of ${shortsQ.length})`;
  if (Date.now() - promptAt > 8000) hideFollowPrompt();
  $('#shortSave').textContent = st.saved[e.id] ? 'Saved' : 'Save';
  $('#shortFav').textContent = st.fav[e.id] ? '★' : '☆';
  shortsStart = Date.now();
  if (shortsPlayer && shortsPlayer.loadVideoById) shortsPlayer.loadVideoById(e.id);
  else shortsPlayer = new YT.Player('shortsPlayer', {
    host: 'https://www.youtube-nocookie.com', videoId: e.id,
    playerVars: { autoplay: 1, rel: 0, playsinline: 1, modestbranding: 1 },
    events: { onStateChange: ev => { if (ev.data === YT.PlayerState.ENDED) nextShort(1, true); } }
  });
}
// A Short counts as watched when it plays to the end, or you got through at least 80% of it before swiping.
function leaveShort(ended) {
  const e = shortsQ[shortsI]; if (!e) return;
  let t = 0, d = 0;
  try { t = shortsPlayer.getCurrentTime() || 0; d = shortsPlayer.getDuration() || e.dur || 0; } catch {}
  const f = ended ? 1 : (d > 0 ? t / d : 0);
  const secs = (Date.now() - shortsStart) / 1000;
  // Learn from how you watch: finish = yes, quick skip = no, partway = a little interest.
  if (!e.learned) {
    e.learned = true;
    if (f >= 0.8) learn(e, DK('finish'));
    else if (secs < 3 || f < 0.25) learn(e, DK('skip'));
    else learn(e, DK('partial'));
  }
  if (f >= 0.8 && !st.watched[e.id]) { st.watched[e.id] = Date.now(); delete st.unwatched[e.id]; saveState(); }
  if (f >= 0.8) maybeSuggestFollow(e);
}
function nextShort(d, ended) {
  try { leaveShort(ended); } catch (err) { console.error(err); } // never let bookkeeping stop the next Short
  const n = shortsI + d; if (n < 0) return; if (n >= shortsQ.length) { toast('That\'s all the Shorts for now.'); return; }
  shortsI = n; showShort();
}
function closeShorts(fromBack) {
  if (!fromBack) popLayer('shorts');
  setTimeout(() => { if (updatePending) applyUpdate(); }, 500);
  leaveShort();
  try { shortsPlayer && shortsPlayer.stopVideo && shortsPlayer.stopVideo(); } catch {}
  $('#shortsView').hidden = true; document.body.classList.remove('noscroll'); render();
}
function bindShorts() {
  const v = $('#shortsView');
  $('#shortClose').addEventListener('click', () => closeShorts());
  $('#shortUp').addEventListener('click', () => nextShort(-1));
  $('#shortDown').addEventListener('click', () => nextShort(1));
  $('#shortFav').addEventListener('click', () => { const e = shortsQ[shortsI]; if (!e) return; toggleFav(e.id); $('#shortFav').textContent = st.fav[e.id] ? '★' : '☆'; });
  $('#shortSave').addEventListener('click', () => { const e = shortsQ[shortsI]; if (!e) return; toggleSaved(e.id); $('#shortSave').textContent = st.saved[e.id] ? 'Saved' : 'Save'; });
  // The video itself swallows touches, so a clear layer on top handles swipes (next/previous) and taps (pause/play).
  const pad = $('#shortTouch');
  let y0 = null, t0 = 0;
  const togglePlay = () => { try { const s = shortsPlayer.getPlayerState(); if (s === YT.PlayerState.PLAYING) shortsPlayer.pauseVideo(); else shortsPlayer.playVideo(); } catch {} };
  pad.addEventListener('touchstart', ev => { y0 = ev.touches[0].clientY; t0 = Date.now(); }, { passive: true });
  pad.addEventListener('touchend', ev => {
    if (y0 == null) return; const dy = ev.changedTouches[0].clientY - y0; y0 = null;
    if (Math.abs(dy) > 50) nextShort(dy < 0 ? 1 : -1); else if (Date.now() - t0 < 400) togglePlay();
    ev.preventDefault();
  });
  pad.addEventListener('click', ev => { if (ev.pointerType !== 'touch') togglePlay(); });
  v.addEventListener('wheel', ev => { ev.preventDefault(); const now = Date.now(); if (now < wheelLock || Math.abs(ev.deltaY) < 20) return; wheelLock = now + 600; nextShort(ev.deltaY > 0 ? 1 : -1); }, { passive: false });
  document.addEventListener('keydown', ev => {
    if (v.hidden) return;
    if (ev.key === 'ArrowDown' || ev.key === 'j') { ev.preventDefault(); nextShort(1); }
    else if (ev.key === 'ArrowUp' || ev.key === 'k') { ev.preventDefault(); nextShort(-1); }
    else if (ev.key === 'Escape') closeShorts();
  });
}

function cardHtml(e) {
  const ch = lib.channels[e.ch] || { title: '' };
  const w = !!st.watched[e.id], s = !!st.saved[e.id];
  const p = st.progress[e.id];
  const pct = w ? 100 : (p && p.d ? Math.min(100, Math.round(p.t / p.d * 100)) : 0);
  const durBadge = e.live === 'live' ? '<span class="dur live">LIVE</span>' : (e.dur ? `<span class="dur">${fmtDur(e.dur)}</span>` : '');
  const kindBadge = e.src === 'rss' ? `<span class="kind">${e.kind === 'video' ? 'Video feed' : 'Audio'}</span>` : '';
  const img = e.src === 'rss' ? (e.img || ch.thumb || '') : thumbUrl(e.id);
  return `<article class="card${w ? ' watched' : ''}" data-id="${esc(e.id)}">
    <button class="thumb" data-act="play" aria-label="Play ${esc(e.title)}">
      ${e.src === 'rss' ? (img ? `<img loading="lazy" src="${esc(img)}" alt="" onerror="this.classList.add('broken')">` : '') : ytThumbHtml(e.id)}${durBadge}${kindBadge}
      ${pct ? `<span class="bar"><i style="width:${pct}%"></i></span>` : ''}
    </button>
    <div class="card-body">
      <div class="card-main">
      <button class="card-title" data-act="play">${esc(e.title)}</button>
      <div class="card-sub"><span>${esc(ch.title)}</span><span>·</span><span>${esc(ago(e.at))}</span>${e.dur ? `<span class="card-len">· ${fmtDur(e.dur)}</span>` : ''}${e.src === 'rss' ? `<span class="card-len">· ${e.kind === 'video' ? 'video' : 'audio'}</span>` : ''}${inProgress(e.id) && p.d ? `<span>· ${fmtDur(Math.max(0, p.d - p.t))} left</span>` : ''}${clipsUrl(e.ch) ? `<a class="clips-link" href="${esc(browserUrl(clipsUrl(e.ch)))}" target="_blank" rel="noopener">· Clips ↗</a>` : ''}</div>
      ${e.desc ? `<p class="card-desc">${esc(e.desc)}</p>` : ''}
      </div>
      <div class="card-actions">
        <button data-act="fav" class="star${st.fav[e.id] ? ' on' : ''}" aria-pressed="${!!st.fav[e.id]}" aria-label="Favorite" title="Favorite">${st.fav[e.id] ? '★' : '☆'}</button>
        <button data-act="save" class="${s ? 'on' : ''}" aria-pressed="${s}">${s ? 'Saved' : 'Save'}</button>
        <button data-act="watched" class="${w ? 'on' : ''}" aria-pressed="${w}">${w ? 'Watched' : 'Mark watched'}</button>
      </div>
    </div>
  </article>`;
}

function render() {
  buildTypeGuess();
  document.querySelectorAll('#kindSeg button').forEach(b => b.classList.toggle('on', b.dataset.kind === ui.kind));
  const shortsLike = ui.kind === 'shorts' || ui.kind === 'discover';
  $('#toolbar').classList.toggle('disc-mode', ui.kind === 'discover');
  const progTab = ui.kind === 'progress';
  const tabs = hasClipTabs();
  $('#fLen').closest('label').hidden = (tabs && clipsTab) || shortsLike || ui.kind === 'favorites' || progTab;
  for (const id of ['#fShow', '#fPosted', '#fSort']) $(id).closest('label').hidden = progTab; // In progress is always most recent first // the Length filter doesn't apply to Shorts
  const hasLib = Object.keys(lib.episodes).length > 0;
  $('#setupCard').hidden = !!settings.clientId || DEMO;
  const items = filtered(tabs ? (clipsTab ? 'clips' : 'episodes') : '');
  $('#clipSeg').hidden = !tabs;
  if (tabs) {
    const other = filtered(clipsTab ? 'episodes' : 'clips').length;
    document.querySelectorAll('#clipSeg button').forEach(b => {
      const on = (b.dataset.tab === 'clips') === clipsTab;
      b.classList.toggle('on', on); b.setAttribute('aria-pressed', on);
      b.textContent = `${b.dataset.tab === 'clips' ? 'Clips' : 'Episodes'} (${on ? items.length : other})`;
    });
  }
  const list = $('#list');
  $('#count').textContent = hasLib ? `${items.length} ${tabs && clipsTab ? 'clip' : 'episode'}${items.length === 1 ? '' : 's'}` : '';

  if (!hasLib) {
    list.innerHTML = settings.clientId || DEMO
      ? `<div class="empty"><b>No episodes yet</b>Tap Sync to pull in your subscriptions.</div>` : '';
    return;
  }
  if (!items.length && ui.kind === 'discover') {
    list.classList.add('shorts-grid');
    list.innerHTML = `<div class="empty"><b>Discover is warming up</b>${tokenValid() ? 'Looking for Shorts you might like…' : 'Tap Sync to sign in, then come back here.'}</div>`;
    return;
  }
  if (!items.length && ui.kind !== 'favorites' && ui.kind !== 'progress') {
    list.innerHTML = `<div class="empty"><b>Nothing matches</b>Try a different filter or search.</div>`;
    return;
  }
  const page = items.slice(0, shown);
  let html = '';
  if (ui.sort === 'creator') {
    const counts = {};
    for (const e of items) counts[e.ch] = (counts[e.ch] || 0) + 1;
    let last = null;
    for (const e of page) {
      if (e.ch !== last) {
        const ch = lib.channels[e.ch] || { title: 'Unknown', thumb: '' };
        html += `<div class="group-head">${ch.thumb ? `<img src="${esc(ch.thumb)}" alt="" loading="lazy">` : ''}<h3>${esc(ch.title)}</h3><span>${counts[e.ch]} episodes</span></div>`;
        last = e.ch;
      }
      html += shortsLike ? shortCardHtml(e) : cardHtml(e); // Shorts keep opening the swipeable viewer
    }
  } else {
    html = shortsLike ? page.map(shortCardHtml).join('') : page.map(cardHtml).join('');
  }
  if (items.length > shown) html += `<button class="btn more" data-act="more">Show more (${items.length - shown} left)</button>`;
  list.classList.toggle('shorts-grid', shortsLike);
  if (ui.kind === 'discover') $('#count').textContent = `${items.length} Shorts · ${discStatus()}`;
  document.querySelectorAll('#layoutSeg button').forEach(b => b.classList.toggle('on', b.dataset.layout === (settings.layout || 'grid')));
  $('#layoutSeg').hidden = shortsLike;
  list.classList.toggle('list-view', !shortsLike && settings.layout === 'list');
  list.classList.toggle('big-view', !shortsLike && settings.layout === 'big');
  if (progTab && !items.length) {
    html = `<div class="empty"><b>Nothing in progress</b>Episodes you start and don't finish show up here, newest first.</div>`;
  }
  if (ui.kind === 'favorites' && !items.length) {
    html = `<div class="empty"><b>Nothing in Favorites yet</b>Star whole shows in Shows, or tap ☆ on any episode, video or Short.</div>`;
  }
  lastItems = items;
  list.innerHTML = html;
}

// Creator list follows the tab: Podcasts shows only podcast shows, YouTube only YouTube shows,
// Shorts only channels that have Shorts, Favorites only shows you have favorites from.
function creatorFits(c) {
  if (ui.kind === 'podcast' || ui.kind === 'youtube') return showType(c.id) === ui.kind;
  if (ui.kind === 'shorts' || ui.kind === 'discover') return c.kind !== 'rss' && shortsChans.has(c.id);
  if (ui.kind === 'favorites') return favChans.has(c.id) || isFavShow(c.id);
  if (ui.kind === 'progress') return Object.values(lib.episodes).some(e => e.ch === c.id && inProgress(e.id));
  return true;
}
let shortsChans = new Set(), favChans = new Set();
function fillChannelFilter() {
  buildTypeGuess();
  shortsChans = new Set(Object.values(lib.episodes).filter(e => e.src !== 'rss' && e.dur > 0 && e.dur <= 180).map(e => e.ch));
  favChans = new Set(Object.keys(st.fav).map(id => (lib.episodes[id] || {}).ch).filter(Boolean));
  const sel = $('#fChannel');
  const chans = Object.values(lib.channels).filter(c => c.included !== false && c.subscribed !== false && creatorFits(c))
    .sort((a, b) => a.title.localeCompare(b.title));
  const html = '<option value="">All creators</option>' + chans.map(c => `<option value="${esc(c.id)}">${esc(c.title)}</option>`).join('');
  if (ui.channel && !chans.some(c => c.id === ui.channel)) ui.channel = '';
  // Rebuilding the list while it's open throws you back to the top, so only rebuild when it changed
  // and never while you're picking from it (it catches up once you've closed it).
  if (html !== sel.dataset.built) {
    if (document.activeElement === sel) { sel.dataset.stale = '1'; return; }
    sel.innerHTML = html; sel.dataset.built = html;
  }
  if (sel.value !== ui.channel) sel.value = ui.channel;
}

/* ---------- Watched / saved ---------- */
function toggleFav(id) {
  const now = Date.now();
  if (st.fav[id]) { delete st.fav[id]; delete st.favMeta[id]; st.unfav[id] = now; }
  else {
    const e = episodeById(id);
    if (e && !lib.episodes[id]) { lib.episodes[id] = { ...e }; saveLib(); }
    st.fav[id] = now; delete st.unfav[id];
    if (e) st.favMeta[id] = metaOf(e);
    if (e && e.dur && e.dur <= 180 && e.src !== 'rss') learn(e, DK('star')); // starring a Short is a strong yes
  }
  saveState();
}
function toggleFavShow(chId) {
  const on = !(st.favShows[chId] && st.favShows[chId].on);
  st.favShows[chId] = { on, at: Date.now() }; saveState();
}
const isFavShow = id => !!(st.favShows[id] && st.favShows[id].on);
function toggleSaved(id) {
  const now = Date.now();
  if (st.saved[id]) { delete st.saved[id]; delete st.savedMeta[id]; st.unsaved[id] = now; }
  else { st.saved[id] = now; delete st.unsaved[id]; }
  saveState();
}
function startOver(id) { const now = Date.now(); st.progress[id] = { t: 0, d: (st.progress[id] || {}).d || 0, at: now, r: now }; }
function setWatched(id, on) {
  const now = Date.now();
  if (on) { st.watched[id] = now; delete st.unwatched[id]; }
  else { delete st.watched[id]; st.unwatched[id] = now; if (st.progress[id]) startOver(id); }
  saveState();
}

/* ---------- Player (YouTube embed, or a plain video/audio element for podcast feeds) ---------- */
let ytReady = null, player = null, current = null, tick = null, mode = 'yt';
const RATES = [1, 1.25, 1.5, 1.75, 2, 0.75];
let rate = Number(store.get('rate', 1)) || 1;
const extraMeta = {}; // episodes played from suggestions
const media = () => $('#media');
function loadYT() {
  if (ytReady) return ytReady;
  ytReady = new Promise(res => {
    window.onYouTubeIframeAPIReady = res;
    const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(s);
  });
  return ytReady;
}
function episodeById(id) { return lib.episodes[id] || extraMeta[id]; }
function updatePlayerButtons() {
  if (!current) return;
  $('#nowSave').textContent = st.saved[current.id] ? 'Saved' : 'Save';
  $('#nowFav').textContent = st.fav[current.id] ? '★ Favorite' : '☆ Favorite';
  $('#nowFav').classList.toggle('on', !!st.fav[current.id]);
  $('#nowWatched').textContent = st.watched[current.id] ? 'Watched' : 'Mark watched';
  $('#speedBtn').textContent = rate + '×';
}
function startPos(e) {
  const p = st.progress[e.id];
  return p && p.t > 30 && !isDone(e.id) && (!p.d || p.t < p.d - 10) ? Math.floor(p.t) : 0;
}
async function play(id) {
  const e = episodeById(id); if (!e) return;
  saveProgress();
  current = e;
  const ch = lib.channels[e.ch];
  $('#nowTitle').textContent = e.title;
  $('#nowChannel').textContent = (ch ? ch.title : e.chTitle || '') + (e.at ? ' · ' + ago(e.at) : '') + (e.src === 'rss' && e.kind === 'audio' ? ' · audio' : '');
  const link = $('#nowYT');
  if (e.src === 'rss') { link.href = e.link || e.media; link.textContent = 'Source ↗'; }
  else { link.href = `https://www.youtube.com/watch?v=${encodeURIComponent(e.id)}`; link.textContent = 'YouTube ↗'; }
  updatePlayerButtons();
  if ($('#playerWrap').hidden) pushLayer('player');
  $('#playerWrap').hidden = false;
  setView('episodes');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  const start = startPos(e);
  spotWatch.movedTo(e.id, start); noteSpot();
  if (e.src === 'rss') {
    mode = 'rss'; $('#playerWrap').dataset.mode = 'rss';
    try { player && player.pauseVideo && player.pauseVideo(); } catch {}
    const m = media();
    m.poster = e.img || (ch && ch.thumb) || '';
    m.src = e.media; m.dataset.id = e.id;
    m.playbackRate = rate;
    const seek = () => { if (start) m.currentTime = start; m.playbackRate = rate; };
    m.addEventListener('loadedmetadata', seek, { once: true });
    m.play().catch(() => {});
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({ title: e.title, artist: ch ? ch.title : '', artwork: m.poster ? [{ src: m.poster, sizes: '512x512' }] : [] });
        navigator.mediaSession.setActionHandler('seekbackward', () => { m.currentTime = Math.max(0, m.currentTime - 15); });
        navigator.mediaSession.setActionHandler('seekforward', () => { m.currentTime = m.currentTime + 30; });
      } catch {}
    }
  } else {
    mode = 'yt'; $('#playerWrap').dataset.mode = 'yt';
    const m = media(); m.pause(); m.removeAttribute('src'); m.load();
    await loadYT();
    if (player && player.loadVideoById) {
      player.loadVideoById({ videoId: e.id, startSeconds: start });
    } else {
      player = new YT.Player('player', {
        host: 'https://www.youtube-nocookie.com',
        videoId: e.id,
        playerVars: { autoplay: 1, start, rel: 0, playsinline: 1, modestbranding: 1 },
        events: { onStateChange: onPlayerState, onReady: () => { try { player.setPlaybackRate(rate); } catch {} } }
      });
    }
  }
  if (start) toast(`Resuming at ${fmtDur(start)}`, 2500);
}
function onPlayerState(ev) {
  if (ev.data === YT.PlayerState.PLAYING) {
    catchUp();
    try { if (player.getPlaybackRate() !== rate) player.setPlaybackRate(rate); } catch {}
    clearInterval(tick); tick = setInterval(() => saveProgress(false), 5000);
  } else {
    clearInterval(tick); saveProgress(true);
  }
  if (ev.data === YT.PlayerState.ENDED && current) { setWatched(current.id, true); updatePlayerButtons(); render(); }
}
function bindMedia() {
  const m = media();
  m.addEventListener('play', () => { catchUp(); clearInterval(tick); tick = setInterval(() => saveProgress(false), 5000); });
  m.addEventListener('pause', () => { clearInterval(tick); saveProgress(true); });
  m.addEventListener('ended', () => { clearInterval(tick); if (current) { setWatched(current.id, true); updatePlayerButtons(); render(); } });
  m.addEventListener('error', () => { if (mode === 'rss' && m.getAttribute('src')) toast('This episode\'s file would not play. Try "Source ↗".', 5000); });
}
function cycleSpeed() {
  rate = RATES[(RATES.indexOf(rate) + 1) % RATES.length]; store.set('rate', rate);
  if (mode === 'rss') media().playbackRate = rate;
  else { try { player && player.setPlaybackRate && player.setPlaybackRate(rate); } catch {} }
  updatePlayerButtons();
}
// Says when the player's position may be saved. A player that only sits there paused never saves, and a jump counts once
// you've played 30 s from there, so an accidental skip doesn't become your spot. (Same rules as the Android app's SpotWatch.)
const spotWatch = {
  id: '', last: -1, at: 0, settled: true, played: 0,
  movedTo(id, pos) { Object.assign(this, { id, last: pos, at: Date.now(), settled: true, played: 0 }); },
  sample(id, pos) {
    if (pos < 1) return false; // still loading
    if (id !== this.id || this.last < 0) { this.movedTo(id, pos); return false; }
    const moved = pos - this.last, could = Math.min(Date.now() - this.at, 20e3) / 1000 * 3 + 3;
    this.last = pos; this.at = Date.now();
    if (!moved) return false;
    if (moved < 0 || moved > could) { this.settled = false; this.played = 0; return false; }
    this.played += moved;
    if (this.played >= 30) this.settled = true;
    return this.settled;
  },
};
// The spot as it was when this player last saved or loaded. If it has changed since, another device got further (or started over).
let knownSpot = { t: 0, r: 0 };
function noteSpot() { const p = (current && st.progress[current.id]) || { t: 0, r: 0 }; knownSpot = { t: p.t, r: spotReset(p) }; }
function playerPos() {
  if (!current) return null;
  if (mode === 'rss') {
    const m = media(); if (m.dataset.id !== current.id) return null;
    return { t: m.currentTime || 0, d: isFinite(m.duration) ? m.duration : (current.dur || 0) };
  }
  if (!player || typeof player.getCurrentTime !== 'function') return null;
  try {
    if (player.getVideoData && player.getVideoData().video_id !== current.id) return null;
    return { t: player.getCurrentTime() || 0, d: player.getDuration() || current.dur || 0 };
  } catch { return null; }
}
function seekPlayer(t) {
  spotWatch.movedTo(current.id, t);
  if (mode === 'rss') media().currentTime = t; else { try { player.seekTo(t, true); } catch {} }
}
// A player that was paused here while you played on somewhere else goes to your furthest spot before it continues.
function catchUp() {
  const p = current && st.progress[current.id]; if (!p) return;
  const r = spotReset(p), moved = r > knownSpot.r || p.t > knownSpot.t + 5;
  noteSpot();
  if (!moved) return;
  const t = startPos(current); seekPlayer(t);
  if (t) toast(`Resuming at ${fmtDur(t)}`, 2500);
}
// push=false while playing (saves locally every 5s); push=true on pause/close sends it to other devices.
function saveProgress(push = true) {
  const pos = playerPos(); if (!pos) return;
  const { t, d } = pos, id = current.id;
  if (spotWatch.sample(id, t) && t >= 5) {
    const now = Date.now();
    if (d && (t / d > 0.95 || d - t < 30)) {
      st.watched[id] = now; delete st.unwatched[id];
      startOver(id); st.progress[id].d = d;
    } else {
      const old = st.progress[id];
      // playing a finished one again: a new run, with its own furthest spot
      const again = st.watched[id] && !(old && spotReset(old) >= st.watched[id]);
      st.progress[id] = again ? { t, d, at: now, r: now } : furthest(old, { t, d, at: now });
    }
    noteSpot(); unsentSpot = true;
    if (!push) { store.set('state', st); cloudPending = true; }
  }
  if (push && unsentSpot) { unsentSpot = false; saveState(); }
}
let unsentSpot = false;
function closePlayer(fromBack) {
  if (!fromBack) popLayer('player');
  setTimeout(() => { if (updatePending) applyUpdate(); }, 500);
  saveProgress(); clearInterval(tick);
  try { player && player.stopVideo && player.stopVideo(); } catch {}
  const m = media(); m.pause(); m.removeAttribute('src'); m.load(); m.dataset.id = '';
  $('#playerWrap').hidden = true; current = null; render();
}

/* ---------- Podcast feeds (RSS) ---------- */
// Feed list lives in st.feeds (synced across devices): url -> { on, at, title }.
// Each feed shows up as a "channel" with id rss:<hash> so filters, Shows and sorting all work the same.
function hashStr(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
const feedChId = url => 'rss:' + hashStr(url);
let feedsBusy = false;

function ensureFeedChannels() {
  for (const [url, f] of Object.entries(st.feeds)) {
    const id = feedChId(url);
    const ch = lib.channels[id];
    if (f.on) {
      const pref = st.showPrefs[id];
      lib.channels[id] = { id, kind: 'rss', url, title: (ch && ch.title) || f.title || url, thumb: (ch && ch.thumb) || '', error: ch ? ch.error : '', lastFetch: ch ? ch.lastFetch : 0, included: pref ? pref.on : (ch ? ch.included !== false : true), subscribed: true };
    } else if (ch) { ch.subscribed = false; }
  }
}
async function fetchText(url) {
  const tryFetch = async u => { const r = await fetch(u, { cache: 'no-cache' }); if (!r.ok) { const e = new Error(`Feed returned error ${r.status}`); e.status = r.status; throw e; } return r.text(); };
  try { return await tryFetch(url); }
  catch (e) {
    if (e.status || !settings.proxy) { if (!e.status) e.message = 'This podcast host blocks web apps from reading its feed.'; throw e; }
    return tryFetch(settings.proxy + encodeURIComponent(url));
  }
}
function kids(el, name) { return Array.from(el.children).filter(c => c.nodeName === name); }
function kid(el, name) { return kids(el, name)[0] || null; }
function kidText(el, name) { const k = kid(el, name); return k ? k.textContent.trim() : ''; }
function stripHtml(s) { return (s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim(); }
function parseItunesDur(s) {
  s = (s || '').trim(); if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(':').map(Number); if (parts.some(isNaN)) return null;
  return parts.reduce((a, b) => a * 60 + b, 0);
}
const isVideo = (type, url) => /^video\//i.test(type || '') || /\.(mp4|m4v|mov|webm)(\?|$)/i.test(url || '');
function parseFeed(text, url) {
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  const ch = doc.getElementsByTagName('channel')[0];
  if (doc.getElementsByTagName('parsererror').length || !ch) throw new Error('That link is not a podcast feed.');
  const chImg = (kid(ch, 'itunes:image') && kid(ch, 'itunes:image').getAttribute('href')) || (kid(ch, 'image') && kidText(kid(ch, 'image'), 'url')) || '';
  const items = kids(ch, 'item').map(it => {
    const enc = kid(it, 'enclosure');
    let mediaUrl = enc ? enc.getAttribute('url') : '', type = enc ? enc.getAttribute('type') : '';
    // Podcasting 2.0 video alternates: prefer a video version when the feed offers one
    for (const alt of kids(it, 'podcast:alternateEnclosure')) {
      const t = alt.getAttribute('type') || ''; const src = kid(alt, 'podcast:source');
      if (/^video\//i.test(t) && src && src.getAttribute('uri')) { mediaUrl = src.getAttribute('uri'); type = t; break; }
    }
    if (!mediaUrl) return null;
    const guid = kidText(it, 'guid') || mediaUrl;
    const img = kid(it, 'itunes:image');
    return {
      id: 'rss:' + hashStr(url + '|' + guid),
      src: 'rss', ch: feedChId(url),
      title: decodeHtml(kidText(it, 'title')) || 'Untitled episode',
      desc: stripHtml(kidText(it, 'itunes:summary') || kidText(it, 'description')).slice(0, 240),
      at: Date.parse(kidText(it, 'pubDate')) || 0,
      dur: parseItunesDur(kidText(it, 'itunes:duration')),
      media: mediaUrl, kind: isVideo(type, mediaUrl) ? 'video' : 'audio',
      img: (img && img.getAttribute('href')) || '',
      link: kidText(it, 'link'), live: ''
    };
  }).filter(Boolean).sort((a, b) => b.at - a.at).slice(0, Math.max(25, settings.perChannel * 2));
  return { title: decodeHtml(kidText(ch, 'title')) || url, image: chImg, items };
}
// Fetch and check a feed: it must load, be a real podcast feed, and have playable episodes.
async function verifyFeed(url) {
  const f = parseFeed(await fetchText(url), url);
  if (!f.items.length) throw new Error('That feed has no playable episodes.');
  return f;
}
function storeFeed(url, f) {
  const ch = lib.channels[feedChId(url)]; if (!ch) return;
  ch.title = f.title; ch.thumb = f.image; ch.error = ''; ch.lastFetch = Date.now();
  if (st.feeds[url] && st.feeds[url].title !== f.title) st.feeds[url].title = f.title;
  for (const e of f.items) { const ex = lib.episodes[e.id]; lib.episodes[e.id] = ex ? { ...e, dup: ex.dup } : e; }
}
async function refreshFeed(url) {
  ensureFeedChannels();
  const id = feedChId(url), ch = lib.channels[id]; if (!ch) return;
  try {
    const f = parseFeed(await fetchText(url), url);
    ch.title = f.title; ch.thumb = f.image; ch.error = ''; ch.lastFetch = Date.now();
    if (st.feeds[url] && st.feeds[url].title !== f.title) st.feeds[url].title = f.title;
    for (const e of f.items) { const ex = lib.episodes[e.id]; lib.episodes[e.id] = ex ? { ...e, dup: ex.dup } : e; }
  } catch (e) {
    ch.error = e.message || String(e); ch.lastFetch = Date.now();
  }
}
async function refreshFeeds(force) {
  if (DEMO || feedsBusy) return;
  ensureFeedChannels();
  const urls = Object.entries(st.feeds).filter(([u, f]) => f.on && (lib.channels[feedChId(u)] || {}).included !== false)
    .map(([u]) => u).filter(u => force || Date.now() - ((lib.channels[feedChId(u)] || {}).lastFetch || 0) > 20 * 60e3);
  if (!urls.length) return;
  feedsBusy = true;
  try {
    let done = 0;
    await pool(urls, 4, async u => { await refreshFeed(u); if (!syncing) setStatus(`Checking podcast feeds… ${++done}/${urls.length}`); });
    markDupes(); prune(); saveLib(); fillChannelFilter(); render();
    const bad = urls.filter(u => (lib.channels[feedChId(u)] || {}).error);
    if (bad.length) toast(`${bad.length} feed${bad.length > 1 ? 's' : ''} couldn't load. See Shows for details.`, 5000);
  } finally { feedsBusy = false; if (!syncing) idleStatus(); }
}
/* ---------- One list per show: the podcast episodes of your YouTube shows (v65) ---------- */
// The podcast version of a YouTube show (st.audioTwins, also what plays in the car) joins that show's own list. An
// episode that's also a video shows once, as the video (markDupes); one that's only a podcast shows with an Audio tag.
// The feeds to read for this: feed address -> the YouTube shows it belongs to. Feeds you follow yourself come in anyway.
function twinFeeds() {
  const out = {};
  for (const [k, t] of Object.entries(st.audioTwins || {})) {
    if (!t || !t.on || !/^https?:/.test(t.url || '') || AUDIO_CAR_ONLY.includes(t.url) || (st.feeds[t.url] && st.feeds[t.url].on)) continue;
    const c = lib.channels[k.split('~')[0]];
    if (c && c.subscribed !== false && c.included !== false && !BLOCKED_TWINS.has(normName(c.title))) (out[t.url] = out[t.url] || []).push(c.id);
  }
  return out;
}
let twinFeedsBusy = false;
async function refreshTwinFeeds() {
  if (DEMO || twinFeedsBusy) return;
  const tw = twinFeeds(), seen = lib.twinFeeds = lib.twinFeeds || {}, now = Date.now();
  // a match that was switched off, or a show you left, takes its audio episodes with it
  let gone = 0;
  for (const [id, e] of Object.entries(lib.episodes)) if (e.twin && !tw[e.twin] && !st.saved[id] && !st.fav[id]) { delete lib.episodes[id]; gone++; }
  for (const u of Object.keys(seen)) if (!tw[u]) delete seen[u];
  const urls = Object.keys(tw).filter(u => now - ((seen[u] || {}).at || 0) > 60 * 60e3);
  if (!urls.length && !gone) return;
  twinFeedsBusy = true;
  try {
    await pool(urls, 4, async u => {
      try {
        const f = parseFeed(await fetchText(u), u);
        // about 6 weeks is plenty here, and this device's storage is small
        for (const e of f.items.filter(e => now - e.at < 45 * 864e5).slice(0, 60)) lib.episodes[e.id] = { ...e, ch: tw[u][0], twin: u, desc: e.desc.slice(0, 120), img: e.img || f.image };
        seen[u] = { at: now };
      } catch (e) { seen[u] = { at: now, error: e.message || String(e) }; } // many podcast hosts block web apps; the Android app isn't blocked
    });
    markDupes(); prune(); saveLib(); fillChannelFilter(); render();
  } finally { twinFeedsBusy = false; }
}
// Podcast episodes that would only clutter a show's list: ones older than the videos this device has read (their video may
// simply not be loaded), and the shorter cuts of an episode whose "Full Episode" is there too (Chuck ToddCast posts three).
const PART_CUT = /^(chuck.?s commentary|interview only)\b/i;
function hideExtraAudio() {
  const at = {}, fulls = {};
  for (const e of Object.values(lib.episodes)) {
    if (e.src !== 'rss') { if (!st.saved[e.id] && !st.fav[e.id]) (at[e.ch] = at[e.ch] || []).push(e.at); }
    else if (e.twin && /^full episode\b/i.test(e.title)) (fulls[e.twin] = fulls[e.twin] || []).push(e.at);
  }
  const from = {};
  for (const [ch, ts] of Object.entries(at)) from[ch] = ts.length >= settings.perChannel ? Math.min(...ts) : 0;
  for (const e of Object.values(lib.episodes)) if (e.twin)
    e.hid = !(e.ch in from) || e.at < from[e.ch] || (PART_CUT.test(e.title) && (fulls[e.twin] || []).some(t => Math.abs(t - e.at) < 12 * 3600e3));
}

function addFeeds(list) { // list of { url, title }
  const now = Date.now(); let n = 0;
  for (const { url, title } of list) {
    const u = (url || '').trim(); if (!/^https?:\/\//i.test(u)) continue;
    if (st.feeds[u] && st.feeds[u].on) continue;
    st.feeds[u] = { on: true, at: now, title: title || '' }; n++;
  }
  if (n) { saveState(); ensureFeedChannels(); saveLib(); }
  return n;
}
function removeFeed(url) {
  st.feeds[url] = { ...(st.feeds[url] || {}), on: false, at: Date.now() };
  const ch = lib.channels[feedChId(url)]; if (ch) ch.subscribed = false;
  saveState(); prune(); saveLib(); fillChannelFilter(); render();
}

// Hide a feed episode when the same episode is already on YouTube (the video version wins).
const DUP_STOP = new Set('the and with for from episode podcast show full live you your this that are was ft feat vs'.split(' '));
function titleWords(t) {
  // Drop episode codes like "AaS! 277:" or "Ep 12 -" and bare numbers, which never appear the same way on both sides.
  const clean = (t || '').toLowerCase().replace(/&amp;/g, '&').replace(/^\s*[a-z!#.]{0,8}\s*\d+\s*[:|\-–]\s*/, '').replace(/[^a-z0-9 ]+/g, ' ');
  return new Set(clean.split(/\s+/).filter(w => w.length > 2 && !DUP_STOP.has(w) && !/^\d+$/.test(w)));
}
// Stricter test for matching across months: every word of the shorter title is in the longer one,
// or (for longer titles) at least 4 shared words making up 80% of the shorter.
function closeTitle(a, b) {
  const A = titleWords(a), B = titleWords(b); if (!A.size || !B.size) return false;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  const m = Math.min(A.size, B.size);
  return (n >= 3 && n === m) || (n >= 4 && n / m >= 0.8);
}
function sameEpisode(a, b) {
  const A = titleWords(a), B = titleWords(b); if (!A.size || !B.size) return false;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return (n >= 3 && n / Math.min(A.size, B.size) >= 0.75) || n / (A.size + B.size - n) >= 0.6;
}
// Which YouTube shows a feed belongs to, for feeds the app has matched to a show (st.audioTwins): feed id -> { chs, skip }.
// skip: the show's own name, which says nothing about which episode it is.
function twinPairs() {
  const out = {};
  for (const [k, t] of Object.entries(st.audioTwins || {})) {
    if (!t || !t.on || !/^https?:/.test(t.url || '')) continue;
    const p = out[feedChId(t.url)] = out[feedChId(t.url)] || { chs: [], skip: [] }, ch = k.split('~')[0];
    if (!p.chs.includes(ch)) p.chs.push(ch);
    for (const w of titleWords(t.title)) if (!p.skip.includes(w)) p.skip.push(w);
  }
  return out;
}
function markDupes() {
  const yt = Object.values(lib.episodes).filter(e => e.src !== 'rss').sort((a, b) => a.at - b.at);
  const feedEps = Object.values(lib.episodes).filter(e => e.src === 'rss');
  const win = 14 * 864e5; // some shows post to YouTube a week before or after the feed
  const inWindow = (at, w, fn) => {
    let lo = 0, hi = yt.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (yt[mid].at < at - w) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < yt.length && yt[i].at <= at + w; i++) if (fn(yt[i])) return yt[i];
    return null;
  };
  // Pass 1: match by title. Also learn which YouTube channel goes with which feed.
  // Lengths must agree when both are known, so a 6-minute clip never stands in for a 50-minute episode.
  const lenOk = (a, b) => !a || !b || Math.abs(a - b) <= Math.max(180, Math.max(a, b) * 0.15);
  const feedOf = e => e.twin ? feedChId(e.twin) : e.ch, pairs = twinPairs();
  const links = {};
  for (const e of feedEps) {
    const m = inWindow(e.at, win, y => lenOk(e.dur, y.dur) && sameEpisode(e.title, y.title));
    e.dup = m ? m.id : '';
    if (m) { const k = feedOf(e) + '>' + m.ch; links[k] = (links[k] || 0) + 1; }
  }
  const linked = {};
  for (const [k, n] of Object.entries(links)) { const [f, y] = k.split('>'); if (n >= 2 && (!linked[f] || n > linked[f].n)) linked[f] = { y, n }; }
  // Pass 2: for a feed linked to a YouTube channel, a full-length upload within a day of similar length is the same episode,
  // even when the two titles were written differently.
  const used = new Set(feedEps.filter(e => e.dup).map(e => e.dup));
  // Pass 2a: a feed that's known to be this show's own podcast (v65). Within one show, a looser title is enough (half the
  // words, 3 or more; or 2 words making up 60%), then the closest length and date. The best match goes first.
  const paired = (cost, w) => {
    const c = [];
    for (const e of feedEps) {
      const p = pairs[feedOf(e)]; if (e.dup || !p) continue;
      inWindow(e.at, w, y => { if (!used.has(y.id) && p.chs.includes(y.ch)) { const k = cost(e, y, p); if (k != null) c.push([k, e, y]); } return false; });
    }
    c.sort((a, b) => a[0] - b[0] || (a[1].id < b[1].id ? -1 : a[1].id > b[1].id ? 1 : 0) || (a[2].id < b[2].id ? -1 : 1));
    for (const [, e, y] of c) if (!e.dup && !used.has(y.id)) { e.dup = y.id; used.add(y.id); }
  };
  paired((e, y, p) => {
    if (!e.dur || !y.dur || y.dur <= 180 || y.dur < e.dur * 0.6 || y.dur > e.dur * 1.1 + 120) return null;
    const A = [...titleWords(e.title)].filter(w => !p.skip.includes(w)), B = new Set([...titleWords(y.title)].filter(w => !p.skip.includes(w)));
    const n = A.filter(w => B.has(w)).length, share = n / Math.min(A.length, B.size);
    return (n >= 3 && share >= 0.5) || (n >= 2 && share >= 0.6) ? -share : null;
  }, 3 * 864e5);
  paired((e, y) => {
    const off = Math.abs(y.dur - e.dur), max = Math.max(120, e.dur * 0.08);
    return e.dur >= 600 && y.dur && off <= max ? off / max + Math.abs(y.at - e.at) / (1.5 * 864e5) : null;
  }, 1.5 * 864e5);
  for (const e of feedEps) {
    if (e.dup || e.twin || pairs[e.ch] || !linked[e.ch] || !e.dur || e.dur < 600) continue;
    const m = inWindow(e.at, 1.5 * 864e5, y => y.ch === linked[e.ch].y && !used.has(y.id) && y.dur && Math.abs(y.dur - e.dur) <= Math.max(120, e.dur * 0.08));
    if (m) { e.dup = m.id; used.add(m.id); }
  }
  // Pass 3: some channels re-post podcast episodes to YouTube months later, renamed a little. Match those when the
  // titles are nearly the same and the lengths agree closely.
  // YouTube re-posts are often edited a bit shorter, so allow the video to run up to 35% shorter (never much longer).
  const recut = (f, y) => f && y && y >= f * 0.65 && y <= f * 1.1 + 120;
  const norm = t => [...titleWords(t)].join(' ');
  for (const e of feedEps) {
    if (e.dup) continue;
    const m = inWindow(e.at + 100 * 864e5, 110 * 864e5, y => !used.has(y.id) && y.at >= e.at - 14 * 864e5 && recut(e.dur, y.dur) &&
      (closeTitle(e.title, y.title) || (norm(e.title).length >= 8 && norm(e.title) === norm(y.title))));
    if (m) { e.dup = m.id; used.add(m.id); }
  }
  // Watching either copy counts for both.
  let changed = false;
  for (const e of feedEps) {
    if (!e.dup) continue;
    const a = st.watched[e.id], b = st.watched[e.dup];
    // marked not played on one copy after the other was played: that counts for both too
    const off = Math.max(st.unwatched[e.id] || 0, st.unwatched[e.dup] || 0);
    if (!a !== !b && off > (a || b)) { for (const id of [e.id, e.dup]) { st.unwatched[id] = off; delete st.watched[id]; } changed = true; }
    else if (a && !b) { st.watched[e.dup] = a; delete st.unwatched[e.dup]; changed = true; }
    else if (b && !a) { st.watched[e.id] = b; delete st.unwatched[e.id]; changed = true; }
  }
  if (changed) store.set('state', st);
  hideExtraAudio();
  // feeds you follow yourself only: this is what decides a show's "linked" podcast version
  for (const f of Object.keys(linked)) if (!feedEps.some(e => !e.twin && e.ch === f)) delete linked[f];
  lib.feedLinks = Object.fromEntries(Object.entries(linked).map(([f, v]) => [f, v.y]));
}

// Find shows by name (Apple's podcast directory), or resolve an Apple Podcasts link to its feed.
async function searchPodcasts(term) {
  const r = await fetch(`https://itunes.apple.com/search?media=podcast&entity=podcast&limit=12&term=${encodeURIComponent(term)}`);
  if (!r.ok) throw new Error('Podcast search is not responding. Try again in a minute.');
  const j = await r.json();
  return (j.results || []).filter(x => x.feedUrl).map(x => ({ url: x.feedUrl, title: x.collectionName, author: x.artistName, img: x.artworkUrl100 || x.artworkUrl60 || '', at: Date.parse(x.releaseDate) || 0 }));
}
async function appleLinkToFeed(link) {
  const m = /id(\d{5,})/.exec(link); if (!m) return null;
  const r = await fetch(`https://itunes.apple.com/lookup?id=${m[1]}`); const j = await r.json();
  const x = (j.results || [])[0]; return x && x.feedUrl ? { url: x.feedUrl, title: x.collectionName } : null;
}
function parseOpml(text) {
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  return Array.from(doc.getElementsByTagName('outline')).filter(o => o.getAttribute('xmlUrl'))
    .map(o => ({ url: o.getAttribute('xmlUrl'), title: o.getAttribute('title') || o.getAttribute('text') || '' }));
}

/* ---------- Suggestions ---------- */
const STOP = new Set('the a an and or of to in on for with at by from is are was were be this that it its as how why what who when your you our we my me i vs ft feat episode ep part full live podcast show new about into just like more most over after before than then them they their there here can will not no yes all out up down get got has have had do does did one two three'.split(' '));
function keywords(titles) {
  const n = {};
  for (const t of titles) for (const w of t.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/)) {
    if (w.length < 4 || STOP.has(w) || /^\d+$/.test(w)) continue;
    n[w] = (n[w] || 0) + 1;
  }
  return Object.entries(n).sort((a, b) => b[1] - a[1]).slice(0, 3).map(x => x[0]);
}
function buildQueries() {
  const qs = [];
  // Use up to 3 of your topics per refresh, rotating, so a long list still gets covered over time.
  const topics = settings.interests.split(',').map(x => x.trim()).filter(Boolean).sort(() => Math.random() - 0.5);
  for (const s of topics.slice(0, 3)) qs.push({ q: s, why: `Your topic: ${s}` });
  const score = {}, titles = {};
  const add = (id, wgt) => { const e = lib.episodes[id]; if (!e) return; score[e.ch] = (score[e.ch] || 0) + wgt; (titles[e.ch] = titles[e.ch] || []).push(e.title); };
  for (const id in st.watched) add(id, 2);
  for (const id in st.progress) if (!st.watched[id]) add(id, 1);
  for (const id in st.saved) add(id, 1);
  const top = Object.entries(score).sort((a, b) => b[1] - a[1]).slice(0, Math.max(0, 4 - qs.length));
  for (const [cid] of top) {
    const ch = lib.channels[cid]; if (!ch) continue;
    const kw = keywords(titles[cid] || []);
    if (!kw.length) continue;
    qs.push({ q: kw.join(' ') + ' podcast', why: `Because you watch ${ch.title}` });
  }
  return qs;
}
async function loadRecs(force) {
  if (DEMO) return renderRecs();
  if (!force && recs.at && Date.now() - recs.at < RECS_TTL) return renderRecs();
  if (!settings.clientId) { renderRecs(); return; }
  if (!force && !tokenValid()) { renderRecs(); return; }
  const queries = buildQueries();
  if (!queries.length) {
    recs = { items: [], at: 0 }; store.set('recs', recs);
    renderRecs('Watch a few episodes, or add interests in Settings, and suggestions will show up here.');
    return;
  }
  const btn = $('#recsRefresh'); btn.disabled = true; btn.textContent = 'Loading…';
  try {
    recs = { items: [], at: Date.now(), queries: queries.map(q => ({ ...q, token: '' })) };
    recsAuto = 0;
    for (const qq of recs.queries) await fetchRecPage(qq);
    recs.items = mixRecs(recs.items); recs.mixed = true;
    store.set('recs', recs); saveLib();
    renderRecs();
  } catch (e) {
    console.error(e); toast(e.message || String(e), 6000); renderRecs();
  } finally { btn.disabled = false; btn.textContent = 'Refresh'; }
}
// One page of results for one suggestion search (100 of the 10,000 daily units). Keeps the page token for "more".
async function fetchRecPage(qq) {
  const j = await api('search', { part: 'snippet', type: 'video', q: qq.q, videoDuration: 'long', maxResults: 25, order: 'relevance', pageToken: qq.token || '' }, 100);
  qq.token = j.nextPageToken || ''; qq.done = !qq.token;
  const seen = new Set(recs.items.map(r => r.id)), perChan = {};
  for (const r of recs.items) perChan[r.ch] = (perChan[r.ch] || 0) + 1;
  let n = 0;
  for (const it of j.items || []) {
    const vid = it.id && it.id.videoId, sn = it.snippet; if (!vid || !sn) continue;
    if (seen.has(vid) || lib.channels[sn.channelId] && lib.channels[sn.channelId].subscribed !== false) continue;
    if (st.hiddenRec[sn.channelId] || (perChan[sn.channelId] || 0) >= 2) continue;
    seen.add(vid); perChan[sn.channelId] = (perChan[sn.channelId] || 0) + 1;
    recs.items.push({ id: vid, ch: sn.channelId, chTitle: decodeHtml(sn.channelTitle), title: decodeHtml(sn.title), at: Date.parse(sn.publishedAt) || 0, why: qq.why });
    if (++n >= 12) break;
  }
  return n;
}
// Scrolling to the bottom loads more: the next page of current searches, or one of your other topics.
let recsBusy = false, recsAuto = 0;
async function loadMoreRecs() {
  if (recsBusy || DEMO || !tokenValid()) return;
  recsBusy = true; const more = $('#recsMoreBtn'); if (more) { more.disabled = true; more.textContent = 'Loading…'; }
  try {
    recs.queries = recs.queries || [];
    const used = new Set(recs.queries.map(q => q.q.toLowerCase()));
    const fresh = settings.interests.split(',').map(x => x.trim()).filter(t => t && !used.has(t.toLowerCase()));
    if (fresh.length) recs.queries.push({ q: fresh[0], why: `Your topic: ${fresh[0]}`, token: '' });
    const todo = recs.queries.filter(q => !q.done).slice(-2);
    if (!todo.length) { recs.end = true; renderRecs(); return; }
    let added = 0; const had = recs.items.length;
    for (const qq of todo) added += await fetchRecPage(qq);
    // Mix only the new ones, so what's already on screen keeps its place.
    const old = recs.items.slice(0, had); recs.items = old.concat(mixRecs(recs.items.slice(had), old[had - 1]));
    if (!added && recs.queries.every(q => q.done)) recs.end = true;
    store.set('recs', recs); renderRecs();
  } catch (e) { toast(e.message || String(e), 6000); renderRecs(); }
  finally { recsBusy = false; }
}
let recsObserver = null;
function watchRecsBottom() {
  const el = $('#recsMore'); if (!el || !('IntersectionObserver' in window)) return;
  if (recsObserver) recsObserver.disconnect();
  recsObserver = new IntersectionObserver(es => {
    // Load up to 4 more pages automatically per refresh; after that, the button asks first (each page uses API units).
    if (es.some(x => x.isIntersecting) && recsAuto < 4 && !recsBusy) { recsAuto++; loadMoreRecs(); }
  }, { rootMargin: '200px' });
  recsObserver.observe(el);
}
function decodeHtml(s) { const t = document.createElement('textarea'); t.innerHTML = s || ''; return t.value; }
// One mixed list: takes from every search in turn (evenly, best results first), avoiding the same topic or channel twice in a row.
function mixRecs(items, last) {
  const groups = new Map();
  for (const r of items) { if (!groups.has(r.why)) groups.set(r.why, []); groups.get(r.why).push(r); }
  const left = [...groups.values()].map(list => ({ list, i: 0 })), out = [];
  while (out.length < items.length) {
    let best = null, cost = Infinity;
    for (const g of left) {
      const r = g.list[g.i]; if (!r) continue;
      const c = (g.i + 0.5) / g.list.length + (last && last.why === r.why ? 4 : 0) + (last && last.ch === r.ch ? 2 : 0);
      if (c < cost) { cost = c; best = g; }
    }
    last = best.list[best.i++]; out.push(last);
  }
  return out;
}
function renderRecs(note) {
  const box = $('#recsList');
  if (!recs.mixed && recs.items.length) { recs.items = mixRecs(recs.items); recs.mixed = true; if (!DEMO) store.set('recs', recs); } // lists saved before v63
  const items = recs.items.filter(r => !st.hiddenRec[r.ch]);
  if (!items.length) {
    box.innerHTML = `<p class="muted">${esc(note || (settings.clientId || DEMO ? 'Tap Refresh to load suggestions. Each refresh uses a few hundred of your 10,000 daily API units.' : 'Finish setup first.'))}</p>`;
    return;
  }
  box.innerHTML = items.map(r => `<div class="rec" data-id="${esc(r.id)}" data-ch="${esc(r.ch)}">
      <button class="thumb" data-act="rplay" aria-label="Play ${esc(r.title)}"><img loading="lazy" src="${thumbUrl(r.id)}" alt="" onerror="this.classList.add('broken')"></button>
      <div>
        <button class="rec-title" data-act="rplay">${esc(r.title)}</button>
        <div class="rec-sub">${esc(r.chTitle)}${r.at ? ' · ' + esc(ago(r.at)) : ''}</div>
        ${r.why ? `<div class="rec-why" title="${esc(r.why)}">${esc(r.why)}</div>` : ''}
        <div class="rec-links"><a href="https://www.youtube.com/channel/${encodeURIComponent(r.ch)}" target="_blank" rel="noopener">Channel ↗</a><button data-act="rhide">Not for me</button></div>
      </div></div>`).join('') + (recs.at ? `<p class="muted">${items.length} suggestions · updated ${esc(ago(recs.at))}</p>` : '') +
    (recs.end ? '<p class="muted">That\'s everything for these topics. Add more topics in Settings, or tap Refresh.</p>'
      : `<div id="recsMore" class="recs-more"><button id="recsMoreBtn" type="button" class="btn small">More suggestions</button></div>`);
  const mb = $('#recsMoreBtn'); if (mb) mb.addEventListener('click', loadMoreRecs);
  watchRecsBottom();
}

function showSettingsTab(t) {
  document.querySelectorAll('#settingsTabs [data-stab]').forEach(b => b.classList.toggle('on', b.dataset.stab === t));
  document.querySelectorAll('#settingsDlg [data-spanel]').forEach(p => { p.hidden = p.dataset.spanel !== t; });
  if (t === 'health') renderHealth();
}
/* ---------- Health check (Settings > Health) ---------- */
const HEALTH = { staleTimes: 2.5, staleMinDays: 7, quotaWarn: 0.8, phoneSyncDays: 2, errorDays: 7 };
// A show is stuck when it has gone quiet for much longer than it usually goes between episodes.
function staleShows() {
  const now = Date.now(), byCh = {};
  for (const e of Object.values(lib.episodes)) if (e.live !== 'upcoming') (byCh[e.ch] = byCh[e.ch] || []).push(e.at);
  const out = [];
  for (const c of Object.values(lib.channels)) {
    if (c.subscribed === false || c.included === false) continue;
    const ts = (byCh[c.id] || []).filter(Boolean).sort((a, b) => b - a).slice(0, 20);
    if (ts.length < 5) continue;
    const gaps = []; for (let i = 0; i < ts.length - 1; i++) gaps.push(ts[i] - ts[i + 1]);
    gaps.sort((a, b) => a - b);
    // Compare with the show's longer normal breaks, so bursty channels and regular week-off shows aren't flagged.
    const usual = gaps[Math.floor(0.9 * (gaps.length - 1))];
    if (usual > 60 * 864e5) continue; // shows that post rarely or irregularly can't be judged
    const quiet = now - ts[0];
    if (quiet >= 180 * 864e5) continue; // inactive for 6+ months: not "stuck", just retired
    if (quiet > Math.max(HEALTH.staleTimes * usual, HEALTH.staleMinDays * 864e5)) out.push({ c, quiet, usual, last: ts[0] });
  }
  return out.sort((a, b) => b.quiet / b.usual - a.quiet / a.usual);
}
function appHealth() {
  const failedFeeds = Object.values(lib.channels).filter(c => c.kind === 'rss' && c.error && c.subscribed !== false).map(c => ({ title: c.title, msg: c.error }));
  return { at: Date.now(), version: APP_VERSION, lastSync: lib.lastSync || 0, cloudAt: store.get('cloudAt', 0), quotaDay: lib.quotaDay || '', quotaUsed: lib.quotaUsed || 0,
    failedFeeds, stale: DEMO ? [] : staleShows().slice(0, 30).map(x => ({ title: x.c.title, days: Math.round(x.quiet / 864e5), usualDays: +(x.usual / 864e5).toFixed(1) })),
    errors: healthErrors.slice(-20) };
}
const hAgo = t => { if (!t) return 'never'; const m = (Date.now() - t) / 60e3; return m < 2 ? 'just now' : m < 120 ? Math.round(m) + ' min ago' : m < 2880 ? Math.round(m / 60) + ' hours ago' : Math.round(m / 1440) + ' days ago'; };
const hDays = ms => { const d = ms / 864e5; return d < 1.5 ? Math.max(1, Math.round(d * 24)) + ' hours' : Math.round(d) + ' days'; };
// How many favorite shows the Android app has audio for: a podcast feed, a podcast version, or audio from PackRat.
function phoneCarFavorites(phone) {
  const L = phone && phone.lists; if (!L || !Array.isArray(L.favShowFeeds)) return null;
  const feeds = new Set(L.favShowFeeds), packrat = new Set(L.favPackratShows || []);
  const favs = Object.values(lib.channels).filter(c => c.subscribed !== false && c.included !== false && isFavShow(c.id));
  const has = c => packrat.has(c.id) || (c.kind === 'rss' ? feeds.has(c.url)
    : Object.entries(st.audioTwins).some(([id, t]) => t && t.on && id.split('~')[0] === c.id && feeds.has(t.url)));
  return { total: favs.length, inCar: favs.filter(has).length };
}
function healthChecks() {
  const now = Date.now(), checks = [];
  const add = (name, ok, summary, items = []) => checks.push({ name, ok, summary, items });
  if (!DEMO && !lib.lastSync) { add('Setup', false, 'Not signed in yet: tap Sync to connect your YouTube account.'); return checks; }
  const stale = DEMO ? [] : staleShows();
  add('Shows that seem stuck', !stale.length, stale.length ? `${stale.length} show${stale.length > 1 ? 's have' : ' has'} gone quiet for much longer than usual.` : 'Every show is posting on its usual schedule.',
    stale.slice(0, 15).map(x => `${x.c.title}: nothing new in ${hDays(x.quiet)} (normally never more than ${hDays(x.usual)} between)`));
  const bad = Object.values(lib.channels).filter(c => c.kind === 'rss' && c.error && c.subscribed !== false);
  add('Podcast feeds', !bad.length, bad.length ? `${bad.length} feed${bad.length > 1 ? 's' : ''} won't load.` : 'Every podcast feed loads.', bad.map(c => `${c.title || 'A feed'}: ${c.error}`));
  // The Android app's own report (it also runs the car). It arrives through the shared Drive file.
  const phone = store.get('appHealth', null), phoneFails = (phone && phone.feedFailures) || [];
  const carFavs = phoneCarFavorites(phone);
  add('PodShelf on the phone and in the car', !phoneFails.length, phone
    ? `Version ${phone.version || '?'}, last synced ${hAgo(phone.syncAt)}.${carFavs ? ` ${carFavs.inCar} of ${carFavs.total} favorite shows have audio in the car.` : ''}`
    : 'The Android app hasn\'t reported in yet.',
    phoneFails.map(f => `The app couldn't load a feed: ${String(f.url || '').replace(/^https?:\/\//, '').slice(0, 60)} (${f.msg})`));
  const cloudAt = store.get('cloudAt', 0);
  const syncOk = DEMO || (cloudAt && now - cloudAt < HEALTH.phoneSyncDays * 864e5);
  add('Sync', syncOk, `${cloudAt ? 'This device last saved to Drive ' + hAgo(cloudAt) : "This device hasn't saved to Drive yet"}; last full YouTube sync ${hAgo(lib.lastSync)}.`);
  const used = lib.quotaDay === today() ? (lib.quotaUsed || 0) : 0;
  add('YouTube daily limit', used < 10000 * HEALTH.quotaWarn, `${used.toLocaleString()} of 10,000 used today${used >= 10000 * HEALTH.quotaWarn ? ': close to the limit, syncing may stop until tomorrow' : ''}.`);
  const recent = healthErrors.filter(e => now - e.at < HEALTH.errorDays * 864e5 && !/failed to fetch|networkerror|load failed/i.test(e.msg));
  const phoneErr = ((phone && phone.errors) || []).filter(e => now - e.at < HEALTH.errorDays * 864e5);
  add('Errors in the last week', !recent.length && !phoneErr.length, recent.length || phoneErr.length ? `${recent.length} on this device, ${phoneErr.length} in the Android app.` : 'None.',
    [...recent.slice(-8).reverse().map(e => `${hAgo(e.at)} (${e.where}): ${e.msg}`), ...phoneErr.slice(-5).reverse().map(e => `Android app, ${hAgo(e.at)} (${e.where}): ${e.msg}`)]);
  return checks;
}
function renderHealth() {
  const checks = healthChecks();
  $('#healthList').innerHTML = checks.map(k => `<div class="health-row ${k.ok ? 'ok' : 'warn'}"><div class="health-head"><span class="health-mark">${k.ok ? '✓' : '!'}</span><b>${esc(k.name)}</b></div>
    <div class="health-sum">${esc(k.summary)}</div>${k.items.length ? `<ul>${k.items.map(i => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}</div>`).join('');
}
function updateHealthDot() {
  let warn = false; try { warn = healthChecks().some(k => !k.ok); } catch (e) { warn = false; }
  $('#settingsBtn').classList.toggle('has-dot', warn);
}

/* ---------- Appearance (per device; dark by default) ---------- */
function applyTheme() {
  const t = settings.theme || 'dark';
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelectorAll('meta[name="theme-color"]').forEach(m => { m.removeAttribute('media'); m.content = dark ? '#121418' : '#f5f3ee'; });
}
// Preview instantly when the choice changes in Settings
document.addEventListener('change', ev => { if (ev.target && ev.target.id === 'sTheme') { const prev = settings.theme; settings.theme = ev.target.value; applyTheme(); settings.theme = prev; } });
$('#settingsDlg').addEventListener('close', () => { if ($('#settingsDlg').returnValue !== 'save') applyTheme(); });

/* ---------- Topic tags (Settings) ---------- */
// Suggested topics come from the shows and episodes you already follow.
const TOPICS = [
  ['Memphis Grizzlies', /grizz|ja morant|jaren jackson|cedric coward|memphis/i],
  ['NBA', /\bnba\b|basketball|lakers|warriors|celtics|knicks/i],
  ['NFL', /\bnfl\b|chiefs|cowboys|titans|quarterback|super bowl|football/i],
  ['College basketball', /college basketball|march madness|ncaa|final four/i],
  ['Space and astronomy', /space|astronom|universe|black hole|nasa|planet|galax|cosmic|telescope|star ?talk/i],
  ['Physics', /physics|quantum|relativity|particle/i],
  ['Science', /science|scientist|biology|evolution/i],
  ['Politics', /politic|trump|congress|senate|election|democrat|republican|white house/i],
  ['Comedy', /comedy|comedian|stand-?up|funny|laugh/i],
  ['True crime', /true crime|murder|cold case|serial killer|scam/i],
  ['AI and tech', /\bai\b|chatgpt|claude|openai|artificial intelligence|tech/i],
  ['PC building', /pc build|\bgpu\b|nvidia|\bcpu\b|gaming pc/i],
  ['History', /history|ancient|empire|medieval|world war/i],
  ['Economics', /econom|inflation|recession|stock market|finance/i],
  ['Geopolitics', /geopolit|china|russia|ukraine|nato|middle east/i],
  ['Music', /music|album|rapper|hip ?hop|songwriter/i],
  ['Star Wars', /star wars|jedi|mandalorian|sith/i],
  ['Tabletop and gaming', /dungeons|d&d|video game|gaming/i],
  ['Business', /\bceo\b|business|entrepreneur|startup/i],
  ['Interviews', /interview|conversation with/i]
];
const tagList = () => settings_tags;
let settings_tags = [];
function suggestTopics() {
  // Score each topic by how much of each show is about it, so a show that's all Grizzlies counts more
  // than one passing mention in a general channel.
  const titles = {};
  for (const c of Object.values(lib.channels)) if (c.subscribed !== false && c.included !== false) titles[c.id] = [c.title];
  for (const e of Object.values(lib.episodes)) if (titles[e.ch] && titles[e.ch].length < 60) titles[e.ch].push(e.title);
  const have = new Set(settings_tags.map(t => t.toLowerCase()));
  return TOPICS.map(([label, re]) => {
    let score = 0, shows = 0;
    for (const list of Object.values(titles)) { const hit = list.filter(t => re.test(t)).length; if (hit) { shows++; score += hit / list.length; } }
    return [label, shows >= 2 ? score : 0];
  }).filter(([label, sc]) => sc > 0.3 && !have.has(label.toLowerCase())).sort((a, b) => b[1] - a[1]).slice(0, 12).map(x => x[0]);
}
function renderTags() {
  settings_tags = $('#sInterests').value.split(',').map(x => x.trim()).filter(Boolean);
  $('#tagList').innerHTML = settings_tags.map((t, i) => `<span class="tag-chip">${esc(t)}<button type="button" data-untag="${i}" aria-label="Remove ${esc(t)}">×</button></span>`).join('');
  const sug = suggestTopics();
  $('#tagSuggest').innerHTML = sug.length ? `<small>Suggested from your shows:</small> ${sug.map(t => `<button type="button" class="tag-add" data-tag="${esc(t)}">+ ${esc(t)}</button>`).join('')}` : '';
}
function setTags(list) {
  const seen = new Set(); const out = [];
  for (const t of list) { const k = t.trim().replace(/,/g, ' '); if (k && !seen.has(k.toLowerCase())) { seen.add(k.toLowerCase()); out.push(k); } }
  $('#sInterests').value = out.join(', '); renderTags();
}
function bindTags() {
  const inp = $('#tagInput');
  const add = () => { const v = inp.value.trim(); if (!v) return; setTags([...settings_tags, ...v.split(',')]); inp.value = ''; };
  inp.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' || ev.key === ',') { ev.preventDefault(); add(); }
    else if (ev.key === 'Backspace' && !inp.value && settings_tags.length) setTags(settings_tags.slice(0, -1));
  });
  inp.addEventListener('blur', () => setTimeout(add, 150));
  $('#tagAddBtn').addEventListener('click', () => { add(); inp.focus(); });
  $('#tagList').addEventListener('click', ev => {
    const x = ev.target.closest('[data-untag]');
    if (x) setTags(settings_tags.filter((_, i) => i !== Number(x.dataset.untag)));
  });
  $('#tagSuggest').addEventListener('click', ev => { const b = ev.target.closest('[data-tag]'); if (b) setTags([...settings_tags, b.dataset.tag]); });
}

/* ---------- Settings and Shows dialogs ---------- */
function openSettings() {
  $('#sClientId').value = settings.clientId;
  $('#sHelper').value = settings.tokenHelper == null ? DEFAULT_HELPER : settings.tokenHelper;
  $('#sPer').value = String(settings.perChannel);
  $('#sInterests').value = settings.interests;
  renderTags();
  $('#sProxy').value = settings.proxy || '';
  $('#sTheme').value = settings.theme || 'dark';
  $('#sDiscSearches').value = String(settings.discSearches);
  $('#sDiscWild').value = String(settings.discWild);
  for (const k of Object.keys(DISC_DEFAULTS)) { const el = $('#d_' + k); if (el) el.value = String(settings.disc[k]); }
  showSettingsTab('general');
  const L = learnedSummary();
  $('#learned').innerHTML = (L.topC.length || L.topW.length)
    ? `<b>Likes:</b> ${esc(L.topC.join(', ') || '—')}<br><b>Topics:</b> ${esc(L.topW.join(', ') || '—')}${L.lowC.length ? `<br><b>Skips a lot:</b> ${esc(L.lowC.join(', '))}` : ''}`
    : 'Nothing yet. Watch some Shorts in Discover and it starts learning.';
  const used = lib.quotaDay === today() ? lib.quotaUsed : 0;
  $('#quotaNote').textContent = `API use today on this device: about ${used.toLocaleString()} of 10,000 free daily units. A sync costs about 1 unit per show; a suggestions refresh about 100 per topic.`;
  $('#settingsDlg').returnValue = ''; $('#settingsDlg').showModal(); pushLayer('settings');
}
function renderShows() {
  buildTypeGuess();
  const q = $('#showsQ').value.trim().toLowerCase();
  const counts = {};
  for (const e of Object.values(lib.episodes)) if (!e.twin || (!e.dup && !e.hid)) counts[e.ch] = (counts[e.ch] || 0) + 1;
  const chans = Object.values(lib.channels).filter(c => c.subscribed !== false && (!q || c.title.toLowerCase().includes(q)))
    .sort((a, b) => a.title.localeCompare(b.title));
  $('#showsList').innerHTML = chans.length ? chans.map(c => `<label class="show-row">
      <input type="checkbox" data-ch="${esc(c.id)}" ${c.included !== false ? 'checked' : ''}>
      ${c.thumb ? `<img src="${esc(c.thumb)}" alt="" loading="lazy">` : '<img alt="">'}
      <span class="show-name">${esc(c.title)}${c.kind === 'rss' ? ' <em class="tag">Feed</em>' : c.kind === 'yt' ? ` <em class="tag">Playlist</em><br><small>${esc(c.owner || '')}</small>` : ''}${c.error ? `<br><small class="err">${esc(c.error)}</small>` : ''}</span>
      <button type="button" class="star-btn${isFavShow(c.id) ? ' on' : ''}" data-favshow="${esc(c.id)}" aria-label="Favorite show" title="Favorite show">${isFavShow(c.id) ? '★' : '☆'}</button>
      <span class="seg mini" role="group" aria-label="Show type"><button type="button" data-type="podcast" data-ch="${esc(c.id)}" class="${showType(c.id) === 'podcast' ? 'on' : ''}">Podcast</button><button type="button" data-type="youtube" data-ch="${esc(c.id)}" class="${showType(c.id) === 'youtube' ? 'on' : ''}">YouTube</button></span>
      <small>${counts[c.id] || 0}</small>${c.kind === 'rss' ? `<button type="button" class="x" data-remove="${esc(c.url)}" aria-label="Remove ${esc(c.title)}">×</button>` : c.kind === 'yt' ? `<button type="button" class="x" data-unfollow="${esc(c.playlistId)}" aria-label="Remove ${esc(c.title)}">×</button>` : ''}</label>`).join('')
    : `<p class="muted" style="padding:12px">${Object.keys(lib.channels).length ? 'No shows match.' : 'Sync to load your YouTube subscriptions, or add a podcast above.'}</p>`;
}
let showsChanged = false;

// Verify every feed before adding it. Only feeds that load and have episodes get added.
async function addAndLoad(list, onProgress) {
  const todo = list.filter(x => x.url && /^https?:\/\//i.test(x.url.trim()) && !(st.feeds[x.url.trim()] && st.feeds[x.url.trim()].on));
  const good = [], bad = [];
  let done = 0;
  await pool(todo, 4, async x => {
    const url = x.url.trim();
    try { good.push({ url, title: x.title, f: await verifyFeed(url) }); }
    catch (e) { bad.push({ url, title: x.title || url, why: e.message || String(e) }); }
    if (onProgress) onProgress(++done, todo.length);
  });
  if (good.length) {
    addFeeds(good.map(g => ({ url: g.url, title: g.f.title })));
    for (const g of good) storeFeed(g.url, g.f);
    markDupes(); saveState(); saveLib(); fillChannelFilter(); render();
  }
  if ($('#showsDlg').open) renderShows();
  return { added: good.length, skipped: list.length - todo.length, bad };
}

/* ---------- Back button (phones and tablets) ---------- */
// Opening the player, Shorts, a dialog, or For you adds a step to the back history, so the device's back button
// closes that layer instead of leaving the app. Closing it with an on-screen button removes the step again.
let backPending = false, queuedLayer = null;
function pushLayer(name) {
  if (backPending) { queuedLayer = name; return; }
  if (history.state && history.state.layer === name) return;
  history.pushState({ layer: name }, '');
}
function popLayer(name) {
  if (history.state && history.state.layer === name) { backPending = true; history.back(); }
}
function closeTopLayer() {
  if (!$('#webView').hidden) return closeWeb(true);
  if (!$('#shortsView').hidden) return closeShorts(true);
  for (const d of ['#showsDlg', '#settingsDlg']) if ($(d).open) { $(d).close('back'); return; }
  if (!$('#playerWrap').hidden) return closePlayer(true);
  if ($('#layout').dataset.view === 'recs') return setView('episodes', true);
}
window.addEventListener('popstate', () => {
  if (backPending) { backPending = false; if (queuedLayer) { const q = queuedLayer; queuedLayer = null; pushLayer(q); } return; }
  closeTopLayer();
});
// A dialog closed by its own buttons or Escape takes its back step with it.
for (const [sel, name] of [['#settingsDlg', 'settings'], ['#showsDlg', 'shows']]) {
  $(sel).addEventListener('close', () => { if ($(sel).returnValue !== 'back') popLayer(name); });
}

/* ---------- View switching (phone / tablet) ---------- */
function setView(v, fromBack) {
  const was = $('#layout').dataset.view;
  if (v === 'recs' && was !== 'recs') pushLayer('recs');
  if (v !== 'recs' && was === 'recs' && !fromBack) popLayer('recs');
  $('#layout').dataset.view = v;
  document.querySelectorAll('.tabbar [data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'recs') renderRecs();
}

/* ---------- Wire up ---------- */
function bind() {
  $('#syncBtn').addEventListener('click', sync);
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#originHint').textContent = location.origin;
  $('#originHint2').textContent = location.origin;

  $('#setupSave').addEventListener('click', () => {
    const v = $('#setupClientId').value.trim();
    if (!/\.apps\.googleusercontent\.com$/.test(v)) { toast('That doesn\'t look like a Client ID. It ends in .apps.googleusercontent.com'); return; }
    settings.clientId = v; store.set('settings', settings); render(); idleStatus(); toast('Saved. Tap Sync to sign in.');
  });

  $('#settingsDlg').addEventListener('close', () => {
    if ($('#settingsDlg').returnValue !== 'save') return;
    const cid = $('#sClientId').value.trim();
    if (cid !== settings.clientId) { auth = { token: null, exp: 0 }; store.del('auth'); store.del('everSigned'); }
    settings.clientId = cid;
    const hu = $('#sHelper').value.trim();
    if (hu !== (settings.tokenHelper == null ? DEFAULT_HELPER : settings.tokenHelper)) { store.del('rt'); store.del('rtScope'); if (hu) toast('Tap Sync once to sign in; after that Google won\'t keep asking.', 6000); }
    if (hu && hu !== 'off' && !/^https:\/\//.test(hu)) toast('The sign-in helper address must start with https://'); else settings.tokenHelper = hu;
    settings.perChannel = Number($('#sPer').value) || 15;
    settings.proxy = $('#sProxy').value.trim();
    settings.theme = $('#sTheme').value; applyTheme();
    settings.discSearches = Number($('#sDiscSearches').value); settings.discWild = Number($('#sDiscWild').value);
    for (const k of Object.keys(DISC_DEFAULTS)) { const el = $('#d_' + k); if (el && el.value !== '' && !isNaN(Number(el.value))) settings.disc[k] = Number(el.value); }
    const oldInterests = settings.interests;
    settings.interests = $('#sInterests').value.trim();
    store.set('settings', settings);
    if (oldInterests !== settings.interests) { settings.interestsAt = Date.now(); store.set('settings', settings); cloudDirty(); recs.at = 0; store.set('recs', recs); renderRecs(); }
    render(); idleStatus();
  });
  $('#signOut').addEventListener('click', () => { signOut(); $('#settingsDlg').close(); });
  $('#clearData').addEventListener('click', () => {
    if (!confirm('Clear your library, watched history, saved list and settings on this device?')) return;
    signOut();
    for (const k of ['lib', 'state', 'recs', 'ui', 'settings']) store.del(k);
    location.reload();
  });

  const bindSel = (sel, key) => {
    const el = $(sel); el.value = ui[key];
    el.addEventListener('change', () => { ui[key] = el.value; shown = PAGE; saveUi(); render(); });
  };
  $('#layoutSeg').addEventListener('click', ev => {
    const b = ev.target.closest('[data-layout]'); if (!b) return;
    settings.layout = b.dataset.layout; store.set('settings', settings); render();
  });
  $('#kindSeg').addEventListener('click', ev => {
    const b = ev.target.closest('[data-kind]'); if (!b) return;
    ui.kind = b.dataset.kind; ui.channel = ''; clipsTab = false; shown = PAGE; saveUi(); fillChannelFilter(); render();
    if (ui.kind === 'discover') refreshDiscover(false).then(render).catch(() => {});
  });
  $('#fChannel').addEventListener('blur', () => { if ($('#fChannel').dataset.stale) { delete $('#fChannel').dataset.stale; fillChannelFilter(); } });
  $('#fChannel').addEventListener('change', () => { clipsTab = false; }); // before bindSel's, which draws the list
  $('#clipSeg').addEventListener('click', ev => {
    const b = ev.target.closest('button'); if (!b) return;
    clipsTab = b.dataset.tab === 'clips'; shown = PAGE; render();
  });
  bindSel('#fShow', 'show'); bindSel('#fChannel', 'channel'); bindSel('#fLen', 'len'); bindSel('#fPosted', 'posted'); bindSel('#fSort', 'sort');
  let qt; $('#q').addEventListener('input', ev => { clearTimeout(qt); qt = setTimeout(() => { ui.q = ev.target.value; shown = PAGE; render(); }, 150); });

  $('#list').addEventListener('click', ev => {
    const b = ev.target.closest('[data-act]'); if (!b) return;
    if (b.dataset.act === 'more') { shown += PAGE; render(); return; }
    const id = b.closest('[data-id]').dataset.id;
    if (b.dataset.act === 'play') play(id);
    if (b.dataset.act === 'short') openShorts(id);
    if (b.dataset.act === 'fav') { toggleFav(id); render(); updatePlayerButtons(); }
    if (b.dataset.act === 'save') { toggleSaved(id); render(); updatePlayerButtons(); }
    if (b.dataset.act === 'watched') { setWatched(id, !st.watched[id]); render(); updatePlayerButtons(); }
  });

  $('#recsList').addEventListener('click', ev => {
    const b = ev.target.closest('[data-act]'); if (!b) return;
    const row = b.closest('[data-id]'); const r = recs.items.find(x => x.id === row.dataset.id); if (!r) return;
    if (b.dataset.act === 'rplay') { extraMeta[r.id] = r; play(r.id); }
    if (b.dataset.act === 'rhide') { st.hiddenRec[r.ch] = Date.now(); saveState(); renderRecs(); toast(`Hiding ${r.chTitle} from suggestions.`); }
  });
  $('#recsRefresh').addEventListener('click', () => loadRecs(true));

  $('#nowSave').addEventListener('click', () => { if (!current) return; if (!lib.episodes[current.id] && !st.saved[current.id]) lib.episodes[current.id] = { ...current, dur: current.dur || null }; toggleSaved(current.id); saveLib(); updatePlayerButtons(); render(); });
  $('#nowWatched').addEventListener('click', () => { if (!current) return; setWatched(current.id, !st.watched[current.id]); updatePlayerButtons(); render(); });
  $('#nowRestart').addEventListener('click', () => { if (!current) return; startOver(current.id); noteSpot(); seekPlayer(0); saveState(); render(); });
  $('#closePlayer').addEventListener('click', () => closePlayer());
  $('#webClose').addEventListener('click', () => closeWeb());
  $('#followYes').addEventListener('click', acceptFollow);
  $('#followNo').addEventListener('click', hideFollowPrompt);
  $('#healthClear').addEventListener('click', () => { healthErrors.length = 0; try { localStorage.removeItem('healthErrors'); } catch {} renderHealth(); updateHealthDot(); });
  $('#settingsTabs').addEventListener('click', ev => { const b = ev.target.closest('[data-stab]'); if (b) showSettingsTab(b.dataset.stab); });
  $('#discDefaults').addEventListener('click', () => {
    for (const [k, v] of Object.entries(DISC_DEFAULTS)) { const el = $('#d_' + k); if (el) el.value = String(v); }
    $('#sDiscSearches').value = '5'; $('#sDiscWild').value = '5';
    toast('Defaults filled in. Tap Save to keep them.');
  });
  $('#resetLearning').addEventListener('click', () => {
    st.taste = { ch: {}, w: {}, at: Date.now(), fin: {}, asked: {} }; saveState();
    $('#learned').textContent = 'Cleared. It starts learning again from what you watch next.'; toast('Discover will start fresh.');
  });
  $('#nowFav').addEventListener('click', () => { if (!current) return; toggleFav(current.id); updatePlayerButtons(); render(); });
  $('#speedBtn').addEventListener('click', cycleSpeed);
  bindMedia();
  bindTags();
  bindShorts();

  // Add a podcast: search by name, paste a feed link or an Apple Podcasts link, or import an OPML list
  const addResults = $('#addResults');
  const addOne = async f => {
    addResults.innerHTML = '<p class="muted">Checking the feed…</p>';
    const r = await addAndLoad([f]);
    if (r.added) { addResults.innerHTML = `<p class="muted">Added <b>${esc(st.feeds[f.url.trim()].title || f.url)}</b>.</p>`; $('#addQ').value = ''; }
    else if (r.skipped) addResults.innerHTML = '<p class="muted">That podcast is already added.</p>';
    else addResults.innerHTML = `<p class="muted err">Not added: ${esc(r.bad[0].why)}</p>`;
  };
  let addMode = 'shows', lastEpisodeResults = [];
  $('#addModeSeg').addEventListener('click', ev => {
    const b = ev.target.closest('[data-mode]'); if (!b) return;
    addMode = b.dataset.mode;
    document.querySelectorAll('#addModeSeg button').forEach(x => x.classList.toggle('on', x === b));
    $('#addQ').placeholder = addMode === 'episodes' ? 'A subject or guest, like "black holes"' : 'Show name or subject, or a podcast or YouTube link';
    addResults.innerHTML = '';
    if ($('#addQ').value.trim()) doFind();
  });
  const doFind = async () => {
    const v = $('#addQ').value.trim(); if (!v) return;
    addResults.innerHTML = '<p class="muted">Looking…</p>';
    try {
      if (/podcasts\.apple\.com/i.test(v)) {
        const f = await appleLinkToFeed(v);
        if (!f) throw new Error('Could not find a feed for that Apple Podcasts link.');
        return addOne(f);
      }
      if (/(^|\/\/|\.)(youtube\.com|youtu\.be)\//i.test(v)) return showChannelPlaylists(v);
      if (/^https?:\/\//i.test(v)) return addOne({ url: v });
      if (addMode === 'episodes') {
        const eps = await searchEpisodes(v);
        lastEpisodeResults = eps;
        addResults.innerHTML = eps.length ? '<h4>Episodes</h4>' + eps.map((e, i) => `<div class="add-row ep">
            ${e.img ? `<img src="${esc(e.img)}" alt="">` : '<img alt="">'}
            <span><b>${esc(e.title)}</b><br><small>${esc(e.chTitle)}${e.at ? ' · ' + esc(ago(e.at)) : ''}${e.dur ? ' · ' + fmtDur(e.dur) : ''}${e.kind === 'video' ? ' · video' : ''}</small></span>
            <span class="ep-actions"><button type="button" class="btn small" data-epplay="${i}">Play</button>${e.feedUrl ? (st.feeds[e.feedUrl] && st.feeds[e.feedUrl].on ? '<em class="tag">Following</em>' : `<button type="button" class="btn small" data-add="${esc(e.feedUrl)}" data-title="${esc(e.chTitle)}">Follow show</button>`) : ''}</span>
          </div>`).join('') : '<p class="muted">No episodes found. Try other words.</p>';
        return;
      }
      // Name search: podcasts (Apple's free public directory) and YouTube, side by side
      const [pods, yt] = await Promise.all([
        searchPodcasts(v).catch(() => []),
        searchYouTube(v).catch(e => ({ error: e.message || String(e) }))
      ]);
      const podHtml = pods.length ? pods.map(r => `<div class="add-row">
          ${r.img ? `<img src="${esc(r.img)}" alt="">` : '<img alt="">'}
          <span><b>${esc(r.title)}</b><br><small>${esc(r.author || '')}</small></span>
          ${st.feeds[r.url] && st.feeds[r.url].on ? '<em class="tag">Added</em>' : `<button type="button" class="btn small" data-add="${esc(r.url)}" data-title="${esc(r.title)}">Add</button>`}
        </div>`).join('') : '<p class="muted">No podcasts found.</p>';
      const ytHtml = yt.error ? `<p class="muted">YouTube search: ${esc(yt.error)}</p>` : yt.length ? yt.map(r => r.type === 'channel'
        ? `<div class="add-row">${r.thumb ? `<img src="${esc(r.thumb)}" alt="" class="round">` : '<img alt="">'}
            <span><b>${esc(r.title)}</b><br><small>YouTube channel${lib.channels[r.id] && lib.channels[r.id].subscribed !== false ? ' · subscribed' : ''}</small></span>
            <button type="button" class="btn small" data-chan="${esc(r.id)}">Shows</button></div>`
        : `<div class="add-row">${r.thumb ? `<img src="${esc(r.thumb)}" alt="">` : '<img alt="">'}
            <span><b>${esc(r.title)}</b><br><small>YouTube playlist · ${esc(r.owner)}</small></span>
            ${st.follows[r.id] && st.follows[r.id].on ? '<em class="tag">Added</em>' : `<button type="button" class="btn small" data-follow='${esc(JSON.stringify(r))}'>Add</button>`}</div>`).join('')
        : '<p class="muted">Nothing found on YouTube.</p>';
      addResults.innerHTML = `<h4>Podcasts</h4>${podHtml}<h4>YouTube</h4>${ytHtml}`;
    } catch (e) { addResults.innerHTML = `<p class="muted">${esc(e.message || e)}</p>`; }
  };
  const showChannelPlaylists = async link => {
    addResults.innerHTML = '<p class="muted">Loading that channel\'s shows…</p>';
    const r = await resolveYouTubeLink(link);
    addResults.innerHTML = (r.channel ? `<p class="muted">${esc(r.channel)}: follow the whole channel, or just the shows you want.${r.subscribed ? ' You are subscribed to this channel on YouTube; unsubscribe there if you only want certain shows.' : ''}</p>` : '') +
      r.playlists.map(pl => `<div class="add-row">
        ${pl.thumb ? `<img src="${esc(pl.thumb)}" alt="">` : '<img alt="">'}
        <span><b>${esc(pl.title)}</b><br><small>${esc(pl.owner || '')}${pl.count != null ? ` · ${pl.count} videos` : ''}</small></span>
        ${st.follows[pl.id] && st.follows[pl.id].on ? '<em class="tag">Added</em>' : `<button type="button" class="btn small" data-follow='${esc(JSON.stringify(pl))}'>Add</button>`}
      </div>`).join('');
  };
  $('#addFind').addEventListener('click', doFind);
  $('#addQ').addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); doFind(); } });
  addResults.addEventListener('click', async ev => {
    const pb = ev.target.closest('[data-epplay]');
    if (pb) { const e = lastEpisodeResults[Number(pb.dataset.epplay)]; if (e) { extraMeta[e.id] = e; $('#showsDlg').close(); play(e.id); } return; }
    const cb = ev.target.closest('[data-chan]');
    if (cb) { try { await showChannelPlaylists('https://www.youtube.com/channel/' + cb.dataset.chan); } catch (e) { addResults.innerHTML = `<p class="muted">${esc(e.message || e)}</p>`; } return; }
    const fb = ev.target.closest('[data-follow]');
    if (fb) {
      fb.disabled = true; fb.textContent = 'Checking…';
      try { const r = await followPlaylist(JSON.parse(fb.dataset.follow)); fb.outerHTML = '<em class="tag">Added</em>'; if (r.added) renderShows(); }
      catch (e) { fb.outerHTML = `<small class="err">Not added: ${esc(e.message || e)}</small>`; }
      return;
    }
    const b = ev.target.closest('[data-add]'); if (!b) return;
    b.disabled = true; b.textContent = 'Checking…';
    const r = await addAndLoad([{ url: b.dataset.add, title: b.dataset.title }]);
    if (r.added || r.skipped) b.outerHTML = '<em class="tag">Added</em>';
    else { b.outerHTML = `<small class="err">Not added: ${esc(r.bad[0].why)}</small>`; }
  });
  $('#opmlBtn').addEventListener('click', () => $('#opmlFile').click());
  $('#opmlFile').addEventListener('change', async ev => {
    const f = ev.target.files[0]; if (!f) return;
    try {
      const list = parseOpml(await f.text());
      if (!list.length) throw new Error('No podcast feeds found in that file.');
      addResults.innerHTML = `<p class="muted">Checking ${list.length} feeds…</p>`;
      const r = await addAndLoad(list, (d, t) => { addResults.innerHTML = `<p class="muted">Checking feeds… ${d}/${t}</p>`; });
      addResults.innerHTML = `<p class="muted">Added ${r.added}${r.skipped ? `, ${r.skipped} already added` : ''}${r.bad.length ? `, ${r.bad.length} not added:` : '.'}</p>` +
        r.bad.map(x => `<p class="muted"><b>${esc(x.title)}</b>: <span class="err">${esc(x.why)}</span></p>`).join('');
    } catch (e) { toast(e.message || String(e), 5000); }
    ev.target.value = '';
  });
  $('#showsList').addEventListener('click', ev => {
    const fs = ev.target.closest('[data-favshow]');
    if (fs) { ev.preventDefault(); toggleFavShow(fs.dataset.favshow); showsChanged = true; renderShows(); return; }
    const tb = ev.target.closest('[data-type]');
    if (tb) { ev.preventDefault(); setShowType(tb.dataset.ch, tb.dataset.type); showsChanged = true; renderShows(); return; }
    const u = ev.target.closest('[data-unfollow]');
    if (u) { ev.preventDefault(); unfollowPlaylist(u.dataset.unfollow); renderShows(); toast('Removed.'); return; }
    const b = ev.target.closest('[data-remove]'); if (!b) return;
    ev.preventDefault();
    removeFeed(b.dataset.remove); renderShows(); toast('Podcast removed.');
  });

  const openShows = () => { showsChanged = false; $('#showsQ').value = ''; renderShows(); $('#showsDlg').returnValue = ''; $('#showsDlg').showModal(); pushLayer('shows'); if (document.activeElement) document.activeElement.blur(); };
  $('#showsBtn').addEventListener('click', openShows);
  $('#tabShows').addEventListener('click', openShows);
  $('#showsQ').addEventListener('input', renderShows);
  $('#showsList').addEventListener('change', ev => {
    const cb = ev.target.closest('input[data-ch]'); if (!cb) return;
    lib.channels[cb.dataset.ch].included = cb.checked; st.showPrefs[cb.dataset.ch] = { on: cb.checked, at: Date.now() }; showsChanged = true;
  });
  const setAll = on => { const now = Date.now(); $('#showsList').querySelectorAll('input[data-ch]').forEach(cb => { cb.checked = on; lib.channels[cb.dataset.ch].included = on; st.showPrefs[cb.dataset.ch] = { on, at: now }; }); showsChanged = true; };
  $('#showsAll').addEventListener('click', () => setAll(true));
  $('#showsNone').addEventListener('click', () => setAll(false));
  $('#showsDlg').addEventListener('close', () => {
    if (!showsChanged) return;
    saveLib(); saveState(); fillChannelFilter(); shown = PAGE; render();
    const missing = Object.values(lib.channels).some(c => c.included !== false && c.subscribed !== false && !Object.values(lib.episodes).some(e => e.ch === c.id));
    if (missing && !DEMO) toast('Tap Sync to load episodes for shows you just turned on.');
  });

  document.querySelectorAll('.tabbar [data-view]').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { saveProgress(true); if (cloudPending && tokenValid() && auth.drive) cloudSync().catch(() => {}); }
    else if (signedIn() && Date.now() - store.get('cloudAt', 0) > 60e3) silentToken().then(t => { if (t && auth.drive) return cloudSync(); }).catch(() => {});
  });
  window.addEventListener('pagehide', () => saveProgress(true));
}

/* ---------- Demo data (open with ?demo to preview without signing in) ---------- */
function loadDemo() {
  const shows = ['Lunch Break Talk', 'The Long Haul Hour', 'Deep Field Science', 'Two Guys One Mic', 'Sideline Report', 'History Nerds', 'Midnight Mysteries', 'Build It Weekly'];
  const words = ['Why', 'Inside', 'The truth about', 'Talking', 'Everything on', 'Breaking down', 'Q&A:', 'Live from'];
  const topics = ['the new season', 'black holes', 'road trips', 'the trade deadline', 'ancient Rome', 'a cold case', 'tiny houses', 'our worst jobs', 'AI tools', 'Nashville food'];
  lib = { channels: {}, episodes: {}, lastSync: Date.now() - 20 * 60e3, quotaDay: '', quotaUsed: 0, disc: { items: {}, day: '', searches: 0, lastAt: 0, used: [] } };
  shows.forEach((t, i) => { const id = 'UCdemo' + i; lib.channels[id] = { id, title: t, thumb: '', included: true, subscribed: true }; });
  let n = 0; const now = Date.now();
  for (const cid of Object.keys(lib.channels)) {
    for (let k = 0; k < 14; k++) {
      const id = 'demo' + (n++);
      const dur = k % 7 === 6 ? 45 : 1200 + ((n * 937) % 9000);
      lib.episodes[id] = { id, ch: cid, title: `${words[n % words.length]} ${topics[(n * 3) % topics.length]} | Ep. ${200 - k}`, desc: '', at: now - (k * 3.5 + (n % 5)) * 864e5 - n * 3600e3, dur, live: '' };
    }
  }
  st = { unwatched: {}, unsaved: {}, fav: {}, unfav: {}, favMeta: {}, favShows: {}, showPrefs: {}, savedMeta: {}, feeds: {}, follows: {}, watched: { demo1: now, demo16: now }, saved: { demo3: now, demo30: now }, progress: { demo2: { t: 1500, d: 4000, at: now }, demo17: { t: 600, d: 2400, at: now } }, hiddenRec: {} };
  recs = { at: now - 3600e3, items: [
    { id: 'demoR1', ch: 'UCx1', chTitle: 'Open Road Radio', title: 'Ten years of driving cross country, what changed', at: now - 5 * 864e5, why: 'Because you watch The Long Haul Hour' },
    { id: 'demoR2', ch: 'UCx2', chTitle: 'Trucker Talk Daily', title: 'The hours-of-service rules explained, again', at: now - 12 * 864e5, why: 'Because you watch The Long Haul Hour' },
    { id: 'demoR3', ch: 'UCx3', chTitle: 'Star Stuff', title: 'What the new telescope actually found', at: now - 2 * 864e5, why: 'Because you watch Deep Field Science' },
    { id: 'demoR4', ch: 'UCx4', chTitle: 'Laugh Track', title: 'Comedians on their worst gigs ever', at: now - 9 * 864e5, why: 'Your interest: comedy podcast' }
  ] };
}

/* ---------- Start ---------- */
if (DEMO) loadDemo();
ensureFeedChannels();
ensureFollowChannels();
applyTheme();
bind();
$('#clips929').href = browserUrl('https://www.audacy.com/stations/929espn');
fillChannelFilter();
render();
renderRecs();
idleStatus();
if (!DEMO && settings.clientId && signedIn()) {
  // new podcast matches go up to the car right away, even without a full sync
  silentToken().then(t => {
    if (!t) return;
    if (Date.now() - lib.lastSync > 30 * 60e3) sync(); else cloudSync().then(() => findAudioTwins()).then(() => cloudSync()).catch(() => {});
  });
} else if (!DEMO && settings.clientId && lib.lastSync && store.get('scopes', '') !== SCOPE) {
  setTimeout(() => toast('New: watched and saved lists can now sync across devices. Tap Sync and allow Google Drive access.', 8000), 800);
}
setInterval(idleStatus, 60e3);
setTimeout(updateHealthDot, 3000); setInterval(updateHealthDot, 10 * 60e3);
if (!DEMO) refreshFeeds(false).catch(() => {}).then(() => refreshTwinFeeds()).catch(() => {});

/* ---------- Auto-update: check for a new version on open, on return to the app, and every 10 minutes ---------- */
let swReg = null, updatePending = false;
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').then(r => { swReg = r; }).catch(e => console.warn('Service worker not registered', e));
}
// Don't yank the page out from under you mid-episode: wait until nothing is playing.
function busyPlaying() {
  if (!$('#shortsView').hidden) return true;
  if (!current) return false;
  if (mode === 'rss') return !media().paused;
  try { return player && player.getPlayerState && player.getPlayerState() === YT.PlayerState.PLAYING; } catch { return false; }
}
function applyUpdate() {
  if (busyPlaying()) { updatePending = true; return; }
  saveProgress(true);
  // Guard against a reload loop if the new version hasn't fully reached this device yet.
  const last = store.get('reloadedAt', 0);
  if (Date.now() - last < 60e3) return;
  store.set('reloadedAt', Date.now());
  location.reload();
}
async function checkForUpdate() {
  if (DEMO || !navigator.onLine) return;
  try {
    if (swReg) swReg.update().catch(() => {});
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return;
    const { v } = await r.json();
    if (Number(v) > APP_VERSION) applyUpdate();
  } catch {}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });
setInterval(() => { if (updatePending && !busyPlaying()) applyUpdate(); else checkForUpdate(); }, 10 * 60e3);
setTimeout(checkForUpdate, 1500);
