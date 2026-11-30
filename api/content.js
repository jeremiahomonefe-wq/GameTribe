import { sb, supabaseConfigured } from './_lib/supabase.js';
import { getContent } from './_lib/store.js';
import { r2Configured, r2Get, presignGet } from './_lib/r2.js';

/* Public endpoint: the website reads its content from here. */
/* Media proxy (reached through /m/...). Files now live in Cloudflare R2 (set R2_* in Vercel);
   files uploaded before the move are still read from Supabase, so nothing breaks while they
   are being copied across. Vercel's edge cache keeps image responses for a year, so each
   picture is fetched from storage about once instead of on every visit.
   Images are sent through this function. Videos and PDFs are too big for that (Vercel functions
   cannot return more than ~4.5 MB), so visitors are sent straight to a short-lived R2 link. */
const IMAGE_PATH = /^site-media\/(images|logos)\/[A-Za-z0-9._-]+\.(jpe?g|png|webp|gif|avif)$/i;
const BIG_PATH = /^site-media\/(videos|files)\/[A-Za-z0-9._-]+\.(mp4|webm|mov|pdf)$/i;
const MAX_PROXY_BYTES = 4 * 1024 * 1024;
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };

function cacheFor(path) {
  /* attendee photos can be removed by the admin, so they are only kept for an hour */
  return /^site-media\/images\/community-/.test(path) ? 'public, max-age=3600, s-maxage=3600' : 'public, max-age=31536000, s-maxage=31536000, immutable';
}

async function proxyMedia(req, res, rawPath) {
  const path = String(rawPath || '').replace(/^\/+/, '');
  const isImage = IMAGE_PATH.test(path);
  const isBig = !isImage && BIG_PATH.test(path);
  if (!isImage && !isBig) return res.status(404).send('Not found');
  const key = path.replace(/^site-media\//, '');

  /* 1. Cloudflare R2 */
  if (r2Configured()) {
    try {
      if (isBig) {
        const probe = await r2Get(key, 'bytes=0-0');
        if (probe.body && probe.body.cancel) { try { await probe.body.cancel(); } catch { /* ignore */ } }
        if (probe.ok) {
          res.setHeader('Cache-Control', 'public, s-maxage=1800');
          return res.redirect(302, presignGet(key, 3600));
        }
      } else {
        const r = await r2Get(key);
        if (r.ok) {
          const length = Number(r.headers.get('content-length') || 0);
          if (length > MAX_PROXY_BYTES) {
            res.setHeader('Cache-Control', 'public, s-maxage=1800');
            return res.redirect(302, presignGet(key, 3600));
          }
          const body = Buffer.from(await r.arrayBuffer());
          if (body.length > MAX_PROXY_BYTES) {
            res.setHeader('Cache-Control', 'public, s-maxage=1800');
            return res.redirect(302, presignGet(key, 3600));
          }
          const ext = key.split('.').pop().toLowerCase();
          res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
          res.setHeader('Cache-Control', cacheFor(path));
          res.setHeader('X-Content-Type-Options', 'nosniff');
          return res.status(200).send(body);
        }
      }
    } catch (error) {
      console.error('R2 read failed, trying Supabase:', error.message);
    }
  }

  /* 2. Supabase (files uploaded before the move) */
  if (isBig) return res.status(404).send('Not found');
  const base = String(process.env.SUPABASE_URL || 'https://kznxobrdftfshkunpbmx.supabase.co').trim().replace(/\/+$/, '');
  const origin = base + '/storage/v1/object/public/' + path;
  try {
    const upstream = await fetch(origin);
    if (!upstream.ok) return res.status(upstream.status === 404 ? 404 : 502).send('Image unavailable');
    const length = Number(upstream.headers.get('content-length') || 0);
    if (length > MAX_PROXY_BYTES) {
      res.setHeader('Cache-Control', 'public, s-maxage=3600');
      return res.redirect(302, origin);
    }
    const body = Buffer.from(await upstream.arrayBuffer());
    if (body.length > MAX_PROXY_BYTES) {
      res.setHeader('Cache-Control', 'public, s-maxage=3600');
      return res.redirect(302, origin);
    }
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', cacheFor(path));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(body);
  } catch (error) {
    console.error('image proxy failed:', error.message);
    return res.status(502).send('Image unavailable');
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ message: 'Method not allowed' });
  }
  if (req.query && req.query.m !== undefined) return proxyMedia(req, res, req.query.m);
  if (req.query && req.query.photos) {
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    if (!supabaseConfigured()) return res.status(200).json({ enabled: false, photos: [] });
    try {
      const rows = (await sb('/rest/v1/photo_submissions?status=eq.approved&select=path,caption,uploader_name&order=reviewed_at.desc&limit=60')) || [];
      return res.status(200).json({ enabled: true, photos: rows.map((r) => ({ src: '/m/site-media/' + r.path, caption: r.caption || '', name: r.uploader_name || '' })) });
    } catch { return res.status(200).json({ enabled: false, photos: [] }); }
  }
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  const content = { ...(await getContent({ cache: true })) };
  /* Never let saved content decide this; it only comes from server settings. */
  delete content.security;
  if (process.env.TURNSTILE_SITE_KEY && process.env.TURNSTILE_SECRET_KEY) {
    content.security = { turnstileSiteKey: process.env.TURNSTILE_SITE_KEY };
  }
  res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=600');
  return res.status(200).json(content);
}
