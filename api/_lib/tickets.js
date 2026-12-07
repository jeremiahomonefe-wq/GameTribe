import { ticketQrPng, ticketToken } from './qr.js';
import { getCouponByCode, couponUsage, currentEvent, saleColor, teamColorSettings } from './store.js';
import { readableOn } from './colors.js';

/*
 * Shared ticket logic used by BOTH api/verify-payment.js (browser) and
 * api/paystack-webhook.js (Paystack), so the two can never disagree.
 */

/* Safety ceiling when verifying an already-paid order. The "max tickets per
   order" you set in the dashboard is a checkout limit; a payment that has
   already gone through is always honoured up to this ceiling. */
export const HARD_MAX_QUANTITY = 500;

export function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  }[c]));
}

/* Names a nd phone numbers come from the buyer's browser, so never trust their size or content. */
export function cleanName(value, fallback = 'Game Tribe Guest') {
  const s = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return s || fallback;
}

export function cleanPhone(value) {
  return String(value == null ? '' : value)
    .replace(/[^\d+()\-\s.]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 20);
}

/* References already start with "GT-", so don't add a second "GT-". */
export function ticketNumberFor(reference) {
  const ref = String(reference || '');
  return /^GT-/i.test(ref) ? ref : 'GT-' + ref;
}

/* Quantity comes from the Paystack metadata set at checkout.
   Missing = 1 (a checkout opened before this update). Invalid = 0. */
export function readQuantity(metadata) {
  const raw = metadata && metadata.quantity;
  if (raw === undefined || raw === null || raw === '') return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= HARD_MAX_QUANTITY ? n : 0;
}

/*
 * Decide whether a Paystack transaction is a valid ticket purchase.
 * Returns { ok:false, status, message } or { ok:true, ... }.
 * The amount must equal unit price x quantity, so editing the quantity in
 * the browser without paying for it can never produce extra tickets.
 */
export async function resolveCoupon(ticket, ticketType, rawCode, email = '') {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return { code: '', name: '', unitPrice: Number(ticket.amount), originalUnitPrice: Number(ticket.amount) };
  const coupon = await getCouponByCode(code);
  if (!coupon || !coupon.active) throw new Error('This promo code is inactive or invalid.');
  const now = Date.now();
  if (coupon.starts_at && new Date(coupon.starts_at).getTime() > now) throw new Error('This promo code is not active yet.');
  if (coupon.expires_at && new Date(coupon.expires_at).getTime() < now) throw new Error('This promo code has expired.');
  const types = Array.isArray(coupon.ticket_types) ? coupon.ticket_types : [];
  if (types.length && !types.includes(ticketType)) throw new Error('This promo code does not apply to the selected ticket.');
  const finalPrice = Number(coupon.final_price);
  if (!Number.isInteger(finalPrice) || finalPrice < 0 || finalPrice > Number(ticket.amount)) throw new Error('This promo code has an invalid price.');
  const maxUses = Number(coupon.max_uses) || 0, perEmail = Number(coupon.per_email_limit) || 0;
  if (maxUses || (perEmail && email)) {
    const used = await couponUsage(coupon.code, email);
    if (maxUses && used.total >= maxUses) throw new Error('This promo code has reached its usage limit.');
    if (perEmail && email && used.byEmail >= perEmail) throw new Error('You have already used this promo code the maximum number of times.');
  }
  return { code: coupon.code, name: coupon.name || coupon.code, unitPrice: finalPrice, originalUnitPrice: Number(ticket.amount) };
}

export async function checkPurchase(transaction, ticketMap) {
  const metadata = (transaction && transaction.metadata) || {};
  const ticketType = metadata.ticket_type;
  const ticket = ticketMap[ticketType];

  if (!ticket) {
    return { ok: false, status: 400, message: 'Invalid ticket type in Paystack transaction.', reason: 'Unknown ticket type.' };
  }

  const quantity = readQuantity(metadata);
  if (!quantity) {
    return { ok: false, status: 400, message: 'Invalid ticket quantity in Paystack transaction.', reason: 'Invalid quantity.' };
  }

  if (transaction.currency !== 'NGN') {
    return { ok: false, status: 400, message: 'Payment amount does not match this ticket.', reason: 'Invalid currency.' };
  }

  let coupon;
  try {
    coupon = await resolveCoupon(ticket, ticketType, metadata.coupon_code, transaction && transaction.customer && transaction.customer.email);
  } catch (error) {
    return { ok: false, status: 400, message: 'Payment amount does not match this ticket.', reason: error.message };
  }
  const expected = coupon.unitPrice * quantity * 100;
  if (transaction.amount !== expected) {
    return { ok: false, status: 400, message: 'Payment amount does not match this ticket.', reason: 'Invalid ticket amount.', expected };
  }

  const admitsPerUnit = ticket.admits || 1;
  return {
    ok: true,
    ticketType,
    ticket,
    quantity,
    totalNaira: coupon.unitPrice * quantity,
    originalTotalNaira: coupon.originalUnitPrice * quantity,
    coupon,
    admitsPerUnit,
    admitsTotal: admitsPerUnit * quantity
  };
}

