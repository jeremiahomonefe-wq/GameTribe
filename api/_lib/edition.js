/*
 * Event separation ("editions"). Every ticket sale, seat hold, feedback response,
 * community photo and waitlist sign-up carries an event_id (for example "gtf-2026").
 * The "current event" is set in the dashboard (Event -> Current event). New records are
 * stamped with it, and the dashboard shows one event at a time.
 *
 * Needs the event_id columns from supabase/event-separation.sql. Until that SQL is run,
 * everything here switches itself off and the site behaves exactly as before.
 */
import { sb } from './supabase.js';

export const DEFAULT_EVENT_ID = 'gtf-2026';
const enc = encodeURIComponent;

/* Letters, numbers and hyphens only, so an id is always safe to put in a database filter. */
export function slugEvent(value, fallback = DEFAULT_EVENT_ID) {
  const s = String(value || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || fallback;
}

let probe = { ok: null, at: 0 };

/* Are the event_id columns there yet? Remembered for a while so we do not ask on every request. */
export async function eventsReady() {
  const now = Date.now();
  if (probe.ok === true) return true;
  if (probe.ok === false && now - probe.at < 30000) return false;
  try {
    await sb('/rest/v1/ticket_sales?select=event_id&limit=1');
    probe = { ok: true, at: now };
  } catch {
    probe = { ok: false, at: now };
  }
  return probe.ok;
}

let opsProbe = { ok: null, at: 0 };

/* Have the refund / transfer columns and tables from supabase/ops-pack.sql been created? */
export async function opsReady() {
  const now = Date.now();
  if (opsProbe.ok === true) return true;
  if (opsProbe.ok === false && now - opsProbe.at < 30000) return false;
  try {
    await sb('/rest/v1/ticket_sales?select=refunded_at,transfer_count&limit=1');
    await sb('/rest/v1/ticket_changes?select=id&limit=1');
    opsProbe = { ok: true, at: now };
  } catch {
    opsProbe = { ok: false, at: now };
  }
  return opsProbe.ok;
}

/* "&event_id=eq.xyz" to add to a database query, or '' for "all events" / not set up yet. */
export async function eventFilter(id) {
  if (!id || id === 'all') return '';
  return (await eventsReady()) ? '&event_id=eq.' + enc(slugEvent(id)) : '';
}

/* Adds event_id to a row about to be saved (only once the columns exist). */
export async function eventStamp(row, id) {
  if (!id || !(await eventsReady())) return row;
  if (Array.isArray(row)) return row.map((r) => ({ ...r, event_id: r.event_id || id }));
  return { ...row, event_id: row.event_id || id };
}
