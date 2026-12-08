// ─────────────────────────────────────────────────────────────────
// Модуль «КАМ» — реестр проектов (вариант A, 30.11.2026).
// Сделка → проект: как и раньше, поле сделки Битрикса «В рамках проекта» (enum).
// Проект → компания + карточка проекта (статус, бюджет, сроки, примечание): ЦУП,
// таблица ticketsmodule_kam_projects (ключ — ID значения enum в Битриксе).
//
// Привязка к компании:
//  • создан в ЦУП из карточки компании/сделки → компания сразу (bind_source='create');
//  • изменён вручную в карточке проекта → 'manual' (авто-привязка больше не трогает);
//  • иначе 'auto': компания, у которой больше всего сделок этого проекта. Если сделки
//    у нескольких компаний — conflict=true (показываем в админке на разбор).
// ─────────────────────────────────────────────────────────────────
const { pool } = require('./auth');
const { b24 } = require('./bitrix');

const PROJECT_FIELD = 'UF_CRM_1791972186';
const NO_PROJECT_RE = /^без\s*проект/i;
const STATUSES = { active: 'В работе', frozen: 'Заморожен', done: 'Завершён', cancelled: 'Отменён' };
const ymd = v => { if (!v) return ''; if (typeof v === 'string') return v.slice(0, 10); try { return new Date(v).toISOString().slice(0, 10); } catch (_) { return ''; } };

let _ready = null;
function ensure() {
  if (_ready) return _ready;
  _ready = pool.query(`
    CREATE TABLE IF NOT EXISTS ticketsmodule_kam_projects (
      enum_id      VARCHAR(20) PRIMARY KEY,
      name         VARCHAR(300) NOT NULL,
      company_id   VARCHAR(50),
      company_name VARCHAR(500),
      bind_source  VARCHAR(10),
      conflict     BOOLEAN DEFAULT FALSE,
      status       VARCHAR(12) DEFAULT 'active',
      budget       NUMERIC(18,2),
      currency     VARCHAR(5) DEFAULT 'KZT',
      start_date   DATE,
      end_date     DATE,
      note         TEXT,
      archived     BOOLEAN DEFAULT FALSE,
      created_at   TIMESTAMPTZ DEFAULT NOW(),
      updated_at   TIMESTAMPTZ DEFAULT NOW(),
      updated_by   VARCHAR(120));
    ALTER TABLE ticketsmodule_kam_projects ADD COLUMN IF NOT EXISTS contract_sum NUMERIC(18,2);
    CREATE INDEX IF NOT EXISTS idx_kam_projects_company ON ticketsmodule_kam_projects(company_id);
    CREATE INDEX IF NOT EXISTS idx_kam_projects_name ON ticketsmodule_kam_projects(name);
  `).catch(e => { _ready = null; throw e; });
  return _ready;
}

// ── Синхронизация с Битриксом + авто-привязка ────────────────────────────────
let _syncAt = 0, _syncing = null;
async function sync(force) {
  if (!force && Date.now() - _syncAt < 10 * 60 * 1000) return;
  if (_syncing) return _syncing;
  _syncing = (async () => {
    await ensure();
    const { result } = await b24('crm.deal.userfield.list', { filter: { FIELD_NAME: PROJECT_FIELD } });
    const f = (result || [])[0];
    const list = ((f && f.LIST) || []).filter(it => it.VALUE && !NO_PROJECT_RE.test(String(it.VALUE).trim()));
    const ids = list.map(it => String(it.ID));
    for (const it of list) {
      await pool.query(`INSERT INTO ticketsmodule_kam_projects (enum_id, name) VALUES ($1,$2)
        ON CONFLICT (enum_id) DO UPDATE SET name=EXCLUDED.name, archived=FALSE`, [String(it.ID), String(it.VALUE).trim()]);
    }
    if (ids.length) await pool.query('UPDATE ticketsmodule_kam_projects SET archived=TRUE WHERE NOT (enum_id = ANY($1::varchar[]))', [ids]);
    await autoBind();
    _syncAt = Date.now();
  })().finally(() => { _syncing = null; });
  return _syncing;
}

