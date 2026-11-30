// ─────────────────────────────────────────────────────────────────
// «Склад → Заказы (PO)» — трекер комплектности заказов поставщикам (30.11.2026).
//
// Источник заказов — файлы размещений на Общем диске Битрикса:
//   Общий диск / Отдел расходных материалов и запасных частей / Файлы размещений /
//   <год> / <поставщик> / «466-Spares-Stock-Agilent-26-Nov-2026.xlsx»
// Один файл = один заказ (PO). № заказа — число в начале имени файла. Нумерация у
// каждого поставщика своя (№9 есть и у Uvison, и у Sciencix) → позицию заказа
// сопоставляем со складом по паре «№ заказа + партномер».
//
// Факт — остатки 1С (ticketsmodule_onec_stock: order_no = SP_НомерЗаказа,
// part_no = SP_Партномер, gtd = SP_НомерГТД). 1С отдаёт только текущий остаток,
// поэтому историю (пришло / ушло) копим сами: на каждом успешном синке склада
// сравниваем «сейчас на складе» с прошлым разом.
//   • выросло  → пришло (дата — из номера ГТД, иначе сегодня);
//   • убыло    → отправлено (дата — когда заметили; точной даты отгрузки в 1С нет).
// Статусы позиции: «в ожидании» / «на складе» / «отправлена» (+ количества по каждому).
//
// Уведомления ответственному менеджеру из файла (TG + почта + Битрикс + пуш):
//   • заказ собран полностью;
//   • внутри заказа собраны все позиции одного заказчика (если заказчиков ≥ 2).
// ─────────────────────────────────────────────────────────────────
const fetch = require('node-fetch');
const { pool } = require('./auth');

const ROOT_PATH = ['Отдел расходных материалов и запасных частей', 'Файлы размещений'];
// Годы: по умолчанию ВСЕ папки-годы на Общем диске; PO_YEARS_BACK=N — только текущий + N прошлых.
const YEARS_BACK = process.env.PO_YEARS_BACK != null && process.env.PO_YEARS_BACK !== '' ? Number(process.env.PO_YEARS_BACK) : null;
const BASELINE_DAYS = Number(process.env.PO_BASELINE_DAYS || 60);   // см. «первый прогон»
const STOCK_ACCOUNTS = (process.env.ONEC_STOCK_ACCOUNTS || '1330').split(',').map(s => s.trim()).filter(Boolean);

// Имена менеджеров в файлах → полное имя сотрудника (как в Битриксе/ЦУП).
const MANAGER_ALIASES = {
  'ainur': 'Айнур Орныбаева', 'айнур': 'Айнур Орныбаева',
  'rabiga': 'Рабига Нуржанова', 'рабига': 'Рабига Нуржанова',
  'бахытгуль': 'Бахытгуль Даут', 'bakhytgul': 'Бахытгуль Даут', 'bahytgul': 'Бахытгуль Даут',
  'жадыра': 'Жадыра Сагитова', 'zhadyra': 'Жадыра Сагитова',
  'назерке': 'Назерке Марат', 'nazerke': 'Назерке Марат',
  'аруна': 'Аруна Болатова', 'aruna': 'Аруна Болатова',
  'акгулим': 'Акгулим Самиголлаева', 'akgulim': 'Акгулим Самиголлаева', 'ақгүлім': 'Акгулим Самиголлаева',
  'мурат': 'Мурат Булегенов', 'murat': 'Мурат Булегенов',
  'ерлан': 'Ерлан Адильбеков', 'erlan': 'Ерлан Адильбеков', 'yerlan': 'Ерлан Адильбеков',
};

