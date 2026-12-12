// ─────────────────────────────────────────────────────────────────────────────
// Новый модуль «Логистика» (замена ручной «Таблицы поставок Logistics Department»).
//
// Строка = закупка (смарт «Закупки» 1066, воронка 13), у которой:
//   • родительская сделка из воронки «Инструменты» (0) или «Расходка» (1);
//   • стадия закупки не раньше «Договор / Допсоглашение» и не провальная.
// Данные сделки/закупки/логистики берутся из борда logistics-calc (Битрикс).
// Логисты дозаполняют своё (коносамент, ETD, лицензии, комментарии, № ДТ…) —
// это хранится у нас (ticketsmodule_logx_fields) и перекрывает авто-значения.
//
// «Растаможено»: логист внёс дату выпуска + № ДТ (или отметил вручную), либо
// логистика (1070) дошла до оприходования (дата оприходования / поступления на склад).
// История из Excel (лист «Растаможенные», 1 492 строки) — разово в ticketsmodule_logx_hist
// через POST /api/logx/import (данные в публичный репозиторий не кладём).
// ─────────────────────────────────────────────────────────────────────────────
const { pool } = require('./auth');
const { b24 } = require('./bitrix');

const DEAL_CATS = new Set([0, 1]);                // Инструменты, Расходка
const CAT_NAME = { 0: 'Инструменты', 1: 'Расходка' };
const START_STAGE = 'DT1066_13:CLIENT';           // «Договор / Допсоглашение»
const PACKING_STAGE = 'DT1066_13:UC_ZGC0GD';      // «Packing List» — с неё строка оранжевая
// Автоматически растаможенные закупки из ЦУП показываем во вкладке «Растаможено»
// только с этой даты: всё раньше уже есть в истории из Excel (без дублей).
const CUP_CLEARED_FROM = '2026-12-01';
const FIELDS = ['konosament', 'resp', 'etd', 'release', 'licenses', 'comment', 'tracking', 'dt_no', 'incoterms'];

