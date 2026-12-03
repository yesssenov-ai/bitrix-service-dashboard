// Google Диск ЦУП — общий диск компании, к которому ЦУП ходит от имени ОДНОЙ
// технической учётки (bitrix@prolabsupport.kz), подключённой суперадмином через «Войти через Google».
//
// Решения:
//  • Тот же OAuth-клиент и тот же адрес возврата, что у почты (/google/callback):
//    никаких сервисных аккаунтов, IAM, JSON-ключей и делегирования на домен.
//  • ЦУП работает ТОЛЬКО внутри выбранного общего диска (driveId): каждый запрос
//    ограничен corpora=drive&driveId, при чтении файла проверяется его driveId —
//    личный «Мой диск» учётки и другие общие диски ЦУПу недоступны.
//  • refresh-токен — AES-256-GCM тем же GOOGLE_TOKEN_KEY (seal/unseal из gmail-lib),
//    в таблице ticketsmodule_google_drive (закрыта для агента по шаблону имени).
//  • Папки модулей (верхний уровень) видят в агенте только те, у кого есть доступ к
//    этому модулю в ЦУП — см. MODULES ниже.
//
// ПРАВИЛО ДЛЯ НОВЫХ МОДУЛЕЙ: любой модуль, который хранит файлы, (1) регистрирует свою
// папку в MODULES (с кодами модулей, которым она видна), (2) после сохранения файла
// вызывает mirror({ path:[Папка, …], ref:[таблица, id], filename, mime, buffer }),
// (3) при удалении — trashRef(таблица, [id…]) ДО или ПОСЛЕ удаления строки (связь
// хранится отдельно, в ticketsmodule_drive_files), (4) добавляет себя в BACKFILL.
// mirror() в незарегистрированную папку отказывает — чтобы файлы нового модуля не
// оказались видны всем через бота.
const crypto = require('crypto');
const fetch = require('node-fetch');
const { pool } = require('./auth');

const SCOPE = 'https://www.googleapis.com/auth/drive';
const API = 'https://www.googleapis.com/drive/v3';
const TEXT_CAP = 12000;
const MAX_READ_BYTES = 20 * 1024 * 1024;
const FOLDER = 'application/vnd.google-apps.folder';
// Папки модулей на Диске: кому видны через ProLab AI (коды модулей ЦУП; админ — всё).
// public — видна всем сотрудникам. Папки, созданные людьми вручную (не модулями), видны всем.
const TC_CODES = ['TC', 'TC_WK', 'TC_EQ', 'TC_ST', 'TC_QM', 'TC_AN'];
const MODULES = {
  'Закупки':       { codes: ['PROC'] },
  'Дебиторка':     { codes: ['DEBT'] },
  'Рассылки':      { codes: ['CAM'] },
  'Тренинг-центр': { codes: TC_CODES },
  'МЛК':           { codes: ['KP'] },
  'База знаний':   { public: true },
  // Протоколы встреч Google Meet: в ЦУП их видят участники; на Диске через бота — только админы.
  'Встречи':       { codes: [] },
};

const gm = () => require('./gmail-lib');
const configured = () => gm().configured();

let _ready = null;
function ensure() {
  if (_ready) return _ready;
  _ready = pool.query(`CREATE TABLE IF NOT EXISTS ticketsmodule_google_drive (
      id INTEGER PRIMARY KEY, email VARCHAR(200), token_enc TEXT,
      drive_id VARCHAR(100), drive_name VARCHAR(200),
      connected_by INTEGER, connected_at TIMESTAMPTZ DEFAULT NOW(), revoked_at TIMESTAMPTZ)`).catch(e => { _ready = null; throw e; });
  return _ready;
}

// ── OAuth (через общий /google/callback; state.p='drive') ─────────────────────
function authUrl(user) {
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: gm().REDIRECT(), response_type: 'code',
    scope: SCOPE, access_type: 'offline', prompt: 'consent select_account',
    state: gm().signState({ uid: user.id, p: 'drive', at: Date.now(), n: crypto.randomBytes(6).toString('hex') }),
  });
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + q.toString();
}

async function finishConnect(user, code, st) {
  await ensure();
  const { ok, d } = await gm().tokenCall({ code, redirect_uri: gm().REDIRECT(), grant_type: 'authorization_code' });
  if (!ok || !d.access_token) throw new Error('Google не выдал доступ: ' + (d.error_description || d.error || 'ошибка'));
  if (!d.refresh_token) throw new Error('Google не выдал постоянный доступ — отзовите доступ «ЦУП» в myaccount.google.com/permissions у этой учётки и подключите заново');
  if (d.scope && !String(d.scope).includes(SCOPE)) throw new Error('Не выдан доступ к Google Диску — при подключении разрешите доступ к Диску');
  const about = await gget(d.access_token, '/about', { fields: 'user(emailAddress)' });
  const email = String((about.user && about.user.emailAddress) || '').toLowerCase();
  await pool.query(`INSERT INTO ticketsmodule_google_drive (id, email, token_enc, connected_by, connected_at, revoked_at)
    VALUES (1,$1,$2,$3,NOW(),NULL)
    ON CONFLICT (id) DO UPDATE SET email=$1, token_enc=$2, connected_by=$3, connected_at=NOW(), revoked_at=NULL`,
    [email, gm().seal(d.refresh_token), user.id]);
  _tok = null; _folders.clear(); _tops.clear();
  return { email };
}

