/* Team colours: every ticket order is placed in a colour team. Pure helpers, no database calls. */
import crypto from 'node:crypto';

const HEX = /^#[0-9a-f]{6}$/i;

/* The colours the admin set for the current event (Admin -> Team colours). */
export function colorSettings(content) {
  const t = (content && content.teamColors) || {};
  const seen = new Set();
  const items = [];
  for (const it of Array.isArray(t.items) ? t.items : []) {
    const name = String((it && it.name) || '').trim().slice(0, 30);
    const hex = HEX.test(String((it && it.hex) || '').trim()) ? String(it.hex).trim().toUpperCase() : '#888888';
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    items.push({ name, hex });
    if (items.length >= 12) break;
  }
  return {
    enabled: t.enabled === 'on' || t.enabled === true,
    items,
    message: String(t.message || '').trim().slice(0, 240)
  };
}

/* How many PEOPLE are already in each colour (a ticket for 4 counts as 4). Keys are lower-case colour names. */
export function headcounts(sales, items) {
  const counts = {};
  for (const it of items) counts[it.name.toLowerCase()] = 0;
  for (const s of sales) {
    const key = String(s.team_color || '').toLowerCase();
    if (key in counts) counts[key] += Number(s.admits_total) || 1;
  }
  return counts;
}

/* The colour with the fewest people so far; a tie is settled at random. This keeps the teams level. */
export function leastUsed(items, counts, rand = (n) => crypto.randomInt(n)) {
  const min = Math.min(...items.map((i) => counts[i.name.toLowerCase()] || 0));
  const ties = items.filter((i) => (counts[i.name.toLowerCase()] || 0) === min);
  return ties[rand(ties.length)];
}

/* Dark or white text, whichever is readable on this colour. */
export function readableOn(hex) {
  const h = HEX.test(hex || '') ? hex : '#888888';
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#1C1410' : '#FFFFFF';
}
