/* Small shared helper for plain notification emails (vendor decisions, ticket transfers, refunds).
   Email trouble never blocks the action itself: it just returns false. */
export const escHtml = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const mailReady = () => Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL);

export async function sendMail(message) {
  if (!mailReady()) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(process.env.RESEND_API_URL || 'https://api.resend.com/emails', {
      method: 'POST',
      signal: controller.signal,
      headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.RESEND_FROM_EMAIL, ...message })
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/* A simple branded text + html email. `lines` are paragraphs. */
export function simpleMail({ to, subject, lines, replyTo }) {
  const text = lines.join('\n\n');
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1c1410;max-width:560px">' +
    lines.map((l) => '<p style="margin:0 0 14px">' + escHtml(l).replace(/\n/g, '<br>') + '</p>').join('') + '</div>';
  return { to: Array.isArray(to) ? to : [to], subject, text, html, ...(replyTo ? { reply_to: replyTo } : {}) };
}
