'use strict';

/* ---------- Constants and storage ---------- */
const SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
const API = 'https://www.googleapis.com/youtube/v3/';
const PAGE = 60;            // episodes rendered per "page"
const MAX_EPISODES = 4000;  // library cap kept on this device
const RECS_TTL = 12 * 3600e3;
const DEMO = new URLSearchParams(location.search).has('demo');

const $ = s => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem('ps.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ps.' + k, JSON.stringify(v)); return true; } catch (e) { console.warn('Save failed', k, e); toast('Storage is full. Lower "episodes per show" in Settings.'); return false; } },
  del(k) { try { localStorage.removeItem('ps.' + k); } catch {} }
};

const settings = Object.assign({ clientId: '', perChannel: 15, interests: '' }, store.get('settings', {}));
let lib = Object.assign({ channels: {}, episodes: {}, lastSync: 0, quotaDay: '', quotaUsed: 0 }, store.get('lib', {}));
let st = Object.assign({ watched: {}, saved: {}, progress: {}, hiddenRec: {} }, store.get('state', {}));
let recs = store.get('recs', { items: [], at: 0 });
let auth = store.get('auth', { token: null, exp: 0 });
const ui = Object.assign({ q: '', show: 'all', channel: '', len: 'noshorts', posted: 'all', sort: 'new' }, store.get('ui', {}));
let shown = PAGE;
let syncing = false;

const saveLib = () => store.set('lib', lib);
const saveState = () => store.set('state', st);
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
const tokenValid = () => !!auth.token && Date.now() < auth.exp;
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
async function getToken() {
  if (tokenValid()) return auth.token;
  if (!settings.clientId) throw new Error('Add your Google OAuth Client ID first (Settings).');
  await waitForGIS();
  if (!tokenClient || tokenClientId !== settings.clientId) {
    tokenClient = google.accounts.oauth2.initTokenClient({ client_id: settings.clientId, scope: SCOPE, callback: () => {} });
    tokenClientId = settings.clientId;
  }
  return new Promise((res, rej) => {
    tokenClient.callback = r => {
      if (r.error) return rej(new Error('Sign-in failed: ' + (r.error_description || r.error)));
      auth = { token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 - 60000 };
      store.set('auth', auth); store.set('everSigned', true);
      res(auth.token);
    };
    tokenClient.error_callback = e => rej(new Error(
      e && e.type === 'popup_closed' ? 'The sign-in window was closed.' :
      e && e.type === 'popup_failed_to_open' ? 'Your browser blocked the sign-in window. Allow pop-ups for this site.' :
      'Sign-in was cancelled.'));
    tokenClient.requestAccessToken({ prompt: store.get('everSigned', false) ? '' : 'consent' });
  });
}
function signOut() {
  if (auth.token && window.google && google.accounts && google.accounts.oauth2) {
    try { google.accounts.oauth2.revoke(auth.token, () => {}); } catch {}
  }
  auth = { token: null, exp: 0 }; store.del('auth'); store.del('everSigned');
  toast('Signed out. Your library stays on this device.');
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
      lib.channels[s.id] = { ...s, included: prev ? prev.included !== false : true, subscribed: true };
    }
    for (const id in lib.channels) if (!subIds.has(id)) lib.channels[id].subscribed = false;

    // 2. Latest uploads for each included show (each channel's uploads playlist is "UU" + the rest of its ID)
    const ids = subs.filter(s => lib.channels[s.id].included).map(s => s.id);
    const needDetails = []; let done = 0;
    await pool(ids, 6, async cid => {
      try {
        const j = await api('playlistItems', { part: 'snippet,contentDetails', playlistId: 'UU' + cid.slice(2), maxResults: settings.perChannel });
        for (const it of j.items || []) {
          const vid = it.contentDetails && it.contentDetails.videoId; const sn = it.snippet;
          if (!vid || sn.title === 'Private video' || sn.title === 'Deleted video') continue;
          const ex = lib.episodes[vid];
          lib.episodes[vid] = {
            id: vid, ch: cid, title: sn.title,
            desc: (sn.description || '').slice(0, 200),
            at: Date.parse(it.contentDetails.videoPublishedAt || sn.publishedAt) || Date.now(),
            dur: ex ? ex.dur : null, live: ex ? ex.live : ''
          };
          if (!ex || ex.dur == null || ex.live === 'upcoming' || ex.live === 'live') needDetails.push(vid);
        }
      } catch (e) { if (e.status !== 404) throw e; }
      setStatus(`Checking shows… ${++done}/${ids.length}`);
    });

    // 3. Lengths and live/upcoming status for new episodes (50 per call)
    for (let i = 0; i < needDetails.length; i += 50) {
      const chunk = needDetails.slice(i, i + 50);
      const j = await api('videos', { part: 'contentDetails,snippet', id: chunk.join(','), maxResults: 50 });
      const got = new Set();
      for (const v of j.items || []) {
        got.add(v.id);
        const e = lib.episodes[v.id]; if (!e) continue;
        e.dur = parseDur(v.contentDetails.duration);
        e.live = v.snippet.liveBroadcastContent === 'none' ? '' : v.snippet.liveBroadcastContent;
      }
      for (const id of chunk) if (!got.has(id) && !st.saved[id]) delete lib.episodes[id];
      setStatus(`Getting episode lengths… ${Math.min(i + 50, needDetails.length)}/${needDetails.length}`);
    }

    prune();
    lib.lastSync = Date.now();
    saveLib();
    fillChannelFilter(); render(); idleStatus();
    toast(`Synced ${ids.length} shows.`);
    loadRecs(false).catch(() => {});
  } catch (e) {
    console.error(e); toast(e.message || String(e), 6000); idleStatus();
  } finally {
    syncing = false; $('#syncBtn').disabled = false;
  }
}

