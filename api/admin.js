import { sendBackup } from './_lib/backup.js';
import { readEvents, lagosDay } from './_lib/events.js';
import crypto from 'crypto';
import {
  adminConfigured, getSession, passwordMatches, sessionCookie, clearCookie
} from './_lib/auth.js';
import * as team from './_lib/team.js';
import * as gate from './_lib/checkin.js';
import * as paystack from './_lib/paystack.js';
import * as ann from './_lib/announce.js';
import * as qrr from './_lib/qrresend.js';
import { referenceFromPayload, parsePayload, macMatches } from './_lib/qr.js';
import * as sec from './_lib/security.js';
import * as totp from './_lib/totp.js';
import { reportError, listErrors, runHealthChecks, checkOvercapacity } from './_lib/monitor.js';
import {
  checkPurchase, saleFields, sendTicketEmail, ticketNumberFor, cleanName, cleanPhone, siteOrigin, ticketLink, sendTicketsEmail, itemFromSale, HARD_MAX_QUANTITY
} from './_lib/tickets.js';
import { supabaseConfigured, supabaseUrl, sb } from './_lib/supabase.js';
import {
  getContent, saveContent, listSales, getTicketMap, recordSale, markQrSent, createSignedUpload, deleteMedia, MEDIA_BUCKET,
  currentEvent, currentEventId, listEvents, assignMissingColors, teamColorSettings, colorsReady
} from './_lib/store.js';
import { slugEvent, eventFilter, eventStamp, opsReady } from './_lib/edition.js';
import { sendMail, simpleMail } from './_lib/mail.js';
import { r2Configured, r2Ping } from './_lib/r2.js';

/*
 * Who may do what. The main admin (owner) can do everything. Team members are
 * limited to the actions  listed here; anything else gets a 403 even if someone
 * tries to call the API directly.
 */
const PERMS = {
  owner: null, /* null = everything */
  tickets: new Set(['me', 'sales', 'checkin', 'checkin-log', 'ticket-scan', 'ticket-resend']),
  sales: new Set(['me', 'sales', 'checkin-log', 'ticket-resend']),
  gate: new Set(['me', 'sales', 'checkin', 'checkin-log', 'ticket-scan']),
  content: new Set(['me', 'content', 'save', 'sign-upload', 'photos-list', 'photo-review', 'proof-numbers']),
  merch: new Set(['me', 'merch-products', 'merch-orders', 'merch-product-save', 'merch-product-disable', 'merch-order-status', 'merch-pickup-scan']),
  communications: new Set(['me', 'vendors-list', 'vendor-update', 'announce-list', 'announce-preview', 'announce-test', 'announce-create', 'announce-send', 'waitlist-list', 'waitlist-remove', 'feedback-list', 'feedback-send', 'feedback-test']),
  insights: new Set(['me', 'reports', 'funnel', 'feedback-list'])
};
PERMS.communications.add('abandoned-list'); PERMS.communications.add('abandoned-remind');
PERMS.sponsors = new Set(['me', 'content', 'save', 'sign-upload', 'vendors-list', 'vendor-update']);
/* Event manager: everything the other team roles can do, and nothing owner-only. */
PERMS.manager = new Set(Object.values(PERMS).filter(Boolean).flatMap((s) => [...s]));
/* Website settings only the main admin may change. */
const stable = (v) => (Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}' : JSON.stringify(v));
const contentRev = (c) => crypto.createHash('sha1').update(stable(c)).digest('hex').slice(0, 16);
const OWNER_KEYS = ['event', 'tickets', 'ticketing', 'coupons', 'currentEvent', 'pastEvents', 'teamColors'];

/* Everyone who can see event data may ask which events exist (names and counts only). */
for (const key of Object.keys(PERMS)) { if (PERMS[key]) PERMS[key].add('events'); }
/* The team checklist: everyone except gate volunteers can see it and tick tasks off. */
for (const key of ['manager', 'sponsors', 'tickets', 'sales', 'content', 'merch', 'communications', 'insights']) { PERMS[key].add('checklist-list'); PERMS[key].add('checklist-save'); }

/* Which event a request is about: ?event=gtf-2026, or the current event when none is given. */
async function pickEvent(req) {
  const raw = String((req.query && req.query.event) || '').trim();
  return raw ? slugEvent(raw) : await currentEventId();
}

/* A ticket from an earlier event must not be admitted at today's gate. */
async function otherEvent(sale) {
  if (!sale || !sale.event_id) return null;
  const now = await currentEvent();
  return sale.event_id === now.id ? null : { id: sale.event_id, now };
}

function allowed(role, action) {
  if (role === 'owner') return true;
  return team.roleList(role).some((r) => PERMS[r].has(action));
}


const naira = (n) => '₦' + Number(n || 0).toLocaleString('en-NG');
const hideMoney = (row) => {
  const safe = { ...row };
  delete safe.amount;
  delete safe.unit_price;
  delete safe.original_total;
  return safe;
};

/* The buyer's name as Paystack knows it. */
function buyerName(tx) {
  const c = tx.customer || {};
  return cleanName(
    tx.metadata.customer_name ||
    [c.first_name, c.last_name].filter(Boolean).join(' ').trim() ||
    (c.email ? String(c.email).split('@')[0] : '')
  );
}

/* Plain-English reason a paid transaction was not accepted automatically. */
function explainRejection(tx, tickets, purchase) {
  const type = tx.metadata.ticket_type;
  if (!type) return 'This payment has no ticket type attached, so it did not come through the website ticket form (for example a Paystack payment link, a transfer, or another product).';
  const ticket = tickets[type];
  if (!ticket) return 'Ticket type "' + type + '" does not exist on the site any more (it may have been renamed or deleted).';
  if (purchase.reason === 'Invalid quantity.') return 'The quantity attached to this payment is not valid.';
  if (purchase.reason === 'Invalid currency.') return 'Paid in ' + tx.currency + ', not Naira.';
  const q = Number(tx.metadata.quantity) || 1;
  return 'Paid ' + naira(tx.amount / 100) + ', but ' + q + ' × ' + ticket.label + ' should be ' + naira(ticket.amount * q) +
    '. The ticket price may have changed after they started paying, or extra fees were added.';
}

function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  } catch (e) { return ''; }
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/* Recipients for the QR-ticket send, or a plain-English answer if the database needs one more step. */
async function qrRecipientsOrExplain(mode, res) {
  try {
    return await qrr.qrRecipients(mode);
  } catch (e) {
    if (e && e.code === 'MISSING_QR_COLUMN') {
      res.status(400).json({ message: 'One more database step is needed first: run supabase/upgrade.sql in the Supabase SQL Editor (it adds the QR-ticket column), then reload this page.' });
      return null;
    }
    throw e;
  }
}
const COMP_CATEGORIES = ['Sponsor', 'Speaker', 'VIP', 'Media', 'Partner', 'Staff', 'Other'];
const ALLOWED_UPLOADS = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'application/pdf': 'pdf'
};

function safeName(name) {
  return String(name || 'file')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'file';
}

/* The post-event feedback email (used for the real send and for the admin test email). */
function feedbackEmail(link, first) {
  first = cleanName(first, 'there');
  return {
    html: '<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#1C1410"><div style="background:#E8342A;color:#FFF6E5;padding:22px;border-radius:16px 16px 0 0"><h1 style="margin:0">GAME TRIBE</h1></div><div style="border:2px solid #1C1410;border-top:0;padding:24px;border-radius:0 0 16px 16px"><p>Hi ' + first + ',</p><p>Thanks for being part of Game Tribe Fest. Your honest feedback helps us make the next one even better.</p><p><a href="' + link + '" style="display:inline-block;background:#E8342A;color:#fff;padding:12px 18px;border-radius:8px;font-weight:bold;text-decoration:none">Share feedback</a></p><p style="font-size:12px;color:#675f59">This link is personal and can be used once.</p></div></div>',
    text: 'Hi ' + first + ',\n\nThanks for being part of Game Tribe Fest. Please share your feedback: ' + link
  };
}

