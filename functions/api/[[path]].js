/* Menca Stone & Restoration — reviews + videos API (Cloudflare Pages Functions)

   Bindings / settings (Cloudflare → Workers & Pages → your project → Settings):
     DB               D1 database binding (required)          — Bindings
     MEDIA            R2 bucket binding (optional, for video uploads from /admin)
     ADMIN_PASSWORD   secret (required for /admin)            — Variables and Secrets, type "Secret"
     TURNSTILE_SECRET secret (recommended, spam protection)   — Variables and Secrets, type "Secret"

   Public:  GET  /api/reviews        approved reviews only, never emails
            POST /api/reviews        new review → saved as "pending"
            GET  /api/videos         published videos
   Admin:   /api/admin/*             requires the admin session cookie            */

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };
const SESSION_COOKIE = 'menca_admin';
const SESSION_HOURS = 12;
const REVIEW_LIMIT_PER_DAY = 3;      // per visitor
const REVIEW_LIMIT_GLOBAL_HOUR = 30; // whole site, stops floods
const LOGIN_FAILS_ALLOWED = 5;       // per visitor per 15 minutes
const UPLOAD_PART_MAX = 95 * 1024 * 1024;

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  try {
    if (!env.DB) return json({ error: 'The database is not connected yet.' }, 503);
    if (parts[0] === 'reviews' && parts.length === 1) {
      if (request.method === 'GET') return listPublicReviews(env, url);
      if (request.method === 'POST') return submitReview(request, env);
      return methodNotAllowed();
    }
    if (parts[0] === 'videos' && parts.length === 1) {
      if (request.method === 'GET') return listPublicVideos(env);
      return methodNotAllowed();
    }
    if (parts[0] === 'admin') return admin(request, env, url, parts.slice(1));
    return json({ error: 'Not found' }, 404);
  } catch (err) {
    console.error(err && err.stack || err);
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
}

