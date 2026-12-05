import { DEFAULT_CONTENT } from './defaults.js';
import { sb, supabaseConfigured, supabaseUrl } from './supabase.js';
import { r2Configured, presignPut, r2Delete } from './r2.js';
import { slugEvent, eventsReady, eventFilter, eventStamp, opsReady, DEFAULT_EVENT_ID } from './edition.js';

export const MEDIA_BUCKET = 'site-media';

/* Deep-merge saved content over defaults. Arrays from saved content replace
   the default  arrays completely (so deleting a sponsor really deletes it). */
function merge(base, saved) {
  if (Array.isArray(base)) return Array.isArray(saved) ? saved : base;
  if (base && typeof base === 'object') {
    const out = { ...base };
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const key of Object.keys(saved)) {
        out[key] = key in base ? merge(base[key], saved[key]) : saved[key];
      }
    }
    return out;
  }
  return saved === undefined || saved === null ? base : saved;
}

/* The first version of the Memories page used "events"; it now uses one gallery per "year". */
function migrateMemories(saved) {
  const mem = saved && saved.pages && saved.pages.memories;
  if (mem && Array.isArray(mem.events) && !Array.isArray(mem.years)) {
    const years = mem.events.map((e, i) => {
      const found = String((e && e.date) || '') + ' ' + String((e && e.title) || '');
      const m = found.match(/(?:19|20)\d\d/);
      return {
        id: (e && e.id) || 'y' + i,
        year: m ? m[0] : '',
        title: (e && e.title) || '',
        description: (e && e.description) || '',
        photos: (e && e.photos) || [],
        videos: (e && e.videos) || []
      };
    });
    const { events: _e, ...rest } = mem;
    return { ...saved, pages: { ...saved.pages, memories: { ...rest, years } } };
  }
  return saved;
}

/* Older saved content had two lists (sponsors, vendors). Convert them to the
   new category list without losing anything the admin already edited. */
function migrate(saved) {
  saved = migrateMemories(saved);
  const sp = saved && saved.sponsors;
  if (sp && !Array.isArray(sp.groups) && (Array.isArray(sp.sponsors) || Array.isArray(sp.vendors))) {
    const groups = DEFAULT_CONTENT.sponsors.groups.map((g) => {
      if (g.id === 'sponsors' && Array.isArray(sp.sponsors)) return { ...g, items: sp.sponsors };
      if (g.id === 'vendors' && Array.isArray(sp.vendors)) return { ...g, items: sp.vendors };
      return g;
    });
    const { sponsors: _s, vendors: _v, ...rest } = sp;
    return { ...saved, sponsors: { ...rest, groups } };
  }
  return saved;
}

/* The public site reads content very often, so it may use a short in-memory copy.
   The admin always reads the database directly so it never edits stale content. */
let contentCache = { at: 0, value: null };
export async function getContent({ cache = false } = {}) {
  if (!supabaseConfigured()) return DEFAULT_CONTENT;
  if (cache && contentCache.value && Date.now() - contentCache.at < 30000) return contentCache.value;
  try {
    const rows = await sb('/rest/v1/site_content?key=eq.main&select=value');
    const saved = migrate(rows && rows[0] && rows[0].value);
    const value = saved ? merge(DEFAULT_CONTENT, saved) : DEFAULT_CONTENT;
    contentCache = { at: Date.now(), value };
    return value;
  } catch (error) {
    console.error('getContent failed, using defaults:', error.message);
    return DEFAULT_CONTENT;
  }
}

/* The event new records belong to (set in the dashboard: Event -> Current event). */
export async function currentEvent() {
  const content = await getContent({ cache: true });
  const cfg = (content && content.currentEvent) || {};
  return { id: slugEvent(cfg.id), name: String(cfg.name || '').trim() || 'Game Tribe Fest' };
}
export async function currentEventId() {
  return (await currentEvent()).id;
}