let _ready = null;
function ensure() {
  if (_ready) return _ready;
  _ready = (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS ticketsmodule_logx_fields (
      purch_id INTEGER PRIMARY KEY,
      konosament TEXT, resp TEXT, etd TEXT, release TEXT, licenses TEXT, comment TEXT,
      tracking TEXT, dt_no TEXT, incoterms TEXT,
      cleared BOOLEAN DEFAULT FALSE, cleared_at TIMESTAMPTZ,
      seed_po TEXT,
      updated_by TEXT, updated_at TIMESTAMPTZ DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS ticketsmodule_logx_hist (
      id SERIAL PRIMARY KEY, po TEXT,
      konosament TEXT, resp TEXT, etd TEXT, release TEXT, licenses TEXT, comment TEXT,
      tracking TEXT, dt_no TEXT, incoterms TEXT,
      src VARCHAR(12) DEFAULT 'excel', updated_by TEXT, updated_at TIMESTAMPTZ DEFAULT NOW())`);
    // строки текущего листа Excel, которые ещё не удалось связать с закупкой
    await pool.query(`CREATE TABLE IF NOT EXISTS ticketsmodule_logx_seed (
      id SERIAL PRIMARY KEY, po TEXT, data JSONB, purch_id INTEGER, hidden BOOLEAN DEFAULT FALSE)`);
  })().catch(e => { _ready = null; throw e; });
  return _ready;
}

// Разовый импорт Excel: история + текущий лист. Повторно — только с force (заменяет).
async function importSeed(seed, force) {
  await ensure();
  const { rows } = await pool.query('SELECT (SELECT COUNT(*) FROM ticketsmodule_logx_hist)::int h, (SELECT COUNT(*) FROM ticketsmodule_logx_seed)::int s');
  if ((rows[0].h > 0 || rows[0].s > 0) && !force) throw new Error(`Уже импортировано: история ${rows[0].h}, текущие ${rows[0].s}`);
  const K = ['po', 'konosament', 'resp', 'etd', 'release', 'licenses', 'comment', 'tracking', 'dt_no', 'incoterms'];
  const norm = r => { const o = {}; K.forEach(k => { o[k] = r && r[k] != null ? String(r[k]).slice(0, 4000) : ''; }); return o; };
  seed = { hist: (seed.hist || []).map(norm), cur: (seed.cur || []).map(norm) };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (force) { await client.query("DELETE FROM ticketsmodule_logx_hist WHERE src='excel'"); await client.query('DELETE FROM ticketsmodule_logx_seed'); }
    for (const r of seed.hist || []) {
      await client.query(`INSERT INTO ticketsmodule_logx_hist (po, konosament, resp, etd, release, licenses, comment, tracking, dt_no, incoterms, src)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'excel')`, [r.po, r.konosament, r.resp, r.etd, r.release, r.licenses, r.comment, r.tracking, r.dt_no, r.incoterms]);
    }
    for (const r of seed.cur || []) await client.query('INSERT INTO ticketsmodule_logx_seed (po, data) VALUES ($1,$2)', [r.po, JSON.stringify(r)]);
    await client.query('COMMIT');
    console.log(`logx: импорт Excel — история ${seed.hist.length}, текущие ${seed.cur.length}`);
    return { ok: true, hist: seed.hist.length, cur: seed.cur.length };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

// ── Названия стадий (кэш 1 ч) ────────────────────────────────────────────────
let stCache = null, stAt = 0;
async function stageMeta() {
  if (stCache && Date.now() - stAt < 3600e3) return stCache;
  const load = async ent => { try { const r = await b24('crm.status.list', { filter: { ENTITY_ID: ent }, order: { SORT: 'ASC' } }); return r.result || []; } catch (e) { return []; } };
  const [p, l] = await Promise.all([load('DYNAMIC_1066_STAGE_13'), load('DYNAMIC_1070_STAGE_14')]);
  const idx = arr => { const m = {}; arr.forEach((s, i) => { m[s.STATUS_ID] = { name: s.NAME, sort: Number(s.SORT) || i, sem: s.SEMANTICS || null, color: s.COLOR || null }; }); return m; };
  stCache = { purch: idx(p), logi: idx(l), purchList: p.map(s => ({ id: s.STATUS_ID, name: s.NAME, sem: s.SEMANTICS || null })), logiList: l.map(s => ({ id: s.STATUS_ID, name: s.NAME, sem: s.SEMANTICS || null })) };
  stAt = Date.now();
  return stCache;
}

// Ключи сопоставления PO из Excel ↔ закупка: номер заказа у вендора (6+ цифр) и ведущий номер PO.
function poKeys(s) {
  const t = String(s || '');
  const ord = (t.match(/\d{6,}/g) || []).filter(x => !/^20\d{2}$/.test(x));
  const lead = (/^\D{0,8}?(\d{1,4})\s*-/.exec(t) || [])[1] || null;
  return { ord: new Set(ord), lead };
}

const firstName = s => String(s || '').trim().split(/\s+/)[0] || '';

async function getBoard(force) {
  await ensure();
  const lc = require('./logistics-calc');
  const [B, SM] = await Promise.all([lc.getBoard(!!force), stageMeta()]);
  const { rows: F } = await pool.query('SELECT * FROM ticketsmodule_logx_fields');
  const byP = {}; F.forEach(f => { byP[f.purch_id] = f; });

  const startSort = (SM.purch[START_STAGE] || {}).sort;
  const packSort = (SM.purch[PACKING_STAGE] || {}).sort;
  const orders = (B.orders || []).filter(o => DEAL_CATS.has(o.dealCategory) && o.purchStage && (() => {
    const s = SM.purch[o.purchStage]; if (!s) return o.purchStage === START_STAGE;
    if (s.sem === 'F') return false;
    return startSort == null ? true : s.sort >= startSort;
  })());

  // Привязка строк текущего листа Excel к закупкам (один раз; дальше хранится purch_id).
  const { rows: seeds } = await pool.query('SELECT * FROM ticketsmodule_logx_seed WHERE purch_id IS NULL AND hidden = FALSE');
  if (seeds.length) {
    const idx = orders.map(o => ({ o, k: poKeys((o.po || '') + ' ' + (o.purchTitle || '')) }));
    for (const sd of seeds) {
      const k = poKeys(sd.po);
      let hit = null;
      if (k.ord.size) hit = idx.find(x => [...k.ord].some(n => x.k.ord.has(n)));
      if (!hit && k.lead) { const c = idx.filter(x => x.k.lead === k.lead && (x.o.po || '').toLowerCase().includes(String(sd.po).split('-')[1] ? String(sd.po).split('-')[1].trim().toLowerCase().slice(0, 4) : '')); if (c.length === 1) hit = c[0]; }
      if (!hit) continue;
      const pid = hit.o.id;
      if (!byP[pid]) {
        const d = sd.data || {};
        const ins = await pool.query(`INSERT INTO ticketsmodule_logx_fields (purch_id, konosament, resp, etd, release, licenses, comment, tracking, dt_no, incoterms, seed_po, updated_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'импорт Excel') ON CONFLICT (purch_id) DO NOTHING RETURNING *`,
          [pid, d.konosament || null, d.resp || null, d.etd || null, d.release || null, d.licenses || null, d.comment || null, d.tracking || null, d.dt_no || null, d.incoterms || null, sd.po]);
        if (ins.rows[0]) byP[pid] = ins.rows[0];
      }
      await pool.query('UPDATE ticketsmodule_logx_seed SET purch_id=$1 WHERE id=$2', [pid, sd.id]);
    }
  }

  const cur = [], cleared = [];
  for (const o of orders) {
    const f = byP[o.id] || {};
    const ps = SM.purch[o.purchStage] || { name: o.purchStage, sort: 0 };
    const ls = o.logiStage ? (SM.logi[o.logiStage] || { name: o.logiStage }) : null;
    const customs = !!(ls && /тамож/i.test(ls.name || ''));
    const tone = customs ? 'customs' : (ls || (packSort != null && ps.sort >= packSort)) ? 'orange' : 'white';
    // Склад/оприходование или сделка уже дальше склада (подготовка к отгрузке и т.д.)
    const md = o.milestoneDates || {};
    const autoRelease = o.postedDate || o.warehouseDate || (o.milestone >= 8 ? (md[7] || md[8] || null) : null) || ((ls && /оприход|доставка осуществ/i.test(ls.name || '')) ? (md[7] || md[6] || (o.movedTime || '').slice(0, 10) || null) : null);
    const row = {
      id: o.id, logiId: o.logiId, dealId: o.dealId,
      po: o.po || o.purchTitle || '', purchTitle: o.purchTitle,
      dealTitle: o.dealTitle, dealUrl: o.dealUrl, purchUrl: o.purchUrl,
      pipeline: CAT_NAME[o.dealCategory] || '', instrument: o.instrument, manufacturer: o.manufacturer, dept: o.dept,
      managerDeal: o.managerDeal, managerPurch: o.managerPurch,
      stage: ls ? ls.name : ps.name, stageFrom: ls ? 'Логистика' : 'Закупка', purchStage: ps.name, logiStage: ls ? ls.name : null, tone,
      contractDate: o.contractDate, deadline: o.deadline, deadlineLeft: o.deadlineLeft, licensed: o.licensed,
      customsExpected: o.customsExpected, cityCountry: o.cityCountry, docs: o.docs || [],
      auto: { resp: firstName(o.managerDeal), etd: o.shipDate || null, tracking: o.trackingUrl || o.tracking || null, release: autoRelease },
      konosament: f.konosament || '', resp: f.resp || firstName(o.managerDeal) || '',
      etd: f.etd || o.shipDate || '', release: f.release || autoRelease || '',
      licenses: f.licenses || '', comment: f.comment || '',
      tracking: f.tracking || o.trackingUrl || o.tracking || '', dt_no: f.dt_no || '', incoterms: f.incoterms || '',
      clearedManual: !!f.cleared, edited: !!f.updated_by, editedBy: f.updated_by || null, editedAt: f.updated_at || null,
    };
    // Логистика дошла до «Оприходование на склад» / «Доставка осуществлена» — растаможено.
    const logiDone = !!(ls && /оприход|доставка осуществ/i.test(ls.name || ''));
    const isCleared = !!f.cleared || !!(f.release && f.dt_no) || !!autoRelease || logiDone || o.milestone >= 8;
    if (!isCleared) cur.push(row);
    else if (f.updated_by || (row.release && row.release >= CUP_CLEARED_FROM)) cleared.push(row);
  }
  cur.sort((a, b) => ({ customs: 0, orange: 1, white: 2 }[a.tone] - { customs: 0, orange: 1, white: 2 }[b.tone]) || String(a.etd || '9').localeCompare(String(b.etd || '9')));
  cleared.sort((a, b) => String(b.release || '').localeCompare(String(a.release || '')));

  // Строки текущего листа Excel, для которых закупка в ЦУП не нашлась — показываем как «ручные».
  const { rows: orphan } = await pool.query('SELECT id, po, data FROM ticketsmodule_logx_seed WHERE purch_id IS NULL AND hidden = FALSE ORDER BY id');
  const manual = orphan.map(s => ({ seedId: s.id, po: s.po, ...(s.data || {}) }));

  const { rows: H } = await pool.query('SELECT * FROM ticketsmodule_logx_hist ORDER BY NULLIF(release, \'\') DESC NULLS LAST, id DESC');
  return {
    generatedAt: B.generatedAt, cur, cleared, manual,
    hist: H.map(h => ({ hid: h.id, po: h.po, konosament: h.konosament, resp: h.resp, etd: h.etd, release: h.release, licenses: h.licenses, comment: h.comment, tracking: h.tracking, dt_no: h.dt_no, incoterms: h.incoterms, src: h.src })),
    stages: { purch: SM.purchList, logi: SM.logiList },
  };
}

const clean = (v, n) => { const s = v == null ? '' : String(v).trim(); return s ? s.slice(0, n || 2000) : null; };
const ymd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;

async function saveFields(purchId, body, user) {
  await ensure();
  const id = parseInt(purchId, 10); if (!id) throw new Error('Неверный id');
  const v = {
    konosament: clean(body.konosament, 300), resp: clean(body.resp, 120), etd: ymd(body.etd), release: ymd(body.release),
    licenses: clean(body.licenses), comment: clean(body.comment), tracking: clean(body.tracking, 600), dt_no: clean(body.dt_no, 200), incoterms: clean(body.incoterms, 80),
  };
  const cleared = body.cleared === true ? true : body.cleared === false ? false : null;
  const by = (user && (user.display_name || user.username)) || null;
  await pool.query(`INSERT INTO ticketsmodule_logx_fields (purch_id, konosament, resp, etd, release, licenses, comment, tracking, dt_no, incoterms, cleared, cleared_at, updated_by, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11,FALSE),CASE WHEN $11 THEN NOW() END,$12,NOW())
    ON CONFLICT (purch_id) DO UPDATE SET konosament=$2, resp=$3, etd=$4, release=$5, licenses=$6, comment=$7, tracking=$8, dt_no=$9, incoterms=$10,
      cleared=COALESCE($11, ticketsmodule_logx_fields.cleared),
      cleared_at=CASE WHEN $11 IS TRUE THEN NOW() WHEN $11 IS FALSE THEN NULL ELSE ticketsmodule_logx_fields.cleared_at END,
      updated_by=$12, updated_at=NOW()`,
    [id, v.konosament, v.resp, v.etd, v.release, v.licenses, v.comment, v.tracking, v.dt_no, v.incoterms, cleared, by]);
  return { ok: true };
}

async function saveHist(hid, body, user) {
  await ensure();
  const v = { konosament: clean(body.konosament, 300), resp: clean(body.resp, 120), etd: ymd(body.etd), release: ymd(body.release), licenses: clean(body.licenses), comment: clean(body.comment), tracking: clean(body.tracking, 600), dt_no: clean(body.dt_no, 200), incoterms: clean(body.incoterms, 80) };
  await pool.query(`UPDATE ticketsmodule_logx_hist SET konosament=$2, resp=$3, etd=$4, release=$5, licenses=$6, comment=$7, tracking=$8, dt_no=$9, incoterms=$10, updated_by=$11, updated_at=NOW() WHERE id=$1`,
    [parseInt(hid, 10), v.konosament, v.resp, v.etd, v.release, v.licenses, v.comment, v.tracking, v.dt_no, v.incoterms, (user && (user.display_name || user.username)) || null]);
  return { ok: true };
}

// Ручная строка из Excel без закупки: правка, перенос в историю (растаможено) или скрытие.
async function saveSeed(seedId, body, user) {
  await ensure();
  const id = parseInt(seedId, 10);
  const { rows } = await pool.query('SELECT * FROM ticketsmodule_logx_seed WHERE id=$1', [id]);
  if (!rows[0]) throw new Error('Строка не найдена');
  const d = { ...(rows[0].data || {}) };
  FIELDS.forEach(k => { if (body[k] !== undefined) d[k] = body[k] == null ? '' : String(body[k]).slice(0, 2000); });
  if (body.toHistory) {
    await pool.query(`INSERT INTO ticketsmodule_logx_hist (po, konosament, resp, etd, release, licenses, comment, tracking, dt_no, incoterms, src, updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'manual',$11)`, [rows[0].po, d.konosament, d.resp, d.etd, d.release, d.licenses, d.comment, d.tracking, d.dt_no, d.incoterms, (user && (user.display_name || user.username)) || null]);
    await pool.query('UPDATE ticketsmodule_logx_seed SET hidden=TRUE, data=$2 WHERE id=$1', [id, JSON.stringify(d)]);
  } else if (body.hide) {
    await pool.query('UPDATE ticketsmodule_logx_seed SET hidden=TRUE WHERE id=$1', [id]);
  } else {
    await pool.query('UPDATE ticketsmodule_logx_seed SET data=$2 WHERE id=$1', [id, JSON.stringify(d)]);
  }
  return { ok: true };
}

// Импорт из файла Excel логистов: лист 1 — текущие («Для CC»), лист 2 — растаможенные.
// Колонки A–J: PO, коносамент, ответственный, ETD, выпуск, лицензии, комментарий, tracking, № ДТ, Incoterms.
function importXlsx(buf, force) {
  const X = require('xlsx');
  const wb = X.read(buf, { type: 'buffer', cellDates: true });
  const K = ['po', 'konosament', 'resp', 'etd', 'release', 'licenses', 'comment', 'tracking', 'dt_no', 'incoterms'];
  const conv = v => {
    if (v instanceof Date) { if (isNaN(v)) return ''; const d = new Date(v.getTime() + 12 * 3600e3); if (d.getUTCFullYear() < 2000) return ''; const p = n => String(n).padStart(2, '0'); return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`; }  // xlsx даёт полночь со сдвигом пояса — округляем до суток
    return v == null ? '' : String(v).trim();
  };
  const read = ws => {
    if (!ws) return [];
    const aoa = X.utils.sheet_to_json(ws, { header: 1, range: 'A2:J20000', defval: null, raw: true });
    return aoa.filter(r => r && r.some(v => v != null && String(v).trim() !== '')).map(r => { const o = {}; K.forEach((k, i) => { o[k] = conv(r[i]); }); return o; });
  };
  const names = wb.SheetNames;
  return importSeed({ cur: read(wb.Sheets[names[0]]), hist: read(wb.Sheets[names[1]]) }, force);
}

async function histCount() { await ensure(); const r = await pool.query('SELECT COUNT(*)::int n FROM ticketsmodule_logx_hist'); return r.rows[0].n; }

module.exports = { ensure, getBoard, saveFields, saveHist, saveSeed, importSeed, importXlsx, histCount };
