// Email bodies. Same look as the old DCHC notices. Only counts, numbers and totals; used by the real sender and by the sample test.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
export function invoiceEmail(payload, lang = 'ar') {
  const rows = (payload.shown || []).map((x) => `<tr><td style="padding:8px;border-bottom:1px solid #ddd">${esc(x.finalNumber)}</td><td style="padding:8px;border-bottom:1px solid #ddd">${esc(x.vessel || '-')}</td><td style="padding:8px;border-bottom:1px solid #ddd">${Number(x.total).toLocaleString('en-US', { minimumFractionDigits: 2 })} ${esc(x.currency)}</td></tr>`).join('');
  return `<div dir="rtl" style="font-family:Tahoma;max-width:600px;margin:0 auto;background:#f5f5f5;padding:16px"><div style="background:#1e3c72;color:#fff;padding:20px;text-align:center;border-radius:10px 10px 0 0"><h2 style="margin:0">🆕 فواتير جديدة</h2><p style="margin:8px 0 0">شركة دمياط لتداول الحاويات و البضائع</p></div><div style="background:#fff;padding:20px;border-radius:0 0 10px 10px"><p>عدد الفواتير الجديدة: <b>${esc(payload.count)}</b></p><table style="width:100%;border-collapse:collapse"><thead><tr style="background:#4361ee;color:#fff"><th>رقم الفاتورة</th><th>السفينة</th><th>الإجمالي</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
}

export function telegramText(subject, payload) {
  const lines = (payload.users || []).map((u) => `👤 <b>${esc(u.username)}</b>: ${esc(u.count)}`);
  return `<b>${esc(subject)}</b>\n━━━━━━━━━━━━━━━━\n${lines.join('\n')}${lines.length ? '\n━━━━━━━━━━━━━━━━\n' : ''}📊 الإجمالي: <b>${esc(payload.total ?? payload.count ?? 0)}</b>`;
}
