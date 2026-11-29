// Email bodies. Same look as the old DCHC notices. Only counts, numbers and totals; used by the real sender and by the sample test.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
const num = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// link = the program site address (the v2 site). Old emails had the same "open the system" button, pointing to the old site.
export function invoiceEmail(payload, lang = 'ar', link = '', kind = 'invoice_customer') {
  const en = lang === 'en', credit = String(kind).startsWith('credit');
  const color = credit ? '#c62828' : '#4361ee', head = credit ? '#c62828' : '#1e3c72';
  const T = en
    ? { title: credit ? '🔴 New credit note' : '🆕 New invoices', co: 'Damietta Container & Cargo Handling Co.', hi: 'Hello', cnt: credit ? 'credit notes added' : 'invoices added', n: credit ? 'Credit note no.' : 'Invoice no.', v: 'Vessel', t: 'Total', d: 'Date', a: 'Amount', tx: 'Tax', open: '🔗 Open the invoice system', foot: 'Automatic message from the invoice system' }
    : { title: credit ? '🔴 إشعار خصم جديد' : '🆕 فواتير جديدة', co: 'شركة دمياط لتداول الحاويات و البضائع', hi: 'مرحباً', cnt: credit ? 'إشعار خصم جديد' : 'فاتورة جديدة', n: credit ? 'رقم الإشعار' : 'رقم الفاتورة', v: 'السفينة', t: 'الإجمالي', d: 'التاريخ', a: 'المبلغ', tx: 'الضريبة', open: '🔗 فتح نظام الفواتير', foot: 'رسالة تلقائية من نظام الفواتير' };
  const td = 'padding:8px;border-bottom:1px solid #ddd';
  const rows = (payload.shown || []).map((x) => credit
    ? `<tr><td style="${td}">${esc(x.finalNumber || x.serial)}</td><td style="${td}">${esc(x.date || '-')}</td><td style="${td}">${num(x.amount)}</td><td style="${td}">${num(x.tax)}</td><td style="${td}"><b>${num(Number(x.amount || 0) + Number(x.tax || 0))} ${esc(x.currency || '')}</b></td></tr>`
    : `<tr><td style="${td}">${esc(x.finalNumber)}</td><td style="${td}">${esc(x.vessel || '-')}</td><td style="${td}">${num(x.total)} ${esc(x.currency)}</td></tr>`).join('');
  const heads = credit ? [T.n, T.d, T.a, T.tx, T.t] : [T.n, T.v, T.t];
  const more = payload.count > (payload.shown || []).length ? `<p style="color:#666">... +${esc(payload.count - (payload.shown || []).length)}</p>` : '';
  const btn = link ? `<div style="text-align:center;margin:24px 0"><a href="${esc(link)}" style="background:${color};color:#fff;text-decoration:none;padding:12px 30px;border-radius:50px;display:inline-block">${T.open}</a></div>` : '';
  const hi = payload.username ? `<p>${T.hi} <strong>${esc(payload.username)}</strong>,</p>` : '';
  return `<div dir="${en ? 'ltr' : 'rtl'}" style="font-family:Tahoma;max-width:600px;margin:0 auto;background:#f5f5f5;padding:16px"><div style="background:${head};color:#fff;padding:20px;text-align:center;border-radius:10px 10px 0 0"><h2 style="margin:0">${T.title}</h2><p style="margin:8px 0 0">${T.co}</p></div><div style="background:#fff;padding:20px;border-radius:0 0 10px 10px">${hi}<p>${T.cnt}: <b>${esc(payload.count)}</b></p><table style="width:100%;border-collapse:collapse"><thead><tr style="background:${color};color:#fff">${heads.map((h) => `<th style="padding:8px">${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>${more}${btn}<hr><p style="color:#999;font-size:0.8em;text-align:center">${T.foot}</p></div></div>`;
}

export function telegramText(subject, payload) {
  const lines = (payload.users || []).map((u) => `👤 <b>${esc(u.username)}</b>: ${esc(u.count)}`);
  return `<b>${esc(subject)}</b>\n━━━━━━━━━━━━━━━━\n${lines.join('\n')}${lines.length ? '\n━━━━━━━━━━━━━━━━\n' : ''}📊 الإجمالي: <b>${esc(payload.total ?? payload.count ?? 0)}</b>`;
}

const METHODS = { bank_transfer: 'تحويل بنكي', cash: 'نقدي', cheque: 'شيك', credit_card: 'بطاقة ائتمان', direct_deposit: 'إيداع مباشر', postal_order: 'حوالة بريدية', other: 'أخرى' };
const METHODS_EN = { bank_transfer: 'Bank transfer', cash: 'Cash', cheque: 'Cheque', credit_card: 'Credit card', direct_deposit: 'Direct deposit', postal_order: 'Postal order', other: 'Other' };
// Same look and fields as the old payment notice (Apps Script sendEmailNotification). link = the v2 site address.
export function paymentEmail(p, link = '', lang = 'ar') {
  const en = lang === 'en';
  const L = en ? { title: 'New payment notice', id: '📋 Payment no.', cust: '👤 Customer', amt: '💰 Amount', meth: '💳 Method', date: '📅 Date', st: '📌 Status', by: '👨‍💻 By', inv: '📎 Linked invoices', notes: '📝 Notes', review: '🔍 Review in the system', pend: 'Pending ⏳', conf: 'Confirmed ✅', rights: '© 2026 DCHC - All rights reserved', auto: 'This notice was generated electronically' }
    : { title: 'إشعار سداد جديد', id: '📋 رقم السداد', cust: '👤 العميل', amt: '💰 المبلغ', meth: '💳 طريقة السداد', date: '📅 التاريخ', st: '📌 الحالة', by: '👨‍💻 بواسطة', inv: '📎 الفواتير المرتبطة', notes: '📝 ملاحظات', review: '🔍 مراجعة في النظام', pend: 'قيد الانتظار ⏳', conf: 'مؤكد ✅', rights: '© 2026 DCHC - جميع الحقوق محفوظة', auto: 'تم إنشاء هذا الإشعار إلكترونياً' };
  const pending = p.status === 'pending';
  const row = (k, v, st = 'font-weight:600') => `<tr><td style="padding:10px;color:#666;font-size:0.9em">${k}</td><td style="padding:10px;${st}">${v}</td></tr>`;
  const m = (en ? METHODS_EN : METHODS)[p.method] || p.method || '-';
  const linked = (p.linked || []).map((k) => String(k).split('|')[0]);
  return `<div dir="${en ? 'ltr' : 'rtl'}" style="font-family:'Segoe UI',Tahoma,sans-serif;max-width:600px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.1)"><div style="background:linear-gradient(135deg,#1e3c72,#2a5298);padding:30px 20px;text-align:center"><h1 style="color:#ffd700;margin:0;font-size:1.5em">🚢 DCHC</h1><p style="color:#fff;margin:8px 0 0;font-size:0.9em">Damietta Container &amp; Cargo Handling</p></div><div style="padding:25px 20px"><h2 style="color:#1e3c72;text-align:center;margin-bottom:20px">${L.title}</h2><div style="background:#f8f9fa;border-radius:12px;padding:20px;margin-bottom:15px"><table style="width:100%;border-collapse:collapse">${row(L.id, esc(p.paymentId), 'font-weight:700;color:#1e3c72;font-size:1.1em')}${row(L.cust, esc(p.customerId))}${row(L.amt, Number(p.amount).toFixed(2) + ' ' + esc(p.currency), 'font-weight:700;font-size:1.2em;color:#10b981')}${row(L.meth, esc(m))}${row(L.date, esc(p.date))}${row(L.st, `<span style="background:${pending ? '#f59e0b' : '#10b981'};color:#fff;padding:5px 12px;border-radius:20px;font-weight:600;font-size:0.85em">${pending ? L.pend : L.conf}</span>`, '')}${row(L.by, esc(p.by))}</table></div>${linked.length ? `<div style="background:#eff6ff;border-radius:12px;padding:15px;margin-bottom:15px"><h4 style="color:#1e3c72;margin:0 0 10px">${L.inv}</h4><p style="margin:0;color:#333">${esc(linked.join(', '))}</p></div>` : ''}${p.notes ? `<div style="background:#fffbeb;border-radius:12px;padding:15px;margin-bottom:15px"><h4 style="color:#b45309;margin:0 0 5px">${L.notes}</h4><p style="margin:0;color:#333">${esc(p.notes)}</p></div>` : ''}${link ? `<div style="text-align:center;margin-top:15px"><a href="${esc(link)}" style="background:#1e3c72;color:#ffd700;padding:12px 25px;border-radius:10px;text-decoration:none;font-weight:600;display:inline-block">${L.review}</a></div>` : ''}</div><div style="background:#1e3c72;padding:15px;text-align:center"><p style="color:#94a3b8;margin:0;font-size:0.75em">${L.rights}</p><p style="color:#64748b;margin:3px 0 0;font-size:0.7em">${L.auto}</p></div></div>`;
}
export function paymentTelegram(subject, p) {
  const m = METHODS[p.method] || p.method || '-';
  return `<b>${esc(subject)}</b>\n━━━━━━━━━━━━━━━━\n📋 ${esc(p.paymentId)}\n👤 <b>${esc(p.customerId)}</b>\n💰 ${Number(p.amount).toFixed(2)} ${esc(p.currency)}\n💳 ${esc(m)} · 📅 ${esc(p.date)}\n📌 ${p.status === 'pending' ? 'قيد الانتظار ⏳' : 'مؤكد ✅'}\n👨‍💻 ${esc(p.by)}`;
}