function prune() {
  for (const [id, e] of Object.entries(lib.episodes)) {
    const ch = lib.channels[e.ch];
    if ((!ch || ch.subscribed === false) && !st.saved[id]) delete lib.episodes[id];
  }
  const all = Object.values(lib.episodes);
  if (all.length > MAX_EPISODES) {
    all.sort((a, b) => b.at - a.at);
    for (const e of all.slice(MAX_EPISODES)) if (!st.saved[e.id] && !st.progress[e.id]) delete lib.episodes[e.id];
  }
  for (const id of Object.keys(st.progress)) if (!lib.episodes[id] && !st.saved[id]) delete st.progress[id];
  saveState();
}

/* ---------- Episode list ---------- */
const LEN_MIN = { any: 0, noshorts: 181, '20': 1200, '45': 2700, '90': 5400 };
function inProgress(id) { const p = st.progress[id]; return !!p && p.t > 30 && !st.watched[id]; }

function filtered() {
  const q = ui.q.trim().toLowerCase();
  const minLen = LEN_MIN[ui.len] || 0;
  const maxAge = ui.posted === 'all' ? Infinity : Number(ui.posted) * 864e5;
  const now = Date.now();
  const arr = Object.values(lib.episodes).filter(e => {
    const ch = lib.channels[e.ch];
    const chOn = ch && ch.included !== false && ch.subscribed !== false;
    if (!chOn && !(ui.show === 'saved' && st.saved[e.id])) return false;
    if (e.live === 'upcoming') return false;
    if (ui.channel && e.ch !== ui.channel) return false;
    if (minLen && e.live !== 'live' && e.dur != null && e.dur < minLen) return false;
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

function cardHtml(e) {
  const ch = lib.channels[e.ch] || { title: '' };
  const w = !!st.watched[e.id], s = !!st.saved[e.id];
  const p = st.progress[e.id];
  const pct = w ? 100 : (p && p.d ? Math.min(100, Math.round(p.t / p.d * 100)) : 0);
  const durBadge = e.live === 'live' ? '<span class="dur live">LIVE</span>' : (e.dur ? `<span class="dur">${fmtDur(e.dur)}</span>` : '');
  return `<article class="card${w ? ' watched' : ''}" data-id="${esc(e.id)}">
    <button class="thumb" data-act="play" aria-label="Play ${esc(e.title)}">
      <img loading="lazy" src="${thumbUrl(e.id)}" alt="" onerror="this.classList.add('broken')">${durBadge}
      ${pct ? `<span class="bar"><i style="width:${pct}%"></i></span>` : ''}
    </button>
    <div class="card-body">
      <button class="card-title" data-act="play">${esc(e.title)}</button>
      <div class="card-sub"><span>${esc(ch.title)}</span><span>·</span><span>${esc(ago(e.at))}</span>${inProgress(e.id) && p.d ? `<span>· ${fmtDur(Math.max(0, p.d - p.t))} left</span>` : ''}</div>
      <div class="card-actions">
        <button data-act="save" class="${s ? 'on' : ''}" aria-pressed="${s}">${s ? 'Saved' : 'Save'}</button>
        <button data-act="watched" class="${w ? 'on' : ''}" aria-pressed="${w}">${w ? 'Watched' : 'Mark watched'}</button>
      </div>
    </div>
  </article>`;
}

function render() {
  const hasLib = Object.keys(lib.episodes).length > 0;
  $('#setupCard').hidden = !!settings.clientId || DEMO;
  const items = filtered();
  const list = $('#list');
  $('#count').textContent = hasLib ? `${items.length} episode${items.length === 1 ? '' : 's'}` : '';

  if (!hasLib) {
    list.innerHTML = settings.clientId || DEMO
      ? `<div class="empty"><b>No episodes yet</b>Tap Sync to pull in your subscriptions.</div>` : '';
    return;
  }
  if (!items.length) {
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
      html += cardHtml(e);
    }
  } else {
    html = page.map(cardHtml).join('');
  }
  if (items.length > shown) html += `<button class="btn more" data-act="more">Show more (${items.length - shown} left)</button>`;
  list.innerHTML = html;
}

function fillChannelFilter() {
  const sel = $('#fChannel');
  const chans = Object.values(lib.channels).filter(c => c.included !== false && c.subscribed !== false)
    .sort((a, b) => a.title.localeCompare(b.title));
  sel.innerHTML = '<option value="">All creators</option>' + chans.map(c => `<option value="${esc(c.id)}">${esc(c.title)}</option>`).join('');
  if (ui.channel && !lib.channels[ui.channel]) ui.channel = '';
  sel.value = ui.channel;
}

/* ---------- Watched / saved ---------- */
function toggleSaved(id) { if (st.saved[id]) delete st.saved[id]; else st.saved[id] = Date.now(); saveState(); }
function setWatched(id, on) {
  if (on) { st.watched[id] = Date.now(); } else { delete st.watched[id]; delete st.progress[id]; }
  saveState();
}

/* ---------- Player ---------- */
let ytReady = null, player = null, current = null, tick = null;
const extraMeta = {}; // episodes played from suggestions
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
  $('#nowWatched').textContent = st.watched[current.id] ? 'Watched' : 'Mark watched';
}
async function play(id) {
  const e = episodeById(id); if (!e) return;
  saveProgress();
  current = e;
  const ch = lib.channels[e.ch];
  $('#nowTitle').textContent = e.title;
  $('#nowChannel').textContent = (ch ? ch.title : e.chTitle || '') + (e.at ? ' · ' + ago(e.at) : '');
  $('#nowYT').href = `https://www.youtube.com/watch?v=${encodeURIComponent(e.id)}`;
  updatePlayerButtons();
  $('#playerWrap').hidden = false;
  setView('episodes');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  const p = st.progress[e.id];
  const start = p && p.t > 30 && !st.watched[e.id] && (!p.d || p.t < p.d - 10) ? Math.floor(p.t) : 0;
  await loadYT();
  if (player && player.loadVideoById) {
    player.loadVideoById({ videoId: e.id, startSeconds: start });
  } else {
    player = new YT.Player('player', {
      host: 'https://www.youtube-nocookie.com',
      videoId: e.id,
      playerVars: { autoplay: 1, start, rel: 0, playsinline: 1, modestbranding: 1 },
      events: { onStateChange: onPlayerState }
    });
  }
  if (start) toast(`Resuming at ${fmtDur(start)}`, 2500);
}
function onPlayerState(ev) {
  if (ev.data === YT.PlayerState.PLAYING) {
    clearInterval(tick); tick = setInterval(saveProgress, 10000);
  } else {
    clearInterval(tick); saveProgress();
  }
  if (ev.data === YT.PlayerState.ENDED && current) { setWatched(current.id, true); updatePlayerButtons(); render(); }
}
function saveProgress() {
  if (!player || !current || typeof player.getCurrentTime !== 'function') return;
  let t = 0, d = 0;
  try {
    if (player.getVideoData && player.getVideoData().video_id !== current.id) return;
    t = player.getCurrentTime() || 0; d = player.getDuration() || current.dur || 0;
  } catch { return; }
  if (t < 5) return;
  st.progress[current.id] = { t, d, at: Date.now() };
  if (d && t / d > 0.95) st.watched[current.id] = st.watched[current.id] || Date.now();
  saveState();
}
function closePlayer() {
  saveProgress(); clearInterval(tick);
  try { player && player.stopVideo && player.stopVideo(); } catch {}
  $('#playerWrap').hidden = true; current = null; render();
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
  for (const s of settings.interests.split(',').map(x => x.trim()).filter(Boolean).slice(0, 3)) qs.push({ q: s, why: `Your interest: ${s}` });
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
    const items = [], seenVid = new Set(), perChan = {};
    for (const qq of queries) {
      const j = await api('search', { part: 'snippet', type: 'video', q: qq.q, videoDuration: 'long', maxResults: 15, order: 'relevance' }, 100);
      let n = 0;
      for (const it of j.items || []) {
        const vid = it.id && it.id.videoId, sn = it.snippet; if (!vid || !sn) continue;
        if (seenVid.has(vid) || lib.channels[sn.channelId] && lib.channels[sn.channelId].subscribed !== false) continue;
        if (st.hiddenRec[sn.channelId] || (perChan[sn.channelId] || 0) >= 2) continue;
        seenVid.add(vid); perChan[sn.channelId] = (perChan[sn.channelId] || 0) + 1;
        items.push({ id: vid, ch: sn.channelId, chTitle: decodeHtml(sn.channelTitle), title: decodeHtml(sn.title), at: Date.parse(sn.publishedAt) || 0, why: qq.why });
        if (++n >= 5) break;
      }
    }
    recs = { items, at: Date.now() }; store.set('recs', recs); saveLib();
    renderRecs();
  } catch (e) {
    console.error(e); toast(e.message || String(e), 6000); renderRecs();
  } finally { btn.disabled = false; btn.textContent = 'Refresh'; }
}
function decodeHtml(s) { const t = document.createElement('textarea'); t.innerHTML = s || ''; return t.value; }
function renderRecs(note) {
  const box = $('#recsList');
  const items = recs.items.filter(r => !st.hiddenRec[r.ch]);
  if (!items.length) {
    box.innerHTML = `<p class="muted">${esc(note || (settings.clientId || DEMO ? 'Tap Refresh to load suggestions. Each refresh uses a few hundred of your 10,000 daily API units.' : 'Finish setup first.'))}</p>`;
    return;
  }
  const groups = {};
  for (const r of items) (groups[r.why] = groups[r.why] || []).push(r);
  box.innerHTML = Object.entries(groups).map(([why, list]) => `
    <section class="rec-group"><h3>${esc(why)}</h3>
    ${list.map(r => `<div class="rec" data-id="${esc(r.id)}" data-ch="${esc(r.ch)}">
      <button class="thumb" data-act="rplay" aria-label="Play ${esc(r.title)}"><img loading="lazy" src="${thumbUrl(r.id)}" alt="" onerror="this.classList.add('broken')"></button>
      <div>
        <button class="rec-title" data-act="rplay">${esc(r.title)}</button>
        <div class="rec-sub">${esc(r.chTitle)}${r.at ? ' · ' + esc(ago(r.at)) : ''}</div>
        <div class="rec-links"><a href="https://www.youtube.com/channel/${encodeURIComponent(r.ch)}" target="_blank" rel="noopener">Channel ↗</a><button data-act="rhide">Not for me</button></div>
      </div></div>`).join('')}
    </section>`).join('') + (recs.at ? `<p class="muted">Updated ${esc(ago(recs.at))}</p>` : '');
}

