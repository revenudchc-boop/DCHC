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
    // no usable key: compare whole content, full replace only if different
    const A = src.rows.map(rowKey).sort(), B = dst.rows.map(rowKey).sort();
    if (A.length === B.length && A.every((x, i) => x === B[i])) { console.log(`${table}: unchanged (${A.length})`); return; }
    await q(TO, `DELETE FROM ${table}`); writes++;
    await insertRows(table, cols, src.rows);
    return;
  }
  const kf = (row) => JSON.stringify(idx.map((i) => { const c = row[i]; return c == null || c.type === 'null' ? null : String(c.value); }));
  const dm = new Map(dst.rows.map((r) => [kf(r), rowKey(r)]));
  const sm = new Set(), ch = [];
  for (const r of src.rows) { const k = kf(r); sm.add(k); if (dm.get(k) !== rowKey(r)) ch.push(r); }
  const gone = [...dm.keys()].filter((k) => !sm.has(k));
  for (const k of gone) {
    const vals = JSON.parse(k);
    await q(TO, `DELETE FROM ${table} WHERE ${pks.map((p) => p + ' = ?').join(' AND ')}`, vals); writes++;
  }
  await insertRows(table, cols, ch);
  console.log(`${table}: ${src.rows.length} rows, changed/new ${ch.length}, removed ${gone.length}`);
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

  // 1. watermarks on the backup
  const invWm = Number(await one(TO, 'SELECT max(id) FROM invoices')) || 0;
  console.log('watermarks: invoices ' + invWm);

  // 2. new invoices (keyset)
  const touched = [];
  const oldNames = new Map();
  const grabOld = async (ids) => { for (let i = 0; i < ids.length; i += 100) { const part = ids.slice(i, i + 100); const r = await q(TO, `SELECT id, detail FROM invoices WHERE id IN (${part.map(() => '?').join(',')})`, part); for (const row of r.rows) { let n = []; try { n = JSON.parse(val(row, 1) || '{}').n || []; } catch {} oldNames.set(String(val(row, 0)), n); } } };
  let after = invWm;
  for (;;) {
    const r = await q(FROM, 'SELECT * FROM invoices WHERE id > ? ORDER BY id LIMIT 2000', [after]);
    if (!r.rows.length) break;
    const cols = r.cols.map((c) => c.name);
    await insertRows('invoices', cols, r.rows);
    for (const row of r.rows) touched.push(Number(val(row, r.cols.findIndex((c) => c.name === 'id'))));
    after = touched[touched.length - 1];
    if (r.rows.length < 2000) break;
  }

  // 3. changed invoices: hash-check the recent window on both sides
  // Whole table, id + hash only (one pass per side; the same rows the id diff in step 4 reads anyway),
  // so an edit to ANY older invoice is caught, not just the latest ~1000.
  const hashOf = async (side) => {
    const m = new Map();
    const r = await q(side, 'SELECT id, content_hash FROM invoices');
    for (const row of r.rows) m.set(String(val(row, 0)), val(row, 1));
    return m;
  };
  const [hs, ht] = [await hashOf(FROM), await hashOf(TO)];
  const changed = [...hs.keys()].filter((id) => ht.get(id) !== hs.get(id));
  if (changed.length) {
    console.log('changed invoices (full hash check): ' + changed.length);
    await grabOld(changed);
    for (let i = 0; i < changed.length; i += 200) {
      const part = changed.slice(i, i + 200);
      const r = await q(FROM, `SELECT * FROM invoices WHERE id IN (${part.map(() => '?').join(',')})`, part);
      await insertRows('invoices', r.cols.map((c) => c.name), r.rows);
    }
    touched.push(...changed.map(Number));
  }

  // 4. full id diff (weekly = cheap), both directions:
  //    a) repair: ids the primary has but the backup lost (e.g. after an interrupted run)
  //    b) delete: ids the primary deleted, confirmed by a second read, and never a mass delete
  const [isrc, idst] = [new Set(hs.keys()), new Set(ht.keys())]; // ids from the full scan above (no second scan)
  const missing = [...isrc].filter((id) => !idst.has(id));
  if (missing.length) {
    console.log('repairing invoices missing on backup: ' + missing.length);
    for (let i = 0; i < missing.length; i += 200) {
      const part = missing.slice(i, i + 200);
      const r = await q(FROM, `SELECT * FROM invoices WHERE id IN (${part.map(() => '?').join(',')})`, part);
      await insertRows('invoices', r.cols.map((c) => c.name), r.rows);
    }
    touched.push(...missing.map(Number));
  }
  let gone = [...idst].filter((id) => !isrc.has(id));
  if (gone.length > 50) throw new Error('refusing to delete ' + gone.length + ' invoices from the backup - looks wrong, aborting');
  if (gone.length) {
    // confirm against a fresh read before deleting anything
    const recheck = await q(FROM, `SELECT id FROM invoices WHERE id IN (${gone.map(() => '?').join(',')})`, gone);
    const stillThere = new Set(recheck.rows.map((r) => String(val(r, 0))));
    gone = gone.filter((id) => !stillThere.has(id));
    for (const id of gone) {
      await grabOld([id]);
      const nm = oldNames.get(String(id)) || [];
      for (let k = 0; k < nm.length; k += 400) { const p2 = nm.slice(k, k + 400); await q(TO, `DELETE FROM invoice_containers WHERE invoice_id = ? AND container_norm IN (${p2.map(() => '?').join(',')})`, [id, ...p2]); }
      await q(TO, 'DELETE FROM invoices WHERE id = ?', [id]);
      writes += 2;
    }
    if (gone.length) console.log('deleted on backup: ' + gone.length);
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
    for (const id of gone) { await q(TO, 'DELETE FROM credit_notes WHERE id = ?', [id]); writes++; }
    console.log(`credit_notes: primary=${pm.size} copied/updated=${need.length} removed=${gone.length}`);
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
  if (String(cs) !== String(ct)) throw new Error('invoice counts differ after sync');
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${reads} read queries, ~${writes} write ops on backup`);
}

main().catch((e) => { console.error('SYNC FAILED: ' + e.message); process.exit(1); });