/* ------------------------------------------------------------------ helpers */
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, 'cache-control': 'no-store', ...extra } });
}
function methodNotAllowed() { return json({ error: 'Method not allowed' }, 405); }
function now() { return Math.floor(Date.now() / 1000); }
function iso() { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function clean(v, max) {
  if (v === undefined || v === null) return '';
  let s = String(v).normalize('NFC');
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  s = s.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
  return max ? s.slice(0, max) : s;
}
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function visitorKey(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
  return (await sha256Hex('menca|' + ip + '|' + (env.ADMIN_PASSWORD || 'salt'))).slice(0, 32);
}
async function countAttempts(env, kind, key, sinceSec) {
  const q = key === '*'
    ? env.DB.prepare('SELECT COUNT(*) AS n FROM attempts WHERE kind = ? AND at > ?').bind(kind, sinceSec)
    : env.DB.prepare('SELECT COUNT(*) AS n FROM attempts WHERE kind = ? AND key = ? AND at > ?').bind(kind, key, sinceSec);
  const row = await q.first();
  return row ? Number(row.n) : 0;
}
async function addAttempt(env, kind, key) {
  await env.DB.prepare('INSERT INTO attempts (kind, key, at) VALUES (?, ?, ?)').bind(kind, key, now()).run();
  if (Math.random() < 0.05) await env.DB.prepare('DELETE FROM attempts WHERE at < ?').bind(now() - 3 * 86400).run();
}
async function readJson(request, maxBytes = 20000) {
  const ct = request.headers.get('content-type') || '';
  if (!ct.includes('application/json')) throw new HttpError(415, 'Please send JSON.');
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, 'That is too long.');
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'Invalid request.'); }
}
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
function sameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true; // same-origin GETs / some browsers omit it
  try { return new URL(origin).host === new URL(request.url).host; } catch { return false; }
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const PROJECT_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
function detectFlags(text) {
  const f = [];
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text) || /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/.test(text)) f.push('contact_info');
  if (/(https?:\/\/|www\.)\S+/i.test(text) || /\b[a-z0-9-]+\.(com|net|org|io|co|biz|info|ru|xyz)\b/i.test(text)) f.push('link');
  if (/\b\d{1,5}\s+[A-Za-z0-9.' ]{2,30}\s(st|street|ave|avenue|rd|road|blvd|ln|lane|dr|drive|ct|court|pl|place|way|ter|terrace)\b\.?/i.test(text)) f.push('address');
  return f.join(',');
}

/* ------------------------------------------------------------------ public reviews */
function publicReview(r) {
  return {
    id: r.id, name: r.name, company: r.company || '', location: r.location || '',
    rating: r.rating, text: r.public_body || r.body, service: r.service || '',
    project_id: r.project_id || '', date: (r.approved_at || r.created_at || '').slice(0, 10),
    response: r.response || '', response_date: (r.response_at || '').slice(0, 10)
  };
}
async function listPublicReviews(env, url) {
  const project = url.searchParams.get('project');
  const stmt = project && PROJECT_RE.test(project)
    ? env.DB.prepare("SELECT * FROM reviews WHERE status = 'approved' AND project_id = ? ORDER BY COALESCE(approved_at, created_at) DESC LIMIT 200").bind(project)
    : env.DB.prepare("SELECT * FROM reviews WHERE status = 'approved' ORDER BY COALESCE(approved_at, created_at) DESC LIMIT 500");
  const { results } = await stmt.all();
  const reviews = (results || []).map(publicReview);
  const count = reviews.length;
  const avg = count ? Math.round(reviews.reduce((s, r) => s + r.rating, 0) / count * 10) / 10 : 0;
  return json({ reviews, summary: { count, average: avg } }, 200, { 'cache-control': 'public, max-age=60' });
}

async function submitReview(request, env) {
  if (!sameOrigin(request)) return json({ error: 'Not allowed.' }, 403);
  let body;
  try { body = await readJson(request); } catch (e) { return json({ error: e.message }, e.status || 400); }

  // honeypot + timing (bots fill hidden fields and submit instantly)
  if (clean(body.website)) return json({ ok: true }); // pretend success, store nothing
  const elapsed = Number(body.elapsed_ms || 0);
  if (!(elapsed >= 2500)) return json({ error: 'Please take a moment to finish your review, then send it again.' }, 400);

  const errors = {};
  const name = clean(body.name, 60);
  const company = clean(body.company, 80);
  const location = clean(body.location, 60);
  const rating = Number(body.rating);
  const text = clean(body.text, 2000);
  const service = clean(body.service, 60);
  const email = clean(body.email, 120).toLowerCase();
  let projectId = clean(body.project_id, 60).toLowerCase();

  if (name.length < 2) errors.name = 'Please enter your name or initials.';
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) errors.rating = 'Please choose a star rating.';
  if (text.length < 10) errors.text = 'Please write at least a sentence about your experience.';
  if (!EMAIL_RE.test(email)) errors.email = 'Please enter a valid email address.';
  if (projectId && !PROJECT_RE.test(projectId)) projectId = '';
  if (Object.keys(errors).length) return json({ error: 'Please check the highlighted fields.', fields: errors }, 400);

  // spam check (Cloudflare Turnstile) — skipped only while TURNSTILE_SECRET isn't set up
  if (env.TURNSTILE_SECRET) {
    const token = clean(body.turnstile, 2048);
    if (!token) return json({ error: 'Please complete the spam check.' }, 400);
    const form = new FormData();
    form.append('secret', env.TURNSTILE_SECRET);
    form.append('response', token);
    const ip = request.headers.get('cf-connecting-ip');
    if (ip) form.append('remoteip', ip);
    const vr = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const vj = await vr.json().catch(() => ({}));
    if (!vj.success) return json({ error: 'The spam check failed. Please refresh the page and try again.' }, 400);
  }

  // rate limits
  const key = await visitorKey(request, env);
  if (await countAttempts(env, 'review', key, now() - 86400) >= REVIEW_LIMIT_PER_DAY)
    return json({ error: 'You have already sent a few reviews today. Please try again tomorrow.' }, 429);
  if (await countAttempts(env, 'review', '*', now() - 3600) >= REVIEW_LIMIT_GLOBAL_HOUR)
    return json({ error: 'We are receiving a lot of reviews right now. Please try again in an hour.' }, 429);
  await addAttempt(env, 'review', key);

  const flags = detectFlags(text + ' ' + company + ' ' + name);
  await env.DB.prepare(
    `INSERT INTO reviews (name, company, location, rating, body, service, project_id, email, ip_hash, flags)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(name, company || null, location || null, rating, text, service || null, projectId || null, email, key, flags || null).run();

  return json({ ok: true, status: 'pending' }, 201);
}

/* ------------------------------------------------------------------ public videos */
function publicVideo(v) {
  return {
    id: v.id, title: v.title, description: v.description || '', location: v.location || '',
    service: v.service || '', video_url: v.video_url, poster_url: v.poster_url || '',
    orientation: v.orientation || 'landscape', project_id: v.project_id || '',
    featured: !!v.featured, date: (v.created_at || '').slice(0, 10)
  };
}
async function listPublicVideos(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM videos WHERE status = 'published' ORDER BY featured DESC, sort ASC, created_at DESC LIMIT 200"
  ).all();
  return json({ videos: (results || []).map(publicVideo) }, 200, { 'cache-control': 'public, max-age=60' });
}

/* ------------------------------------------------------------------ admin auth */
async function hmacKey(env) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode('menca-session|' + env.ADMIN_PASSWORD),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
function b64url(bytes) {
  let s = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
async function makeSession(env) {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ exp: now() + SESSION_HOURS * 3600 })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(payload));
  return payload + '.' + b64url(sig);
}
async function checkSession(request, env) {
  const cookie = request.headers.get('cookie') || '';
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([^;]+)'));
  if (!m) return false;
  const [payload, sig] = m[1].split('.');
  if (!payload || !sig) return false;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), fromB64url(sig), new TextEncoder().encode(payload));
    if (!ok) return false;
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
    return data.exp > now();
  } catch { return false; }
}
async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}
function cookieHeader(value, maxAge) {
  return `${SESSION_COOKIE}=${value}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

async function admin(request, env, url, parts) {
  const adminHeaders = { 'x-robots-tag': 'noindex', 'cache-control': 'no-store' };
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 10)
    return json({ error: 'Admin password is not set up yet (ADMIN_PASSWORD, at least 10 characters).' }, 503, adminHeaders);
  if (request.method !== 'GET' && (!sameOrigin(request) || request.headers.get('x-menca-admin') !== '1'))
    return json({ error: 'Not allowed.' }, 403, adminHeaders);

  // login / logout / status
  if (parts[0] === 'login' && request.method === 'POST') {
    const key = await visitorKey(request, env);
    if (await countAttempts(env, 'login_fail', key, now() - 900) >= LOGIN_FAILS_ALLOWED)
      return json({ error: 'Too many attempts. Wait 15 minutes and try again.' }, 429, adminHeaders);
    let body; try { body = await readJson(request, 2000); } catch (e) { return json({ error: e.message }, e.status || 400, adminHeaders); }
    if (!(await safeEqual(String(body.password || ''), env.ADMIN_PASSWORD))) {
      await addAttempt(env, 'login_fail', key);
      return json({ error: 'Wrong password.' }, 401, adminHeaders);
    }
    return json({ ok: true }, 200, { ...adminHeaders, 'set-cookie': cookieHeader(await makeSession(env), SESSION_HOURS * 3600) });
  }
  if (parts[0] === 'logout' && request.method === 'POST')
    return json({ ok: true }, 200, { ...adminHeaders, 'set-cookie': cookieHeader('', 0) });

  if (!(await checkSession(request, env))) return json({ error: 'Please sign in.' }, 401, adminHeaders);

  if (parts[0] === 'status' && request.method === 'GET') {
    const p = await env.DB.prepare("SELECT COUNT(*) AS n FROM reviews WHERE status = 'pending'").first();
    return json({ ok: true, pending: Number(p.n), turnstile: !!env.TURNSTILE_SECRET, media: !!env.MEDIA }, 200, adminHeaders);
  }
  if (parts[0] === 'reviews') return adminReviews(request, env, url, parts.slice(1), adminHeaders);
  if (parts[0] === 'videos') return adminVideos(request, env, parts.slice(1), adminHeaders);
  if (parts[0] === 'upload') return adminUpload(request, env, url, parts.slice(1), adminHeaders);
  return json({ error: 'Not found' }, 404, adminHeaders);
}

/* ------------------------------------------------------------------ admin: reviews */
async function adminReviews(request, env, url, parts, H) {
  if (!parts.length && request.method === 'GET') {
    const status = url.searchParams.get('status');
    const stmt = ['pending', 'approved', 'hidden'].includes(status)
      ? env.DB.prepare('SELECT * FROM reviews WHERE status = ? ORDER BY created_at DESC LIMIT 500').bind(status)
      : env.DB.prepare('SELECT * FROM reviews ORDER BY created_at DESC LIMIT 500');
    const { results } = await stmt.all();
    const counts = await env.DB.prepare('SELECT status, COUNT(*) AS n FROM reviews GROUP BY status').all();
    const c = { pending: 0, approved: 0, hidden: 0 };
    (counts.results || []).forEach(r => { c[r.status] = Number(r.n); });
    return json({ reviews: (results || []).map(r => { const { ip_hash, ...rest } = r; return rest; }), counts: c }, 200, H);
  }
  const id = Number(parts[0]);
  if (!Number.isInteger(id) || id < 1) return json({ error: 'Not found' }, 404, H);
  const row = await env.DB.prepare('SELECT id, status FROM reviews WHERE id = ?').bind(id).first();
  if (!row) return json({ error: 'Not found' }, 404, H);

  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM reviews WHERE id = ?').bind(id).run();
    return json({ ok: true }, 200, H);
  }
  if (request.method === 'PATCH') {
    let b; try { b = await readJson(request, 12000); } catch (e) { return json({ error: e.message }, e.status || 400, H); }
    const sets = [], vals = [];
    if (b.status !== undefined) {
      if (!['pending', 'approved', 'hidden'].includes(b.status)) return json({ error: 'Bad status' }, 400, H);
      sets.push('status = ?'); vals.push(b.status);
      if (b.status === 'approved' && row.status !== 'approved') { sets.push('approved_at = ?'); vals.push(iso()); }
    }
    if (b.public_body !== undefined) { const t = clean(b.public_body, 2000); sets.push('public_body = ?'); vals.push(t || null); }
    if (b.response !== undefined) {
      const t = clean(b.response, 1500);
      sets.push('response = ?'); vals.push(t || null);
      sets.push('response_at = ?'); vals.push(t ? iso() : null);
    }
    if (b.project_id !== undefined) {
      const p = clean(b.project_id, 60).toLowerCase();
      sets.push('project_id = ?'); vals.push(p && PROJECT_RE.test(p) ? p : null);
    }
    if (b.service !== undefined) { sets.push('service = ?'); vals.push(clean(b.service, 60) || null); }
    if (!sets.length) return json({ error: 'Nothing to change' }, 400, H);
    vals.push(id);
    await env.DB.prepare(`UPDATE reviews SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
    const updated = await env.DB.prepare('SELECT * FROM reviews WHERE id = ?').bind(id).first();
    delete updated.ip_hash;
    return json({ ok: true, review: updated }, 200, H);
  }
  return json({ error: 'Method not allowed' }, 405, H);
}

/* ------------------------------------------------------------------ admin: videos */
function videoFields(b, partial) {
  const out = {}, err = {};
  const has = k => b[k] !== undefined;
  if (!partial || has('title')) { out.title = clean(b.title, 120); if (!out.title) err.title = 'Title is required.'; }
  if (!partial || has('video_url')) {
    out.video_url = clean(b.video_url, 600);
    if (!/^(https:\/\/|\/)[^\s"'<>]+$/.test(out.video_url)) err.video_url = 'Video link must start with https:// or /';
  }
  if (has('poster_url')) {
    out.poster_url = clean(b.poster_url, 600) || null;
    if (out.poster_url && !/^(https:\/\/|\/)[^\s"'<>]+$/.test(out.poster_url)) err.poster_url = 'Thumbnail link must start with https:// or /';
  }
  for (const [k, max] of [['description', 600], ['location', 80], ['service', 80]]) if (has(k)) out[k] = clean(b[k], max) || null;
  if (has('orientation')) out.orientation = ['landscape', 'portrait', 'square'].includes(b.orientation) ? b.orientation : 'landscape';
  if (has('project_id')) { const p = clean(b.project_id, 60).toLowerCase(); out.project_id = p && PROJECT_RE.test(p) ? p : null; }
  if (has('status')) out.status = b.status === 'hidden' ? 'hidden' : 'published';
  if (has('featured')) out.featured = b.featured ? 1 : 0;
  if (has('sort')) out.sort = Math.max(-9999, Math.min(9999, parseInt(b.sort, 10) || 0));
  return { out, err };
}
async function adminVideos(request, env, parts, H) {
  if (!parts.length && request.method === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM videos ORDER BY featured DESC, sort ASC, created_at DESC').all();
    return json({ videos: results || [] }, 200, H);
  }
  if (!parts.length && request.method === 'POST') {
    let b; try { b = await readJson(request, 8000); } catch (e) { return json({ error: e.message }, e.status || 400, H); }
    const { out, err } = videoFields(b, false);
    if (Object.keys(err).length) return json({ error: 'Please check the highlighted fields.', fields: err }, 400, H);
    if (out.featured) await env.DB.prepare('UPDATE videos SET featured = 0').run();
    const cols = Object.keys(out);
    const r = await env.DB.prepare(`INSERT INTO videos (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...cols.map(k => out[k])).run();
    return json({ ok: true, id: r.meta && r.meta.last_row_id }, 201, H);
  }
  const id = Number(parts[0]);
  if (!Number.isInteger(id) || id < 1) return json({ error: 'Not found' }, 404, H);
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM videos WHERE id = ?').bind(id).run();
    return json({ ok: true }, 200, H);
  }
  if (request.method === 'PATCH') {
    let b; try { b = await readJson(request, 8000); } catch (e) { return json({ error: e.message }, e.status || 400, H); }
    const { out, err } = videoFields(b, true);
    if (Object.keys(err).length) return json({ error: 'Please check the highlighted fields.', fields: err }, 400, H);
    const cols = Object.keys(out);
    if (!cols.length) return json({ error: 'Nothing to change' }, 400, H);
    if (out.featured) await env.DB.prepare('UPDATE videos SET featured = 0 WHERE id != ?').bind(id).run();
    await env.DB.prepare(`UPDATE videos SET ${cols.map(c => c + ' = ?').join(', ')} WHERE id = ?`).bind(...cols.map(k => out[k]), id).run();
    return json({ ok: true }, 200, H);
  }
  return json({ error: 'Method not allowed' }, 405, H);
}