/* Every event that has data, newest first, with how many sales each has (for the dashboard switcher). */
export async function listEvents() {
  const content = await getContent({ cache: true });
  const current = await currentEvent();
  const names = new Map((((content.pastEvents || {}).items) || []).filter((x) => x && x.id).map((x) => [slugEvent(x.id), String(x.name || '').trim()]));
  names.set(current.id, current.name);
  const counts = new Map();
  if (await eventsReady()) {
    try {
      const rows = (await sb('/rest/v1/ticket_sales?select=event_id&limit=5000')) || [];
      for (const r of rows) counts.set(r.event_id || DEFAULT_EVENT_ID, (counts.get(r.event_id || DEFAULT_EVENT_ID) || 0) + 1);
    } catch { /* leave counts empty */ }
  }
  const ids = new Set([current.id, ...counts.keys()]);
  const list = [...ids].map((id) => ({ id, name: names.get(id) || id, sales: counts.get(id) || 0, current: id === current.id }));
  list.sort((a, b) => (a.current === b.current ? (a.id < b.id ? 1 : -1) : a.current ? -1 : 1));
  return { current, events: list, ready: await eventsReady() };
}

export async function saveContent(content) {
  await sb('/rest/v1/site_content?on_conflict=key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: { key: 'main', value: content, updated_at: new Date().toISOString() }
  });
  contentCache = { at: 0, value: null };
}

/* How many people one ticket admits. Saved content from before this update
   has no "admits" value, so fall back to the name: a "Group" ticket = 4. */
export function ticketAdmits(t) {
  const n = Number(t && t.admits);
  if (Number.isInteger(n) && n >= 1) return n;
  return /group/i.test(String((t && t.id) || '') + ' ' + String((t && t.label) || '')) ? 4 : 1;
}

/* { ticket_id: { label, amount, admits } } — includes inactive tickets so a
   payment that was already started can still be verified. */
export async function getTicketMap() {
  const content = await getContent();
  const map = {};
  for (const t of content.tickets || []) {
    if (t && t.id) map[t.id] = { label: t.label, amount: Number(t.price), admits: ticketAdmits(t) };
  }
  return map;
}

export async function getCouponByCode(code) {
  if (!supabaseConfigured()) return null;
  const clean = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,32}$/.test(clean)) return null;
  const rows = await sb('/rest/v1/ticket_coupons?code=eq.' + encodeURIComponent(clean) + '&select=code,name,final_price,ticket_types,active,starts_at,expires_at,max_uses,per_email_limit&limit=1');
  return rows && rows[0] ? rows[0] : null;
}

export async function couponUsage(code, email = '') {
  if (!supabaseConfigured()) return { total: 0, byEmail: 0 };
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return { total: 0, byEmail: 0 };
  const filter = await eventFilter(await currentEventId());   /* a coupon's limits start fresh for each event */
  const all = (await sb('/rest/v1/ticket_sales?select=email&coupon_code=eq.' + encodeURIComponent(clean) + filter + '&limit=5000')) || [];
  const target = String(email || '').trim().toLowerCase();
  return { total: all.length, byEmail: target ? all.filter((row) => String(row.email || '').trim().toLowerCase() === target).length : 0 };
}

const NEW_SALE_COLUMNS = ['quantity', 'unit_price', 'coupon_code', 'coupon_name', 'admits_per_unit', 'admits_total', 'qr_sent_at', 'event_id'];

/* Record a paid ticket. Safe to call more than once for the same reference
   (webhook + browser verification both call it).
   Normally it never throws. With { strict: true } it throws if the sale could
   not be saved, so the caller can tell Paystack to retry later. */
