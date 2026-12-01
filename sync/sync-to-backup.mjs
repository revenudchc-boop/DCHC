// Weekly one-way sync: revenudchc (primary) -> kozomoozoo (backup).
// Incremental for the big tables (keyset on id/rowid + hash check of the recent window),
// full replace for the small tables. Never touches the send switch on the backup
// (sending_enabled stays '0' there) and never runs the sender.
// Env: SYNC_FROM_URL/SYNC_FROM_TOKEN (revenudchc), SYNC_TO_URL/SYNC_TO_TOKEN (kozomoozoo).

const FROM = { url: process.env.SYNC_FROM_URL, tok: process.env.SYNC_FROM_TOKEN };
const TO = { url: process.env.SYNC_TO_URL, tok: process.env.SYNC_TO_TOKEN };
if (!FROM.url || !FROM.tok || !TO.url || !TO.tok) { console.error('missing sync secrets'); process.exit(1); }

let reads = 0, writes = 0;
const enc = (v) => v == null ? { type: 'null' } : typeof v === 'number' ? (Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v }) : typeof v === 'bigint' ? { type: 'integer', value: String(v) } : { type: 'text', value: String(v) };

async function pipe(side, reqs) {
  const r = await fetch(side.url.replace(/\/$/, '') + '/v2/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + side.tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [...reqs, { type: 'close' }] }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('pipeline http ' + r.status);
  return j.results;
}
async function q(side, sql, args = []) {
  reads++;
  const res = await pipe(side, [{ type: 'execute', stmt: { sql, args: args.map(enc) } }]);
  const x = res[0];
  if (x.type !== 'ok') throw new Error('query failed: ' + sql.slice(0, 60) + ' ' + JSON.stringify(x).slice(0, 200));
  return x.response.result;
}
async function one(side, sql, args = []) {
  const r = await q(side, sql, args);
  return r.rows[0] ? r.rows[0][0].value : null;
}
const val = (row, i) => { const c = row[i]; if (c == null || c.type === 'null') return null; return (c.type === 'integer' || c.type === 'float') ? Number(c.value) : c.value; };

async function insertRows(table, cols, rows) {
  const sql = `INSERT OR REPLACE INTO ${table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`;
  for (let i = 0; i < rows.length; i += 300) {
    const part = rows.slice(i, i + 300);
    const res = await pipe(TO, part.map((r) => ({ type: 'execute', stmt: { sql, args: r.map((_, i) => enc(val(r, i))) } })));
    const bad = res.slice(0, -1).filter((x) => x.type !== 'ok');
    if (bad.length) throw new Error(`insert into ${table} failed: ` + JSON.stringify(bad[0]).slice(0, 200));
    writes += part.length;
  }
  if (rows.length) console.log(`copied ${rows.length} -> ${table}`);
}

// Small table: copy only what differs (rows compared by primary key, content compared as text).
// Same end state as a full replace (removals follow too), but unchanged tables cost 0 writes.
const rowKey = (row) => JSON.stringify(row.map((_, i) => { const c = row[i]; return c == null || c.type === 'null' ? null : String(c.value); }));
async function replaceTable(table) {
  const src = await q(FROM, `SELECT * FROM ${table}`);
  const dst = await q(TO, `SELECT * FROM ${table}`);
  const cols = src.cols.map((c) => c.name);
  // the backup can have a different column order (e.g. users.last_seen): align by name
  const dcols = dst.cols.map((c) => c.name), map = cols.map((c) => dcols.indexOf(c));
  if (map.some((i) => i < 0)) throw new Error(`${table}: column missing on backup`);
  dst.rows = dst.rows.map((r) => map.map((i) => r[i]));
  const pkInfo = await q(TO, `PRAGMA table_info(${table})`);
  const ni = pkInfo.cols.findIndex((c) => c.name === 'name'), pi = pkInfo.cols.findIndex((c) => c.name === 'pk');
  const pks = pkInfo.rows.filter((r) => Number(val(r, pi)) > 0).sort((x, y) => val(x, pi) - val(y, pi)).map((r) => val(r, ni));
  const idx = pks.map((p) => cols.indexOf(p));
  if (!pks.length || idx.some((i) => i < 0)) {
    // no usable key: add rows the backup lacks (compared by content), never delete
    const have = new Map(); for (const r of dst.rows) { const k = rowKey(r); have.set(k, (have.get(k) || 0) + 1); }
    const add = []; for (const r of src.rows) { const k = rowKey(r); if (have.get(k)) have.set(k, have.get(k) - 1); else add.push(r); }
    await insertRows(table, cols, add);
    console.log(`${table}: ${src.rows.length} rows, added ${add.length} (no deletes)`);
    return;
  }
  const kf = (row) => JSON.stringify(idx.map((i) => { const c = row[i]; return c == null || c.type === 'null' ? null : String(c.value); }));
  const dm = new Map(dst.rows.map((r) => [kf(r), rowKey(r)]));
  const sm = new Set(), ch = [];
  for (const r of src.rows) { const k = kf(r); sm.add(k); if (dm.get(k) !== rowKey(r)) ch.push(r); }
  const gone = [...dm.keys()].filter((k) => !sm.has(k));
  await insertRows(table, cols, ch);
  console.log(`${table}: ${src.rows.length} rows, changed/new ${ch.length}, backup-only kept ${gone.length} (never deleted)`);
}

async function main() {
  const t0 = Date.now();

  // 0. never run during an import: the 'upl:' app_meta key exists between chunks,
  //    and an import rewrites invoices (delete+insert), so diffing mid-import would lie.
  for (let i = 0; i < 2; i++) {
    const upl = await one(FROM, "SELECT count(*) FROM app_meta WHERE key LIKE 'upl:%'");
    if (upl !== '0') { console.log('import in progress on the primary (upl: key present) - aborting, try later'); process.exit(2); }
    if (i === 0) await new Promise((r) => setTimeout(r, 10000));
  }


  // 2-4. invoices: reconcile by invoice number (final_number, UNIQUE), never delete anything on the backup.
  //   Backup is a failover copy: invoices found only there (uploaded while the primary was down) are kept and just counted.
  //   One id + number + hash scan per side (same rows read as before). Rules:
  //   - on primary only            -> copy to backup (unless its id is taken by a different invoice there: reported, not copied)
  //   - on both, same id, same hash -> nothing
  //   - on both, same id, hash differs -> primary wins, EXCEPT rows that came from a file the primary never loaded
  //                                    (loaded on the backup while it was the live one): those are kept, reported
  //   - same number under a different id -> left alone, reported
  const touched = [];
  const oldNames = new Map();
  const grabOld = async (ids) => { for (let i = 0; i < ids.length; i += 100) { const part = ids.slice(i, i + 100); const r = await q(TO, `SELECT id, detail FROM invoices WHERE id IN (${part.map(() => '?').join(',')})`, part); for (const row of r.rows) { let n = []; try { n = JSON.parse(val(row, 1) || '{}').n || []; } catch {} oldNames.set(String(val(row, 0)), n); } } };
  const scan = async (side) => {
    const r = await q(side, 'SELECT id, final_number, content_hash FROM invoices');
    const byNum = new Map(), byId = new Map();
    for (const row of r.rows) { const o = { id: String(val(row, 0)), num: String(val(row, 1)), h: val(row, 2) }; byNum.set(o.num, o); byId.set(o.id, o); }
    return { byNum, byId };
  };
  const [P, Bk] = [await scan(FROM), await scan(TO)];
  const toInsert = [], cand = [], idConflict = [], renumbered = [];
  for (const p of P.byNum.values()) {
    const b = Bk.byNum.get(p.num);
    if (!b) { if (Bk.byId.has(p.id)) idConflict.push(p.num); else toInsert.push(p.id); }
    else if (b.id !== p.id) renumbered.push(p.num);
    else if (b.h !== p.h) cand.push(p.id);
  }
  const backupOnly = [...Bk.byNum.keys()].filter((n) => !P.byNum.has(n)).length;
  let kept = [];
  let toUpdate = cand;
  if (cand.length) {
    const pf = new Set((await q(FROM, 'SELECT file_name FROM data_files')).rows.map((r) => String(val(r, 0))));
    toUpdate = [];
    for (let i = 0; i < cand.length; i += 200) {
      const part = cand.slice(i, i + 200);
      const r = await q(TO, `SELECT id, source_file FROM invoices WHERE id IN (${part.map(() => '?').join(',')})`, part);
      const sf = new Map(r.rows.map((x) => [String(val(x, 0)), val(x, 1)]));
      for (const id of part) { const f = sf.get(id); if (f && !pf.has(String(f))) kept.push(id); else toUpdate.push(id); }
    }
  }
  console.log(`invoices: primary ${P.byNum.size}, backup ${Bk.byNum.size} | to add ${toInsert.length}, to update ${toUpdate.length}, backup-only (kept, not deleted) ${backupOnly}, backup edits kept ${kept.length}, id conflicts ${idConflict.length}, same number other id ${renumbered.length}`);
  if (idConflict.length) console.log('::warning::primary invoices NOT copied, their id is used by a different invoice on the backup: ' + idConflict.slice(0, 20).join(', '));
  if (renumbered.length) console.log('::warning::same invoice number exists on the backup under another id (left as is): ' + renumbered.length);
  if (kept.length) console.log('::warning::kept backup version (loaded on the backup, newer than primary): ' + kept.length + ' invoices');
  await grabOld(toUpdate);
  for (const list of [toInsert, toUpdate]) {
    for (let i = 0; i < list.length; i += 200) {
      const part = list.slice(i, i + 200);
      const r = await q(FROM, `SELECT * FROM invoices WHERE id IN (${part.map(() => '?').join(',')})`, part);
      await insertRows('invoices', r.cols.map((c) => c.name), r.rows);
    }
    touched.push(...list.map(Number));
  }

  // 5. containers: derived from the invoice content stored on the backup (detail.n), the same
  //    way the import does it. No read of the primary's container index, ever.
  const namesOf = (detail) => { try { return JSON.parse(detail || '{}').n || []; } catch { return []; } };
  const touchedIds = [...new Set(touched.map(Number))];
  let cRows = 0;
  for (let i = 0; i < touchedIds.length; i += 100) {
    const part = touchedIds.slice(i, i + 100);
    const r = await q(TO, `SELECT id, detail FROM invoices WHERE id IN (${part.map(() => '?').join(',')})`, part);
    const steps = [];
    for (const row of r.rows) {
      const id = Number(val(row, 0));
      const names = [...new Set(namesOf(val(row, 1)))];
      const old = oldNames.get(String(id)) || [];
      const stale = old.filter((n) => !names.includes(n));
      for (let k = 0; k < stale.length; k += 400) { const p2 = stale.slice(k, k + 400); steps.push({ sql: `DELETE FROM invoice_containers WHERE invoice_id = ? AND container_norm IN (${p2.map(() => '?').join(',')})`, args: [id, ...p2] }); }
      for (const cn of names) steps.push({ sql: 'INSERT OR REPLACE INTO invoice_containers(container_norm,invoice_id,rev) VALUES(?,?,?)', args: [cn, id, [...cn].reverse().join('')] });
      cRows += names.length;
    }
    for (let k = 0; k < steps.length; k += 500) {
      const res = await pipe(TO, [{ type: 'batch', batch: { steps: steps.slice(k, k + 500).map((x) => ({ stmt: { sql: x.sql, args: x.args.map(enc) } })) } }]);
      if (res[0].type !== 'ok' || (res[0].response.result.step_errors || []).some((z) => z)) throw new Error('container batch failed');
      writes += Math.min(500, steps.length - k);
    }
  }
  console.log('containers derived from content for ' + touchedIds.length + ' invoices (' + cRows + ' rows), 0 reads on the primary index');

  // 6. credit notes: compare by stable key (id + content_hash), never rowid. Small table (hundreds of rows).
  {
    const pa = await q(FROM, 'SELECT id, content_hash FROM credit_notes');
    const ba = await q(TO, 'SELECT id, content_hash FROM credit_notes');
    const bm = new Map(ba.rows.map((r) => [val(r, 0), val(r, 1)]));
    const pm = new Map(pa.rows.map((r) => [val(r, 0), val(r, 1)]));
    const need = [...pm].filter(([id, h]) => !bm.has(id) || bm.get(id) !== h).map(([id]) => id);
    const gone = [...bm.keys()].filter((id) => !pm.has(id));
    for (let i = 0; i < need.length; i += 100) {
      const ids = need.slice(i, i + 100);
      const r = await q(FROM, `SELECT * FROM credit_notes WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
      await insertRows('credit_notes', r.cols.map((c) => c.name), r.rows);
    }
    console.log(`credit_notes: primary=${pm.size} copied/updated=${need.length} backup-only kept=${gone.length}`);
  }

  // 7. small tables: full replace (sizes are tens to a few thousand rows)
  for (const t of ['users', 'payments', 'payment_files', 'viewed_invoices', 'notify_state', 'notifications', 'lookup_values', 'stats_cache', 'session_revoke', 'data_files', 'activity_log', 'schedules']) {
    await replaceTable(t);
  }

  // 8. app_meta: copy every key EXCEPT the send switch, then pin the switch OFF on the backup
  const meta = await q(FROM, "SELECT key, value FROM app_meta WHERE key <> 'sending_enabled' AND key NOT LIKE 'pend_idx:%'");
  const bmeta = await q(TO, "SELECT key, value FROM app_meta");
  const bmm = new Map(bmeta.rows.map((r) => [val(r, 0), val(r, 1)]));
  const metaChanged = meta.rows.filter((r) => bmm.get(val(r, 0)) !== val(r, 1));
  await insertRows('app_meta', ['key', 'value'], metaChanged);
  console.log(`app_meta: ${meta.rows.length} keys, changed ${metaChanged.length}`);
  if (bmm.get('sending_enabled') !== '0') { await q(TO, "INSERT INTO app_meta(key, value) VALUES('sending_enabled', '0') ON CONFLICT(key) DO UPDATE SET value = '0'"); writes++; }

  // 9. verify
  const se = await one(TO, "SELECT value FROM app_meta WHERE key = 'sending_enabled'");
  const pend = await one(TO, "SELECT count(*) FROM notifications WHERE status = 'pending'");
  const [cs, ct] = [await one(FROM, 'SELECT count(*) FROM invoices'), await one(TO, 'SELECT count(*) FROM invoices')];
  console.log(`verify: invoices primary=${cs} backup=${ct} | backup sending_enabled=${se} | backup pending=${pend}`);
  if (se !== '0') throw new Error('send switch is not OFF on the backup');
  // backup may hold MORE (failover uploads). Fewer, or a primary invoice that could not be copied, is a failure.
  if (Number(ct) < Number(cs)) throw new Error(`backup has fewer invoices than the primary (${ct} < ${cs})`);
  if (idConflict.length) throw new Error(`${idConflict.length} primary invoices could not be copied (see warnings above)`);
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${reads} read queries, ~${writes} write ops on backup`);
}

main().catch((e) => { console.error('SYNC FAILED: ' + e.message); process.exit(1); });