/* ---------- Settings and Shows dialogs ---------- */
function openSettings() {
  $('#sClientId').value = settings.clientId;
  $('#sPer').value = String(settings.perChannel);
  $('#sInterests').value = settings.interests;
  const used = lib.quotaDay === today() ? lib.quotaUsed : 0;
  $('#quotaNote').textContent = `API use today on this device: about ${used.toLocaleString()} of 10,000 free daily units. A sync costs about 1 unit per show; a suggestions refresh about 100 per topic.`;
  $('#settingsDlg').showModal();
}
function renderShows() {
  const q = $('#showsQ').value.trim().toLowerCase();
  const counts = {};
  for (const e of Object.values(lib.episodes)) counts[e.ch] = (counts[e.ch] || 0) + 1;
  const chans = Object.values(lib.channels).filter(c => c.subscribed !== false && (!q || c.title.toLowerCase().includes(q)))
    .sort((a, b) => a.title.localeCompare(b.title));
  $('#showsList').innerHTML = chans.length ? chans.map(c => `<label class="show-row">
      <input type="checkbox" data-ch="${esc(c.id)}" ${c.included !== false ? 'checked' : ''}>
      ${c.thumb ? `<img src="${esc(c.thumb)}" alt="" loading="lazy">` : '<img alt="">'}
      <span>${esc(c.title)}</span><small>${counts[c.id] || 0}</small></label>`).join('')
    : `<p class="muted" style="padding:12px">${Object.keys(lib.channels).length ? 'No shows match.' : 'Sync first to load your subscriptions.'}</p>`;
}
let showsChanged = false;