export async function recordSale(row, opts = {}) {
  if (!supabaseConfigured()) return;
  const clean = {};
  for (const [k, v] of Object.entries(row)) {
    if (v !== undefined && v !== null && v !== '') clean[k] = v;
  }
  /* Label a NEW sale with the current event. A sale that is already saved keeps its own event,
     so the webhook and the browser check calling this again later can never move it. */
  if (!clean.event_id && clean.reference && (await eventsReady())) {
    let existing = null;
    try {
      const found = await sb('/rest/v1/ticket_sales?reference=eq.' + encodeURIComponent(clean.reference) + '&select=event_id&limit=1');
      existing = found && found[0];
    } catch { /* treat as new */ }
    if (!existing) clean.event_id = await currentEventId();
  }
  const send = (body) => sb('/rest/v1/ticket_sales?on_conflict=reference', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body
  });
  const giveUp = (error) => {
    console.error('recordSale failed:', error.message);
    if (opts.strict) throw error;
  };
  try {
    await send(clean);
    if (clean.reference) { try { await releaseReservation(clean.reference); } catch (e) { /* hold simply expires */ } }
  } catch (error) {
    /* If the SQL update has not been run yet, the new columns do not exist.
       Still save the sale in the old format rather than losing it. */
    if (error.status === 400 && NEW_SALE_COLUMNS.some((c) => c in clean)) {
      console.error('recordSale: new columns missing, saving in old format. Run supabase/upgrade.sql.', error.message);
      const legacy = { ...clean };
      NEW_SALE_COLUMNS.forEach((c) => delete legacy[c]);
      try { await send(legacy); } catch (e2) { giveUp(e2); }
      return;
    }
    /* A hiccup on Supabase's side (5xx or network): try once more. */
    if (!error.status || error.status >= 500) {
      try { await send(clean); return; } catch (e3) { giveUp(e3); return; }
    }
    giveUp(error);
  }
}

/* Sales for one event. No argument = the current event; { event: 'all' } = every event. */
export async function listSales({ event } = {}) {
  const id = event === undefined ? await currentEventId() : event;
  const filter = await eventFilter(id);
  const rows = await sb('/rest/v1/ticket_sales?select=*&order=created_at.desc&limit=5000' + filter);
  return rows || [];
}

/* Create a one-time upload URL so the browser can send the file straight to storage
   (works for large videos too). Uses Cloudflare R2 when it is configured, otherwise Supabase.
   R2 files are shown through the site's own /m/ address, so the stored link stays the same
   even if the storage behind it changes. */
export async function createSignedUpload(path, contentType) {
  if (r2Configured()) {
    const type = contentType || 'application/octet-stream';
    return {
      storage: 'r2',
      uploadUrl: presignPut(path, type),
      uploadHeaders: { 'Content-Type': type },
      path,
      publicUrl: '/m/' + MEDIA_BUCKET + '/' + path
    };
  }
  const data = await sb(
    '/storage/v1/object/upload/sign/' + MEDIA_BUCKET + '/' + path,
    { method: 'POST', body: {} }
  );
  let url = data && data.url;
  if (!url) throw new Error('Supabase did not return an upload URL.');
  if (!/^https?:/i.test(url)) {
    url = supabaseUrl() + '/storage/v1' + (url.startsWith('/') ? '' : '/') + url;
  }
  return {
    uploadUrl: url,
    path,
    publicUrl: supabaseUrl() + '/storage/v1/object/public/' + MEDIA_BUCKET + '/' + path
  };
}

/* Remove a file from wherever it lives. Files uploaded before the move to R2 are still in
   Supabase, so both are tried; a file that is already gone is not an error. */
export async function deleteMedia(path) {
  if (r2Configured()) { try { await r2Delete(path); } catch { /* keep going */ } }
  try { await sb('/storage/v1/object/' + MEDIA_BUCKET + '/' + path, { method: 'DELETE' }); } catch { /* may already be gone */ }
}

/* ---------- capacity, sold out, seat holds ---------- */
const HOLD_MINUTES = 15;
const encU = encodeURIComponent;

export async function createReservation(row) {
  const rows = await sb('/rest/v1/reservations', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: await eventStamp({
      reference: row.reference,
      ticket_type: row.ticket_type,
      quantity: row.quantity,
      people: row.people,
      expires_at: new Date(Date.now() + HOLD_MINUTES * 60 * 1000).toISOString()
    }, await currentEventId())
  });
  return rows && rows[0];
}