function validateContent(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return 'Content must be an object.';
  }
  if (JSON.stringify(content).length > 1500000) return 'Content is too large.';

  if (content.tickets !== undefined) {
    if (!Array.isArray(content.tickets) || content.tickets.length > 30) {
      return 'Tickets must be a list of at most 30 items.';
    }
    const seen = new Set();
    for (const t of content.tickets) {
      if (!t || !/^[a-z0-9_]{2,40}$/.test(t.id || '')) return 'Every ticket needs a valid id.';
      if (seen.has(t.id)) return 'Duplicate ticket id: ' + t.id;
      seen.add(t.id);
      if (typeof t.label !== 'string' || !t.label.trim()) return 'Every ticket needs a name.';
      if (!Number.isInteger(t.price) || t.price < 100 || t.price > 10000000) {
        return 'Ticket price for "' + t.label + '" must be a whole number of naira (100 or more).';
      }
      if (t.admits !== undefined && (!Number.isInteger(t.admits) || t.admits < 1 || t.admits > 20)) {
        return 'People admitted per ticket for "' + t.label + '" must be a whole number from 1 to 20.';
      }
      if (t.capacity !== undefined && (!Number.isInteger(t.capacity) || t.capacity < 0 || t.capacity > 100000)) {
        return 'Max tickets to sell for "' + t.label + '" must be a whole number (0 means no limit).';
      }
      if (t.wasPrice && (!Number.isInteger(t.wasPrice) || t.wasPrice <= t.price || t.wasPrice > 10000000)) {
        return 'Old price for "' + t.label + '" must be higher than the price, or left empty.';
      }
      if (String(t.badge || '').length > 30) return 'Badge for "' + t.label + '" is too long (30 characters).';
      if (t.features !== undefined && (!Array.isArray(t.features) || t.features.length > 20 || t.features.some((x) => !x || String(x.text || '').length > 80 || String(x.icon || '').length > 8))) {
        return '"' + t.label + '" can have up to 20 benefits of 80 characters each.';
      }
    }
  }
  if (content.ticketing !== undefined) {
    const q = content.ticketing && content.ticketing.maxQuantity;
    if (q !== undefined && q !== null && (!Number.isInteger(q) || q < 1 || q > 200)) {
      return 'Max tickets per order must be a whole number from 1 to 200.';
    }
    for (const [key, label] of [['capacityTotal', 'Total capacity'], ['showLeftBelow', 'Show "X left" below']]) {
      const v = content.ticketing && content.ticketing[key];
      if (v !== undefined && v !== null && (!Number.isInteger(v) || v < 0 || v > 100000)) {
        return label + ' must be a whole number (0 means off / no limit).';
      }
    }
  }
  const groups = content.sponsors && content.sponsors.groups;
  if (groups !== undefined) {
    if (!Array.isArray(groups) || groups.length > 20) return 'Categories must be a list of at most 20.';
    for (const g of groups) {
      if (!g || typeof g.title !== 'string' || !g.title.trim()) return 'Every category needs a name.';
      if (!Array.isArray(g.items) || g.items.length > 200) return 'Each category can hold at most 200 logos.';
    }
  }
  const pg = content.pages;
  if (pg !== undefined) {
    if (!pg || typeof pg !== 'object' || Array.isArray(pg)) return 'Pages content is invalid.';
    const arr = (v, max, label) => (v === undefined || (Array.isArray(v) && v.length <= max)) ? '' : label + ' must be a list of at most ' + max + ' items.';
    const checks = [
      arr(pg.faq && pg.faq.categories, 30, 'FAQ categories'),
      arr(pg.memories && pg.memories.years, 60, 'Memories years'),
      arr(pg.partner && pg.partner.packages, 8, 'Partner packages'),
      arr(pg.about && pg.about.pillars, 12, 'About pillars'),
      arr(pg.contact && pg.contact.cards, 12, 'Contact cards'),
      arr(pg.play && pg.play.steps, 8, 'Play steps'),
      arr(pg.play && pg.play.modes, 8, 'Play game modes')
    ];
    for (const c of checks) if (c) return c;
    for (const cat of (pg.faq && pg.faq.categories) || []) {
      if (!Array.isArray(cat.items) || cat.items.length > 100) return 'Each FAQ category can hold at most 100 questions.';
    }
    for (const y of (pg.memories && pg.memories.years) || []) {
      if (!Array.isArray(y.photos) || y.photos.length > 1500) return 'Each year can hold at most 1500 photos.';
      if (!Array.isArray(y.videos) || y.videos.length > 300) return 'Each year can hold at most 300 videos.';
    }
  }
  if (content.event && content.event.date && isNaN(new Date(content.event.date).getTime())) {
    return 'The event date is not a valid date.';
  }
  return '';
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const action = String((req.query && req.query.action) || '');

  try {
    if (!adminConfigured()) {
      return res.status(503).json({
        message: 'Admin is not set up yet. Add ADMIN_PASSWORD (8+ characters) in your Vercel environment variables.'
      });
    }

    /* ---- login / logout / session ---- */
    if (action === 'login' && req.method === 'POST') {
      const ip = sec.clientIp(req);
      if ((await sec.countEvents('login_fail', ip)) >= 10) {
        await sec.audit(req, '', '', 'login_blocked', 'too many failed attempts from this address');
        return res.status(429).json({ message: 'Too many attempts. Try again in 15 minutes.' });
      }
      const body = await readBody(req);
      const email = team.normEmail(body.email);

      /* One wrong attempt: remember it (stored in Supabase, so it counts across all servers), slow the reply down, and answer. */
      const fail = async (message, why, extra = {}) => {
        const fails = await sec.countEvents('login_fail', ip);
        await sec.addEvent('login_fail', ip);
        if (email) await sec.addEvent('login_fail_email', email);
        await sec.audit(req, email || 'Main admin', '', 'login_failed', why);
        await sec.sleep(sec.failDelayMs(fails));
        return res.status(401).json({ message, ...extra });
      };

      if (!email) {
        /* Main admin: password (and an authenticator code if 2-step login is on). */
        if (!passwordMatches(body.password)) {
          await sec.addEvent('owner_fail', 'all');
          if ((await sec.countEvents('owner_fail', 'all')) >= 10) {
            await sec.alertOnce('bruteforce', 'Repeated failed admin sign-ins',
              'There have been 10 or more failed sign-in attempts on your Game Tribe admin in the last 15 minutes. Latest one came from address ' + ip +
              '. If this was not you, change ADMIN_PASSWORD in Vercel (that also signs everyone out) and turn on 2-step login on the Security page.');
          }
          return fail('Wrong password.', 'wrong password');
        }
        const state = await sec.getSecurity();
        const needCode = Boolean(state.totp_enabled && state.totp_secret) && process.env.ADMIN_2FA_OFF !== 'true';
        if (needCode) {
          if (!body.code) return res.status(200).json({ needCode: true });
          if ((await sec.countEvents('totp_fail', 'owner')) >= 20) {
            return res.status(429).json({ message: 'Too many wrong codes. Try again in 15 minutes.', needCode: true });
          }
          const step = totp.verifyTotp(state.totp_secret, body.code, { lastStep: Number(state.totp_last_step) || 0 });
          if (!step) {
            await sec.addEvent('totp_fail', 'owner');
            return fail('That code is not right. Use the newest code from your authenticator app.', 'wrong 2-step code', { needCode: true });
          }
          await sec.patchSecurity({ totp_last_step: step });
        }
        res.setHeader('Set-Cookie', sessionCookie({ ep: Number(state.session_epoch) || 0 }));
        await sec.audit(req, 'Main admin', 'owner', 'login_ok', needCode ? 'with authenticator code' : '');
        return res.status(200).json({ ok: true, role: 'owner' });
      }

      /* Team member: email + password. */
      if (!supabaseConfigured()) {
        return res.status(503).json({ message: 'Supabase is not connected yet, so team logins are unavailable.' });
      }
      if ((await sec.countEvents('login_fail_email', email)) >= 8) {
        await sec.audit(req, email, '', 'login_blocked', 'too many failed attempts for this account');
        return res.status(429).json({ message: 'Too many attempts for this account. Try again in 15 minutes.' });
      }
      const member = await team.findByEmail(email);
      const active = Boolean(member && member.status === 'active' && !team.accessEnded(member));
      const good = await team.checkPassword(body.password, active ? member.password_hash : null);
      if (!active || !good) return fail('Wrong email or password.', 'wrong email or password');
      try { await team.touchLogin(member.id); } catch (e) { /* not important */ }
      const state = await sec.getSecurity();
      res.setHeader('Set-Cookie', sessionCookie({
        role: member.role, uid: member.id, name: member.name || member.email, email: member.email, ep: Number(state.session_epoch) || 0
      }));
      await sec.audit(req, member.email, member.role, 'login_ok');
      return res.status(200).json({ ok: true, role: member.role });
    }

    if (action === 'logout') {
      res.setHeader('Set-Cookie', clearCookie());
      return res.status(200).json({ ok: true });
    }

    /* ---- invite links (no login yet: the secret token is the proof) ---- */
    if (action === 'invite-info' && req.method === 'GET') {
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected yet.' });
      const ip = sec.clientIp(req);
      if ((await sec.countEvents('invite_fail', ip)) >= 10) return res.status(429).json({ message: 'Too many attempts. Try again in 15 minutes.' });
      let member = await team.findByInvite(req.query && req.query.token);
      if (team.accessEnded(member)) member = null;
      if (!member) {
        await sec.addEvent('invite_fail', ip);
        return res.status(404).json({ message: 'This invite link is invalid or has expired. Ask the main admin to send a new one.' });
      }
      return res.status(200).json({
        email: member.email, name: member.name || '', role: member.role,
        roleLabel: team.roleLabels(member.role), reset: member.status === 'active'
      });
    }

    if (action === 'invite-accept' && req.method === 'POST') {
      const ip = sec.clientIp(req);
      if ((await sec.countEvents('invite_fail', ip)) >= 10) return res.status(429).json({ message: 'Too many attempts. Try again in 15 minutes.' });
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected yet.' });
      const { token, password } = await readBody(req);
      if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
        return res.status(400).json({ message: 'Choose a password with at least 8 characters.' });
      }
      let member = await team.findByInvite(token);
      if (team.accessEnded(member)) member = null;
      if (!member) {
        await sec.addEvent('invite_fail', ip);
        await sec.audit(req, '', '', 'invite_failed', 'invalid or expired invite link used');
        return res.status(404).json({ message: 'This invite link is invalid or has expired. Ask the main admin to send a new one.' });
      }
      await team.activate(member.id, await team.hashPassword(password));
      const state = await sec.getSecurity();
      res.setHeader('Set-Cookie', sessionCookie({
        role: member.role, uid: member.id, name: member.name || member.email, email: member.email, ep: Number(state.session_epoch) || 0
      }));
      await sec.audit(req, member.email, member.role, member.status === 'active' ? 'password_reset' : 'invite_accepted');
      return res.status(200).json({ ok: true, role: member.role });
    }

    /* ---- everything below needs a valid session ---- */
    const session = getSession(req);
    if (!session) return res.status(401).json({ message: 'Please log in.' });

    /* "Sign out everywhere" ends every session created before the last time it was used. */
    const secState = await sec.getSecurity();
    if ((Number(session.ep) || 0) < Number(secState.session_epoch || 0)) {
      res.setHeader('Set-Cookie', clearCookie());
      return res.status(401).json({ message: 'You were signed out. Please log in again.' });
    }

    let role = session.role;
    let who = { name: 'Main admin', email: '' };
    if (role !== 'owner') {
      /* Team member: confirm they still exist, and use their CURRENT role,
         so removing someone or changing their role takes effect immediately. */
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected.' });
      const member = await team.getById(session.uid);
      if (!member || member.status !== 'active' || team.accessEnded(member)) {
        res.setHeader('Set-Cookie', clearCookie());
        return res.status(401).json({ message: 'Your access has been removed. Please contact the main admin.' });
      }
      role = member.role;
      who = { name: member.name || member.email, email: member.email };
    }
    if (!allowed(role, action)) {
      return res.status(403).json({ message: 'Your role does not have permission to do that.' });
    }

    if (action === 'me') {
      return res.status(200).json({ ok: true, role, name: who.name, email: who.email, supabase: supabaseConfigured() });
    }

    if (action === 'diagnose') {
      const checks = [];
      const add = (name, ok, detail) => checks.push({ name, ok, detail });
      const url = supabaseUrl();
      add('SUPABASE_URL is set', Boolean(url), url ? url : 'Missing. Add it in Vercel and redeploy.');
      if (url) {
        const host = url.replace(/^https?:\/\//, '');
        const wrong = /(^|\.)supabase\.com$/.test(host) || /^db\./.test(host) || /\.vercel\.app$/.test(host);
        add('SUPABASE_URL points at your Supabase project', !wrong,
          'Using ' + url + '. It should look like https://abcdefghijklmnop.supabase.co (Project Settings → API → Project URL), not the dashboard page, a db. address or your own website.');
      }
      add('SUPABASE_SERVICE_ROLE_KEY is set', Boolean((process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()), 'Needed to save content.');
      if (r2Configured()) {
        try {
          const ping = await r2Ping();
          add('Cloudflare R2 storage is reachable', ping.ok, ping.ok ? 'OK. New photos, videos and PDFs are saved to R2.' : 'R2 answered ' + ping.status + '. Check R2_ACCOUNT_ID, R2_BUCKET and that the API token has Object Read & Write on this bucket.');
        } catch (e) { add('Cloudflare R2 storage is reachable', false, e.message); }
      } else {
        add('SUPABASE_ANON_KEY is set', Boolean((process.env.SUPABASE_ANON_KEY || '').trim()), 'Needed for photo and video uploads (not needed once R2 is set up).');
      }
      if (supabaseConfigured()) {
        const tests = [
          ['Table site_content is reachable', '/rest/v1/site_content?select=key&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table ticket_sales is reachable', '/rest/v1/ticket_sales?select=reference&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table ticket_sales has the quantity and check-in columns', '/rest/v1/ticket_sales?select=quantity,admits_total,admitted_count,checked_in_at&limit=1', 'Run supabase/upgrade.sql in the SQL Editor (new sales are still saved without it, but quantities are not).'],
          ['Table checkin_log is reachable', '/rest/v1/checkin_log?select=id&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table team_members is reachable', '/rest/v1/team_members?select=id&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table rate_events is reachable (login protection)', '/rest/v1/rate_events?select=id&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table audit_log is reachable (activity log)', '/rest/v1/audit_log?select=id&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table admin_security is reachable (2-step login, sign-out-everywhere)', '/rest/v1/admin_security?select=id&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Column ticket_sales.qr_sent_at exists (needed to send QR tickets)', '/rest/v1/ticket_sales?select=qr_sent_at&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table error_log is reachable (error monitoring)', '/rest/v1/error_log?select=id&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Event separation is set up (event_id columns)', '/rest/v1/ticket_sales?select=event_id&limit=1', 'Run supabase/event-separation.sql in the SQL Editor.'],
          ['Table reservations is reachable (ticket holds)', '/rest/v1/reservations?select=id&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table waitlist is reachable', '/rest/v1/waitlist?select=id&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table announcements is reachable', '/rest/v1/announcements?select=id&limit=1', 'Run supabase/upgrade.sql in the SQL Editor.'],
          ['Table merch_products is reachable', '/rest/v1/merch_products?select=id&limit=1', 'Run supabase/commerce.sql in the SQL Editor.'],
          ['Merch colour and batch fields are ready', '/rest/v1/merch_products?select=colours,batch_id&limit=1', 'Run the latest supabase/commerce.sql in the SQL Editor.'],
          ['Table merch_orders is reachable', '/rest/v1/merch_orders?select=reference&limit=1', 'Run supabase/commerce.sql in the SQL Editor.'],
          ['Table advertising_leads is reachable', '/rest/v1/advertising_leads?select=id&limit=1', 'Run supabase/commerce.sql in the SQL Editor.'],
          ['Table ticket_coupons is reachable', '/rest/v1/ticket_coupons?select=code&limit=1', 'Run supabase/commerce.sql in the SQL Editor.'],
          ['Storage bucket "' + MEDIA_BUCKET + '" exists and is public', '/storage/v1/bucket/' + MEDIA_BUCKET, 'Run supabase/upgrade.sql, or create a public bucket with this name.']
        ];
        for (const [name, path, hint] of tests) {
          try {
            const data = await sb(path);
            if (path.indexOf('/storage/v1/bucket/') === 0) {
              if (data && data.public === true) add(name, true, 'OK');
              else add(name, false, 'The bucket exists but is PRIVATE, so uploaded photos cannot show on the website. In Supabase open Storage, choose site-media, Edit bucket, and turn on Public bucket (or run: update storage.buckets set public = true where id = \'site-media\';).');
            } else add(name, true, 'OK');
          } catch (e) { add(name, false, e.message + ' — ' + hint); }
        }
      }
      /* Has anything been published, and when? */
      if (supabaseConfigured()) {
        try {
          const rows = await sb('/rest/v1/site_content?key=eq.main&select=updated_at');
          if (rows && rows[0]) add('Published content found in the database', true, 'Last published: ' + rows[0].updated_at);
          else add('Published content found in the database', false, 'Nothing has been published yet. Make a change and click Publish changes.');
        } catch (e) { /* already reported above */ }
      }

      /* Is the LIVE homepage the new version that reads from the dashboard? */
      try {
        const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        const local = /^(localhost|127\.|\[::1\])/.test(host);
        const proto = String(req.headers['x-forwarded-proto'] || (local ? 'http' : 'https')).split(',')[0].trim();
        const page = await fetch(proto + '://' + host + '/', { headers: { 'Cache-Control': 'no-cache' } });
        const html = await page.text();
        const isNew = html.indexOf('/api/content') > -1 && html.indexOf('id="logoGroups"') > -1;
        add('Your live homepage is the new version', isNew,
          isNew ? 'OK (' + host + ')'
                : 'The homepage at ' + host + ' does NOT load content from the dashboard, so it is still the old index.html (or a different site is being served). Replace index.html with the one from the zip, redeploy, then hard-refresh.');
        if (isNew) {
          const api = await fetch(proto + '://' + host + '/api/content');
          const okJson = api.ok && /json/.test(api.headers.get('content-type') || '');
          add('Your homepage can reach /api/content', okJson, okJson ? 'OK' : 'Got HTTP ' + api.status + ' from /api/content on ' + host + '.');
        }
      } catch (e) {
        add('Your live homepage is the new version', false, 'Could not open the homepage to check it: ' + e.message);
      }

      return res.status(200).json({ checks, allOk: checks.every((c) => c.ok) });
    }

    if (action === 'content' && req.method === 'GET') {
      const live = await getContent();
      return res.status(200).json({ ...live, _rev: contentRev(live) });
    }

    if (action === 'save' && req.method === 'POST') {
      if (!supabaseConfigured()) {
        return res.status(503).json({ message: 'Supabase is not connected yet (see README step 2).' });
      }
      const reqBody = await readBody(req);
      let { content } = reqBody;
      const baseRev = content && typeof content === 'object' ? content._rev : '';
      if (content && typeof content === 'object') delete content._rev;
      if (baseRev && !reqBody.force && baseRev !== contentRev(await getContent())) {
        return res.status(409).json({ conflict: true, message: 'Someone else published changes after you opened this page.' });
      }
      if (role !== 'owner' && content && typeof content === 'object') {
        const live = await getContent();
        const mine = team.roleList(role);
        if (!mine.includes('content') && !mine.includes('manager')) content = { ...live, sponsors: content.sponsors };
        else for (const k of OWNER_KEYS) content[k] = live[k];
      }
      const problem = validateContent(content);
      if (problem) return res.status(400).json({ message: problem });
      /* Keep the event settings tidy: ids are letters, numbers and hyphens only. */
      const before = await currentEvent();
      const ce = content.currentEvent && typeof content.currentEvent === 'object' ? content.currentEvent : {};
      content.currentEvent = { id: slugEvent(ce.id, before.id), name: String(ce.name || '').trim().slice(0, 80) || 'Game Tribe Fest' };
      content.pastEvents = { items: ((((content.pastEvents || {}).items) || []).filter((x) => x && x.id)).slice(0, 40).map((x) => ({ id: slugEvent(x.id), name: String(x.name || '').trim().slice(0, 80) })) };
      await saveContent(content);
      if (content.currentEvent.id !== before.id) await sec.audit(req, who.name, role, 'event_switched', before.id + ' -> ' + content.currentEvent.id);
      await sec.audit(req, who.name, role, 'content_published');
      return res.status(200).json({ ok: true, savedAt: new Date().toISOString(), rev: contentRev(await getContent()) });
    }

    if (action === 'sign-upload' && req.method === 'POST') {
      if (!supabaseConfigured()) {
        return res.status(503).json({ message: 'Supabase is not connected yet (see README step 2).' });
      }
      const { filename, contentType, folder, size } = await readBody(req);
      const ext = ALLOWED_UPLOADS[contentType];
      if (size !== undefined && (!Number.isFinite(Number(size)) || Number(size) < 0 || Number(size) > MAX_UPLOAD_BYTES)) {
        return res.status(400).json({ message: 'That file is too large. The limit is 50 MB per file.' });
      }
      if (!ext) {
        return res.status(400).json({ message: 'That file type is not allowed. Use JPG, PNG, WEBP, GIF, MP4, WEBM, MOV or PDF.' });
      }
      const dir = ['images', 'videos', 'logos', 'files'].includes(folder) ? folder : 'images';
      const path = dir + '/' + Date.now().toString(36) + '-' +
        crypto.randomBytes(3).toString('hex') + '-' + safeName(filename) + '.' + ext;
      const signed = await createSignedUpload(path, contentType);
      return res.status(200).json({ ...signed, anonKey: process.env.SUPABASE_ANON_KEY || '' });
    }

    /* ================= ops pack: ticket transfers and refunds, vendor applications, checklist ================= */
    const OPS_MESSAGE = 'This needs one more database step. Run supabase/ops-pack.sql in the Supabase SQL Editor, then try again.';
    const REF_OK = /^[\w.\-=]{3,100}$/;
    const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const NAIRA = (n) => '₦' + Math.round(Number(n) || 0).toLocaleString('en-NG');

    async function logTicketChange(sale, kind, extra) {
      try {
        await sb('/rest/v1/ticket_changes', {
          method: 'POST',
          headers: { Prefer: 'return=minimal' },
          body: { event_id: sale.event_id || (await currentEventId()), reference: sale.reference, kind, by_name: who.name, by_role: role, ...extra }
        });
      } catch (e) { console.error('ticket_changes write failed (the change itself went through):', e.message); }
    }

    if (action === 'ticket-transfer') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      if (!(await opsReady())) return res.status(503).json({ message: OPS_MESSAGE });
      const b = await readBody(req);
      const reference = String(b.reference || '');
      if (!REF_OK.test(reference)) return res.status(400).json({ message: 'That ticket was not found.' });
      const sale = await gate.getSale(reference);
      if (!sale) return res.status(404).json({ message: 'That ticket was not found.' });
      if (sale.refunded_at) return res.status(400).json({ message: 'This ticket was refunded. Undo the refund first if you want to transfer it.' });
      if ((Number(sale.admitted_count) || 0) > 0) return res.status(400).json({ message: 'Some people from this ticket were already admitted, so it can no longer be transferred.' });
      const name = cleanName(b.name);
      const email = team.normEmail(b.email);
      const phone = cleanPhone(b.phone);
      if (!name || name.length < 2) return res.status(400).json({ message: 'Enter the new holder\u2019s name.' });
      if (!team.validEmail(email)) return res.status(400).json({ message: 'Enter the new holder\u2019s email address so they can receive the ticket.' });
      const reason = clip(b.reason, 300);
      const was = Number(sale.transfer_count) || 0;
      const rows = await sb('/rest/v1/ticket_sales?reference=eq.' + encodeURIComponent(reference) + '&transfer_count=eq.' + was, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: { name, email, phone: phone || null, transfer_count: was + 1 }
      });
      if (!rows || !rows.length) return res.status(409).json({ message: 'Someone just changed this ticket. Reload the page and try again.' });
      const updated = rows[0];
      await logTicketChange(sale, 'transfer', { from_name: sale.name, from_email: sale.email, from_phone: sale.phone, to_name: name, to_email: email, to_phone: phone || null, reason });
      let emailSent = false, emailError = '';
      try {
        await sendTicketsEmail({
          to: email, name, items: [itemFromSale(updated)], origin: siteOrigin(req),
          subject: 'Your Game Tribe ticket',
          intro: (sale.name ? sale.name + ' has' : 'A ticket has') + ' been transferred to you. Here is your ticket with its QR code. Any earlier QR code for this ticket no longer works.'
        });
        emailSent = true;
        await markQrSent([reference]);
      } catch (e) { emailError = String(e.message).slice(0, 140); }
      const oldEmail = team.normEmail(sale.email);
      if (b.notifyOld !== false && team.validEmail(oldEmail) && oldEmail !== email) {
        const first = String(sale.name || 'there').split(' ')[0];
        await sendMail(simpleMail({ to: oldEmail, subject: 'Your Game Tribe ticket was transferred', lines: [
          'Hi ' + first + ',',
          'Your Game Tribe ticket (reference ' + reference + ') has been transferred to another person. The QR code you received earlier no longer works.',
          'If you did not ask for this, please contact us straight away.'
        ] }));
      }
      await sec.audit(req, who.name, role, 'ticket_transferred', reference + ' · ' + (sale.name || '?') + ' → ' + name);
      return res.status(200).json({ ok: true, sale: updated, emailSent, emailError });
    }

    if (action === 'ticket-refund') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      if (!(await opsReady())) return res.status(503).json({ message: OPS_MESSAGE });
      const b = await readBody(req);
      const reference = String(b.reference || '');
      if (!REF_OK.test(reference)) return res.status(400).json({ message: 'That ticket was not found.' });
      const sale = await gate.getSale(reference);
      if (!sale) return res.status(404).json({ message: 'That ticket was not found.' });
      if (b.undo) {
        if (!sale.refunded_at) return res.status(400).json({ message: 'This ticket is not marked as refunded.' });
        const rows = await sb('/rest/v1/ticket_sales?reference=eq.' + encodeURIComponent(reference), { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { refunded_at: null, refund_reason: null, refund_amount: null } });
        await logTicketChange(sale, 'refund_undo', { amount: sale.refund_amount, reason: clip(b.reason, 300) || null });
        await sec.audit(req, who.name, role, 'refund_undone', reference);
        return res.status(200).json({ ok: true, sale: rows && rows[0] });
      }
      if (sale.refunded_at) return res.status(400).json({ message: 'This ticket is already marked as refunded.' });
      const admitted = Number(sale.admitted_count) || 0;
      if (admitted > 0) return res.status(400).json({ message: admitted + ' of ' + (Number(sale.admits_total) || 1) + ' people from this ticket were already admitted. Remove them from the admitted count first if the refund is right.' });
      const paid = Number(sale.amount) || 0;
      const amount = b.amount === '' || b.amount == null ? paid : Number(b.amount);
      if (!(amount >= 0) || amount > paid) return res.status(400).json({ message: 'The refund cannot be more than what was paid (' + NAIRA(paid) + ').' });
      const reason = clip(b.reason, 300);
      if (reason.length < 3) return res.status(400).json({ message: 'Add a short reason so the log makes sense later.' });
      const rows = await sb('/rest/v1/ticket_sales?reference=eq.' + encodeURIComponent(reference) + '&refunded_at=is.null', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { refunded_at: new Date().toISOString(), refund_reason: reason, refund_amount: amount } });
      if (!rows || !rows.length) return res.status(409).json({ message: 'Someone just changed this ticket. Reload the page and try again.' });
      await logTicketChange(sale, 'refund', { amount, reason });
      const to = team.normEmail(sale.email);
      let emailed = false;
      if (b.notify && team.validEmail(to)) {
        emailed = await sendMail(simpleMail({ to, subject: 'Your Game Tribe ticket was refunded', lines: [
          'Hi ' + String(sale.name || 'there').split(' ')[0] + ',',
          'A refund of ' + NAIRA(amount) + ' has been recorded for your Game Tribe ticket (reference ' + reference + '). The ticket is no longer valid.',
          'Refunds go back to the payment method you used and can take a few working days to show.'
        ] }));
      }
      await sec.audit(req, who.name, role, 'ticket_refunded', reference + ' · ' + NAIRA(amount) + ' · ' + reason);
      return res.status(200).json({ ok: true, sale: rows[0], emailed });
    }

    if (action === 'ticket-changes' && req.method === 'GET') {
      if (!(await opsReady())) return res.status(200).json({ changes: [], ready: false });
      const ref = String((req.query && req.query.reference) || '');
      let query = '/rest/v1/ticket_changes?select=*&order=created_at.desc&limit=300';
      if (ref) { if (!REF_OK.test(ref)) return res.status(400).json({ message: 'Bad reference.' }); query += '&reference=eq.' + encodeURIComponent(ref); }
      else query += await eventFilter(await pickEvent(req));
      return res.status(200).json({ changes: (await sb(query)) || [], ready: true });
    }

    /* ---- vendor applications ---- */
    if (action === 'vendors-list' && req.method === 'GET') {
      try {
        const rows = (await sb('/rest/v1/vendor_applications?select=*&order=created_at.desc&limit=1000' + (await eventFilter(await pickEvent(req))))) || [];
        return res.status(200).json({ vendors: rows, ready: true });
      } catch { return res.status(200).json({ vendors: [], ready: false, message: OPS_MESSAGE }); }
    }
    if (action === 'vendor-update' && req.method === 'POST') {
      const b = await readBody(req);
      const id = Number(b.id);
      if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Bad application.' });
      const found = (await sb('/rest/v1/vendor_applications?id=eq.' + id + '&select=*&limit=1')) || [];
      const row = found[0];
      if (!row) return res.status(404).json({ message: 'That application was not found.' });
      const patch = {};
      const status = b.status === undefined ? row.status : String(b.status);
      if (!['pending', 'approved', 'rejected'].includes(status)) return res.status(400).json({ message: 'Bad status.' });
      const changed = status !== row.status;
      if (changed) { patch.status = status; patch.decided_at = status === 'pending' ? null : new Date().toISOString(); patch.decided_by = status === 'pending' ? null : who.name; }
      if (b.paid !== undefined) patch.paid = Boolean(b.paid);
      if (b.amount_paid !== undefined) { const n = b.amount_paid === '' || b.amount_paid == null ? null : Number(b.amount_paid); if (n !== null && !(n >= 0)) return res.status(400).json({ message: 'Enter the amount paid as a number.' }); patch.amount_paid = n; }
      if (b.notes !== undefined) patch.notes = clip(b.notes, 1500) || null;
      if (!Object.keys(patch).length) return res.status(200).json({ ok: true, vendor: row });
      const rows = await sb('/rest/v1/vendor_applications?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: patch });
      let emailed = false;
      if (changed && b.notify !== false && (status === 'approved' || status === 'rejected') && team.validEmail(team.normEmail(row.email))) {
        const ev = await currentEvent();
        const note = clip(b.message, 1500);
        const first = String(row.contact_name || 'there').split(' ')[0];
        emailed = await sendMail(simpleMail({ to: team.normEmail(row.email), subject: status === 'approved' ? 'Your Game Tribe vendor application is approved' : 'About your Game Tribe vendor application', lines: status === 'approved'
          ? ['Hi ' + first + ',', 'Good news: your application for ' + (row.business || 'your business') + ' to be a vendor at ' + ev.name + ' has been approved' + (row.package ? ' (' + row.package + ')' : '') + '.', ...(note ? [note] : []), 'Reply to this email if you have any questions.']
          : ['Hi ' + first + ',', 'Thank you for applying to be a vendor at ' + ev.name + '. Unfortunately we cannot offer ' + (row.business || 'your business') + ' a space this time.', ...(note ? [note] : []), 'We would love to hear from you again for the next edition.'] }));
      }
      if (changed) await sec.audit(req, who.name, role, 'vendor_' + status, (row.business || '') + ' (#' + id + ')');
      return res.status(200).json({ ok: true, vendor: rows && rows[0], emailed });
    }
    if (action === 'vendor-delete' && req.method === 'POST') {
      const id = Number((await readBody(req)).id);
      if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Bad application.' });
      await sb('/rest/v1/vendor_applications?id=eq.' + id, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await sec.audit(req, who.name, role, 'vendor_deleted', '#' + id);
      return res.status(200).json({ ok: true });
    }

    /* ---- pre-event checklist ---- */
    if (action === 'checklist-list' && req.method === 'GET') {
      try {
        const rows = (await sb('/rest/v1/checklist_tasks?select=*&order=sort.asc,id.asc&limit=2000' + (await eventFilter(await pickEvent(req))))) || [];
        return res.status(200).json({ tasks: rows, ready: true });
      } catch { return res.status(200).json({ tasks: [], ready: false, message: OPS_MESSAGE }); }
    }
    if (action === 'checklist-save' && req.method === 'POST') {
      const b = await readBody(req);
      const title = clip(b.title, 200);
      if (title.length < 2) return res.status(400).json({ message: 'Give the task a title.' });
      const status = ['todo', 'doing', 'done'].includes(b.status) ? b.status : 'todo';
      const due = /^\d{4}-\d{2}-\d{2}$/.test(String(b.due_date || '')) ? String(b.due_date) : null;
      const fields = { area: clip(b.area, 60) || 'General', title, owner: clip(b.owner, 80) || null, due_date: due, status, notes: clip(b.notes, 1000) || null, done_at: status === 'done' ? new Date().toISOString() : null };
      try {
        if (b.id) {
          const id = Number(b.id);
          if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Bad task.' });
          const prev = ((await sb('/rest/v1/checklist_tasks?id=eq.' + id + '&select=status,done_at&limit=1')) || [])[0];
          if (prev && prev.status === 'done' && status === 'done') fields.done_at = prev.done_at || fields.done_at;
          const rows = await sb('/rest/v1/checklist_tasks?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: fields });
          return res.status(200).json({ ok: true, task: rows && rows[0] });
        }
        const rows = await sb('/rest/v1/checklist_tasks', { method: 'POST', headers: { Prefer: 'return=representation' }, body: await eventStamp({ ...fields, sort: Date.now() % 2000000000 }, await pickEvent(req)) });
        return res.status(200).json({ ok: true, task: rows && rows[0] });
      } catch (e) { return res.status(503).json({ message: OPS_MESSAGE }); }
    }
    if (action === 'checklist-delete' && req.method === 'POST') {
      const id = Number((await readBody(req)).id);
      if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Bad task.' });
      await sb('/rest/v1/checklist_tasks?id=eq.' + id, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      return res.status(200).json({ ok: true });
    }
    if (action === 'checklist-seed' && req.method === 'POST') {
      const evt = await pickEvent(req);
      const plan = [
        ['Venue & permits', ['Confirm venue booking and payment', 'Get approvals and permits needed for the venue', 'Site visit and layout plan', 'Power supply and backup generator']],
        ['Sound, stage & tech', ['Book sound and lighting', 'Stage layout and screens', 'Test tournament setups and consoles', 'Internet connection for live results']],
        ['Security & safety', ['Brief the security team', 'Plan entry lanes and crowd control', 'Fire extinguishers and clear emergency exits', 'Lost-and-found desk']],
        ['Medical', ['Book medics or a first-aid post', 'Stock first-aid kit and drinking water']],
        ['Tickets & gate', ['Test QR scanning on every gate phone', 'Train gate volunteers', 'Print a backup attendee list', 'Prepare wristbands or tags']],
        ['Vendors & sponsors', ['Confirm vendor stand map and allocations', 'Confirm sponsor banners and deliverables', 'Send sponsors their results report']],
        ['Media & content', ['Book photographers and videographer', 'Publish the event schedule', 'Post countdown content on social media']],
        ['Team & volunteers', ['Volunteer roster and roles', 'Team briefing meeting', 'Meals and transport for the team']],
        ['After the event', ['Send feedback invitations', 'Publish photos and highlights', 'Pay vendors and suppliers', 'Team debrief']]
      ];
      let n = 0;
      const rows = [];
      for (const [area, titles] of plan) for (const title of titles) rows.push({ area, title, status: 'todo', sort: 1000 + n++ });
      try {
        await sb('/rest/v1/checklist_tasks', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: await eventStamp(rows, evt) });
      } catch { return res.status(503).json({ message: OPS_MESSAGE }); }
      await sec.audit(req, who.name, role, 'checklist_seeded', evt + ' · ' + rows.length + ' tasks');
      return res.status(200).json({ ok: true, added: rows.length });
    }
    if (action === 'checklist-copy' && req.method === 'POST') {
      const from = slugEvent((await readBody(req)).from, '');
      const to = await pickEvent(req);
      if (!from || from === to) return res.status(400).json({ message: 'Choose a different event to copy from.' });
      try {
        const old = (await sb('/rest/v1/checklist_tasks?select=area,title,owner,notes,sort&event_id=eq.' + encodeURIComponent(from) + '&order=sort.asc,id.asc&limit=2000')) || [];
        if (!old.length) return res.status(400).json({ message: 'That event has no checklist to copy.' });
        await sb('/rest/v1/checklist_tasks', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: await eventStamp(old.map((t) => ({ area: t.area, title: t.title, owner: t.owner, notes: t.notes, sort: t.sort, status: 'todo' })), to) });
        await sec.audit(req, who.name, role, 'checklist_copied', from + ' → ' + to + ' · ' + old.length + ' tasks');
        return res.status(200).json({ ok: true, added: old.length });
      } catch { return res.status(503).json({ message: OPS_MESSAGE }); }
    }

    /* ---- numbers for the sponsor page ("Fill from event data" button) ---- */
    if (action === 'proof-numbers' && req.method === 'GET') {
      const evt = await pickEvent(req);
      const all = await listSales({ event: evt });
      const sales = all.filter((s) => !s.refunded_at);
      const sum = (f) => sales.reduce((t, s) => t + f(s), 0);
      let photos = 0, vendors = 0;
      try { photos = ((await sb('/rest/v1/photo_submissions?select=id&status=eq.approved' + (await eventFilter(evt)) + '&limit=5000')) || []).length; } catch { /* none yet */ }
      try { vendors = ((await sb('/rest/v1/vendor_applications?select=id&status=eq.approved' + (await eventFilter(evt)) + '&limit=2000')) || []).length; } catch { /* none yet */ }
      const content = await getContent();
      const sponsors = ((content.sponsors && content.sponsors.groups) || []).reduce((t, g) => t + ((g && g.items) || []).filter((i) => i && (i.name || i.image)).length, 0);
      return res.status(200).json({ event: evt, tickets: sum((s) => Number(s.quantity) || 1), people: sum((s) => Number(s.admits_total) || 1), admitted: sum((s) => Number(s.admitted_count) || 0), photos, vendors, sponsors });
    }

    /* ---- team colours ---- */
    if (action === 'colors-assign' && req.method === 'POST') {
      try {
        return res.status(200).json({ ok: true, ...(await assignMissingColors(await pickEvent(req))) });
      } catch (e) { return res.status(400).json({ message: e.message || 'Could not assign colours.' }); }
    }
    if (action === 'ticket-color' && req.method === 'POST') {
      const b = await readBody(req);
      const reference = String(b.reference || '');
      if (!REF_OK.test(reference)) return res.status(400).json({ message: 'That ticket was not found.' });
      if (!(await colorsReady())) return res.status(503).json({ message: OPS_MESSAGE });
      const settings = await teamColorSettings();
      const pick = settings.items.find((i) => i.name.toLowerCase() === String(b.color || '').trim().toLowerCase());
      if (!pick) return res.status(400).json({ message: 'Choose one of the colours set for this event.' });
      const sale = await gate.getSale(reference);
      if (!sale) return res.status(404).json({ message: 'That ticket was not found.' });
      const rows = await sb('/rest/v1/ticket_sales?reference=eq.' + encodeURIComponent(reference), { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { team_color: pick.name, team_color_hex: pick.hex } });
      if (await opsReady()) await logTicketChange(sale, 'color', { reason: 'Team colour: ' + (sale.team_color || 'none') + ' → ' + pick.name });
      await sec.audit(req, who.name, role, 'team_color_changed', reference + ' · ' + (sale.team_color || 'none') + ' → ' + pick.name);
      return res.status(200).json({ ok: true, sale: rows && rows[0] });
    }

    if (action === 'events' && req.method === 'GET') {
      return res.status(200).json(await listEvents());
    }

    if (action === 'sales' && req.method === 'GET') {
      if (!supabaseConfigured()) return res.status(200).json({ sales: [], configured: false, role });
      const eventId = await pickEvent(req);
      const sales = await listSales({ event: eventId });
      /* role is included so an open dashboard notices a role change without a reload */
      const capacityTotal = Number(((await getContent()).ticketing || {}).capacityTotal) || 0;
      return res.status(200).json({ sales: role === 'owner' ? sales : sales.map(hideMoney), configured: true, role, capacityTotal, financial: role === 'owner', event: eventId });
    }

    if (action === 'reports' && req.method === 'GET') {
      const allSales = await listSales({ event: await pickEvent(req) });
      const sales = allSales.filter((sale) => !sale.refunded_at);   /* refunded tickets are not income */
      const refunded = allSales.filter((sale) => sale.refunded_at);
      const orders = (await sb('/rest/v1/merch_orders?status=in.(paid,ready,collected)&select=amount,status,items,paid_at&limit=5000')) || [];
      const ticketRevenue = sales.reduce((sum, sale) => sum + Number(sale.amount || 0), 0);
      const merchRevenue = orders.reduce((sum, order) => sum + Number(order.amount || 0), 0);
      const couponStats = Object.values(sales.reduce((out, sale) => { const code = sale.coupon_code; if (!code) return out; const row = out[code] || (out[code] = { code, orders: 0, tickets: 0, revenue: 0 }); row.orders += 1; row.tickets += Number(sale.quantity || 0); row.revenue += Number(sale.amount || 0); return out; }, {})).sort((a, b) => b.orders - a.orders).map((row) => (role === 'owner' ? row : { code: row.code, orders: row.orders, tickets: row.tickets }));
      const couponUse = sales.reduce((out, sale) => { const key = sale.coupon_code || 'No coupon'; out[key] = (out[key] || 0) + 1; return out; }, {});
      const products = {};
      orders.forEach((order) => (order.items || []).forEach((item) => { const key = item.name || item.id || 'Product'; products[key] = (products[key] || 0) + Number(item.quantity || 0); }));
      if (role !== 'owner') couponStats.forEach((c) => delete c.revenue);
      return res.status(200).json({ financial: role === 'owner', ...(role === 'owner' ? { ticketRevenue, merchRevenue } : {}), ticketOrders: sales.length, ...(role === 'owner' ? { refundedOrders: refunded.length, refundedAmount: refunded.reduce((t, sale) => t + Number(sale.refund_amount || 0), 0) } : {}), merchOrders: orders.length, couponStats, coupons: Object.entries(couponUse).map(([name, uses]) => ({ name, uses })).sort((a, b) => b.uses - a.uses), products: Object.entries(products).map(([name, quantity]) => ({ name, quantity })).sort((a, b) => b.quantity - a.quantity) });
    }
    if (action === 'funnel' && req.method === 'GET') {
      const events = await readEvents(30);
      const sales = await listSales({ event: 'all' });   /* a 30-day view by date, so it covers every event */
      const days = {};
      const touch = (day) => days[day] || (days[day] = { day, view: 0, session: 0, checkout_start: 0, merch_checkout: 0, ticket_open: 0, ticket_details: 0, ticket_pay: 0, paid: 0 });
      events.rows.forEach((row) => { if (row && row.event) touch(row.day)[row.event] = Number(row.count) || 0; });
      const since = lagosDay(Date.now() - 29 * 86400000);
      sales.forEach((sale) => { const day = lagosDay(new Date(sale.paid_at || sale.created_at || Date.now()).getTime()); if (day >= since) touch(day).paid += 1; });
      const list = Object.values(days).sort((a, b) => (a.day < b.day ? -1 : 1));
      const totals = list.reduce((t, d) => { Object.keys(d).forEach((k) => { if (k !== 'day') t[k] = (t[k] || 0) + d[k]; }); return t; }, { view: 0, session: 0, checkout_start: 0, merch_checkout: 0, ticket_open: 0, ticket_details: 0, ticket_pay: 0, paid: 0 });
      return res.status(200).json({ configured: events.configured, days: list, totals });
    }
    if (action === 'abandoned-list' && req.method === 'GET') {
      try {
        const eid = (await currentEvent()).id;
        const old = new Date(Date.now() - 30 * 60 * 1000).toISOString(), recent = new Date(Date.now() - 7 * 86400000).toISOString();
        const leads = (await sb('/rest/v1/checkout_leads?select=email,name,ticket_type,quantity,created_at&reminded_at=is.null&event_id=eq.' + encodeURIComponent(eid) + '&created_at=lt.' + encodeURIComponent(old) + '&created_at=gte.' + encodeURIComponent(recent) + '&order=created_at.desc&limit=500')) || [];
        const sales = await listSales();
        const bought = new Map();
        sales.forEach((s) => { const e = String(s.email || '').toLowerCase(); const t = Date.parse(s.created_at || s.paid_at || 0); if (e && t > (bought.get(e) || 0)) bought.set(e, t); });
        const seen = new Set(), out = [];
        for (const l of leads) {
          if (seen.has(l.email)) continue; seen.add(l.email);
          if ((bought.get(l.email) || 0) > Date.parse(l.created_at) - 60000) continue;
          out.push(l);
        }
        return res.status(200).json({ ready: true, leads: out });
      } catch (e) {
        return res.status(200).json({ ready: false, leads: [] });
      }
    }
    if (action === 'abandoned-remind' && req.method === 'POST') {
      if (!(await sec.allow('abandoned-remind', who.name || 'team', 10, 3600 * 1000))) return res.status(429).json({ message: 'Please wait before sending more reminders.' });
      const body = await readBody(req);
      const emails = [...new Set((Array.isArray(body.emails) ? body.emails : []).map((e) => team.normEmail(e)).filter((e) => team.validEmail(e)))].slice(0, 100);
      if (!emails.length) return res.status(400).json({ message: 'Choose who to remind.' });
      const content = await getContent(), eventName = (content.currentEvent && content.currentEvent.name) || 'Game Tribe Fest';
      const origin = siteOrigin(req);
      let sent = 0, failed = 0;
      for (const email of emails) {
        const lead = ((await sb('/rest/v1/checkout_leads?select=name&reminded_at=is.null&email=eq.' + encodeURIComponent(email) + '&order=created_at.desc&limit=1')) || [])[0];
        if (!lead) continue;
        const first = String(lead.name || '').split(' ')[0] || 'there';
        const ok = await sendMail(simpleMail({ to: email, subject: 'Your ' + eventName + ' tickets are waiting', lines: ['Hi ' + first + ',', 'You started getting tickets for ' + eventName + ' but did not finish. Your tickets are not being held, so grab them while they are still available:', origin + '/?tickets=1', 'If you already sorted this out, please ignore this email. See you there!'] }));
        if (ok) { sent += 1; await sb('/rest/v1/checkout_leads?email=eq.' + encodeURIComponent(email) + '&reminded_at=is.null', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { reminded_at: new Date().toISOString() } }); } else failed += 1;
      }
      await sec.audit(req, who.name, role, 'abandoned_reminders', sent + ' sent, ' + failed + ' failed');
      return res.status(200).json({ ok: true, sent, failed });
    }
    if (action === 'backup-send' && req.method === 'POST') {
      if (!(await sec.allow('backup-send', 'owner', 6, 3600 * 1000))) return res.status(429).json({ message: 'Please wait before requesting another backup.' });
      const body = await readBody(req);
      const to = body.to ? team.normEmail(body.to) : '';
      if (body.to && !team.validEmail(to)) return res.status(400).json({ message: 'Enter a valid email address.' });
      const result = await sendBackup({ to, reason: 'manual' });
      if (!result.ok) return res.status(503).json({ message: result.message });
      await sec.audit(req, who.name, role, 'backup_sent', result.to);
      return res.status(200).json({ ok: true, to: result.to, counts: result.counts });
    }
    if (action === 'photos-list' && req.method === 'GET') {
      try {
        const rows = (await sb('/rest/v1/photo_submissions?select=id,path,caption,uploader_name,status,created_at&order=created_at.desc&limit=300' + (await eventFilter(await pickEvent(req))))) || [];
        return res.status(200).json({ configured: true, photos: rows });
      } catch { return res.status(200).json({ configured: false, photos: [] }); }
    }
    if (action === 'photo-review' && req.method === 'POST') {
      const body = await readBody(req);
      const id = String(body.id || '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ message: 'Unknown photo.' });
      const rows = (await sb('/rest/v1/photo_submissions?id=eq.' + id + '&select=id,path&limit=1')) || [];
      if (!rows[0]) return res.status(404).json({ message: 'That photo no longer exists.' });
      if (body.decision === 'approve') {
        await sb('/rest/v1/photo_submissions?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { status: 'approved', reviewed_at: new Date().toISOString() } });
      } else if (body.decision === 'remove') {
        await deleteMedia(rows[0].path);
        await sb('/rest/v1/photo_submissions?id=eq.' + id, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      } else return res.status(400).json({ message: 'Choose approve or remove.' });
      await sec.audit(req, who.name, role, 'photo_' + body.decision, id);
      return res.status(200).json({ ok: true });
    }
    if (action === 'feedback-list' && req.method === 'GET') {
      const feedback = (await sb('/rest/v1/attendee_feedback?select=reference,rating,favourite,improvements,recommend,submitted_at,created_at&order=submitted_at.desc&limit=1000' + (await eventFilter(await pickEvent(req))))) || [];
      return res.status(200).json({ feedback });
    }
    if (action === 'feedback-test' && req.method === 'POST') {
      const body = await readBody(req);
      const to = team.normEmail(body.to);
      if (!team.validEmail(to)) return res.status(400).json({ message: 'Enter a valid email address to send the test to.' });
      if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) return res.status(503).json({ message: 'Email is not configured yet (RESEND_API_KEY and RESEND_FROM_EMAIL).' });
      if (!(await sec.allow('feedback-test', 'owner', 10, 3600 * 1000))) return res.status(429).json({ message: 'That is enough tests for now. Try again in an hour.' });
      const mail = feedbackEmail(siteOrigin(req) + '/feedback?t=preview', cleanName(who.name, 'there').split(' ')[0]);
      const response = await fetch(process.env.RESEND_API_URL || 'https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: process.env.RESEND_FROM_EMAIL, to: [to], subject: '[TEST] How was Game Tribe Fest?', html: mail.html, text: mail.text }) });
      if (!response.ok) return res.status(502).json({ message: 'The email provider could not send the test email. Check your Resend settings.' });
      await sec.audit(req, who.name, role, 'feedback_test_sent', to);
      return res.status(200).json({ ok: true, to });
    }
    if (action === 'feedback-send' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.confirm !== 'SEND') return res.status(400).json({ message: 'Confirm this post-event email before sending.' });
      if (!process.env.RESEND_API_KEY || !process.env.RESEND_FROM_EMAIL) return res.status(503).json({ message: 'Email is not configured yet.' });
      const eventId = await pickEvent(req);
      const sales = await listSales({ event: eventId });
      const origin = siteOrigin(req);
      const messages = [];
      for (const sale of sales.slice(0, 2000)) {
        const token = crypto.randomBytes(24).toString('base64url');
        const rows = await sb('/rest/v1/attendee_feedback?on_conflict=reference', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: await eventStamp({ reference: sale.reference, token }, sale.event_id || eventId) });
        const record = rows && rows[0];
        if (!record || !sale.email) continue;
        const link = origin + '/feedback?t=' + encodeURIComponent(record.token);
        const first = cleanName(sale.name, 'there').split(' ')[0];
        const mail = feedbackEmail(link, first);
        messages.push({ from: process.env.RESEND_FROM_EMAIL, to: [sale.email], subject: 'How was Game Tribe Fest?', html: mail.html, text: mail.text });
      }
      let sent = 0;
      for (let i = 0; i < messages.length; i += 100) {
        const response = await fetch('https://api.resend.com/emails/batch', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': 'feedback-' + Date.now() + '-' + i }, body: JSON.stringify(messages.slice(i, i + 100)) });
        if (!response.ok) throw new Error('Email provider could not send the feedback invitations.');
        sent += Math.min(100, messages.length - i);
      }
      await sec.audit(req, who.name, role, 'feedback_invitations_sent', String(sent));
      return res.status(200).json({ ok: true, sent });
    }

    if (action === 'merch-products' && req.method === 'GET') {
      const products = (await sb('/rest/v1/merch_products?select=*&order=created_at.asc')) || [];
      return res.status(200).json({ products });
    }
    if (action === 'merch-orders' && req.method === 'GET') {
      const orders = (await sb('/rest/v1/merch_orders?select=*&order=created_at.desc&limit=1000')) || [];
      return res.status(200).json({ orders: role === 'owner' ? orders : orders.map(hideMoney), financial: role === 'owner' });
    }
    if (action === 'merch-product-save' && req.method === 'POST') {
      const body = await readBody(req), product = body.product || {};
      const id = String(product.id || '').trim().toLowerCase();
      const name = String(product.name || '').trim().slice(0, 100);
      const description = String(product.description || '').trim().slice(0, 500);
      const category = String(product.category || '').trim().slice(0, 60) || 'Other';
      const image = String(product.image || '').trim().slice(0, 1000);
      const price = Number(product.price), stock = Number(product.stock);
      const variants = Array.isArray(product.variants) ? product.variants.slice(0, 100).map((variant) => ({
        colour: String(variant.colour || '').trim().slice(0, 40), size: String(variant.size || '').trim().slice(0, 20), stock: Number(variant.stock),
        hex: /^#[0-9a-fA-F]{6}$/.test(String(variant.hex || '')) ? String(variant.hex).toLowerCase() : ''
      })).filter((variant) => variant.colour && variant.size && Number.isInteger(variant.stock) && variant.stock >= 0) : [];
      if (Array.isArray(product.variants) && product.variants.length !== variants.length) return res.status(400).json({ message: 'Each product option needs a colour, size and whole-number stock of 0 or more.' });
      const colours = variants.length ? [...new Set(variants.map((variant) => variant.colour))] : (Array.isArray(product.colours) ? [...new Set(product.colours.map((colour) => String(colour).trim().slice(0, 40)).filter(Boolean))].slice(0, 20) : []);
      const batchId = String(product.batchId || '').trim().slice(0, 60) || ('GTM-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase());
      const lowStockThreshold = Number(product.lowStockThreshold);
      if (!/^[a-z0-9][a-z0-9_-]{1,59}$/.test(id) || !name || !Number.isInteger(price) || price < 100 || !Number.isInteger(stock) || stock < 0 || !Number.isInteger(lowStockThreshold) || lowStockThreshold < 0) return res.status(400).json({ message: 'Every product needs a valid ID, name, whole-naira price, and stock values of 0 or more.' });
      const rows = await sb('/rest/v1/merch_products?on_conflict=id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: { id, name, description, category, image, price, stock, colours, variants, batch_id: batchId, low_stock_threshold: lowStockThreshold, active: Boolean(product.active), updated_at: new Date().toISOString() } });
      await sec.audit(req, who.name, role, 'merch_product_saved', id + ' · ' + name);
      return res.status(200).json({ product: rows && rows[0] });
    }
    if (action === 'merch-product-disable' && req.method === 'POST') {
      const body = await readBody(req), id = String(body.id || '').trim();
      await sb('/rest/v1/merch_products?id=eq.' + encodeURIComponent(id), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { active: false, updated_at: new Date().toISOString() } });
      await sec.audit(req, who.name, role, 'merch_product_disabled', id);
      return res.status(200).json({ ok: true });
    }
    if (action === 'merch-order-status' && req.method === 'POST') {
      const body = await readBody(req), reference = String(body.reference || '').trim(), status = String(body.status || '');
      if (!['ready', 'collected'].includes(status)) return res.status(400).json({ message: 'Orders can only be marked ready or collected here. Paid status is set by Paystack.' });
      const patch = status === 'collected' ? { status, collected_at: new Date().toISOString(), picked_up_by: who.name } : { status };
      await sb('/rest/v1/merch_orders?reference=eq.' + encodeURIComponent(reference) + '&status=in.(paid,ready)', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: patch });
      await sec.audit(req, who.name, role, 'merch_order_' + status, reference);
      return res.status(200).json({ ok: true });
    }
    if (action === 'merch-pickup-scan' && req.method === 'POST') {
      const body = await readBody(req);
      const raw = String(body.code || '').trim();
      const reference = referenceFromPayload(raw) || (/^GTM-[A-Z0-9-]{4,100}$/i.test(raw) ? raw.toUpperCase() : '');
      const pickupCode = /^GTP-[A-Z0-9-]{4,100}$/i.test(raw) ? raw.toUpperCase() : '';
      if (!reference && !pickupCode) return res.status(400).json({ message: 'Scan a Game Tribe merch QR code, pickup code or order reference.' });
      const query = reference ? 'reference=eq.' + encodeURIComponent(reference) : 'pickup_code=eq.' + encodeURIComponent(pickupCode);
      const rows = await sb('/rest/v1/merch_orders?' + query + '&select=*&limit=1');
      const order = rows && rows[0];
      if (!order) return res.status(404).json({ message: 'That merch order was not found.' });
      if (order.status === 'collected') return res.status(409).json({ message: 'This order was already collected' + (order.collected_at ? ' on ' + fmtTime(order.collected_at) : '') + '.', order });
      if (!['paid', 'ready'].includes(order.status)) return res.status(409).json({ message: 'This order is not paid yet.', order });
      const updated = await sb('/rest/v1/merch_orders?reference=eq.' + encodeURIComponent(order.reference) + '&status=in.(paid,ready)', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { status: 'collected', collected_at: new Date().toISOString(), picked_up_by: who.name } });
      await sec.audit(req, who.name, role, 'merch_order_collected', order.reference + ' · QR pickup');
      const collected = (updated && updated[0]) || order;
      return res.status(200).json({ ok: true, order: role === 'owner' ? collected : hideMoney(collected) });
    }
    if (action === 'coupon-list' && req.method === 'GET') {
      const coupons = (await sb('/rest/v1/ticket_coupons?select=*&order=created_at.desc&limit=1000')) || [];
      let sales = [];
      try { sales = (await sb('/rest/v1/ticket_sales?select=coupon_code&coupon_code=not.is.null' + (await eventFilter(await pickEvent(req))) + '&limit=5000')) || []; } catch (error) { console.error('COUPON USAGE LOOKUP ERROR:', error.message); }
      const usage = sales.reduce((out, sale) => { const code = String(sale.coupon_code || '').toUpperCase(); if (code) out[code] = (out[code] || 0) + 1; return out; }, {});
      return res.status(200).json({ coupons: coupons.map((coupon) => ({ ...coupon, uses: usage[String(coupon.code || '').toUpperCase()] || 0 })) });
    }
    if (action === 'coupon-save' && req.method === 'POST') {
      const body = await readBody(req);
      const code = String(body.code || '').trim().toUpperCase();
      const name = String(body.name || '').trim().slice(0, 120);
      const finalPrice = Number(body.finalPrice);
      const ticketTypes = Array.isArray(body.ticketTypes) ? [...new Set(body.ticketTypes.map((value) => String(value).trim()).filter(Boolean))].slice(0, 40) : [];
      const allTickets = (await getContent()).tickets || [];
      const known = new Set(allTickets.map((ticket) => ticket.id));
      if (!/^[A-Z0-9_-]{2,32}$/.test(code) || name.length < 2 || !Number.isInteger(finalPrice) || finalPrice < 0) return res.status(400).json({ message: 'Enter a code, display name and a whole-naira final price of ₦0 or more.' });
      if (ticketTypes.some((type) => !known.has(type))) return res.status(400).json({ message: 'One of the selected ticket types no longer exists.' });
      const applicable = allTickets.filter((ticket) => !ticketTypes.length || ticketTypes.includes(ticket.id));
      if (!applicable.length || applicable.some((ticket) => finalPrice > Number(ticket.price))) return res.status(400).json({ message: 'The final price cannot be higher than any ticket this coupon applies to. Choose specific ticket types or lower the price.' });
      const date = (value) => value ? new Date(value) : null;
      const starts = date(body.startsAt), expires = date(body.expiresAt);
      const maxUses = Number(body.maxUses || 0), perEmailLimit = Number(body.perEmailLimit || 0);
      if ((starts && Number.isNaN(starts.getTime())) || (expires && Number.isNaN(expires.getTime())) || (starts && expires && starts >= expires) || !Number.isInteger(maxUses) || maxUses < 0 || !Number.isInteger(perEmailLimit) || perEmailLimit < 0) return res.status(400).json({ message: 'Check the coupon dates and usage limits.' });
      const rows = await sb('/rest/v1/ticket_coupons?on_conflict=code', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' }, body: { code, name, final_price: finalPrice, ticket_types: ticketTypes, active: Boolean(body.active), starts_at: starts && starts.toISOString(), expires_at: expires && expires.toISOString(), max_uses: maxUses, per_email_limit: perEmailLimit, updated_at: new Date().toISOString() } });
      await sec.audit(req, who.name, role, 'coupon_saved', code + ' · ₦' + finalPrice);
      return res.status(200).json({ coupon: rows && rows[0] });
    }
    if (action === 'coupon-delete' && req.method === 'POST') {
      const body = await readBody(req), code = String(body.code || '').trim().toUpperCase();
      if (!/^[A-Z0-9_-]{2,32}$/.test(code)) return res.status(400).json({ message: 'Invalid coupon code.' });
      await sb('/rest/v1/ticket_coupons?code=eq.' + encodeURIComponent(code), { method: 'DELETE' });
      await sec.audit(req, who.name, role, 'coupon_deleted', code);
      return res.status(200).json({ ok: true });
    }
    if (action === 'advertising-leads' && req.method === 'GET') {
      const leads = (await sb('/rest/v1/advertising_leads?select=*&order=created_at.desc&limit=1000')) || [];
      return res.status(200).json({ leads });
    }
    if (action === 'advertising-lead-status' && req.method === 'POST') {
      const body = await readBody(req), id = Number(body.id), status = String(body.status || '');
      if (!Number.isInteger(id) || !['new', 'contacted', 'closed'].includes(status)) return res.status(400).json({ message: 'Choose a valid lead status.' });
      await sb('/rest/v1/advertising_leads?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { status } });
      await sec.audit(req, who.name, role, 'advertising_lead_' + status, String(id));
      return res.status(200).json({ ok: true });
    }

    /* ---- security page (main admin only) ---- */
    if (action === 'security-status' && req.method === 'GET') {
      const state = await sec.getSecurity();
      return res.status(200).json({
        tablesReady: supabaseConfigured() && !state.unavailable,
        totpEnabled: Boolean(state.totp_enabled && state.totp_secret),
        totpPending: Boolean(state.totp_secret && !state.totp_enabled),
        twoFactorOverride: process.env.ADMIN_2FA_OFF === 'true',
        captcha: Boolean(process.env.TURNSTILE_SECRET_KEY && process.env.TURNSTILE_SITE_KEY),
        alerts: Boolean(process.env.RESEND_API_KEY && (process.env.ALERT_EMAIL || process.env.CONTACT_TO_EMAIL))
      });
    }

    if (action === 'audit-list' && req.method === 'GET') {
      if (!supabaseConfigured()) return res.status(200).json({ log: [], configured: false });
      try {
        return res.status(200).json({ log: await sec.listAudit(100), configured: true });
      } catch (e) {
        return res.status(200).json({ log: [], configured: true, missingTable: true });
      }
    }

    if (action === 'sessions-revoke' && req.method === 'POST') {
      const ep = await sec.bumpEpoch();
      res.setHeader('Set-Cookie', sessionCookie({ ep }));
      await sec.audit(req, who.name, role, 'sessions_revoked', 'everyone else was signed out');
      return res.status(200).json({ ok: true });
    }

    if (action.indexOf('totp-') === 0) {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected yet.' });
      const body = await readBody(req);
      const state = await sec.getSecurity();
      if (state.unavailable) return res.status(503).json({ message: 'Run supabase/upgrade.sql in the Supabase SQL Editor first (it creates the security tables).' });

      if (action === 'totp-setup') {
        if (state.totp_enabled) return res.status(409).json({ message: '2-step login is already on. Turn it off first if you want to set it up again.' });
        const secret = totp.newSecret();
        await sec.patchSecurity({ totp_secret: secret, totp_enabled: false, totp_last_step: 0 });
        return res.status(200).json({
          secret: totp.groupSecret(secret),
          uri: totp.otpauthUri({ secret, account: 'Main admin', issuer: 'Game Tribe Admin' })
        });
      }

      if (action === 'totp-enable') {
        if (!state.totp_secret || state.totp_enabled) return res.status(400).json({ message: 'Start the setup first.' });
        const step = totp.verifyTotp(state.totp_secret, body.code, {});
        if (!step) return res.status(400).json({ message: 'That code is not right. Check the newest code in your app and try again.' });
        const ep = Date.now();
        await sec.patchSecurity({ totp_enabled: true, totp_last_step: step, session_epoch: ep });
        res.setHeader('Set-Cookie', sessionCookie({ ep }));
        await sec.audit(req, who.name, role, '2step_enabled', 'all other sessions were signed out');
        return res.status(200).json({ ok: true });
      }

      if (action === 'totp-disable') {
        if (!state.totp_enabled) return res.status(400).json({ message: '2-step login is not on.' });
        /* Turning it off needs the password AND a current code, so a stolen session alone cannot do it. */
        const step = passwordMatches(body.password) ? totp.verifyTotp(state.totp_secret, body.code, { lastStep: Number(state.totp_last_step) || 0 }) : 0;
        if (!step) {
          await sec.addEvent('login_fail', sec.clientIp(req));
          await sec.audit(req, who.name, role, '2step_disable_failed', 'wrong password or code');
          return res.status(401).json({ message: 'The password or code was not right.' });
        }
        const ep = Date.now();
        await sec.patchSecurity({ totp_enabled: false, totp_secret: null, totp_last_step: 0, session_epoch: ep });
        res.setHeader('Set-Cookie', sessionCookie({ ep }));
        await sec.audit(req, who.name, role, '2step_disabled', 'all other sessions were signed out');
        await sec.alertOwner('2-step login was turned off', '2-step login for the Game Tribe admin was just turned off. If this was not you, change ADMIN_PASSWORD in Vercel immediately.');
        return res.status(200).json({ ok: true });
      }
    }

    /* ---- site health (main admin only) ---- */
    if (action === 'health-check' && req.method === 'GET') {
      const health = await runHealthChecks();
      return res.status(200).json({ ...health, errors: await listErrors(30), tokenSet: Boolean(process.env.HEALTH_TOKEN), origin: siteOrigin(req) });
    }

    /* ---- compare Paystack with the saved sales (main admin only) ---- */
    if (action === 'reconcile' && req.method === 'GET') {
      if (!process.env.PAYSTACK_SECRET_KEY) return res.status(503).json({ message: 'PAYSTACK_SECRET_KEY is not set on the server.' });
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected yet.' });
      const days = Math.min(60, Math.max(1, parseInt(req.query && req.query.days, 10) || 7));
      let found;
      try {
        found = await paystack.listSuccessful({
          from: new Date(Date.now() - days * 86400 * 1000).toISOString(),
          to: new Date(Date.now() + 3600 * 1000).toISOString()
        });
      } catch (e) {
        return res.status(502).json({ message: 'Could not read from Paystack. ' + e.message });
      }
      const saved = new Set((await listSales({ event: 'all' })).map((r) => r.reference));
      const tickets = await getTicketMap();
      const missing = [];
      for (const tx of found.transactions) {
        if (saved.has(tx.reference)) continue;
        const c = tx.customer || {};
        const item = {
          reference: tx.reference,
          paidAt: tx.paid_at || tx.created_at || '',
          amount: Number(tx.amount) / 100,
          currency: tx.currency,
          channel: tx.channel || '',
          name: buyerName(tx),
          email: c.email || '',
          phone: c.phone || '',
          ticketType: tx.metadata.ticket_type || '',
          quantity: Number(tx.metadata.quantity) || 1
        };
        const purchase = await checkPurchase(tx, tickets);
        if (purchase.ok && item.email) {
          missing.push({ ...item, state: 'ready', ticketLabel: purchase.ticket.label, quantity: purchase.quantity, admitsTotal: purchase.admitsTotal });
        } else {
          missing.push({
            ...item,
            state: 'review',
            reason: purchase.ok ? 'Paystack has no email address for this buyer, so no ticket email can be sent.' : explainRejection(tx, tickets, purchase)
          });
        }
      }
      return res.status(200).json({
        days,
        checked: found.transactions.length,
        saved: found.transactions.length - missing.length,
        truncated: found.truncated,
        missing,
        tickets: Object.keys(tickets).map((id) => ({ id, label: tickets[id].label, price: tickets[id].amount, admits: tickets[id].admits }))
      });
    }

    if (action === 'reconcile-import') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected yet.' });
      const body = await readBody(req);
      const reference = body.reference;
      if (typeof reference !== 'string' || !/^[\w.\-=]{3,100}$/.test(reference)) {
        return res.status(400).json({ message: 'Invalid payment reference.' });
      }
      /* Never trust the browser: ask Paystack again, and only act on a successful payment. */
      let tx;
      try { tx = await paystack.verifyTransaction(reference); } catch (e) {
        return res.status(502).json({ message: 'Could not confirm this payment with Paystack. ' + e.message });
      }
      if (!tx || tx.status !== 'success') return res.status(400).json({ message: 'Paystack does not show this payment as successful.' });
      if (tx.currency !== 'NGN') return res.status(400).json({ message: 'This payment was not made in Naira.' });
      if (await gate.getSale(tx.reference)) return res.status(409).json({ message: 'This payment is already saved.', already: true });

      const tickets = await getTicketMap();
      let purchase;
      if (body.ticketType) {
        /* Manual choice by the main admin (for payments that did not match automatically). */
        const ticket = tickets[body.ticketType];
        const qty = body.quantity === undefined ? 1 : Number(body.quantity);
        if (!ticket) return res.status(400).json({ message: 'Choose a ticket type.' });
        if (!Number.isInteger(qty) || qty < 1 || qty > HARD_MAX_QUANTITY) return res.status(400).json({ message: 'Choose a quantity from 1 to ' + HARD_MAX_QUANTITY + '.' });
        const per = ticket.admits || 1;
        purchase = { ok: true, ticketType: body.ticketType, ticket, quantity: qty, totalNaira: Number(tx.amount) / 100, admitsPerUnit: per, admitsTotal: per * qty };
      } else {
        purchase = await checkPurchase(tx, tickets);
        if (!purchase.ok) return res.status(400).json({ message: purchase.message + ' Choose the ticket type to import it by hand.' });
      }
      const c = tx.customer || {};
      const name = buyerName(tx);
      await recordSale({
        reference: tx.reference,
        ticket_number: ticketNumberFor(tx.reference),
        name,
        email: c.email,
        phone: cleanPhone(c.phone),
        ...saleFields(purchase),
        paid_at: tx.paid_at,
        source: 'recovered',
        email_sent: false
      }, { strict: true });
      await checkOvercapacity();

      let emailSent = false;
      let emailError = '';
      if (body.sendEmail !== false && c.email) {
        try {
          await sendTicketEmail({ email: c.email, name, ticket: purchase.ticket, reference: tx.reference, quantity: purchase.quantity, admitsTotal: purchase.admitsTotal, origin: siteOrigin(req) });
          await recordSale({ reference: tx.reference, email_sent: true, qr_sent_at: new Date().toISOString() });
          emailSent = true;
        } catch (e) {
          emailError = e.message;
          console.error('RECOVERY EMAIL ERROR:', e.message);
        }
      }
      await sec.audit(req, who.name, role, 'payment_imported', tx.reference + ' · ' + name + ' · ' + purchase.quantity + ' × ' + purchase.ticket.label);
      return res.status(200).json({ ok: true, emailSent, emailError, name, ticket: purchase.ticket.label, quantity: purchase.quantity });
    }

    /* ---- complimentary tickets (main admin only) ---- */
    if (action === 'comp-issue') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected yet.' });
      const body = await readBody(req);
      const name = cleanName(body.name, '');
      const email = team.normEmail(body.email);
      const people = Number(body.people);
      if (!name) return res.status(400).json({ message: 'Enter the guest\'s name.' });
      if (email && !team.validEmail(email)) return res.status(400).json({ message: 'That email address does not look right.' });
      if (!COMP_CATEGORIES.includes(body.category)) return res.status(400).json({ message: 'Choose who this pass is for.' });
      if (!Number.isInteger(people) || people < 1 || people > 50) return res.status(400).json({ message: 'People admitted must be from 1 to 50.' });
      const rid = /^[a-z0-9]{8,24}$/i.test(String(body.requestId || '')) ? String(body.requestId) : crypto.randomBytes(6).toString('hex');
      const reference = 'GT-COMP-' + rid;
      const origin = siteOrigin(req);
      if (await gate.getSale(reference)) {
        /* the same form submitted twice: do nothing the second time */
        return res.status(200).json({ ok: true, duplicate: true, reference, ticketLink: ticketLink(origin, reference), emailSent: false });
      }
      const label = 'Complimentary — ' + body.category;
      await recordSale({
        reference, ticket_number: ticketNumberFor(reference), name, email: email || undefined, phone: cleanPhone(body.phone),
        ticket_type: 'complimentary', ticket_label: label, amount: 0, quantity: 1, unit_price: 0,
        admits_per_unit: people, admits_total: people, paid_at: new Date().toISOString(), source: 'complimentary', email_sent: false
      }, { strict: true });
      await sec.audit(req, who.name, role, 'comp_issued', name + ' · ' + body.category + ' · ' + people + (people === 1 ? ' person' : ' people'));
      await checkOvercapacity();
      let emailSent = false;
      let emailError = '';
      if (email && body.sendEmail !== false) {
        try {
          await sendTicketEmail({ email, name, ticket: { label }, reference, quantity: 1, admitsTotal: people, complimentary: true, origin });
          await recordSale({ reference, email_sent: true, qr_sent_at: new Date().toISOString() });
          emailSent = true;
        } catch (e) { emailError = e.message; console.error('COMP EMAIL ERROR:', e.message); }
      }
      return res.status(200).json({ ok: true, reference, ticketLink: ticketLink(origin, reference), emailSent, emailError, name, people });
    }

    if (action === 'comp-delete') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      const { reference } = await readBody(req);
      const sale = typeof reference === 'string' && reference.length <= 100 ? await gate.getSale(reference) : null;
      if (!sale) return res.status(404).json({ message: 'That ticket was not found.' });
      if (sale.source !== 'complimentary') return res.status(400).json({ message: 'Only complimentary passes can be deleted here. Paid tickets stay on record.' });
      if ((Number(sale.admitted_count) || 0) > 0) return res.status(409).json({ message: 'This pass has already been used at the gate, so it cannot be deleted.' });
      await sb('/rest/v1/ticket_sales?reference=eq.' + encodeURIComponent(reference), { method: 'DELETE' });
      await sec.audit(req, who.name, role, 'comp_deleted', sale.name + ' · ' + reference);
      return res.status(200).json({ ok: true });
    }

    /* ---- resend ONE ticket (with its QR) to the address on file ---- */
    if (action === 'ticket-resend') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      const { reference } = await readBody(req);
      const sale = typeof reference === 'string' && reference.length <= 100 ? await gate.getSale(reference) : null;
      if (!sale) return res.status(404).json({ message: 'That ticket was not found.' });
      if (!team.validEmail(team.normEmail(sale.email))) return res.status(400).json({ message: 'This ticket has no email address on file. Use "Free ticket" style link sharing or contact the buyer.' });
      if (!(await sec.allow('ticket-resend', reference, 3, 3600 * 1000))) return res.status(429).json({ message: 'This ticket was already re-sent a few times in the last hour. Please wait, or ask the buyer to check their spam folder.' });
      try {
        await sendTicketsEmail({
          to: sale.email, name: sale.name || 'there', items: [itemFromSale(sale)], origin: siteOrigin(req),
          subject: 'Your Game Tribe ticket (resent)', intro: 'Here is your Game Tribe ticket again, with its QR code. Your reference number has not changed.'
        });
      } catch (e) {
        return res.status(502).json({ message: 'The email could not be sent. ' + String(e.message).slice(0, 120) });
      }
      await markQrSent([sale.reference]);
      await sec.audit(req, who.name, role, 'ticket_resent', sale.reference + ' → ' + sale.email);
      return res.status(200).json({ ok: true, to: sale.email });
    }

    /* ---- send QR tickets to everyone who already bought (main admin only) ---- */
    if (action.indexOf('qr-resend-') === 0) {
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected yet.' });
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      const body = await readBody(req);

      if (action === 'qr-resend-preview') {
        if (!qrr.MODES[body.mode]) return res.status(400).json({ message: 'Choose who to send to.' });
        const list = await qrRecipientsOrExplain(body.mode, res);
        if (!list) return;
        return res.status(200).json({
          people: list.length,
          tickets: list.reduce((n, r) => n + r.refs.length, 0),
          sample: list.slice(0, 5).map((r) => r.email),
          tooMany: list.length > ann.MAX_RECIPIENTS
        });
      }

      if (action === 'qr-resend-create') {
        if (!qrr.MODES[body.mode]) return res.status(400).json({ message: 'Choose who to send to.' });
        if (!(await sec.allow('qr-create', 'owner', 6, 3600 * 1000))) return res.status(429).json({ message: 'You have started several sends in the last hour. Please wait a while.' });
        const list = await qrRecipientsOrExplain(body.mode, res);
        if (!list) return;
        if (!list.length) return res.status(400).json({ message: 'Nobody to send to: everyone has already been sent a QR ticket.' });
        if (list.length > ann.MAX_RECIPIENTS) return res.status(400).json({ message: 'That is more than ' + ann.MAX_RECIPIENTS + ' people. Contact your developer for a bigger send.' });
        const rows = await sb('/rest/v1/announcements', {
          method: 'POST', headers: { Prefer: 'return=representation' },
          body: { created_by: who.name, subject: 'QR tickets: ' + qrr.MODES[body.mode], body: qrr.QR_SUBJECT, audience: 'qr_tickets', recipients: list, total: list.length }
        });
        await sec.audit(req, who.name, role, 'qr_resend_created', list.length + ' people (' + body.mode + ')');
        return res.status(200).json({ ok: true, id: rows[0].id, total: list.length });
      }

      if (action === 'qr-resend-send') {
        const id = Number(body.id);
        if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Unknown send.' });
        const found = (await sb('/rest/v1/announcements?select=*&id=eq.' + id + '&audience=eq.qr_tickets&limit=1')) || [];
        const row = found[0];
        if (!row) return res.status(404).json({ message: 'That send was not found.' });
        const progress = (r, extra = {}) => ({ id: r.id, total: r.total, next_index: r.next_index, sent_count: r.sent_count, failed_count: r.failed_count, status: r.status, errors: r.errors, ...extra });
        if (row.status === 'done') return res.status(200).json(progress(row));
        const start = Number(row.next_index) || 0;
        const chunk = (row.recipients || []).slice(start, start + qrr.QR_CHUNK);
        if (!chunk.length) {
          const done = await sb('/rest/v1/announcements?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { status: 'done' } });
          return res.status(200).json(progress(done[0] || row));
        }
        /* claim this batch first, so two open tabs can never email the same person twice */
        const claimed = await sb('/rest/v1/announcements?id=eq.' + id + '&next_index=eq.' + start, {
          method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { next_index: start + chunk.length, status: 'sending' }
        });
        if (!claimed || !claimed.length) return res.status(200).json(progress(row));

        const origin = siteOrigin(req);
        const spacing = process.env.QR_SPACING_MS !== undefined ? Number(process.env.QR_SPACING_MS) || 0 : 600;
        let sent = 0; let failed = 0; let processed = 0; let quota = false;
        const errors = [];
        for (let i = 0; i < chunk.length; i++) {
          let outcome = 'sent';
          try {
            await qrr.sendQrTickets(chunk[i], { origin });
          } catch (e) {
            if (qrr.isRateLimit(e)) {
              await sec.sleep(1200);
              try { await qrr.sendQrTickets(chunk[i], { origin }); } catch (e2) { outcome = qrr.isQuotaError(e2) ? 'quota' : 'failed'; if (outcome === 'failed') errors.push(chunk[i].email + ': ' + String(e2.message).slice(0, 100)); }
            } else if (qrr.isQuotaError(e)) {
              outcome = 'quota';
            } else {
              outcome = 'failed';
              errors.push(chunk[i].email + ': ' + String(e.message).slice(0, 100));
            }
          }
          if (outcome === 'quota') { quota = true; break; }
          if (outcome === 'sent') sent++; else failed++;
          processed++;
          if (i < chunk.length - 1) await sec.sleep(spacing);
        }
        const finished = !quota && start + processed >= row.total;
        const joined = ((row.errors ? row.errors + '\n' : '') + errors.join('\n')).slice(0, 1500) || null;
        const updated = await sb('/rest/v1/announcements?id=eq.' + id, {
          method: 'PATCH', headers: { Prefer: 'return=representation' },
          body: {
            next_index: start + processed, sent_count: (Number(row.sent_count) || 0) + sent, failed_count: (Number(row.failed_count) || 0) + failed,
            errors: quota ? ((joined ? joined + '\n' : '') + 'Your email provider says the daily sending limit is used up. Nothing is lost: press Resume later (tomorrow on a free Resend plan).').slice(0, 1500) : joined,
            status: quota ? 'paused' : (finished ? 'done' : 'sending')
          }
        });
        if (finished) await sec.audit(req, who.name, role, 'qr_resend_finished', 'sent ' + (updated[0] ? updated[0].sent_count : '?') + ' of ' + row.total);
        if (quota) await sec.audit(req, who.name, role, 'qr_resend_paused', 'email limit reached after ' + (start + processed) + ' of ' + row.total);
        return res.status(200).json(progress(updated[0] || row, { paused: quota }));
      }
    }

    /* ---- announcements + waitlist (main admin only) ---- */
    if (action.indexOf('announce-') === 0 || action.indexOf('waitlist-') === 0) {
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected yet.' });
      if (action === 'waitlist-list' && req.method === 'GET') {
        const rows = (await sb('/rest/v1/waitlist?select=id,created_at,name,email,phone,ticket_type,quantity,notified_at&order=id.asc&limit=2000' + (await eventFilter(await pickEvent(req))))) || [];
        return res.status(200).json({ waitlist: rows });
      }
      if (action === 'announce-list' && req.method === 'GET') {
        const rows = (await sb('/rest/v1/announcements?select=id,created_at,created_by,subject,audience,total,next_index,sent_count,failed_count,status,scheduled_for&order=id.desc&limit=10')) || [];
        return res.status(200).json({ announcements: rows, audiences: ann.AUDIENCES, resendReady: Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL) });
      }
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      const body = await readBody(req);

      if (action === 'waitlist-remove') {
        const id = Number(body.id);
        if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Unknown entry.' });
        await sb('/rest/v1/waitlist?id=eq.' + id, { method: 'DELETE' });
        return res.status(200).json({ ok: true });
      }
      if (action === 'announce-preview') {
        if (!ann.AUDIENCES[body.audience]) return res.status(400).json({ message: 'Choose who to send to.' });
        const list = await ann.recipientsFor(body.audience);
        return res.status(200).json({
          count: list.length,
          sample: list.slice(0, 5).map((r) => r.email),
          withPhone: list.filter((r) => r.phone).length,
          phones: body.withPhones ? list.filter((r) => r.phone).map((r) => ({ name: r.name, phone: r.phone })) : undefined,
          tooMany: list.length > ann.MAX_RECIPIENTS
        });
      }
      const subject = String(body.subject || '').trim();
      const text = String(body.body || '').trim();
      const needsText = action === 'announce-test' || action === 'announce-create';
      if (needsText && (subject.length < 3 || subject.length > 150)) return res.status(400).json({ message: 'The subject must be 3 to 150 characters.' });
      if (needsText && (text.length < 5 || text.length > 5000)) return res.status(400).json({ message: 'The message must be 5 to 5000 characters.' });

      if (action === 'announce-test') {
        const to = team.normEmail(body.to) || team.normEmail(process.env.ALERT_EMAIL || process.env.CONTACT_TO_EMAIL);
        if (!team.validEmail(to)) return res.status(400).json({ message: 'Enter the email address to send the test to.' });
        if (!(await sec.allow('announce-test', 'owner', 10, 3600 * 1000))) return res.status(429).json({ message: 'That is enough tests for now. Try again in an hour.' });
        await ann.sendTest({ to, subject, body: text, audience: body.audience });
        return res.status(200).json({ ok: true, to });
      }
      if (action === 'announce-create') {
        if (!ann.AUDIENCES[body.audience]) return res.status(400).json({ message: 'Choose who to send to.' });
        if (!(await sec.allow('announce-create', 'owner', 6, 3600 * 1000))) return res.status(429).json({ message: 'You have created several announcements in the last hour. Please wait a while.' });
        const list = await ann.recipientsFor(body.audience);
        if (!list.length) return res.status(400).json({ message: 'Nobody to send to yet.' });
        if (list.length > ann.MAX_RECIPIENTS) return res.status(400).json({ message: 'That is more than ' + ann.MAX_RECIPIENTS + ' people. Contact your developer for a bigger send.' });
        const scheduled = body.scheduledFor ? new Date(body.scheduledFor) : null;
        if (scheduled && (Number.isNaN(scheduled.getTime()) || scheduled.getTime() <= Date.now() + 60 * 1000)) return res.status(400).json({ message: 'Choose a scheduled time at least one minute from now, or leave it empty to send now.' });
        const rows = await sb('/rest/v1/announcements', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: { created_by: who.name, subject, body: text, audience: body.audience, recipients: list.map((r) => ({ email: r.email, name: r.name })), total: list.length, status: scheduled ? 'scheduled' : 'sending', scheduled_for: scheduled && scheduled.toISOString(), started_at: scheduled ? null : new Date().toISOString() }
        });
        await sec.audit(req, who.name, role, 'announcement_created', subject + ' → ' + list.length + ' people (' + body.audience + ')' + (scheduled ? ' scheduled' : ''));
        return res.status(200).json({ ok: true, id: rows[0].id, total: list.length, scheduled: Boolean(scheduled) });
      }
      if (action === 'announce-send') {
        const id = Number(body.id);
        if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Unknown announcement.' });
        const found = (await sb('/rest/v1/announcements?select=*&id=eq.' + id + '&limit=1')) || [];
        const row = found[0];
        if (!row) return res.status(404).json({ message: 'That announcement was not found.' });
        if (row.audience === 'qr_tickets') return res.status(400).json({ message: 'This is a QR ticket send. Use the QR tickets section to continue it.' });
        const progress = (r) => ({ id: r.id, total: r.total, next_index: r.next_index, sent_count: r.sent_count, failed_count: r.failed_count, status: r.status, errors: r.errors });
        if (row.status !== 'sending') return res.status(200).json(progress(row));
        const start = Number(row.next_index) || 0;
        const chunk = (row.recipients || []).slice(start, start + ann.CHUNK);
        if (!chunk.length) {
          const done = await sb('/rest/v1/announcements?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { status: 'done' } });
          return res.status(200).json(progress(done[0] || row));
        }
        /* Claim this chunk first; if another tab claimed it already, do nothing (nobody gets two emails). */
        const claimed = await sb('/rest/v1/announcements?id=eq.' + id + '&next_index=eq.' + start, {
          method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { next_index: start + chunk.length }
        });
        if (!claimed || !claimed.length) return res.status(200).json(progress(row));
        let result;
        try {
          result = await ann.sendChunk({ recipients: chunk, subject: row.subject, body: row.body, audience: row.audience, idempotencyKey: 'ann-' + id + '-' + start });
        } catch (e) {
          result = { sent: 0, failed: chunk.length, errors: [e.message] };
        }
        const finished = start + chunk.length >= row.total;
        const errors = ((row.errors ? row.errors + '\n' : '') + result.errors.join('\n')).slice(0, 1500) || null;
        const updated = await sb('/rest/v1/announcements?id=eq.' + id, {
          method: 'PATCH', headers: { Prefer: 'return=representation' },
          body: { sent_count: (Number(row.sent_count) || 0) + result.sent, failed_count: (Number(row.failed_count) || 0) + result.failed, errors, status: finished ? 'done' : 'sending' }
        });
        if (finished) {
          await sec.audit(req, who.name, role, 'announcement_sent', row.subject + ' · sent ' + (updated[0] ? updated[0].sent_count : '?') + ' of ' + row.total);
          if (row.audience === 'waitlist') {
            for (const r of row.recipients || []) {
              try { await sb('/rest/v1/waitlist?email=eq.' + encodeURIComponent(r.email), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { notified_at: new Date().toISOString() } }); } catch (e) { /* best effort */ }
            }
          }
        }
        return res.status(200).json(progress(updated[0] || row));
      }
    }

    /* ---- gate scanner: a scanned QR code -> the ticket (signature checked) ---- */
    if (action === 'ticket-scan' && req.method === 'GET') {
      const parsed = parsePayload(req.query && req.query.code);
      if (!parsed) return res.status(400).json({ message: 'That QR code is not a Game Tribe ticket.' });
      const found = await gate.getSale(parsed.reference);
      if (!found) return res.status(404).json({ message: 'That ticket is not in the system.' });
      const version = Number(found.transfer_count) || 0;
      if (!macMatches(parsed.reference, parsed.mac, version)) {
        const retired = Array.from({ length: version }, (_, v) => v).some((v) => macMatches(parsed.reference, parsed.mac, v));
        return res.status(retired ? 409 : 400).json({ message: retired ? 'This QR code was replaced when the ticket was transferred to someone else. Ask for the new ticket.' : 'That QR code is not a Game Tribe ticket.' });
      }
      if (found.refunded_at) return res.status(409).json({ message: 'This ticket was refunded and is no longer valid.' });
      const other = await otherEvent(found);
      if (other) return res.status(409).json({ message: 'This ticket is for an earlier event (' + other.id + '), not ' + other.now.name + '.', wrongEvent: true });
      return res.status(200).json({ sale: role === 'owner' ? found : hideMoney(found) });
    }

    /* ---- gate check-in ---- */
    if (action === 'checkin' || action === 'checkin-undo') {
      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      const { reference, count } = await readBody(req);
      const n = Number(count);
      if (typeof reference !== 'string' || !reference || reference.length > 100 || !Number.isInteger(n) || n < 1 || n > 1000) {
        return res.status(400).json({ message: 'Choose how many people to ' + (action === 'checkin' ? 'admit' : 'remove') + '.' });
      }
      if (action === 'checkin') {
        const other = await otherEvent(await gate.getSale(reference));
        if (other) return res.status(409).json({ message: 'This ticket is for an earlier event (' + other.id + '), not ' + other.now.name + '.', wrongEvent: true });
      }
      const result = action === 'checkin'
        ? await gate.admit(reference, n, who.name, role)
        : await gate.undo(reference, n, who.name, role);
      if (result.ok) {
        if (action === 'checkin-undo') await sec.audit(req, who.name, role, 'checkin_undone', reference + ' · removed ' + n);
        return res.status(200).json({ ok: true, sale: role === 'owner' ? result.sale : hideMoney(result.sale) });
      }

      const sale = result.sale;
      if (result.error === 'not_found') return res.status(404).json({ message: 'That ticket was not found.' });
      if (result.error === 'refunded') return res.status(409).json({ message: 'This ticket was refunded and cannot be admitted.', sale: role === 'owner' ? sale : hideMoney(sale) });
      if (result.error === 'too_many') {
        const total = Number(sale.admits_total) || 1;
        const done = Number(sale.admitted_count) || 0;
        const last = sale.checked_in_at ? ' Last let in ' + fmtTime(sale.checked_in_at) + (sale.checked_in_by ? ' by ' + sale.checked_in_by : '') + '.' : '';
        return res.status(409).json({
          message: done >= total
            ? 'ALREADY USED. All ' + total + ' ' + (total === 1 ? 'person has' : 'people have') + ' already been let in.' + last
            : 'Only ' + (total - done) + ' of ' + total + ' can still be let in (' + done + ' already in).' + last,
          sale: role === 'owner' ? sale : hideMoney(sale)
        });
      }
      if (result.error === 'nothing_to_undo') {
        return res.status(409).json({ message: 'Only ' + (Number(sale.admitted_count) || 0) + ' have been let in, so that many cannot be removed.', sale: role === 'owner' ? sale : hideMoney(sale) });
      }
      return res.status(409).json({
        message: 'Another gate device updated this ticket at the same moment. Check the new count and try again.',
        sale: role === 'owner' ? sale : hideMoney(sale)
      });
    }

    if (action === 'checkin-log' && req.method === 'GET') {
      const reference = String((req.query && req.query.reference) || '');
      if (!reference || reference.length > 100) return res.status(400).json({ message: 'Reference required.' });
      return res.status(200).json({ log: await gate.getLog(reference) });
    }

    /* ---- team (main admin only) ---- */
    if (action.indexOf('team-') === 0) {
      if (!supabaseConfigured()) return res.status(503).json({ message: 'Supabase is not connected yet.' });

      if (action === 'team-list' && req.method === 'GET') {
        return res.status(200).json({ members: await team.listMembers(), roles: team.ROLES });
      }

      if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed.' });
      const body = await readBody(req);

      const deliver = async (member, invite, reset) => {
        const link = siteOrigin(req) + '/admin?invite=' + invite.token;
        let emailSent = false;
        let emailError = '';
        try {
          await team.sendInviteEmail({ to: member.email, name: member.name, role: member.role, link, reset });
          emailSent = true;
        } catch (e) {
          emailError = e.message;
          console.error('INVITE EMAIL ERROR:', e.message);
        }
        return { link, emailSent, emailError };
      };

      if (action === 'team-invite') {
        const email = team.normEmail(body.email);
        const name = String(body.name || '').trim().slice(0, 80);
        if (!team.validEmail(email)) return res.status(400).json({ message: 'Enter a valid email address.' });
        const roles = team.cleanRoles(body.role);
        if (!roles) return res.status(400).json({ message: 'Choose at least one role.' });
        const accessEnds = team.cleanDate(body.accessEnds);
        const invite = team.newInvite();
        let member = await team.findByEmail(email);
        if (member && member.status === 'active') {
          return res.status(409).json({ message: email + ' is already on the team.' });
        }
        if (member) {
          member = await team.setInvite(member.id, invite, { role: roles, name: name || member.name, access_ends: accessEnds });
        } else {
          member = await team.createMember({ email, name, role: roles, invite, accessEnds });
        }
        const out = await deliver(member, invite, false);
        await sec.audit(req, who.name, role, 'team_invited', email + ' as ' + roles);
        return res.status(200).json({ ok: true, ...out });
      }

      if (!team.isMemberId(body.id)) return res.status(400).json({ message: 'Unknown team member.' });
      const member = await team.getById(body.id);
      if (!member) return res.status(404).json({ message: 'That team member no longer exists.' });

      if (action === 'team-resend') {
        const invite = team.newInvite();
        const updated = await team.setInvite(member.id, invite);
        const out = await deliver(updated || member, invite, member.status === 'active');
        await sec.audit(req, who.name, role, member.status === 'active' ? 'team_reset_link' : 'team_invite_resent', member.email);
        return res.status(200).json({ ok: true, ...out });
      }
      if (action === 'team-role') {
        const roles = team.cleanRoles(body.role);
        if (!roles) return res.status(400).json({ message: 'Choose at least one role.' });
        await team.setRole(member.id, roles);
        await sec.audit(req, who.name, role, 'team_role_changed', member.email + ': ' + member.role + ' → ' + roles);
        return res.status(200).json({ ok: true });
      }
      if (action === 'team-access') {
        const date = team.cleanDate(body.accessEnds);
        await team.setAccessEnds(member.id, date);
        await sec.audit(req, who.name, role, 'team_access_date', member.email + ': ' + (date || 'no end date'));
        return res.status(200).json({ ok: true });
      }
      if (action === 'team-remove') {
        await team.removeMember(member.id);
        await sec.audit(req, who.name, role, 'team_removed', member.email);
        return res.status(200).json({ ok: true });
      }
    }

    return res.status(404).json({ message: 'Unknown action.' });
  } catch (error) {
    console.error('ADMIN ERROR:', action, error);
    await reportError('admin:' + action, error, req);
    return res.status(500).json({ message: error.message || 'Something went wrong.' });
  }
}