/* The columns recordSale() stores for a purchase. */
export function saleFields(purchase) {
  return {
    ticket_type: purchase.ticketType,
    ticket_label: purchase.ticket.label,
    amount: purchase.totalNaira,
    quantity: purchase.quantity,
    unit_price: purchase.coupon ? purchase.coupon.unitPrice : purchase.ticket.amount,
    coupon_code: purchase.coupon && purchase.coupon.code ? purchase.coupon.code : null,
    coupon_name: purchase.coupon && purchase.coupon.name ? purchase.coupon.name : null,
    admits_per_unit: purchase.admitsPerUnit,
    admits_total: purchase.admitsTotal
  };
}

/* The public address of the site, for links inside emails (set SITE_URL in Vercel to be certain). */
export function siteOrigin(req) {
  if (process.env.SITE_URL) return String(process.env.SITE_URL).replace(/\/+$/, '');
  const h = (req && req.headers) || {};
  const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim();
  const proto = String(h['x-forwarded-proto'] || 'https').split(',')[0].trim();
  return host ? proto + '://' + host : '';
}

export const ticketLink = (origin, reference, version = 0) => origin + '/ticket?t=' + encodeURIComponent(ticketToken(reference, version));

const MAX_INLINE_QR = 5; /* more tickets than this in one email: the rest get a link only */

/*
 * One email carrying one or more tickets, each with its own QR code.
 * items: [{ ticket: { label }, reference, quantity, admitsTotal, complimentary }]
 */
