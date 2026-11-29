// One sample email with FAKE data to one address. Used to prove the Gmail sender works.
import nodemailer from 'nodemailer';
import { invoiceEmail, telegramText } from './template.mjs';
const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;
const { EMAIL_USER, EMAIL_PASS, TEST_TO } = process.env;
if (!EMAIL_USER || !EMAIL_PASS || !TEST_TO) { console.log('missing configuration'); process.exit(1); }
const tr = nodemailer.createTransport({ service: 'gmail', auth: { user: EMAIL_USER, pass: EMAIL_PASS } });
const html = invoiceEmail({ count: 2, shown: [{ finalNumber: 'C26-000001 (sample)', vessel: 'SAMPLE VESSEL', total: 12345.5, currency: 'EGP' }, { finalNumber: 'P26-000002 (sample)', vessel: 'SAMPLE VESSEL', total: 800, currency: 'USAD' }] });
const r = await tr.sendMail({ from: EMAIL_USER, to: TEST_TO, subject: '[تجربة] نموذج إشعار فواتير جديدة - DCHC v2', html });
console.log('test email accepted by Gmail:', !!r.accepted?.length);

if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
  const tg = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: '[تجربة] ' + telegramText('📬 نموذج تقرير الفواتير الجديدة', { users: [{ username: 'sample-user', count: 2 }], total: 2 }), parse_mode: 'HTML' }) });
  console.log('test telegram accepted:', tg.ok);
} else console.log('telegram secrets not set, skipped');