/* ---------- View switching (phone / tablet) ---------- */
function setView(v) {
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
    settings.perChannel = Number($('#sPer').value) || 15;
    const oldInterests = settings.interests;
    settings.interests = $('#sInterests').value.trim();
    store.set('settings', settings);
    if (oldInterests !== settings.interests) { recs.at = 0; store.set('recs', recs); renderRecs(); }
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
  bindSel('#fShow', 'show'); bindSel('#fChannel', 'channel'); bindSel('#fLen', 'len'); bindSel('#fPosted', 'posted'); bindSel('#fSort', 'sort');
  let qt; $('#q').addEventListener('input', ev => { clearTimeout(qt); qt = setTimeout(() => { ui.q = ev.target.value; shown = PAGE; render(); }, 150); });

  $('#list').addEventListener('click', ev => {
    const b = ev.target.closest('[data-act]'); if (!b) return;
    if (b.dataset.act === 'more') { shown += PAGE; render(); return; }
    const id = b.closest('[data-id]').dataset.id;
    if (b.dataset.act === 'play') play(id);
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
  $('#closePlayer').addEventListener('click', closePlayer);

  const openShows = () => { showsChanged = false; $('#showsQ').value = ''; renderShows(); $('#showsDlg').showModal(); if (document.activeElement) document.activeElement.blur(); };
  $('#showsBtn').addEventListener('click', openShows);
  $('#tabShows').addEventListener('click', openShows);
  $('#showsQ').addEventListener('input', renderShows);
  $('#showsList').addEventListener('change', ev => {
    const cb = ev.target.closest('input[data-ch]'); if (!cb) return;
    lib.channels[cb.dataset.ch].included = cb.checked; showsChanged = true;
  });
  const setAll = on => { $('#showsList').querySelectorAll('input[data-ch]').forEach(cb => { cb.checked = on; lib.channels[cb.dataset.ch].included = on; }); showsChanged = true; };
  $('#showsAll').addEventListener('click', () => setAll(true));
  $('#showsNone').addEventListener('click', () => setAll(false));
  $('#showsDlg').addEventListener('close', () => {
    if (!showsChanged) return;
    saveLib(); fillChannelFilter(); shown = PAGE; render();
    const missing = Object.values(lib.channels).some(c => c.included !== false && c.subscribed !== false && !Object.values(lib.episodes).some(e => e.ch === c.id));
    if (missing && !DEMO) toast('Tap Sync to load episodes for shows you just turned on.');
  });

  document.querySelectorAll('.tabbar [data-view]').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));

  document.addEventListener('visibilitychange', () => { if (document.hidden) saveProgress(); });
  window.addEventListener('pagehide', saveProgress);
}

