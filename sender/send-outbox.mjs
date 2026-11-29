// Sends the pending rows of the v2 outbox through the existing Gmail account (EMAIL_USER / EMAIL_PASS secrets).
// Only prints counts. Never prints addresses, names or amounts: the Actions log of a public repo is public.
import nodemailer from 'nodemailer';
import { oldInvoiceEmail, oldCreditEmail, adminReportEmail, invoiceEmail, telegramText, paymentEmail, paymentTelegram } from './template.mjs';
const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;
const { WORKER_URL, OUTBOX_TOKEN, EMAIL_USER, EMAIL_PASS } = process.env;
if (!WORKER_URL || !OUTBOX_TOKEN || !EMAIL_USER || !EMAIL_PASS) { console.log('missing configuration'); process.exit(1); }
const h = { Authorization: 'Bearer ' + OUTBOX_TOKEN, 'Content-Type': 'application/json' };
// Per-run Telegram summary for the owner, same layout as the old job. rows = [{username, count}] per kind.
async function tgSummary(rows) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const when = new Date().toLocaleString('ar-EG', { timeZone: 'Africa/Cairo' });
  const build = (title, unit, total, list) => {
    const by = new Map(); for (const r of list) by.set(r.username, (by.get(r.username) || 0) + r.count);
    if (!by.size) return '';
    let n = 0, m = `<b>${title}</b>\n━━━━━━━━━━━━━━━━\n`;
    for (const [u, c] of by) { m += `👤 <b>${u}</b>: ${c} ${unit}\n`; n += c; }
    return m + `━━━━━━━━━━━━━━━━\n📊 ${total}: <b>${n}</b>\n👥 عدد المستخدمين: <b>${by.size}</b>\n🕐 ${when}`;
  };
  const msgs = [build('📬 تقرير الفواتير الجديدة', 'فاتورة', 'إجمالي الفواتير', rows.filter((r) => r.kind === 'invoice_customer')), build('🔴 تقرير إشعارات الخصم الجديدة', 'إشعار خصم', 'إجمالي الإشعارات', rows.filter((r) => r.kind === 'credit_customer'))].filter(Boolean);
  for (const text of msgs) { const t = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text, parse_mode: 'HTML' }) }); console.log('telegram summary status ' + t.status); }
}
if (process.env.SUMMARY_TEST === 'true') {
  const q = await (await fetch(WORKER_URL + '/api/outbox/queue-summary', { headers: h })).json();
  console.log('queue notices ' + (q.rows || []).length);
  await tgSummary(q.rows || []);
  const test = (process.env.TEST_TO || '').trim();
  if (test) {
    const trs = nodemailer.createTransport({ service: 'gmail', auth: { user: EMAIL_USER, pass: EMAIL_PASS } });
    for (const credit of [false, true]) {
      const by = new Map();
      for (const r of (q.rows || []).filter((r) => (r.kind === 'credit_customer') === credit)) { const o = by.get(r.username) || { username: r.username, count: 0, email: r.email }; o.count += r.count; by.set(r.username, o); }
      if (!by.size) continue;
      const m = adminReportEmail([...by.values()], credit, q.latestFile, q.fileInvoices);
      await trs.sendMail({ from: EMAIL_USER, to: test, subject: '[TEST] ' + m.subject, html: m.html });
      console.log('admin ' + (credit ? 'credit' : 'invoice') + ' report test sent (1 recipient)');
    }
  }
  process.exit(0);
}
if (process.env.COUNTS_ONLY) {
  const c = await (await fetch(WORKER_URL + '/api/outbox/user-counts', { headers: h })).json();
  console.log('users seen by the workflow: total ' + c.total + ', active ' + c.active + ', active non-admin ' + c.activeNonAdmin + ', active non-admin with email ' + c.activeNonAdminWithEmail);
  if (!process.env.ITEM_ID) process.exit(0);
}
// One-off mode: ITEM_ID set. TEST_TO set = send that single notice ONLY to TEST_TO and mark nothing.
if (process.env.ITEM_ID) {
  const it = await (await fetch(WORKER_URL + '/api/outbox/item?id=' + encodeURIComponent(process.env.ITEM_ID), { headers: h })).json();
  if (!it.id) { console.log('item not found'); process.exit(1); }
  const test = (process.env.TEST_TO || '').trim();
  const trx = nodemailer.createTransport({ service: 'gmail', auth: { user: EMAIL_USER, pass: EMAIL_PASS } });
  await trx.sendMail({ from: EMAIL_USER, to: test || it.recipients.join(','), subject: (test ? '[TEST] ' : '') + it.subject, html: invoiceEmail(it.payload, it.lang || 'ar', process.env.SITE_URL || 'https://revenudchc-boop.github.io/DCHC-Inv/', it.kind) });
  console.log(test ? 'test email sent to the test address (1 recipient)' : 'sent to ' + it.recipients.length + ' recipients');
  if (test) {
    if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
      const t = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, parse_mode: 'HTML', text: '[TEST] ' + telegramText(it.subject, it.payload) }) });
      console.log('telegram test status ' + t.status);
    }
  } else {
    await fetch(WORKER_URL + '/api/outbox/mark', { method: 'POST', headers: h, body: JSON.stringify({ id: it.id, status: 'sent' }) });
    console.log('marked sent');
  }
  process.exit(0);
}
const pend = await (await fetch(WORKER_URL + '/api/outbox/pending', { headers: h })).json();
if (!pend.enabled) { console.log('sending is OFF in the app, nothing sent'); process.exit(0); }
const tr = nodemailer.createTransport({ service: 'gmail', auth: { user: EMAIL_USER, pass: EMAIL_PASS } });
let sent = 0, failed = 0; const sentRows = [];
for (const m of pend.rows || []) {
  try {
    if (m.kind && m.kind.endsWith('_telegram')) {
      if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) throw new Error('telegram not configured');
      const t = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, parse_mode: 'HTML', text: m.kind === 'payment_admin_telegram' ? paymentTelegram(m.subject, m.payload) : telegramText(m.subject, m.payload), parse_mode: 'HTML' }) });
      if (!t.ok) throw new Error('telegram ' + t.status);
    } else await tr.sendMail({ from: EMAIL_USER, to: m.recipients.join(','), subject: m.subject, html: m.kind === 'payment_admin_email' ? paymentEmail(m.payload, process.env.SITE_URL || 'https://revenudchc-boop.github.io/DCHC-Inv-Turso-v2/', m.lang) : invoiceEmail(m.payload, m.lang, process.env.SITE_URL || 'https://revenudchc-boop.github.io/DCHC-Inv-Turso-v2/', m.kind) });
    await fetch(WORKER_URL + '/api/outbox/mark', { method: 'POST', headers: h, body: JSON.stringify({ id: m.id, status: 'sent' }) }); sent++; if (m.kind && m.kind.endsWith('_customer')) sentRows.push({ kind: m.kind, username: m.username || m.payload.username, count: Number(m.payload.count || 0) });
  } catch (e) {
    await fetch(WORKER_URL + '/api/outbox/mark', { method: 'POST', headers: h, body: JSON.stringify({ id: m.id, status: 'failed', error: String(e.message).slice(0, 120) }) }); failed++;
  }
}
console.log(`sent ${sent}, failed ${failed}`);
await tgSummary(sentRows);