// Компании по сделкам каждого проекта: { name → [{ company_id, company_name, n, sum }] (по убыванию) }
async function companiesByProject() {
  const { rows } = await pool.query(`SELECT project_tag, company_id::text AS company_id, MAX(company_name) AS company_name,
      COUNT(*)::int AS n, COALESCE(SUM(opportunity),0)::float AS sum
    FROM ticketsmodule_stat_deals WHERE project_tag IS NOT NULL AND company_id IS NOT NULL
    GROUP BY project_tag, company_id ORDER BY project_tag, n DESC, sum DESC`);
  const by = {};
  rows.forEach(r => { (by[r.project_tag] = by[r.project_tag] || []).push(r); });
  return by;
}
async function autoBind() {
  const by = await companiesByProject();
  const { rows } = await pool.query("SELECT enum_id, name, company_id, bind_source FROM ticketsmodule_kam_projects WHERE archived=FALSE");
  for (const p of rows) {
    const cos = by[p.name] || [];
    if (p.bind_source === 'manual' || p.bind_source === 'create') {
      // Привязку не трогаем; только отмечаем, если сделки проекта есть у других компаний.
      const conflict = cos.some(c => String(c.company_id) !== String(p.company_id));
      await pool.query('UPDATE ticketsmodule_kam_projects SET conflict=$1 WHERE enum_id=$2 AND conflict IS DISTINCT FROM $1', [conflict, p.enum_id]);
      continue;
    }
    if (!cos.length) continue;   // сделок нет — оставляем как есть (не привязан)
    const top = cos[0];
    await pool.query(`UPDATE ticketsmodule_kam_projects SET company_id=$1, company_name=$2, bind_source='auto', conflict=$3
      WHERE enum_id=$4`, [String(top.company_id), top.company_name, cos.length > 1, p.enum_id]);
  }
}

// ── Чтение ───────────────────────────────────────────────────────────────────
function shape(r) {
  return {
    id: r.enum_id, name: r.name, companyId: r.company_id, companyName: r.company_name,
    bind: r.bind_source || null, conflict: !!r.conflict,
    status: r.status || 'active', statusLabel: STATUSES[r.status] || STATUSES.active,
    budget: r.budget != null ? Number(r.budget) : null, currency: r.currency || 'KZT',
    contractSum: r.contract_sum != null ? Number(r.contract_sum) : null,
    start: ymd(r.start_date), end: ymd(r.end_date), note: r.note || '',
    updatedAt: r.updated_at, updatedBy: r.updated_by || null,
  };
}
async function all() {
  await sync().catch(e => console.warn('kam-projects sync:', e.message));
  const { rows } = await pool.query('SELECT * FROM ticketsmodule_kam_projects WHERE archived=FALSE ORDER BY name');
  return rows.map(shape);
}
async function byName() { const m = {}; (await all()).forEach(p => { m[p.name] = p; }); return m; }
async function get(id) {
  await ensure();
  const { rows } = await pool.query('SELECT * FROM ticketsmodule_kam_projects WHERE enum_id=$1', [String(id)]);
  return rows[0] ? shape(rows[0]) : null;
}
// Проекты на разбор: без компании или со сделками у нескольких компаний.
async function needReview() {
  const by = await companiesByProject();
  return (await all()).filter(p => !p.companyId || p.conflict).map(p => ({ ...p, dealCompanies: (by[p.name] || []).map(c => ({ id: c.company_id, name: c.company_name, deals: c.n })) }));
}