export async function sendTicketsEmail({ to, name, items, origin = '', subject, intro: customIntro, idempotencyKey }) {
  const eventName = (await currentEvent()).name;   /* the event set in the dashboard, not a fixed year */
  let colorNote = '';
  try { colorNote = (await teamColorSettings()).message; } catch { /* the default wording is used */ }
  if (!process.env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is not configured.');
  if (!process.env.RESEND_FROM_EMAIL) throw new Error('RESEND_FROM_EMAIL is not configured.');

  const attachments = [];
  const blocks = [];
  const textBlocks = [];
  items.forEach((it, i) => {
    /* the ticket number people already have (old tickets may read GT-GT-...), then the reference */
    const number = it.ticketNumber || ticketNumberFor(it.reference);
    const showRef = number !== it.reference;
    const qty = Number(it.quantity) || 1;
    const admits = Number(it.admitsTotal) || 1;
    const order = qty > 1 ? qty + ' × ' + it.ticket.label : it.ticket.label;
    const link = origin ? ticketLink(origin, it.reference, it.version || 0) : '';
    let qrNote = '';
    if (i < MAX_INLINE_QR) {
      try {
        attachments.push({
          filename: 'ticket-qr-' + (i + 1) + '.png',
          content: ticketQrPng(it.reference, undefined, it.version || 0).toString('base64'),
          content_type: 'image/png',
          content_id: 'qr-' + (i + 1)
        });
        qrNote = '<div style="text-align:center;margin:12px 0 6px"><img src="cid:qr-' + (i + 1) + '" width="200" height="200" alt="Your ticket QR code" style="width:200px;height:200px"><br><span style="font-size:12px">Show this QR code at the entrance</span></div>';
      } catch (e) {
        console.error('QR generation failed (email sent without it):', e.message);
      }
    }
    const colorBlock = it.color && it.color.name
      ? '<div style="background:' + escapeHtml(it.color.hex) + ';color:' + readableOn(it.color.hex) + ';border-radius:10px;padding:12px 14px;margin:12px 0;text-align:center"><div style="font-size:12px;letter-spacing:.08em;font-weight:700;opacity:.9">YOUR TEAM COLOUR</div><div style="font-size:26px;font-weight:800;line-height:1.2">' + escapeHtml(String(it.color.name).toUpperCase()) + '</div></div>' + (colorNote ? '<div style="font-size:13px;margin:-4px 0 8px">' + escapeHtml(colorNote) + '</div>' : '')
      : '';

        const merchBlock = it.color && it.color.name
      ? `
        <div style="background:#FFF6E5;border:1px solid #E8342A;border-radius:12px;padding:18px 16px;margin:14px 0;text-align:center;">
          <h3 style="color:#E8342A;margin:0 0 10px;font-size:18px;">
            REP YOUR TEAM COLOUR!
          </h3>
          <p style="font-size:14px;line-height:1.6;color:#1C1410;margin:0 0 16px;">
            Now that you've been assigned to Team ${escapeHtml(String(it.color.name).toUpperCase())}, head over to the Game Tribe merch page and shop for merchandise that matches your team colour.
          </p>
          <a href="https://www.gametribeng.com/merch"
            style="display:inline-block;background:#E8342A;color:#FFF6E5;text-decoration:none;padding:13px 24px;border-radius:8px;font-weight:bold;font-size:14px;">
            SHOP YOUR TEAM COLOUR
          </a>
        </div>
        `
      : ''; 
        

    blocks.push(`
      <div style="border:2px solid #1C1410;border-radius:14px;padding:14px 16px;margin:14px 0;">
        <strong>${escapeHtml(order)}</strong><br>
        ${admits > 1 ? 'People admitted: ' + escapeHtml(admits) + '<br>' : ''}
        Ticket Number: ${escapeHtml(number)}
        ${colorBlock}
        ${merchBlock}
        ${showRef ? '<br>Reference: ' + escapeHtml(it.reference) : ''}
        ${qrNote}
        ${link ? '<div style="text-align:center;font-size:13px"><a href="' + escapeHtml(link) + '">Open this ticket online</a></div>' : ''}
      </div>`);
    textBlocks.push(
      'Ticket: ' + order + '\n' + (admits > 1 ? 'People admitted: ' + admits + '\n' : '') +
      'Ticket Number: ' + number +
      (showRef ? '\nReference: ' + it.reference : '') +
      (it.color && it.color.name
        ? '\nYOUR TEAM COLOUR: ' + String(it.color.name).toUpperCase() +
          (colorNote ? '\n' + colorNote : '') +
          '\n\nREP YOUR TEAM COLOUR!' +
          '\nShop for merchandise that matches your assigned team colour.' +
          '\nVisit: https://www.gametribeng.com/merch'
        : '') +
      (link ? '\nOpen your ticket (with QR code): ' + link : '')    );
  });

  const first = items[0];
  const comp = Boolean(first && first.complimentary);
  const many = items.length > 1;
  const intro = customIntro ? customIntro : comp
    ? 'You have been given a complimentary pass to ' + eventName + '.'
    : many
      ? 'Here are your Game Tribe tickets.'
      : 'Your payment has been successfully verified.';
  const advice = items.some((it) => (Number(it.admitsTotal) || 1) > 1)
    ? 'Show the QR code (or your ticket number) at the entrance. Where a ticket covers several people, the team ticks people off as they come in.'
    : 'Show the QR code (or your ticket number) at the event entrance.';
  const finalSubject = subject || (many
    ? 'Your Game Tribe tickets'
    : (comp ? 'Your Game Tribe pass — ' : 'Your Game Tribe Ticket — ') + ticketNumberFor(first.reference));

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
    },
    body: JSON.stringify({
      from: process.env.RESEND_FROM_EMAIL,
      to: [to],
      subject: finalSubject,
      attachments: attachments.length ? attachments : undefined,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#1C1410">
          <div style="background:#E8342A;color:#FFF6E5;padding:24px;border-radius:16px 16px 0 0;">
            <h1 style="margin:0">GAME TRIBE</h1>
            <p style="margin:8px 0 0">${comp ? 'Your pass is ready' : 'Your reservation is confirmed'}</p>
          </div>
          <div style="border:2px solid #1C1410;border-top:0;padding:24px;border-radius:0 0 16px 16px;">
            <p>Hi ${escapeHtml(name)},</p>
            <p>${escapeHtml(intro)} ${escapeHtml(advice)}</p>
            ${blocks.join('')}
            <p>We can't wait to see you at ${escapeHtml(eventName)}.</p>
          </div>
        </div>
      `,
      text: `
Game Tribe ${comp ? 'Pass' : 'Ticket Confirmed'}

Hi ${name},

${intro} ${advice}

${textBlocks.join('\n\n')}

We can't wait to see you at ${eventName}.
      `
    })
  });

  const responseText = await response.text();
  if (!response.ok) {
    console.error('RESEND ERROR:', responseText);
    const err = new Error('Resend failed: ' + response.status + ' ' + responseText);
    err.status = response.status;
    err.body = responseText;
    throw err;
  }
  console.log('Ticket email sent:', { to, tickets: items.length });
}

/* One ticket, as before. Returns the ticket number. */
export async function sendTicketEmail({ email, name, ticket, reference, quantity = 1, admitsTotal = 1, complimentary = false, origin = '' }) {
  await sendTicketsEmail({
    to: email,
    name,
    origin,
    items: [{ ticket, reference, quantity, admitsTotal, complimentary, color: await saleColor(reference) }],
    idempotencyKey: 'gametribe-ticket-' + reference
  });
  return ticketNumberFor(reference);
}

/* Tickets as saved in the sales table (used by "Find my ticket" and resends). */
export const itemFromSale = (sale) => ({
  ticketNumber: sale.ticket_number || '',
  ticket: { label: sale.ticket_label || sale.ticket_type || 'Game Tribe ticket' },
  reference: sale.reference,
  version: Number(sale.transfer_count) || 0,
  quantity: Number(sale.quantity) || 1,
  admitsTotal: Number(sale.admits_total) || 1,
  complimentary: sale.source === 'complimentary' || Number(sale.amount) === 0,
  color: sale.team_color ? { name: sale.team_color, hex: sale.team_color_hex || '#888888' } : null
});