/* ---------- Demo data (open with ?demo to preview without signing in) ---------- */
function loadDemo() {
  const shows = ['Lunch Break Talk', 'The Long Haul Hour', 'Deep Field Science', 'Two Guys One Mic', 'Sideline Report', 'History Nerds', 'Midnight Mysteries', 'Build It Weekly'];
  const words = ['Why', 'Inside', 'The truth about', 'Talking', 'Everything on', 'Breaking down', 'Q&A:', 'Live from'];
  const topics = ['the new season', 'black holes', 'road trips', 'the trade deadline', 'ancient Rome', 'a cold case', 'tiny houses', 'our worst jobs', 'AI tools', 'Nashville food'];
  lib = { channels: {}, episodes: {}, lastSync: Date.now() - 20 * 60e3, quotaDay: '', quotaUsed: 0 };
  shows.forEach((t, i) => { const id = 'UCdemo' + i; lib.channels[id] = { id, title: t, thumb: '', included: true, subscribed: true }; });
  let n = 0; const now = Date.now();
  for (const cid of Object.keys(lib.channels)) {
    for (let k = 0; k < 14; k++) {
      const id = 'demo' + (n++);
      const dur = k % 7 === 6 ? 45 : 1200 + ((n * 937) % 9000);
      lib.episodes[id] = { id, ch: cid, title: `${words[n % words.length]} ${topics[(n * 3) % topics.length]} | Ep. ${200 - k}`, desc: '', at: now - (k * 3.5 + (n % 5)) * 864e5 - n * 3600e3, dur, live: '' };
    }
  }
  st = { watched: { demo1: now, demo16: now }, saved: { demo3: now, demo30: now }, progress: { demo2: { t: 1500, d: 4000, at: now }, demo17: { t: 600, d: 2400, at: now } }, hiddenRec: {} };
  recs = { at: now - 3600e3, items: [
    { id: 'demoR1', ch: 'UCx1', chTitle: 'Open Road Radio', title: 'Ten years of driving cross country, what changed', at: now - 5 * 864e5, why: 'Because you watch The Long Haul Hour' },
    { id: 'demoR2', ch: 'UCx2', chTitle: 'Trucker Talk Daily', title: 'The hours-of-service rules explained, again', at: now - 12 * 864e5, why: 'Because you watch The Long Haul Hour' },
    { id: 'demoR3', ch: 'UCx3', chTitle: 'Star Stuff', title: 'What the new telescope actually found', at: now - 2 * 864e5, why: 'Because you watch Deep Field Science' },
    { id: 'demoR4', ch: 'UCx4', chTitle: 'Laugh Track', title: 'Comedians on their worst gigs ever', at: now - 9 * 864e5, why: 'Your interest: comedy podcast' }
  ] };
}

/* ---------- Start ---------- */
if (DEMO) loadDemo();
bind();
fillChannelFilter();
render();
renderRecs();
idleStatus();
if (!DEMO && settings.clientId && tokenValid() && Date.now() - lib.lastSync > 30 * 60e3) sync();
setInterval(idleStatus, 60e3);

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('Service worker not registered', e));
}