// ── Запись ───────────────────────────────────────────────────────────────────
// Новый проект создан в ЦУП для компании.
async function bindOnCreate(enumId, name, companyId, companyName, by) {
  if (!enumId) return;
  await ensure();
  if (companyId && !companyName) companyName = await coName(companyId).catch(() => null);
  await pool.query(`INSERT INTO ticketsmodule_kam_projects (enum_id, name, company_id, company_name, bind_source, updated_by)
      VALUES ($1,$2,$3,$4,'create',$5)
    ON CONFLICT (enum_id) DO UPDATE SET company_id=COALESCE(ticketsmodule_kam_projects.company_id, EXCLUDED.company_id),
      company_name=COALESCE(ticketsmodule_kam_projects.company_name, EXCLUDED.company_name),
      bind_source=CASE WHEN ticketsmodule_kam_projects.company_id IS NULL THEN 'create' ELSE ticketsmodule_kam_projects.bind_source END,
      archived=FALSE`, [String(enumId), name, companyId ? String(companyId) : null, companyName || null, by || null]);
}
async function coName(companyId) {
  const { rows } = await pool.query('SELECT company_name FROM ticketsmodule_stat_deals WHERE company_id=$1 AND company_name IS NOT NULL LIMIT 1', [String(companyId)]);
  if (rows[0]) return rows[0].company_name;
  const pc = await pool.query('SELECT company_name FROM ticketsmodule_project_clients WHERE company_id=$1', [String(companyId)]);
  return pc.rows[0] ? pc.rows[0].company_name : null;
}
// Правка карточки проекта. companyId передан — ручная привязка.
async function update(id, f, by) {
  await ensure();
  const cur = await get(id);
  if (!cur) throw new Error('Проект не найден');
  const sets = [], vals = [];
  const put = (col, v) => { vals.push(v); sets.push(`${col}=$${vals.length}`); };
  if (f.companyId !== undefined) {
    const cid = f.companyId ? String(f.companyId) : null;
    put('company_id', cid); put('company_name', cid ? await coName(cid) : null); put('bind_source', cid ? 'manual' : null);
    put('conflict', false);
  }
  if (f.status !== undefined) { if (!STATUSES[f.status]) throw new Error('Неизвестный статус'); put('status', f.status); }
  if (f.budget !== undefined) {
    const b = f.budget === '' || f.budget == null ? null : Number(String(f.budget).replace(/\s/g, '').replace(',', '.'));
    if (b != null && !Number.isFinite(b)) throw new Error('Бюджет — число'); put('budget', b);
  }
  if (f.contractSum !== undefined) {
    const c = f.contractSum === '' || f.contractSum == null ? null : Number(String(f.contractSum).replace(/\s/g, '').replace(',', '.'));
    if (c != null && (!Number.isFinite(c) || c < 0)) throw new Error('Сумма контракта — число'); put('contract_sum', c);
  }
  if (f.currency !== undefined) put('currency', /^(KZT|USD|EUR|RUB)$/.test(f.currency) ? f.currency : 'KZT');
  if (f.start !== undefined) put('start_date', f.start || null);
  if (f.end !== undefined) put('end_date', f.end || null);
  if (f.note !== undefined) put('note', String(f.note || '').slice(0, 4000) || null);
  if (!sets.length) return cur;
  put('updated_by', by || null);
  vals.push(String(id));
  await pool.query(`UPDATE ticketsmodule_kam_projects SET ${sets.join(', ')}, updated_at=NOW() WHERE enum_id=$${vals.length}`, vals);
  if (f.companyId !== undefined) await autoBind().catch(() => {});   // пересчитать «спорность»
  return get(id);
}

// ── Выгрузка в Excel ─────────────────────────────────────────────────────────
// tree — результат kam.getProjectTree(scope) (уже обогащён полем meta).
function exportXlsx(tree) {
  const X = require('xlsx');
  const rows = [];
  for (const p of (tree.projects || [])) {
    if (!p.meta) continue;   // «вне проекта» и т.п.
    const m = p.meta;
    const own = (p.companies || []).find(c => String(c.id) === String(m.companyId)) || (p.companies || [])[0] || {};
    const pre = (p.companies || []).reduce((a, c) => a + (c.pre || 0), 0), post = (p.companies || []).reduce((a, c) => a + (c.post || 0), 0);
    rows.push({
      'Проект': p.name,
      'Компания': m.companyName || '',
      'Группа': own.group || '',
      'КАМ': own.kamName || '',
      'Статус': m.statusLabel,
      'Бюджет': m.budget != null ? m.budget : '',
      'Валюта': m.budget != null ? m.currency : '',
      'Начало': m.start || '', 'Окончание': m.end || '',
      'Сделок': p.dealsCount || 0, 'До контракта': pre, 'После контракта': post,
      'Сумма сделок, ₸': Math.round(p.sum || 0),
      'Компаний в сделках': p.companiesCount || 0,
      'Привязка': m.conflict ? 'спорная (сделки у разных компаний)' : (m.bind === 'auto' ? 'авто по сделкам' : m.bind ? 'вручную' : 'нет'),
      'Примечание': m.note || '',
    });
  }
  rows.sort((a, b) => String(a['Компания']).localeCompare(String(b['Компания']), 'ru') || String(a['Проект']).localeCompare(String(b['Проект']), 'ru'));
  const ws = X.utils.json_to_sheet(rows.length ? rows : [{ 'Проект': 'Нет проектов' }]);
  ws['!cols'] = [36, 34, 22, 20, 12, 14, 7, 11, 11, 8, 12, 14, 16, 12, 26, 40].map(w => ({ wch: w }));
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, ws, 'Проекты');
  return X.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

module.exports = { STATUSES, ensure, sync, all, byName, get, needReview, bindOnCreate, update, exportXlsx, companiesByProject };