let _tok = null;
async function row() { await ensure(); return (await pool.query('SELECT * FROM ticketsmodule_google_drive WHERE id=1')).rows[0] || null; }
async function token() {
  if (_tok && _tok.exp > Date.now() + 60e3) return _tok;
  const r = await row();
  if (!r || !r.token_enc || r.revoked_at) { const e = new Error('Google Диск ЦУП не подключён (Админка → «Google Диск ЦУП»)'); e.code = 'NOT_CONNECTED'; throw e; }
  const refresh = gm().unseal(r.token_enc);
  if (!refresh) throw new Error('Не удалось расшифровать доступ к Диску — подключите заново');
  const { ok, d } = await gm().tokenCall({ refresh_token: refresh, grant_type: 'refresh_token' });
  if (!ok || !d.access_token) {
    if (d.error === 'invalid_grant') { await pool.query('UPDATE ticketsmodule_google_drive SET revoked_at=NOW() WHERE id=1'); const e = new Error('Доступ к Google Диску отозван — подключите заново'); e.code = 'NOT_CONNECTED'; throw e; }
    throw new Error('Google не обновил доступ к Диску: ' + (d.error_description || d.error || 'ошибка'));
  }
  _tok = { t: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000, driveId: r.drive_id, email: r.email };
  return _tok;
}
async function driveCtx() {
  const tk = await token();
  if (!tk.driveId) { const e = new Error('Не выбран общий диск для ЦУП (Админка → «Google Диск ЦУП»)'); e.code = 'NOT_CONNECTED'; throw e; }
  return tk;
}

async function gget(t, path, query) {
  const r = await fetch(API + path + (query ? '?' + new URLSearchParams(query) : ''), { headers: { authorization: 'Bearer ' + t }, timeout: 30000 });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google Диск: ' + ((d.error && d.error.message) || 'HTTP ' + r.status));
  return d;
}
const ALL = { supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' };
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// ── Настройка: какие общие диски видит учётка, выбрать один ────────────────────
async function listSharedDrives() {
  const { t } = await token();
  const d = await gget(t, '/drives', { pageSize: '100', fields: 'drives(id,name)' });
  return d.drives || [];
}
async function selectDrive(driveId) {
  const drives = await listSharedDrives();
  const dr = drives.find(x => x.id === driveId);
  if (!dr) throw new Error('Учётка не состоит в этом общем диске — добавьте её участником («Менеджер контента»)');
  await pool.query('UPDATE ticketsmodule_google_drive SET drive_id=$1, drive_name=$2 WHERE id=1', [dr.id, dr.name]);
  _tok = null; _folders.clear(); _tops.clear();
  return dr;
}
async function status() {
  const r = await row();
  return { configured: configured(), connected: !!(r && r.token_enc && !r.revoked_at), email: r && r.email, driveId: r && r.drive_id, driveName: r && r.drive_name, since: r && r.connected_at };
}
async function disconnect() {
  const r = await row();
  if (r && r.token_enc) {
    const t = gm().unseal(r.token_enc);
    if (t) await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'token=' + encodeURIComponent(t), timeout: 10000 }).catch(() => {});
  }
  await pool.query('DELETE FROM ticketsmodule_google_drive WHERE id=1');
  _tok = null; _folders.clear(); _tops.clear();
}

// ── Папки и загрузка ─────────────────────────────────────────────────────────
const _folders = new Map();   // "driveId|путь" → id
const clean = s => String(s || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150) || 'Без названия';
async function ensureFolder(parts) {
  const { t, driveId } = await driveCtx();
  let parent = driveId, key = driveId;
  for (const raw of parts) {
    const name = clean(raw);
    key += '|' + name;
    if (_folders.has(key)) { parent = _folders.get(key); continue; }
    const q = `name='${esc(name)}' and '${parent}' in parents and mimeType='${FOLDER}' and trashed=false`;
    const found = await gget(t, '/files', { q, corpora: 'drive', driveId, ...ALL, fields: 'files(id)', pageSize: '1' });
    let id = found.files && found.files[0] && found.files[0].id;
    if (!id) {
      const r = await fetch(API + '/files?supportsAllDrives=true&fields=id', {
        method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' },
        body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent] }), timeout: 30000,
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error('Google Диск (папка): ' + ((d.error && d.error.message) || 'HTTP ' + r.status));
      id = d.id;
    }
    _folders.set(key, id); parent = id;
  }
  return parent;
}