export async function releaseReservation(reference) {
  if (!supabaseConfigured()) return;
  await sb('/rest/v1/reservations?reference=eq.' + encU(reference), { method: 'DELETE' });
}

/*
 * How many tickets are left. "Held" tickets belong to people who are paying right now
 * (held for 15 minutes). People are counted, not tickets: a Group of 4 uses 4 places.
 * beforeId: count only holds made before that one (used to settle two people grabbing the last ticket).
 */
export async function getAvailability({ beforeId } = {}) {
  const content = await getContent();
  const cfg = content.ticketing || {};
  const capTotal = Number(cfg.capacityTotal) || 0;
  const out = { capacityTotal: capTotal, showLeftBelow: Number(cfg.showLeftBelow) || 0, peopleSold: 0, peopleHeld: 0, peopleLeft: null, tickets: {}, limited: {}, over: false };
  const list = (content.tickets || []).filter((t) => t && t.id);
  if (!supabaseConfigured()) {
    list.forEach((t) => { out.tickets[t.id] = { left: null, soldOut: false }; out.limited[t.id] = false; });
    return out;
  }
  /* capacity is counted for the current event only, and a refunded ticket gives its place back */
  const filter = await eventFilter(await currentEventId());
  const saleFilter = filter + ((await opsReady()) ? '&refunded_at=is.null' : '');
  const sales = (await sb('/rest/v1/ticket_sales?select=reference,ticket_type,quantity,admits_total' + saleFilter + '&limit=5000')) || [];
  let holds = [];
  try {
    holds = (await sb('/rest/v1/reservations?select=id,reference,ticket_type,quantity,people&expires_at=gte.' + encU(new Date().toISOString()) + filter + '&limit=2000')) || [];
  } catch (e) { holds = []; }   /* table not created yet: no holds */
  const sold = new Set(sales.map((x) => x.reference));
  holds = holds.filter((h) => !sold.has(h.reference) && (beforeId === undefined || Number(h.id) < Number(beforeId)));

  const unitsSold = {};
  const unitsHeld = {};
  for (const x of sales) {
    out.peopleSold += Number(x.admits_total) || 1;
    unitsSold[x.ticket_type] = (unitsSold[x.ticket_type] || 0) + (Number(x.quantity) || 1);
  }
  for (const h of holds) {
    out.peopleHeld += Number(h.people) || 0;
    unitsHeld[h.ticket_type] = (unitsHeld[h.ticket_type] || 0) + (Number(h.quantity) || 0);
  }
  if (capTotal) out.peopleLeft = capTotal - out.peopleSold - out.peopleHeld;
  for (const t of list) {
    const cap = Number(t.capacity) || 0;
    const admits = ticketAdmits(t);
    let left = null;
    if (cap) left = cap - (unitsSold[t.id] || 0) - (unitsHeld[t.id] || 0);
    if (capTotal) {
      const byPeople = Math.floor(out.peopleLeft / admits);
      left = left === null ? byPeople : Math.min(left, byPeople);
    }
    if (left !== null) left = Math.max(left, left < 0 ? left : 0);
    out.limited[t.id] = Boolean(cap || capTotal);
    out.tickets[t.id] = { left: left === null ? null : Math.max(0, left), soldOut: left !== null && left <= 0 };
    if (left !== null && left < 0) out.over = true;
  }
  if (out.peopleLeft !== null && out.peopleLeft < 0) out.over = true;
  return out;
}

/* Remember that these tickets have been emailed with a QR code (so "send QR tickets" can skip them next time). Best effort. */
export async function markQrSent(references) {
  if (!supabaseConfigured()) return;
  const now = new Date().toISOString();
  for (const ref of references) {
    try { await sb('/rest/v1/ticket_sales?reference=eq.' + encodeURIComponent(ref), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { qr_sent_at: now } }); } catch (e) { /* column missing until the SQL is run: ignore */ }
  }
}