const normPart = s => String(s == null ? '' : s).toUpperCase().replace(/[^0-9A-ZА-ЯЁ]/g, '');
const normPo = s => { const m = String(s == null ? '' : s).match(/\d+(?:\.\d+)?/); return m ? m[0].replace(/^0+(?=\d)/, '') : ''; };
const num = v => { if (typeof v === 'number') return v; const n = Number(String(v == null ? '' : v).replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
const ymd = d => d ? new Date(d).toISOString().slice(0, 10) : null;

// ── Схема ────────────────────────────────────────────────────────────────────
let _ready = null;
function ensure() {
  if (_ready) return _ready;
  _ready = pool.query(`
    CREATE TABLE IF NOT EXISTS ticketsmodule_po_files (
      file_id      BIGINT PRIMARY KEY,           -- id файла на Диске Битрикса
      name         VARCHAR(400),
      supplier     VARCHAR(200),                 -- папка поставщика
      year         INT,
      po_no        VARCHAR(20),                  -- № заказа (из имени файла)
      po_type      VARCHAR(60),                  -- Spares / Consumables / …
      file_customer VARCHAR(200),                -- сегмент имени: Stock / KAL / SGS …
      po_date      DATE,                         -- дата из имени файла
      format       VARCHAR(10),                  -- std (стандарт Ирлана) / legacy
      bx_updated   VARCHAR(40),                  -- UPDATE_TIME Битрикса (перечитать при изменении)
      parsed_at    TIMESTAMPTZ, error TEXT,
      notified_full BOOLEAN DEFAULT FALSE,
      removed      BOOLEAN DEFAULT FALSE);
    CREATE TABLE IF NOT EXISTS ticketsmodule_po_lines (
      id           SERIAL PRIMARY KEY,
      file_id      BIGINT NOT NULL,
      line_key     VARCHAR(160) NOT NULL,        -- партномер#повтор (переживает правку файла)
      line_no      INT,
      part_no      VARCHAR(160), part_norm VARCHAR(160),
      description  TEXT,
      qty          NUMERIC DEFAULT 0,
      contract     TEXT, customer VARCHAR(300),
      manager      VARCHAR(120), manager_full VARCHAR(160),
      -- отслеживание
      checked_at   TIMESTAMPTZ,                  -- когда впервые сверяли со складом
      on_stock     NUMERIC DEFAULT 0,            -- сейчас на складе (на прошлой сверке)
      arrived_qty  NUMERIC DEFAULT 0, arrived_at DATE, arrived_src VARCHAR(10), last_arrived_at DATE,
      shipped_qty  NUMERIC DEFAULT 0, shipped_at DATE,
      gtd          VARCHAR(120),
      pre_tracking BOOLEAN DEFAULT FALSE,        -- закрыта до начала отслеживания (даты неизвестны)
      UNIQUE (file_id, line_key));
    CREATE INDEX IF NOT EXISTS idx_po_lines_key ON ticketsmodule_po_lines(part_norm);
    ALTER TABLE ticketsmodule_po_lines ADD COLUMN IF NOT EXISTS item_code VARCHAR(80);   -- № товара (НоменклатурныйНомер 1С)
    CREATE TABLE IF NOT EXISTS ticketsmodule_po_group_notified (
      file_id BIGINT, customer VARCHAR(300), at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (file_id, customer));
    CREATE TABLE IF NOT EXISTS ticketsmodule_po_events (
      id SERIAL PRIMARY KEY, at TIMESTAMPTZ DEFAULT NOW(), file_id BIGINT, kind VARCHAR(20), text TEXT, recipients TEXT);
    CREATE TABLE IF NOT EXISTS ticketsmodule_po_meta (
      id INT PRIMARY KEY DEFAULT 1, files_at TIMESTAMPTZ, files_error TEXT, match_at TIMESTAMPTZ, match_note TEXT,
      stock_rows INT, baseline_done BOOLEAN DEFAULT FALSE);
  `).catch(e => { _ready = null; throw e; });
  return _ready;
}

// ── Имя файла → № заказа, тип, заказчик, поставщик, дата ─────────────────────
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, july: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
function parseName(fileName) {
  const base = String(fileName || '').replace(/\.(xlsx|xlsm|xls)$/i, '')
    .replace(/#U([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/ /g, ' ');
  const m = base.match(/^\s*(?:purchase\s*order|p\s*[oо](?=[\s.#\d-])\.?)?\s*#?\s*(\d+(?:\.\d+)?)\s*-+\s*(.*)$/i);
  if (!m) return null;
  const parts = m[2].split(/\s*-+\s*/).map(s => s.trim()).filter(Boolean);
  let date = null;
  const dm = base.match(/(\d{1,2})\s*-\s*([A-Za-z]{3,4})\s*-\s*(\d{4})/);
  if (dm && MONTHS[dm[2].toLowerCase()] != null) date = new Date(Date.UTC(Number(dm[3]), MONTHS[dm[2].toLowerCase()], Number(dm[1])));
  return { poNo: normPo(m[1]), poType: parts[0] || '', fileCustomer: parts[1] || '', date };
}

// ── Разбор Excel ─────────────────────────────────────────────────────────────
const COLS = {
  part: /^(product\s*number|cat\.?\s*number|каталож|part\s*n)/i,
  desc: /^(description|описание|наименование на русском)/i,
  qty: /^(qty|quantity|кол-?во)/i,
  contract: /^номер договора/i,
  customer: /^заказчик/i,
  manager: /^ответственный/i,
  legacy: /^договор/i,
};
function findHeader(rows) {
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const r = (rows[i] || []).map(v => String(v == null ? '' : v).trim());
    const idx = {};
    r.forEach((v, j) => {
      for (const [k, re] of Object.entries(COLS)) if (idx[k] == null && re.test(v)) { idx[k] = j; break; }
    });
    if (idx.part != null && idx.qty != null) return { row: i, idx };
  }
  return null;
}
function managerFull(name) {
  const k = String(name || '').trim().split(/\s+/)[0].toLowerCase();
  return MANAGER_ALIASES[k] || (name ? String(name).trim() : '');
}
// Старый формат: «Спец №4, Балтик Контрол, Бахытгуль» в одной ячейке.
function splitLegacy(text) {
  const toks = String(text || '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
  let manager = '';
  const rest = [];
  for (const t of toks) {
    const k = t.split(/\s+/)[0].toLowerCase();
    if (!manager && MANAGER_ALIASES[k] && t.split(/\s+/).length <= 2) { manager = t; continue; }
    rest.push(t);
  }
  const isContract = t => /^(спец|дс(?=[\s№.]|$)|д\/с|договор|доп|№|контракт|po\s|p\.o\.|\d)/i.test(t);
  return { manager, customer: rest.filter(t => !isContract(t)).join(', '), contract: rest.filter(isContract).join(', ') };
}
function parseWorkbook(buffer) {
  const X = require('xlsx');
  const wb = X.read(buffer, { type: 'buffer', cellDates: false });
  for (const sn of wb.SheetNames) {
    const rows = X.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: '', raw: true, blankrows: true });
    const h = findHeader(rows);
    if (!h) continue;
    const { idx } = h;
    const std = idx.customer != null || idx.manager != null;
    const out = [];
    let last = { contract: '', customer: '', manager: '', legacy: '' }, empty = 0;
    for (let i = h.row + 1; i < rows.length && empty < 40; i++) {
      const r = rows[i] || [];
      const part = String(r[idx.part] == null ? '' : r[idx.part]).trim();
      const qty = num(r[idx.qty]);
      if (!part) { empty++; continue; }
      empty = 0;
      if (/^(total|итого|всего)/i.test(part) || !(qty > 0)) continue;
      const cell = k => idx[k] != null ? String(r[idx[k]] == null ? '' : r[idx[k]]).trim() : '';
      // Объединённые ячейки: пусто → значение строки выше.
      for (const k of ['contract', 'customer', 'manager', 'legacy']) { const v = cell(k); if (v) last[k] = v; }
      let contract = last.contract, customer = last.customer, manager = last.manager;
      if (!std && last.legacy) { const l = splitLegacy(last.legacy); contract = l.contract || last.legacy; customer = l.customer; manager = l.manager; }
      out.push({ part, desc: cell('desc'), qty, contract, customer, manager });
    }
    if (out.length) return { format: std ? 'std' : 'legacy', lines: out };
  }
  return { format: null, lines: [] };
}

// ── Диск Битрикса ────────────────────────────────────────────────────────────
async function b24() { return require('./bitrix').b24.apply(null, arguments); }
async function children(folderId) {
  const all = [];
  let start = 0;
  for (let g = 0; g < 100; g++) {
    const r = await b24('disk.folder.getchildren', { id: folderId, start });
    const items = (r && r.result) || [];
    all.push(...items);
    if (r && r.next != null && items.length) start = r.next; else break;
  }
  return all;
}
async function rootFolderId() {
  if (process.env.PO_FOLDER_ID) return Number(process.env.PO_FOLDER_ID);
  const st = await b24('disk.storage.getlist', { filter: { ENTITY_TYPE: 'common' } });
  const storages = (st && st.result) || [];
  for (const s of storages) {
    let r = await b24('disk.storage.getchildren', { id: s.ID });
    let level = (r && r.result) || [];
    let node = null;
    for (const name of ROOT_PATH) {
      node = level.find(x => x.TYPE === 'folder' && String(x.NAME).trim().toLowerCase() === name.toLowerCase());
      if (!node) break;
      level = await children(node.ID);
    }
    if (node) return Number(node.ID);
  }
  throw new Error('Папка «' + ROOT_PATH.join(' / ') + '» не найдена на Общем диске (или у вебхука нет права «Диск»). Можно задать PO_FOLDER_ID.');
}

// Перечитать файлы заказов (только новые/изменённые).
async function syncFiles() {
  await ensure();
  try {
    const root = await rootFolderId();
    const nowY = new Date().getFullYear();
    const years = (await children(root)).filter(f => f.TYPE === 'folder' && /^\d{4}$/.test(String(f.NAME).trim()) && (YEARS_BACK == null || Number(f.NAME) >= nowY - YEARS_BACK));
    const seen = new Set();
    let parsed = 0, failed = 0;
    for (const y of years) {
      for (const sup of (await children(y.ID)).filter(f => f.TYPE === 'folder')) {
        for (const f of (await children(sup.ID)).filter(x => x.TYPE === 'file' && /\.(xlsx|xlsm)$/i.test(x.NAME))) {
          seen.add(Number(f.ID));
          const nm = parseName(f.NAME);
          if (!nm || !nm.poNo) continue;
          const cur = (await pool.query('SELECT bx_updated, error FROM ticketsmodule_po_files WHERE file_id=$1', [f.ID])).rows[0];
          if (cur && cur.bx_updated === String(f.UPDATE_TIME) && !cur.error) continue;
          try {
            const info = await b24('disk.file.get', { id: f.ID });
            const url = info && info.result && info.result.DOWNLOAD_URL;
            if (!url) throw new Error('нет ссылки на скачивание');
            const resp = await fetch(url, { timeout: 60000 });
            if (!resp.ok) throw new Error('скачивание: HTTP ' + resp.status);
            const wb = parseWorkbook(await resp.buffer());
            if (!wb.lines.length) throw new Error('не нашёл таблицу позиций (Product Number + Qty)');
            await saveFile(f, sup.NAME, Number(y.NAME), nm, wb);
            parsed++;
          } catch (e) {
            failed++;
            await pool.query(`INSERT INTO ticketsmodule_po_files (file_id, name, supplier, year, po_no, bx_updated, error, parsed_at)
              VALUES ($1,$2,$3,$4,$5,$6,$7,NOW()) ON CONFLICT (file_id) DO UPDATE SET error=$7, bx_updated=$6, parsed_at=NOW()`,
              [f.ID, f.NAME, sup.NAME, Number(y.NAME), nm.poNo, String(f.UPDATE_TIME), e.message.slice(0, 300)]);
          }
        }
      }
    }
    // Файлы, которых больше нет в папке (в пределах просмотренных лет) — убрать.
    if (seen.size) {
      await pool.query('UPDATE ticketsmodule_po_files SET removed=TRUE WHERE year >= $1 AND NOT (file_id = ANY($2::bigint[]))', [YEARS_BACK == null ? 0 : nowY - YEARS_BACK, [...seen]]);
      await pool.query('UPDATE ticketsmodule_po_files SET removed=FALSE WHERE file_id = ANY($1::bigint[])', [[...seen]]);
    }
    await pool.query(`INSERT INTO ticketsmodule_po_meta (id, files_at, files_error) VALUES (1, NOW(), NULL)
      ON CONFLICT (id) DO UPDATE SET files_at=NOW(), files_error=NULL`);
    return { ok: true, parsed, failed, files: seen.size };
  } catch (e) {
    await pool.query(`INSERT INTO ticketsmodule_po_meta (id, files_error) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET files_error=$1`, [e.message]);
    return { ok: false, error: e.message };
  }
}

async function saveFile(f, supplier, year, nm, wb) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO ticketsmodule_po_files (file_id, name, supplier, year, po_no, po_type, file_customer, po_date, format, bx_updated, parsed_at, error, removed)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW(),NULL,FALSE)
      ON CONFLICT (file_id) DO UPDATE SET name=$2, supplier=$3, year=$4, po_no=$5, po_type=$6, file_customer=$7, po_date=$8, format=$9, bx_updated=$10, parsed_at=NOW(), error=NULL, removed=FALSE`,
      [f.ID, f.NAME, supplier, year, nm.poNo, nm.poType, nm.fileCustomer, nm.date, wb.format, String(f.UPDATE_TIME)]);
    const occ = {}, keys = [];
    const fileCust = /^stock$/i.test(nm.fileCustomer) ? '' : nm.fileCustomer;
    for (let i = 0; i < wb.lines.length; i++) {
      const l = wb.lines[i];
      const pn = normPart(l.part);
      occ[pn] = (occ[pn] || 0) + 1;
      const key = pn + '#' + occ[pn];
      keys.push(key);
      await client.query(`INSERT INTO ticketsmodule_po_lines (file_id, line_key, line_no, part_no, part_norm, description, qty, contract, customer, manager, manager_full)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT (file_id, line_key) DO UPDATE SET line_no=$3, part_no=$4, part_norm=$5, description=$6, qty=$7, contract=$8, customer=$9, manager=$10, manager_full=$11`,
        [f.ID, key, i + 1, l.part, pn, l.desc || '', l.qty, l.contract || '', l.customer || fileCust || (/^stock$/i.test(nm.fileCustomer) ? 'Склад' : ''), l.manager || '', managerFull(l.manager)]);
    }
    await client.query('DELETE FROM ticketsmodule_po_lines WHERE file_id=$1 AND NOT (line_key = ANY($2::varchar[]))', [f.ID, keys]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { client.release(); }
}

// ── Сверка со складом ────────────────────────────────────────────────────────
// Дата выпуска из номера ГТД «50408/281126/0012345» (DDMMYY в середине).
function gtdDate(gtd) {
  const m = String(gtd || '').match(/\/(\d{2})(\d{2})(\d{2})\//);
  if (!m) return null;
  const d = new Date(Date.UTC(2000 + Number(m[3]), Number(m[2]) - 1, Number(m[1])));
  return isNaN(d) || d > new Date(Date.now() + 86400000) ? null : d;
}
async function stockIndex() {
  const { rows } = await pool.query(`SELECT order_no, part_no, qty, gtd, item_code FROM ticketsmodule_onec_stock
    WHERE order_no <> '' AND part_no <> '' AND ($1::varchar[] IS NULL OR account = ANY($1::varchar[]))`, [STOCK_ACCOUNTS.length ? STOCK_ACCOUNTS : null]);
  const idx = new Map();
  for (const r of rows) {
    const k = normPo(r.order_no) + '|' + normPart(r.part_no);
    const e = idx.get(k) || { qty: 0, gtd: '', itemCode: '' };
    e.qty += Number(r.qty) || 0;
    if (!e.gtd && r.gtd) e.gtd = r.gtd;
    if (!e.itemCode && r.item_code) e.itemCode = r.item_code;
    idx.set(k, e);
  }
  return { idx, total: rows.length };
}

// Вызывается после каждого УСПЕШНОГО синка склада (и вручную).
async function matchStock() {
  await ensure();
  const meta = (await pool.query("SELECT * FROM ticketsmodule_onec_meta WHERE source='stock'")).rows[0];
  if (!meta || meta.is_mock || meta.last_error) return { ok: false, skipped: 'склад 1С не синхронизирован (демо или ошибка) — сверку не делаю' };
  const pm = (await pool.query('SELECT * FROM ticketsmodule_po_meta WHERE id=1')).rows[0] || {};
  const { idx, total } = await stockIndex();
  const allStock = Number((await pool.query('SELECT COUNT(*)::int AS n FROM ticketsmodule_onec_stock')).rows[0].n);
  // Защита: выгрузка 1С резко «похудела» (сбой) — не считаем исчезнувшее отправленным.
  if (pm.stock_rows && allStock < pm.stock_rows * 0.5) {
    await setMeta({ match_note: `остатков ${allStock} против ${pm.stock_rows} в прошлый раз — похоже на сбой выгрузки, сверка пропущена` });
    return { ok: false, skipped: 'подозрительно мало остатков' };
  }
  const baseline = !pm.baseline_done;
  const { rows: lines } = await pool.query(`SELECT l.*, f.po_no, f.po_date, f.supplier FROM ticketsmodule_po_lines l
    JOIN ticketsmodule_po_files f ON f.file_id=l.file_id WHERE NOT f.removed ORDER BY f.po_date NULLS LAST, l.file_id, l.line_no`);
  const left = new Map();   // ключ → сколько ещё не распределено
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  let changed = 0;
  for (const l of lines) {
    if (l.pre_tracking) continue;   // отработана до начала отслеживания — остаток не «съедает»
    const k = l.po_no + '|' + l.part_norm;
    if (!left.has(k)) left.set(k, (idx.get(k) || { qty: 0 }).qty);
    const avail = left.get(k);
    const qty = Number(l.qty) || 0;
    const cur = Math.min(avail, qty);
    left.set(k, avail - cur);
    const gtd = (idx.get(k) || {}).gtd || l.gtd || '';
    const itemCode = (idx.get(k) || {}).itemCode || l.item_code || null;
    let { arrived_qty: aq, shipped_qty: sq, arrived_at, last_arrived_at, shipped_at, arrived_src } = l;
    aq = Number(aq) || 0; sq = Number(sq) || 0;
    const prev = Number(l.on_stock) || 0;
    let pre = l.pre_tracking;
    if (!l.checked_at) {
      // Первая сверка позиции: прошлого не знаем.
      if (cur > 0) { aq = cur; const g = gtdDate(gtd); arrived_at = g || today; arrived_src = g ? 'gtd' : 'seen'; last_arrived_at = arrived_at; }
      else if (l.po_date && (today - new Date(l.po_date)) / 86400000 > BASELINE_DAYS) {
        // Старый заказ, на складе нет → отработан до начала отслеживания.
        aq = qty; sq = qty; pre = true;
      }
    } else {
      if (cur > prev) {
        aq = Math.min(qty, aq + (cur - prev));
        const g = gtdDate(gtd);
        if (!arrived_at) { arrived_at = g || today; arrived_src = g ? 'gtd' : 'seen'; }
        last_arrived_at = g && (!last_arrived_at || g > new Date(last_arrived_at)) ? g : today;
      }
      if (cur < prev) { sq = Math.min(aq, sq + (prev - cur)); shipped_at = today; }
    }
    await pool.query(`UPDATE ticketsmodule_po_lines SET checked_at=COALESCE(checked_at,NOW()), on_stock=$1, arrived_qty=$2, arrived_at=$3, arrived_src=$4,
      last_arrived_at=$5, shipped_qty=$6, shipped_at=$7, gtd=$8, pre_tracking=$9, item_code=$11 WHERE id=$10`,
      [cur, aq, arrived_at, arrived_src, last_arrived_at, sq, shipped_at, gtd || null, !!pre, l.id, itemCode]);
    if (cur !== prev || aq !== Number(l.arrived_qty) || sq !== Number(l.shipped_qty)) changed++;
  }
  await setMeta({ match_at: new Date(), match_note: null, stock_rows: allStock, baseline_done: true });
  const sent = await notifyCompleted(baseline);
  return { ok: true, lines: lines.length, changed, stockRowsWithOrder: total, baseline, notified: sent };
}
async function setMeta(f) {
  const cols = Object.keys(f);
  await pool.query(`INSERT INTO ticketsmodule_po_meta (id, ${cols.join(',')}) VALUES (1, ${cols.map((_, i) => '$' + (i + 1)).join(',')})
    ON CONFLICT (id) DO UPDATE SET ${cols.map((c, i) => `${c}=$${i + 1}`).join(',')}`, cols.map(c => f[c]));
}

// ── Уведомления ──────────────────────────────────────────────────────────────
const _bidCache = new Map();
async function bidByName(full) {
  if (!full) return null;
  if (_bidCache.has(full)) return _bidCache.get(full);
  let bid = null;
  try {
    const { USERS } = require('./constants');
    const hit = Object.entries(USERS || {}).find(([, n]) => String(n).trim().toLowerCase() === full.toLowerCase());
    if (hit) bid = Number(hit[0]);
  } catch (_) { /* нет справочника */ }
  if (!bid) {
    const r = await pool.query('SELECT bitrix_user_id FROM ticketsmodule_users WHERE active=true AND lower(display_name)=lower($1) AND bitrix_user_id IS NOT NULL LIMIT 1', [full]).catch(() => ({ rows: [] }));
    if (r.rows[0]) bid = Number(r.rows[0].bitrix_user_id);
  }
  if (!bid) {
    const [name, last] = full.split(/\s+/);
    try {
      const r = await b24('user.get', { FILTER: { NAME: name, LAST_NAME: last, ACTIVE: true } });
      const u = ((r && r.result) || [])[0];
      if (u) bid = Number(u.ID);
    } catch (_) { /* нет права user */ }
  }
  _bidCache.set(full, bid);
  return bid;
}
async function send(bids, title, text, fileId, kind) {
  const pn = require('./procurement-notify');
  const html = pn.emailHtml({ title, color: '#2e7d32', lines: text.split('\n').filter(Boolean).map(s => ['', s]), dashUrl: (process.env.PUBLIC_URL || '') + '/finance-stock.html#orders' });
  const names = [];
  for (const b of bids) {
    await pn.notifyPerson(b, { reason: 'po_' + kind, tgText: '📦 <b>' + pn.esc(title) + '</b>\n' + pn.esc(text), subject: title, html, url: '/finance-stock.html#orders' }).catch(e => console.warn('po notify:', e.message));
    names.push(b);
  }
  await pool.query('INSERT INTO ticketsmodule_po_events (file_id, kind, text, recipients) VALUES ($1,$2,$3,$4)', [fileId, kind, title + ' — ' + text, names.join(',')]);
}
// silent=true (первый прогон): только отметить уже собранное, без рассылки.
async function notifyCompleted(silent) {
  const { rows: files } = await pool.query('SELECT * FROM ticketsmodule_po_files WHERE NOT removed AND error IS NULL');
  let n = 0;
  for (const f of files) {
    const { rows: ls } = await pool.query('SELECT * FROM ticketsmodule_po_lines WHERE file_id=$1 ORDER BY line_no', [f.file_id]);
    if (!ls.length) continue;
    const done = l => Number(l.arrived_qty) >= Number(l.qty);
    const live = ls.some(l => !l.pre_tracking);
    const head = `Заказ ${f.po_no} (${f.supplier})`;
    // По заказчикам — только если в заказе их несколько.
    const groups = {};
    ls.forEach(l => { const c = l.customer || '—'; (groups[c] = groups[c] || []).push(l); });
    const multi = Object.keys(groups).length > 1;
    if (multi) {
      for (const [cust, gl] of Object.entries(groups)) {
        if (!gl.every(done)) continue;
        const ex = await pool.query('SELECT 1 FROM ticketsmodule_po_group_notified WHERE file_id=$1 AND customer=$2', [f.file_id, cust]);
        if (ex.rows.length) continue;
        await pool.query('INSERT INTO ticketsmodule_po_group_notified (file_id, customer) VALUES ($1,$2) ON CONFLICT DO NOTHING', [f.file_id, cust]);
        if (silent || !gl.some(l => !l.pre_tracking)) continue;
        const bids = [...new Set((await Promise.all([...new Set(gl.map(l => l.manager_full).filter(Boolean))].map(bidByName))).filter(Boolean))];
        await send(bids, `${head}: собраны позиции для ${cust}`,
          `Все ${gl.length} поз. для «${cust}» на складе — можно отгружать.\n` + gl.map(l => `• ${l.part_no} — ${l.description || ''} × ${Number(l.qty)}`).join('\n'), f.file_id, 'customer');
        n++;
      }
    }
    if (!f.notified_full && ls.every(done)) {
      await pool.query('UPDATE ticketsmodule_po_files SET notified_full=TRUE WHERE file_id=$1', [f.file_id]);
      if (silent || !live) continue;
      const bids = [...new Set((await Promise.all([...new Set(ls.map(l => l.manager_full).filter(Boolean))].map(bidByName))).filter(Boolean))];
      await send(bids, `${head} собран полностью`, `Все ${ls.length} поз. заказа на складе.` + (multi ? '\nЗаказчики: ' + Object.keys(groups).join(', ') : ''), f.file_id, 'full');
      n++;
    }
  }
  return n;
}

// ── Отдача на страницу ───────────────────────────────────────────────────────
function lineStatus(l) {
  const qty = Number(l.qty) || 0, aq = Number(l.arrived_qty) || 0, sq = Number(l.shipped_qty) || 0, cur = Number(l.on_stock) || 0;
  const waiting = Math.max(0, qty - aq);
  const status = waiting > 0 && aq === 0 ? 'waiting' : cur > 0 ? 'stock' : (aq > 0 && sq >= aq && waiting === 0) ? 'shipped' : waiting > 0 ? 'partial' : 'stock';
  return { waiting, onStock: cur, shipped: sq, arrived: aq, status };
}
async function getBoard() {
  await ensure();
  const meta = (await pool.query('SELECT * FROM ticketsmodule_po_meta WHERE id=1')).rows[0] || null;
  const { rows: files } = await pool.query('SELECT * FROM ticketsmodule_po_files WHERE NOT removed ORDER BY po_date DESC NULLS LAST, supplier, po_no');
  const { rows: lines } = await pool.query(`SELECT l.* FROM ticketsmodule_po_lines l JOIN ticketsmodule_po_files f ON f.file_id=l.file_id WHERE NOT f.removed ORDER BY l.file_id, l.line_no`);
  const byFile = {};
  lines.forEach(l => { (byFile[l.file_id] = byFile[l.file_id] || []).push(l); });
  const today = Date.now();
  const orders = files.map(f => {
    const ls = (byFile[f.file_id] || []).map(l => {
      const s = lineStatus(l);
      return { no: l.line_no, part: l.part_no, desc: l.description, qty: Number(l.qty), customer: l.customer, contract: l.contract,
        manager: l.manager_full || l.manager, ...s, arrivedAt: ymd(l.arrived_at), arrivedSrc: l.arrived_src, lastArrivedAt: ymd(l.last_arrived_at),
        shippedAt: ymd(l.shipped_at), gtd: l.gtd, pre: !!l.pre_tracking, itemCode: l.item_code || '',
        waitDays: s.waiting > 0 && f.po_date ? Math.floor((today - new Date(f.po_date)) / 86400000) : null };
    });
    const qty = ls.reduce((a, l) => a + l.qty, 0), arrived = ls.reduce((a, l) => a + Math.min(l.arrived, l.qty), 0);
    const st = !ls.length ? 'empty' : ls.every(l => l.pre) ? 'archived' : ls.every(l => l.status === 'shipped') ? 'shipped' : arrived >= qty ? 'complete' : arrived > 0 ? 'partial' : 'waiting';
    // Полное название заказа как в имени файла: «466-Spares-Stock-Agilent» (без даты и расширения).
    const label = String(f.name || '').replace(/\.(xlsx|xlsm|xls)$/i, '').replace(/\u00a0/g, ' ')
      .replace(/\s*-?\s*\d{1,2}\s*-\s*[A-Za-z]{3,4}\s*-\s*\d{4}.*$/, '').replace(/\s*-\s*/g, '-').replace(/-{2,}/g, '-').replace(/-+$/, '').trim();
    return { id: String(f.file_id), poNo: f.po_no, label: label || ('№ ' + f.po_no), supplier: f.supplier, year: f.year, type: f.po_type, fileCustomer: f.file_customer, date: ymd(f.po_date),
      name: f.name, format: f.format, error: f.error, status: st, qty, arrived,
      customers: [...new Set(ls.map(l => l.customer).filter(Boolean))], managers: [...new Set(ls.map(l => l.manager).filter(Boolean))],
      counts: { waiting: ls.filter(l => l.status === 'waiting' || l.status === 'partial').length, stock: ls.filter(l => l.status === 'stock').length, shipped: ls.filter(l => l.status === 'shipped').length },
      lines: ls };
  });
  const events = (await pool.query('SELECT at, kind, text FROM ticketsmodule_po_events ORDER BY at DESC LIMIT 30')).rows;
  // На складе с № заказа, но ни в одном файле заказа такой пары «№ + партномер» нет:
  // ошибка в № заказа/партномере в 1С или файл заказа не разобран/не лежит в папке.
  const keys = new Set(lines.map(l => {
    const f = files.find(x => String(x.file_id) === String(l.file_id));
    return (f ? f.po_no : '') + '|' + l.part_norm;
  }));
  const { rows: st } = await pool.query(`SELECT order_no, part_no, name, item_code, qty, gtd FROM ticketsmodule_onec_stock
    WHERE order_no <> '' AND ($1::varchar[] IS NULL OR account = ANY($1::varchar[])) ORDER BY order_no, part_no`, [STOCK_ACCOUNTS.length ? STOCK_ACCOUNTS : null]).catch(() => ({ rows: [] }));
  const unmatched = st.filter(r => !keys.has(normPo(r.order_no) + '|' + normPart(r.part_no)))
    .map(r => ({ orderNo: r.order_no, part: r.part_no, name: r.name, itemCode: r.item_code, qty: Number(r.qty) || 0, gtd: r.gtd }));
  return { meta, orders, events, unmatched };
}

// После синка склада: файлы перечитываем не чаще раза в 30 мин, сверку — каждый раз.
let _busy = false, _filesAt = 0;
async function afterStockSync() {
  if (_busy) return; _busy = true;
  try {
    if (Date.now() - _filesAt > 30 * 60 * 1000) { _filesAt = Date.now(); await syncFiles(); }
    await matchStock();
  } catch (e) { console.warn('stock-orders:', e.message); }
  finally { _busy = false; }
}
// ── Для «Реализации»: статус позиций заказа по сделке ОРМ ─────────────────────
// Связь: поле сделки «Номер PO» (число «466» или полное «466-Spares-Stock-Agilent»)
// и/или номер договора (сделки и «Номер договора клиента») ↔ «Номер договора» в
// строках файла заказа. Номера PO повторяются у поставщиков — если по одному
// числу находится несколько заказов и договор не помогает выбрать, честно
// отвечаем «неоднозначно», а не показываем чужие позиции.
const normC = s => String(s == null ? '' : s).toLowerCase().replace(/договор|контракт|спецификация|приложение|спец\.?|№|\bno\b\.?/g, '').replace(/[^0-9a-zа-яё]/g, '');
const okC = s => s.length >= 6 && /\d/.test(s);
const normLabel = s => String(s == null ? '' : s).toLowerCase().replace(/^\s*(purchase\s*order|p\s*[oо])(?=[\s.#\d-])\.?/, '').replace(/[^0-9a-zа-яё]/g, '');
let _dealCache = null;
async function orderData() {
  if (_dealCache && Date.now() - _dealCache.at < 2 * 60 * 1000) return _dealCache;
  await ensure();
  const { rows: files } = await pool.query('SELECT file_id, po_no, name, supplier FROM ticketsmodule_po_files WHERE NOT removed AND error IS NULL');
  const { rows: lines } = await pool.query('SELECT l.* FROM ticketsmodule_po_lines l JOIN ticketsmodule_po_files f ON f.file_id=l.file_id WHERE NOT f.removed');
  const byFile = {}, byContract = {};
  for (const l of lines) {
    (byFile[l.file_id] = byFile[l.file_id] || []).push(l);
    const c = normC(l.contract);
    if (okC(c)) (byContract[c] = byContract[c] || []).push(l);
  }
  files.forEach(f => { f.label = String(f.name || '').replace(/\.(xlsx|xlsm|xls)$/i, '').replace(/\s*-?\s*\d{1,2}\s*-\s*[A-Za-z]{3,4}\s*-\s*\d{4}.*$/, '').replace(/\s*-\s*/g, '-').replace(/-{2,}/g, '-').replace(/-+$/, '').trim(); f.nl = normLabel(f.label); });
  _dealCache = { at: Date.now(), files, byFile, byContract, fileById: Object.fromEntries(files.map(f => [String(f.file_id), f])) };
  return _dealCache;
}
function summarize(ls, fileById) {
  const sum = { orders: [...new Set(ls.map(l => (fileById[String(l.file_id)] || {}).label).filter(Boolean))], lines: ls.length, qty: 0, arrived: 0, onStock: 0, shipped: 0, waiting: 0, lastArrivedAt: null };
  for (const l of ls) {
    const s = lineStatus(l);
    sum.qty += Number(l.qty) || 0; sum.arrived += Math.min(s.arrived, Number(l.qty) || 0); sum.onStock += s.onStock; sum.shipped += s.shipped; sum.waiting += s.waiting;
    const la = l.last_arrived_at || l.arrived_at;
    if (la && (!sum.lastArrivedAt || new Date(la) > new Date(sum.lastArrivedAt))) sum.lastArrivedAt = ymd(la);
  }
  sum.status = sum.waiting > 0 ? (sum.arrived > 0 ? 'partial' : 'waiting') : (sum.onStock > 0 ? 'stock' : 'shipped');
  if (ls.every(l => l.pre_tracking)) sum.status = 'archived';
  return sum;
}
// deals: [{ id, poNo, contractNo, clientContractNo }] → { [dealId]: summary }
async function statusForDeals(deals) {
  const d = await orderData();
  const out = {};
  for (const deal of deals || []) {
    const contracts = [deal.contractNo, deal.clientContractNo].map(normC).filter(okC);
    const cMatch = l => contracts.includes(normC(l.contract));
    let ls = [], ambiguous = false, files = [];
    const po = String(deal.poNo || '').trim();
    if (po) {
      const nl = normLabel(po), n = normPo(po);
      files = /[a-zа-я]{3,}/i.test(po.replace(/^\s*(purchase\s*order|p\s*[oо])/i, '')) ? d.files.filter(f => f.nl && (f.nl === nl || f.nl.startsWith(nl) || nl.startsWith(f.nl))) : [];
      if (!files.length && n) files = d.files.filter(f => f.po_no === n);
      if (files.length > 1) {
        const narrowed = files.filter(f => (d.byFile[f.file_id] || []).some(cMatch));
        if (narrowed.length) files = narrowed; else ambiguous = true;
      }
      if (!ambiguous) for (const f of files) {
        const fl = d.byFile[f.file_id] || [];
        const own = fl.filter(cMatch);
        ls.push(...(own.length ? own : fl));
      }
    }
    if (!ls.length && !ambiguous) { const seen = new Set(); for (const c of contracts) for (const l of (d.byContract[c] || [])) if (!seen.has(l.id)) { seen.add(l.id); ls.push(l); } }
    if (ambiguous) out[deal.id] = { ambiguous: true, poNo: po, candidates: files.map(f => f.label) };
    else if (ls.length) out[deal.id] = { ...summarize(ls, d.fileById), via: po && files.length ? 'po' : 'contract' };
  }
  return out;
}

// Полный цикл: файлы → сверка. Для кнопки «Обновить» и таймера.
async function refreshAll() {
  const files = await syncFiles();
  const match = await matchStock().catch(e => ({ ok: false, error: e.message }));
  return { files, match };
}

module.exports = { ensure, syncFiles, matchStock, refreshAll, afterStockSync, statusForDeals, getBoard, parseWorkbook, parseName, splitLegacy, gtdDate, normPart, normPo, managerFull, lineStatus };