/* ------------------------------------------------------------------ admin: uploads to R2 (optional) */
function safeName(name, fallbackExt) {
  const base = clean(name, 120).toLowerCase().replace(/\.[a-z0-9]{1,5}$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'file';
  const ext = (String(name).toLowerCase().match(/\.([a-z0-9]{1,5})$/) || [, fallbackExt])[1];
  return `${base}-${Date.now().toString(36)}.${ext}`;
}
const VIDEO_TYPES = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/x-m4v' };
const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
async function adminUpload(request, env, url, parts, H) {
  if (!env.MEDIA) return json({ error: 'Video storage (R2 bucket "MEDIA") is not connected. Paste a video link instead.' }, 503, H);
  const step = parts[0];
  if (step === 'image' && request.method === 'PUT') {
    const name = safeName(url.searchParams.get('name') || 'thumb.jpg', 'jpg');
    const ext = name.split('.').pop();
    if (!IMAGE_TYPES[ext]) return json({ error: 'Thumbnails must be JPG, PNG or WebP.' }, 400, H);
    const len = Number(request.headers.get('content-length') || 0);
    if (len > 10 * 1024 * 1024) return json({ error: 'Thumbnail is too large (10 MB max).' }, 413, H);
    const key = 'posters/' + name;
    await env.MEDIA.put(key, request.body, { httpMetadata: { contentType: IMAGE_TYPES[ext], cacheControl: 'public, max-age=31536000, immutable' } });
    return json({ ok: true, url: '/media/' + key }, 201, H);
  }
  if (step === 'start' && request.method === 'POST') {
    let b; try { b = await readJson(request, 2000); } catch (e) { return json({ error: e.message }, e.status || 400, H); }
    const name = safeName(b.name || 'video.mp4', 'mp4');
    const ext = name.split('.').pop();
    if (!VIDEO_TYPES[ext]) return json({ error: 'Videos must be MP4, MOV, M4V or WebM.' }, 400, H);
    const key = 'videos/' + name;
    const up = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: VIDEO_TYPES[ext], cacheControl: 'public, max-age=31536000, immutable' } });
    return json({ ok: true, key, uploadId: up.uploadId }, 200, H);
  }
  if (step === 'part' && request.method === 'PUT') {
    const key = url.searchParams.get('key') || '', uploadId = url.searchParams.get('uploadId') || '';
    const partNumber = parseInt(url.searchParams.get('part'), 10);
    if (!/^videos\/[a-z0-9-]+\.[a-z0-9]{1,5}$/.test(key) || !uploadId || !(partNumber >= 1 && partNumber <= 10000)) return json({ error: 'Bad upload request.' }, 400, H);
    const len = Number(request.headers.get('content-length') || 0);
    if (len > UPLOAD_PART_MAX) return json({ error: 'Chunk too large.' }, 413, H);
    const up = env.MEDIA.resumeMultipartUpload(key, uploadId);
    const part = await up.uploadPart(partNumber, request.body);
    return json({ ok: true, partNumber: part.partNumber, etag: part.etag }, 200, H);
  }
  if (step === 'complete' && request.method === 'POST') {
    let b; try { b = await readJson(request, 200000); } catch (e) { return json({ error: e.message }, e.status || 400, H); }
    if (!/^videos\/[a-z0-9-]+\.[a-z0-9]{1,5}$/.test(b.key || '') || !b.uploadId || !Array.isArray(b.parts)) return json({ error: 'Bad upload request.' }, 400, H);
    const up = env.MEDIA.resumeMultipartUpload(b.key, b.uploadId);
    await up.complete(b.parts.map(p => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })));
    return json({ ok: true, url: '/media/' + b.key }, 200, H);
  }
  if (step === 'abort' && request.method === 'POST') {
    let b; try { b = await readJson(request, 2000); } catch (e) { return json({ error: e.message }, e.status || 400, H); }
    try { await env.MEDIA.resumeMultipartUpload(b.key, b.uploadId).abort(); } catch {}
    return json({ ok: true }, 200, H);
  }
  return json({ error: 'Not found' }, 404, H);
}