async function upload(parts, filename, mime, buffer) {
  const { t } = await driveCtx();
  const parent = await ensureFolder(parts);
  const boundary = 'cup' + crypto.randomBytes(8).toString('hex');
  const meta = JSON.stringify({ name: clean(filename).slice(0, 200), parents: [parent] });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mime || 'application/octet-stream'}\r\n\r\n`),
    buffer, Buffer.from(`\r\n--${boundary}--`),
  ]);
  const r = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
    method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': `multipart/related; boundary=${boundary}`, 'content-length': body.length },
    body, timeout: 120000,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google Диск (загрузка): ' + ((d.error && d.error.message) || 'HTTP ' + r.status));
  return { id: d.id, link: d.webViewLink };
}

// Копия файла закупки: Закупки / <год> / <название #id> / <документ>. Тихо пропускает,
// если Диск не подключён; ошибка не мешает основной загрузке (её делает вызывающий).
async function mirrorProcurementFile(fileRowId) {
  try {
    if (!configured()) return null;
    const st = await status(); if (!st.connected || !st.driveId) return null;
    const f = (await pool.query(`SELECT f.id, f.request_id, f.slot, f.filename, f.mime, f.content_b64, f.drive_file_id, r.title, r.bitrix_item_id, r.created_at
        FROM ticketsmodule_procurement_files f LEFT JOIN ticketsmodule_procurement r ON r.id=f.request_id WHERE f.id=$1`, [fileRowId])).rows[0];
    if (!f || f.drive_file_id || !f.content_b64) return null;
    const labels = require('./procurement-calc').SLOT_LABELS || {};
    const year = String(new Date(f.created_at || Date.now()).getFullYear());
    const folder = `${f.title || 'Закупка'} #${f.bitrix_item_id || f.request_id}`;
    const up = await upload(['Закупки', year, folder, labels[f.slot] || f.slot], f.filename || 'file', f.mime, Buffer.from(f.content_b64, 'base64'));
    await pool.query('UPDATE ticketsmodule_procurement_files SET drive_file_id=$1 WHERE id=$2', [up.id, f.id]);
    return up;
  } catch (e) { console.warn('drive mirror (закупка):', e.message); return null; }
}
async function mirrorShipFile(shipFileId) {
  try {
    if (!configured()) return null;
    const st = await status(); if (!st.connected || !st.driveId) return null;
    const f = (await pool.query('SELECT id, deal_id, filename, mime, content_b64, drive_file_id, uploaded_at AS created_at FROM ticketsmodule_procurement_ship_files WHERE id=$1', [shipFileId])).rows[0];
    if (!f || f.drive_file_id || !f.content_b64) return null;
    const year = String(new Date(f.created_at || Date.now()).getFullYear());
    const up = await upload(['Закупки', year, 'Отгрузки', `Сделка ${f.deal_id}`], f.filename || 'file', f.mime, Buffer.from(f.content_b64, 'base64'));
    await pool.query('UPDATE ticketsmodule_procurement_ship_files SET drive_file_id=$1 WHERE id=$2', [up.id, f.id]);
    return up;
  } catch (e) { console.warn('drive mirror (отгрузка):', e.message); return null; }
}

// Удалили файл в ЦУП → его копия уходит в корзину общего диска (30 дней можно восстановить).
// Не стирает насовсем. Тихо пропускает, если Диск не подключён; ошибки только в лог.
async function trashFiles(ids) {
  ids = (ids || []).filter(Boolean);
  if (!ids.length || !configured()) return 0;
  let n = 0;
  try {
    const st = await status(); if (!st.connected || !st.driveId) return 0;
    const { t } = await driveCtx();
    for (const id of ids) {
      const r = await fetch(API + '/files/' + encodeURIComponent(id) + '?supportsAllDrives=true&fields=id', {
        method: 'PATCH', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' },
        body: JSON.stringify({ trashed: true }), timeout: 30000,
      });
      if (r.ok || r.status === 404) { n++; continue; }
      const d = await r.json().catch(() => ({}));
      console.warn('drive trash', id + ':', (d.error && d.error.message) || 'HTTP ' + r.status);
    }
  } catch (e) { console.warn('drive trash:', e.message); }
  return n;
}

// ── Универсальная копия для любого модуля ────────────────────────────────────
// Связь «строка модуля → файл на Диске» — в одной таблице на все модули.
let _mapReady = null;
function ensureMap() {
  if (_mapReady) return _mapReady;
  _mapReady = pool.query(`CREATE TABLE IF NOT EXISTS ticketsmodule_drive_files (
      ref_table VARCHAR(80) NOT NULL, ref_id BIGINT NOT NULL,
      drive_file_id VARCHAR(100) NOT NULL, module VARCHAR(60),
      created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (ref_table, ref_id))`).catch(e => { _mapReady = null; throw e; });
  return _mapReady;
}
const day = d => { const x = new Date(d || Date.now()); return isNaN(x) ? new Date().toISOString().slice(0, 10) : x.toISOString().slice(0, 10); };
const yearOf = d => day(d).slice(0, 4);

// o = { path: ['Модуль', …подпапки], ref: [таблица, id], filename, mime, buffer | getBuffer() }
// Никогда не бросает: ошибка Диска не должна ломать сохранение в ЦУП. Повторный вызов
// для той же строки ничего не делает (связь уже есть).
async function mirror(o) {
  const top = o && o.path && o.path[0];
  if (!MODULES[top]) { console.warn('drive mirror: папка «' + top + '» не зарегистрирована в MODULES — файл не скопирован'); return null; }
  try {
    if (!configured()) return null;
    const st = await status(); if (!st.connected || !st.driveId) return null;
    await ensureMap();
    const [rt, rid] = o.ref || [];
    if (rt) {
      const ex = await pool.query('SELECT drive_file_id FROM ticketsmodule_drive_files WHERE ref_table=$1 AND ref_id=$2', [rt, rid]);
      if (ex.rows[0]) return { id: ex.rows[0].drive_file_id, existed: true };
    }
    let buf = o.buffer;
    if (!buf && o.getBuffer) buf = await o.getBuffer();
    if (!buf || !buf.length) return null;
    const up = await upload(o.path, o.filename || 'file', o.mime, Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
    if (rt) await pool.query(`INSERT INTO ticketsmodule_drive_files (ref_table, ref_id, drive_file_id, module) VALUES ($1,$2,$3,$4)
        ON CONFLICT (ref_table, ref_id) DO NOTHING`, [rt, rid, up.id, top]);
    return up;
  } catch (e) { console.warn('drive mirror (' + top + '):', e.message); return null; }
}

// Удалили строки модуля → их копии в корзину Диска, связь стираем.
async function trashRef(refTable, ids) {
  ids = (ids || []).map(Number).filter(n => Number.isFinite(n));
  if (!ids.length || !configured()) return 0;
  try {
    await ensureMap();
    const { rows } = await pool.query('SELECT ref_id, drive_file_id FROM ticketsmodule_drive_files WHERE ref_table=$1 AND ref_id = ANY($2::bigint[])', [refTable, ids]);
    if (!rows.length) return 0;
    const n = await trashFiles(rows.map(r => r.drive_file_id));
    await pool.query('DELETE FROM ticketsmodule_drive_files WHERE ref_table=$1 AND ref_id = ANY($2::bigint[])', [refTable, rows.map(r => r.ref_id)]);
    return n;
  } catch (e) { console.warn('drive trashRef (' + refTable + '):', e.message); return 0; }
}

// Скачать байты из хранилища Supabase (ТЦ, База знаний держат файлы там).
async function storageBytes(objectKey) {
  const url = await require('./storage-lib').signedUrl(objectKey, 300);
  if (!url) throw new Error('файл недоступен в хранилище');
  const r = await fetch(url, { timeout: 120000 });
  if (!r.ok) throw new Error('хранилище: HTTP ' + r.status);
  return r.buffer();
}

// ── Пути по модулям (одни и те же для новых файлов и для выгрузки старых) ──────
const TC_SECTIONS = {
  training:  { label: 'Обучение',     table: 'ticketsmodule_tc_trainings', title: "COALESCE(NULLIF(title,''),'Обучение') || COALESCE(' — ' || NULLIF(client,''),'')" },
  work:      { label: 'Исследования', table: 'ticketsmodule_tc_works',     title: "COALESCE(NULLIF(code,'') || ' ','') || COALESCE(NULLIF(title,''),'Работа') || COALESCE(' — ' || NULLIF(client,''),'')" },
  equipment: { label: 'Оборудование', table: 'ticketsmodule_tc_equipment', title: "COALESCE(NULLIF(name,''),'Оборудование')" },
  stock:     { label: 'Склад',        table: 'ticketsmodule_tc_stock',     title: "COALESCE(NULLIF(name,''),'Позиция')" },
  qms:       { label: 'СМК',          table: 'ticketsmodule_tc_qms',       title: "COALESCE(NULLIF(code,'') || ' ','') || COALESCE(NULLIF(title,''),'Документ')" },
};
const P = {
  async debtFile(fileId) {
    const r = (await pool.query(`SELECT f.id, f.filename, f.mime, c.contractor, c.created_at FROM ticketsmodule_debt_comment_files f
        JOIN ticketsmodule_debt_comments c ON c.id=f.comment_id WHERE f.id=$1`, [fileId])).rows[0];
    if (!r) return null;
    return { path: ['Дебиторка', r.contractor || 'Без контрагента', day(r.created_at)], ref: ['ticketsmodule_debt_comment_files', r.id], filename: r.filename, mime: r.mime,
      getBuffer: async () => (await pool.query('SELECT data FROM ticketsmodule_debt_comment_files WHERE id=$1', [r.id])).rows[0]?.data };
  },
  async campaignFile(fileId) {
    const r = (await pool.query(`SELECT f.id, f.filename, f.mime, f.created_at, c.id AS cid, c.name FROM ticketsmodule_campaign_files f
        LEFT JOIN ticketsmodule_campaigns c ON c.id=f.campaign_id WHERE f.id=$1`, [fileId])).rows[0];
    if (!r) return null;
    const folder = r.cid ? `${r.name || 'Рассылка'} #${r.cid}` : 'Без рассылки';
    return { path: ['Рассылки', yearOf(r.created_at), folder], ref: ['ticketsmodule_campaign_files', r.id], filename: r.filename, mime: r.mime,
      getBuffer: async () => (await pool.query('SELECT data FROM ticketsmodule_campaign_files WHERE id=$1', [r.id])).rows[0]?.data };
  },
  async tcFile(fileId) {
    const f = (await pool.query('SELECT id, entity_type, entity_id, object_key, filename, mime FROM ticketsmodule_tc_files WHERE id=$1', [fileId])).rows[0];
    if (!f) return null;
    const sec = TC_SECTIONS[f.entity_type] || { label: f.entity_type || 'Прочее' };
    let title = '';
    if (sec.table) { try { title = (await pool.query(`SELECT ${sec.title} AS t FROM ${sec.table} WHERE id=$1`, [f.entity_id])).rows[0]?.t || ''; } catch (_) { /* нет таблицы */ } }
    return { path: ['Тренинг-центр', sec.label, `${title || sec.label} #${f.entity_id}`], ref: ['ticketsmodule_tc_files', f.id], filename: f.filename, mime: f.mime,
      getBuffer: () => storageBytes(f.object_key) };
  },
  async kbDoc(docId) {
    const d = (await pool.query('SELECT id, title, category, att_name, att_key, att_type, created_at FROM ticketsmodule_kb_docs WHERE id=$1', [docId])).rows[0];
    if (!d || !d.att_key) return null;
    return { path: ['База знаний', d.category || 'Без категории'], ref: ['ticketsmodule_kb_docs', d.id], filename: d.att_name || d.title, mime: d.att_type,
      getBuffer: () => storageBytes(d.att_key) };
  },
  kpCatalog(versionId, filename, at) {
    return { path: ['МЛК', 'Каталог', day(at)], ref: ['ticketsmodule_kp_catalog_versions', versionId], filename: filename || 'catalog.xlsx' };
  },
};
// Скопировать файл модуля по id строки (для вызова из модулей: fire-and-forget).
async function mirrorRow(kind, id, extra) {
  try { const o = await P[kind](id); if (!o) return null; return await mirror(Object.assign(o, extra || {})); }
  catch (e) { console.warn('drive mirrorRow (' + kind + '):', e.message); return null; }
}

// ── Разовая выгрузка уже существующих файлов ─────────────────────────────────
// Закупки берутся из Битрикса (все закупки смарт-процесса, и активные, и закрытые):
// байты файлов в ЦУП хранятся только 3 дня, дальше файлы живут в полях Битрикса.
// Повторный запуск не дублирует: каждый скопированный файл Битрикса записан в
// ticketsmodule_drive_files как ('b24_proc_file', id файла в Битриксе).
const procLabel = slot => slot === 'ttn' ? 'ТТН' : ((require('./procurement-calc').SLOT_LABELS || {})[slot] || slot);
function cdFilename(h) {
  const v = String(h || '');
  let m = v.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (m) { try { return decodeURIComponent(m[1].replace(/"/g, '')); } catch (_) { /* ниже */ } }
  m = v.match(/filename\s*=\s*"([^"]+)"/) || v.match(/filename\s*=\s*([^;]+)/);
  if (!m) return '';
  const raw = m[1].trim();
  try { const u = Buffer.from(raw, 'latin1').toString('utf8'); return /�/.test(u) ? raw : u; } catch (_) { return raw; }
}
async function b24Download(url) {
  const r = await fetch(url, { timeout: 120000 });
  if (!r.ok) throw new Error('Битрикс: HTTP ' + r.status);
  return { buffer: await r.buffer(), filename: cdFilename(r.headers.get('content-disposition')), mime: (r.headers.get('content-type') || '').split(';')[0] };
}
// Что лежит в Битриксе и чего ещё нет на Диске (без скачивания).
async function procurementPlan() {
  await ensureMap();
  const items = await require('./procurement-calc').bitrixItemsWithFiles();
  const done = new Set((await pool.query("SELECT ref_id FROM ticketsmodule_drive_files WHERE ref_table='b24_proc_file'")).rows.map(r => Number(r.ref_id)));
  const plan = { items: items.length, active: 0, closed: 0, withFiles: 0, files: 0, onDrive: 0, toCopy: 0, bySlot: {} };
  const work = [];
  for (const it of items) {
    if (it.closed) plan.closed++; else plan.active++;
    const loc = (await pool.query('SELECT id, title, created_at FROM ticketsmodule_procurement WHERE bitrix_item_id=$1 LIMIT 1', [it.itemId])).rows[0] || null;
    let any = false;
    for (const [slot, files] of Object.entries(it.slots)) {
      const rows = loc ? (await pool.query('SELECT id, filename, mime, drive_file_id FROM ticketsmodule_procurement_files WHERE request_id=$1 AND slot=$2 ORDER BY id', [loc.id, slot])).rows : [];
      files.forEach((f, i) => {
        any = true; plan.files++;
        const label = procLabel(slot);
        const b = plan.bySlot[label] = plan.bySlot[label] || { files: 0, toCopy: 0 };
        b.files++;
        const local = rows[i] || null;
        if (done.has(f.id) || (local && local.drive_file_id)) { plan.onDrive++; return; }
        plan.toCopy++; b.toCopy++;
        work.push({ it, loc, slot, label, f, local });
      });
    }
    if (any) plan.withFiles++;
  }
  return { plan, work };
}
async function copyProcurementFile(w) {
  const { it, loc, label, f, local } = w;
  const dl = await b24Download(f.url);
  if (!dl.buffer || !dl.buffer.length) throw new Error('пустой файл');
  const year = yearOf((loc && loc.created_at) || it.createdTime);
  const folder = `${(loc && loc.title) || it.title || 'Закупка'} #${it.itemId}`;
  const name = (local && local.filename) || dl.filename || `${label} ${f.id}`;
  const up = await upload(['Закупки', year, folder, label], name, (local && local.mime) || dl.mime, dl.buffer);
  if (local) await pool.query('UPDATE ticketsmodule_procurement_files SET drive_file_id=$1 WHERE id=$2 AND drive_file_id IS NULL', [up.id, local.id]);
  await pool.query(`INSERT INTO ticketsmodule_drive_files (ref_table, ref_id, drive_file_id, module) VALUES ('b24_proc_file',$1,$2,'Закупки') ON CONFLICT (ref_table, ref_id) DO NOTHING`, [f.id, up.id]);
  return up;
}

const pendingQ = (table, idCol, extra) => () => pool.query(`SELECT x.${idCol} AS id FROM ${table} x LEFT JOIN ticketsmodule_drive_files m ON m.ref_table='${table}' AND m.ref_id=x.${idCol} WHERE m.ref_id IS NULL${extra ? ' AND ' + extra : ''} ORDER BY x.${idCol}`);
const BACKFILL = [
  { label: 'Закупки — файлы, которых нет в Битриксе', list: () => pool.query('SELECT id FROM ticketsmodule_procurement_files WHERE drive_file_id IS NULL AND content_b64 IS NOT NULL ORDER BY id'), run: id => mirrorProcurementFile(id) },
  { label: 'Закупки — отгрузки (ТТН)', list: () => pool.query('SELECT id FROM ticketsmodule_procurement_ship_files WHERE drive_file_id IS NULL AND content_b64 IS NOT NULL ORDER BY id'), run: id => mirrorShipFile(id) },
  { label: 'Дебиторка', list: pendingQ('ticketsmodule_debt_comment_files', 'id'), run: id => mirrorRow('debtFile', id) },
  { label: 'Рассылки', list: pendingQ('ticketsmodule_campaign_files', 'id'), run: id => mirrorRow('campaignFile', id) },
  { label: 'Тренинг-центр', list: pendingQ('ticketsmodule_tc_files', 'id'), run: id => mirrorRow('tcFile', id) },
  { label: 'База знаний', list: pendingQ('ticketsmodule_kb_docs', 'id', 'x.att_key IS NOT NULL'), run: id => mirrorRow('kbDoc', id) },
];
// Сводка «что будет выгружено» — до запуска.
async function backfillPlan() {
  const st = await status(); if (!st.connected || !st.driveId) throw new Error('Google Диск ЦУП не подключён');
  await ensureMap();
  const { plan } = await procurementPlan();
  const others = [];
  for (const sec of BACKFILL) {
    try { others.push({ label: sec.label, toCopy: (await sec.list()).rows.length }); }
    catch (e) { others.push({ label: sec.label, error: e.message }); }
  }
  return { procurement: plan, others, total: plan.toCopy + others.reduce((a, x) => a + (x.toCopy || 0), 0) };
}
let _bf = null;   // { running, startedAt, finishedAt, done, failed, total, current, sections[] }
function backfillStatus() { return _bf || { running: false }; }
function startBackfill() {
  if (_bf && _bf.running) return _bf;
  _bf = { running: true, startedAt: new Date().toISOString(), done: 0, failed: 0, total: 0, current: 'подсчёт', sections: [], errors: [] };
  (async () => {
    try {
      const st = await status(); if (!st.connected || !st.driveId) throw new Error('Google Диск ЦУП не подключён');
      await ensureMap();
      // 1) Закупки из Битрикса
      _bf.current = 'Закупки — список из Битрикса';
      const { plan, work } = await procurementPlan();
      const rep = { label: `Закупки (${plan.items}: активных ${plan.active}, закрытых ${plan.closed})`, total: work.length, done: 0, failed: 0, skipped: plan.onDrive };
      _bf.sections.push(rep); _bf.total += work.length; _bf.current = 'Закупки';
      for (const w of work) {
        try { await copyProcurementFile(w); rep.done++; _bf.done++; }
        catch (e) {
          rep.failed++; _bf.failed++;
          if (_bf.errors.length < 30) _bf.errors.push(`Закупка #${w.it.itemId} · ${w.label}: ${e.message}`);
          console.warn('drive backfill закупка', w.it.itemId, w.f.id, e.message);
        }
      }
      // 2) Остальные модули (байты в ЦУП)
      for (const sec of BACKFILL) {
        let ids = [];
        try { ids = (await sec.list()).rows.map(r => r.id); } catch (e) { _bf.sections.push({ label: sec.label, error: e.message }); continue; }
        const r2 = { label: sec.label, total: ids.length, done: 0, failed: 0 };
        _bf.sections.push(r2); _bf.total += ids.length; _bf.current = sec.label;
        for (const id of ids) {
          const ok = await sec.run(id).catch(() => null);
          if (ok) { r2.done++; _bf.done++; } else { r2.failed++; _bf.failed++; if (_bf.errors.length < 30) _bf.errors.push(`${sec.label} · запись ${id}: не скопирован (см. логи)`); }
        }
      }
    } catch (e) { _bf.error = e.message; }
    _bf.running = false; _bf.current = ''; _bf.finishedAt = new Date().toISOString();
  })();
  return _bf;
}

// ── Сколько занято ───────────────────────────────────────────────────────────
// Общий диск: размер считаем сами (Google не отдаёт объём общего диска) — сумма
// файлов, без корзины, с разбивкой по папкам верхнего уровня. Лимит — хранилище
// компании в Google Workspace (общее на всех; общие диски расходуют его же).
// Кэш 10 минут; refresh=true — пересчитать сейчас.
let _usage = null;
async function storageUsage(refresh) {
  if (!refresh && _usage && Date.now() - _usage.at < 10 * 60e3) return _usage.data;
  const { t, driveId } = await driveCtx();
  let pageToken = '', files = 0, bytes = 0, trashedBytes = 0, pages = 0, truncated = false;
  const byTop = new Map();
  do {
    const d = await gget(t, '/files', { corpora: 'drive', driveId, ...ALL, pageSize: '1000',
      q: `mimeType != '${FOLDER}'`, fields: 'nextPageToken,files(size,quotaBytesUsed,parents,trashed)', ...(pageToken ? { pageToken } : {}) });
    for (const f of d.files || []) {
      const b = Number(f.quotaBytesUsed || f.size || 0) || 0;
      if (f.trashed) { trashedBytes += b; continue; }
      files++; bytes += b;
      const top = await topFolderOf(t, driveId, f.parents).catch(() => '');
      const k = top || '(корень)';
      const e = byTop.get(k) || { folder: k, files: 0, bytes: 0 };
      e.files++; e.bytes += b; byTop.set(k, e);
    }
    pageToken = d.nextPageToken || '';
    if (++pages >= 50) { truncated = !!pageToken; break; }     // ≤50 000 файлов за один подсчёт
  } while (pageToken);
  let limit = null, accountUsage = null;
  try {
    const a = await gget(t, '/about', { fields: 'storageQuota' });
    const q = a.storageQuota || {};
    limit = q.limit != null ? Number(q.limit) : null;          // нет limit — хранилище без ограничения
    accountUsage = q.usage != null ? Number(q.usage) : null;
  } catch (e) { /* лимит не обязателен */ }
  const data = { driveName: (await status()).driveName, files, bytes, trashedBytes, truncated, limit, accountUsage,
    folders: [...byTop.values()].sort((a, b) => b.bytes - a.bytes), countedAt: new Date().toISOString() };
  _usage = { at: Date.now(), data };
  return data;
}

// ── Поиск и чтение для ProLab AI ─────────────────────────────────────────────
const _tops = new Map();      // folderId → имя папки верхнего уровня ('' — корень диска)
async function topFolderOf(t, driveId, parents) {
  let id = parents && parents[0];
  const chain = [];
  for (let i = 0; i < 12 && id && id !== driveId; i++) {
    if (_tops.has(id)) { const v = _tops.get(id); chain.forEach(c => _tops.set(c, v)); return v; }
    chain.push(id);
    const f = await gget(t, '/files/' + id, { ...ALL, fields: 'id,name,parents' });
    if (!f.parents || !f.parents[0] || f.parents[0] === driveId) { chain.forEach(c => _tops.set(c, f.name)); return f.name; }
    id = f.parents[0];
  }
  return '';
}
function mayRead(top, ctx) {
  const m = MODULES[top];
  if (!m || m.public) return true;
  if (!ctx || ctx.group) return false;                      // папки модулей — не в групповых чатах
  if (ctx.codes === null) return true;                      // админ/суперадмин — все модули
  return !!(ctx.codes && m.codes.some(c => ctx.codes.has(c)));
}

async function search(text, limit, ctx) {
  const { t, driveId } = await driveCtx();
  const words = String(text || '').trim();
  const lim = Math.max(1, Math.min(parseInt(limit, 10) || 15, 30));
  let q = 'trashed=false and mimeType != \'' + FOLDER + '\'';
  if (words) q += ` and (name contains '${esc(words)}' or fullText contains '${esc(words)}')`;
  const d = await gget(t, '/files', { q, corpora: 'drive', driveId, ...ALL, pageSize: String(Math.min(lim * 3, 100)), orderBy: words ? '' : 'modifiedTime desc',
    fields: 'files(id,name,mimeType,modifiedTime,size,parents,webViewLink)' });
  const out = [];
  let hidden = 0;
  for (const f of d.files || []) {
    const top = await topFolderOf(t, driveId, f.parents);
    if (!mayRead(top, ctx)) { hidden++; continue; }
    out.push({ id: f.id, name: f.name, folder: top || '(корень)', type: f.mimeType, modified: f.modifiedTime ? f.modifiedTime.slice(0, 10) : '', size: f.size ? Number(f.size) : null, link: f.webViewLink });
    if (out.length >= lim) break;
  }
  return { drive: (await status()).driveName, query: words, shown: out.length, hiddenNoAccess: hidden, files: out };
}

async function readText(fileId, ctx) {
  if (!/^[A-Za-z0-9_-]{10,80}$/.test(String(fileId || ''))) throw new Error('Некорректный id файла — возьмите его из drive_search');
  const { t, driveId } = await driveCtx();
  const f = await gget(t, '/files/' + fileId, { ...ALL, fields: 'id,name,mimeType,size,driveId,parents,webViewLink,modifiedTime' });
  if (f.driveId !== driveId) throw new Error('Файл не на общем диске ЦУП — читать его нельзя');
  const top = await topFolderOf(t, driveId, f.parents);
  if (!mayRead(top, ctx)) throw new Error(`Нет доступа к папке «${top}» для вашей роли`);
  const mt = f.mimeType || '';
  let text = '';
  const dl = async (url) => {
    const r = await fetch(url, { headers: { authorization: 'Bearer ' + t }, timeout: 60000 });
    if (!r.ok) throw new Error('Google Диск (скачивание): HTTP ' + r.status);
    return r.buffer();
  };
  if (mt.startsWith('application/vnd.google-apps.')) {
    const exp = mt.endsWith('.spreadsheet') ? 'text/csv' : mt.endsWith('.document') || mt.endsWith('.presentation') ? 'text/plain' : null;
    if (!exp) throw new Error('Этот тип Google-файла не читается как текст');
    text = (await dl(`${API}/files/${fileId}/export?mimeType=${encodeURIComponent(exp)}`)).toString('utf8');
  } else {
    if (f.size && Number(f.size) > MAX_READ_BYTES) throw new Error('Файл больше 20 МБ — откройте его по ссылке');
    const buf = await dl(`${API}/files/${fileId}?alt=media&supportsAllDrives=true`);
    const name = String(f.name || '').toLowerCase();
    if (mt === 'application/pdf' || name.endsWith('.pdf')) text = (await require('pdf-parse')(buf)).text || '';
    else if (name.endsWith('.docx') || mt.includes('wordprocessingml')) text = (await require('mammoth').extractRawText({ buffer: buf })).value || '';
    else if (/\.(xlsx|xls|csv)$/.test(name) || mt.includes('spreadsheet') || mt.includes('excel')) {
      const X = require('xlsx'); const wb = X.read(buf, { type: 'buffer' });
      text = wb.SheetNames.slice(0, 5).map(n => `# ${n}\n` + X.utils.sheet_to_csv(wb.Sheets[n])).join('\n\n');
    } else if (mt.startsWith('text/') || /\.(txt|md|json|xml|html?)$/.test(name)) text = buf.toString('utf8');
    else throw new Error('Не умею читать этот формат (' + (mt || name) + ') — откройте по ссылке');
  }
  text = text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  const cut = text.length > TEXT_CAP;
  return { id: f.id, name: f.name, folder: top || '(корень)', modified: (f.modifiedTime || '').slice(0, 10), link: f.webViewLink, text: cut ? text.slice(0, TEXT_CAP) : text, truncated: cut };
}

module.exports = { SCOPE, configured, ensure, authUrl, finishConnect, status, disconnect, listSharedDrives, selectDrive, ensureFolder, upload, mirrorProcurementFile, mirrorShipFile, trashFiles, mirror, mirrorRow, trashRef, startBackfill, backfillStatus, backfillPlan, MODULES, P, storageUsage, search, readText, mayRead };
