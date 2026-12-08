// ─────────────────────────────────────────────────────────────────────────────
// Модуль «КАМ» — расчётная логика (READ-слой).
// Иерархия: Группа компаний → Компания → [Подразделение]? → Проекты → сделки.
// Источники: зеркало сделок ticketsmodule_stat_deals (company_id, company_name,
// group_ref, unit_tag, project_tag, assigned_by_id, opportunity, contract_date),
// реестр подразделений ticketsmodule_kam_units, назначения КАМ ticketsmodule_kam_assign.
// КАМ назначается гибко (group/company/unit) и наследуется вниз.
// Пре/пост-контракт определяем по наличию contract_date (есть → после контракта).
// ─────────────────────────────────────────────────────────────────────────────
const { pool } = require('./auth');
const { b24 } = require('./bitrix');
const { USERS } = require('./constants');
const { bust } = require('./cache');
const UNIT_FIELD = 'UF_CRM_1731862825010'; // текстовое поле подразделения на сделке
const PROJECT_FIELD = 'UF_CRM_1791972186';  // enum «В рамках проекта» (множественное)
const NO_PROJECT_RE = /^без\s*проект/i;      // «Без проекта» → не считаем проектом

const PLANNED_PURCHASE_FIELD = 'UF_CRM_1731862888595'; // «План продаж»: планируемый срок покупки (date)
const uname = bid => (bid != null ? (USERS[bid] || ('#' + bid)) : null);
const mln = v => Math.round((Number(v) || 0) / 1e6);
// PG DATE → 'YYYY-MM-DD' для <input type=date>; пусто → ''
const ymd = v => { if (!v) return ''; if (typeof v === 'string') return v.slice(0, 10); try { return new Date(v).toISOString().slice(0, 10); } catch (_) { return ''; } };
// 'YYYY-MM-DD' → 'DD.MM.YYYY' для записи в date-поле Битрикса (самый надёжный формат)
const bxDate = d => { if (!d) return ''; const m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}.${m[2]}.${m[1]}` : String(d); };

// ── Стадии/отделы (п.8) — зеркало логики «Проектов»/«План продаж» ─────────────
const STAGE_RAW = {
  P10: ['NEW', 'C1:NEW', 'C2:NEW', 'C3:NEW'],
  P30: ['PREPARATION', 'C1:PREPARATION', 'C2:PREPARATION', 'C3:PREPARATION'],
  P60: ['PREPAYMENT_INVOICE', 'C1:PREPAYMENT_INVOICE', 'C2:PREPAYMENT_INVOICE', 'C3:PREPAYMENT_INVOICE'],
  P80: ['EXECUTING', 'C1:EXECUTING', 'C2:EXECUTING', 'C3:EXECUTING'],
};
const STAGE_STEP = {}; for (const [st, ids] of Object.entries(STAGE_RAW)) ids.forEach(id => { STAGE_STEP[id] = st; });
const CONTRACT_SET = new Set(['FINAL_INVOICE', '1', 'UC_Q9J6VV', 'UC_9MBFR2', '2', '3', 'WON',
  'C1:FINAL_INVOICE', 'C1:1', 'C1:UC_3MVK90', 'C1:UC_3SCB5K', 'C1:2', 'C1:3', 'C1:WON',
  'C2:FINAL_INVOICE', 'C2:1', 'C2:2', 'C2:WON', 'C3:FINAL_INVOICE', 'C3:UC_YYTFYG', 'C3:2', 'C3:WON']);
function stageInfo(stageId) {
  const step = STAGE_STEP[stageId] || null;
  if (step) return { step, kind: 'pipeline' };
  if (CONTRACT_SET.has(stageId)) return { step: 'CONTRACT', kind: 'contract' };
  if (/LOSE|LOSER|APOLOGY|:FAIL/i.test(stageId || '')) return { step: 'LOST', kind: 'lost' };
  const m = _stg.byId[stageId];
  if (m && m.sem === 'F') return { step: 'LOST', kind: 'lost' };
  if (m && m.sem === 'S') return { step: 'CONTRACT', kind: 'contract' };
  return { step: stageId || '—', kind: 'other' };
}
// ── Реальные названия стадий из Битрикса (все 4 воронки), кэш 1 час ──────────
// «Контракт», «Логистика», «Подготовка к отгрузке», «Готов к отгрузке», …,
// «Завершена» — как в CRM; порядок — SORT воронки.
const STAGE_ENT = ['DEAL_STAGE', 'DEAL_STAGE_1', 'DEAL_STAGE_2', 'DEAL_STAGE_3'];
let _stg = { at: 0, byId: {} };
async function loadStageNames() {
  if (Date.now() - _stg.at < 3600e3 && Object.keys(_stg.byId).length) return _stg.byId;
  const byId = {};
  for (const ent of STAGE_ENT) {
    try {
      const { result } = await b24('crm.status.list', { filter: { ENTITY_ID: ent } });
      (result || []).forEach(x => { byId[x.STATUS_ID] = { name: String(x.NAME || '').trim(), sem: x.SEMANTICS || (x.EXTRA && x.EXTRA.SEMANTICS) || null, sort: parseInt(x.SORT, 10) || 0 }; });
    } catch (e) { console.warn('kam stage names', ent, e.message); }
  }
  if (Object.keys(byId).length) _stg = { at: Date.now(), byId };
  return _stg.byId;
}
const stageNameOf = sid => (_stg.byId[sid] && _stg.byId[sid].name) || null;
const stageSortOf = sid => (_stg.byId[sid] ? _stg.byId[sid].sort : 9999);
const PRE_LABELS = { P10: 'P10 · Новая', P30: 'P30 · Подготовка', P60: 'P60 · Счёт / предоплата', P80: 'P80 · В работе' };
const POST_LABELS = { FINAL_INVOICE: 'Контракт', WON: 'Завершена' };
const postStageLabel = sid => { const n = stageNameOf(sid); if (n) return n; const suf = String(sid || '').split(':').pop() || '—'; return POST_LABELS[suf] || ('Стадия ' + suf); };
const DEPARTMENT_LABELS = {
  '4857': 'Элементный', '4858': 'Хроматография', '4859': 'Электрохимия', '4860': 'Клеточный анализ',
  '4862': 'ОРМ', '4863': 'Сервис', '4864': 'Тренинг-центр', '4865': 'General Lab', '4866': 'Комплекс', '8384': 'Материаловедение',
};
const PIPE_FALLBACK = { 0: 'Приборы', 1: 'ОРМ', 2: 'Тренинг-центр', 3: 'Сервис' };
function productOf(d) {
  if (d.department_id && DEPARTMENT_LABELS[d.department_id]) {
    const l = DEPARTMENT_LABELS[d.department_id];
    return (l === 'Хроматография' || l === 'Клеточный анализ') ? 'Хроматография и клеточный анализ' : l;
  }
  return PIPE_FALLBACK[d.category_id] || 'Не указан';
}
// Фаза сделки: 'pre' — доконтракт (воронка P10–P80); 'post' — после контракта;
// 'failed' — проваленные (замороженные / проигранные / вне воронки). Единый источник
// для бейджа строки, фильтра-переключателя и карточек стадий.
// Проигранные/замороженные — всегда «провал», даже если у сделки стоит дата контракта.
function dealPhase(d) {
  const info = stageInfo(d.stage_id);
  if (info.kind === 'lost' || info.kind === 'other') return 'failed';
  if (info.kind === 'contract') return 'post';
  return d.contract_date ? 'post' : 'pre';
}
// Короткая метка стадии для строки сделки: доконтракт → P10/P30/P60/P80;
// послеконтракт → человеческое имя стадии; провал → «Проиграна»/«Заморожена».
function stageShort(d) {
  const info = stageInfo(d.stage_id);
  const ph = dealPhase(d);
  if (ph === 'failed') return stageNameOf(d.stage_id) || (info.kind === 'lost' ? 'Проиграна' : 'Заморожена');
  if (info.kind === 'pipeline' && ph === 'pre') return info.step;
  return postStageLabel(d.stage_id);
}
// Поля сделки для фронта (единый вид во всех списках КАМ).
function dealOut(d, extra) {
  return Object.assign({
    dealId: d.deal_id, title: d.deal_title || ('Сделка #' + d.deal_id), unit: d.unit_tag || '',
    companyId: String(d.company_id), company: d.company_name || '', sum: Number(d.opportunity) || 0, sumMln: mln(d.opportunity),
    post: dealPhase(d) === 'post', phase: dealPhase(d), stage: d.stage_id, stageLabel: stageShort(d),
    owner: uname(d.assigned_by_id) || '', ownerBid: d.assigned_by_id || null, project: d.project_tag || '',
    planned: ymd(d.planned_purchase_date), contractDate: ymd(d.contract_date), dept: productOf(d),
    url: 'https://crm.prolabsupport.kz/crm/deal/details/' + d.deal_id + '/',
  }, extra || {});
}

// ── Резолв названия группы (UF_CRM_1731862481, iblock_element) ───────────────
// Пробуем справочник project_clients.group_name (уже ведётся), иначе резолвим
// id элемента через настройки поля + lists.element.get. Кэш 1 час.
let groupMapCache = null, groupMapAt = 0;
async function resolveGroupMap() {
  if (groupMapCache && Date.now() - groupMapAt < 3600 * 1000) return groupMapCache;
  const map = {};
  try {
    const { result: fields } = await b24('crm.deal.fields', {});
    const f = fields && fields['UF_CRM_1731862481'];
    const st = (f && (f.settings || f.SETTINGS)) || {};
    const iblockId = st.IBLOCK_ID || st.iblockId;
    const iblockType = st.IBLOCK_TYPE_ID || st.iblockTypeId || 'lists';
    if (iblockId) {
      let start = 0, guard = 0;
      while (guard++ < 40) {
        const r = await b24('lists.element.get', { IBLOCK_TYPE_ID: iblockType, IBLOCK_ID: iblockId, select: ['ID', 'NAME'], start });
        const items = (r && r.result) || [];
        items.forEach(i => { map[String(i.ID)] = i.NAME; });
        if (r && r.next != null) start = r.next; else break;
      }
    }
  } catch (e) { /* best-effort: имя возьмём из project_clients */ }
  groupMapCache = map; groupMapAt = Date.now();
  return map;
}

async function groupNameOf(groupRef, pcGroup) {
  if (pcGroup) return pcGroup;
  if (!groupRef) return null;
  const map = await resolveGroupMap();
  return map[String(groupRef)] || ('Группа #' + groupRef);
}

// Назначения КАМ (level, node_key) → kam_bitrix_id
// Несколько КАМов на узле (08.12.2026): m[level][key] = [bid, …] в порядке назначения;
// все назначенные — равноправные КАМы (одинаковые права и видимость).
let _assignMig = null;
function migrateAssign() {
  if (_assignMig) return _assignMig;
  _assignMig = pool.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname='ticketsmodule_kam_assign_pkey' AND array_length(conkey,1)=2) THEN
        DELETE FROM ticketsmodule_kam_assign WHERE kam_bitrix_id IS NULL;
        ALTER TABLE ticketsmodule_kam_assign DROP CONSTRAINT ticketsmodule_kam_assign_pkey;
        ALTER TABLE ticketsmodule_kam_assign ADD PRIMARY KEY (level, node_key, kam_bitrix_id);
      END IF; END $$;`).catch(e => { _assignMig = null; throw e; });
  return _assignMig;
}
async function loadAssignments() {
  await migrateAssign().catch(e => console.warn('kam assign migrate:', e.message));
  const { rows } = await pool.query('SELECT level, node_key, kam_bitrix_id FROM ticketsmodule_kam_assign WHERE kam_bitrix_id IS NOT NULL ORDER BY updated_at NULLS FIRST, kam_bitrix_id');
  const m = { group: {}, company: {}, unit: {} };
  rows.forEach(r => { if (m[r.level]) (m[r.level][r.node_key] = m[r.level][r.node_key] || []).push(Number(r.kam_bitrix_id)); });
  return m;
}
const kamNames = bids => (bids || []).map(uname).filter(Boolean).join(', ');
const kamList = bids => (bids || []).map(b => ({ bid: b, name: uname(b) || ('#' + b) }));
const hasKam = (ek, uid) => (ek.bids || []).includes(Number(uid));

// Загружаем зеркало сделок + справочники, строим нормализованную модель.
async function loadModel() {
  const [{ rows: deals }, { rows: pcs }, { rows: units }, assign] = await Promise.all([
    pool.query(`SELECT deal_id, deal_title, company_id, company_name, group_ref, unit_tag, project_tag,
                       assigned_by_id, opportunity, contract_date, stage_id, category_id, planned_purchase_date, department_id
                FROM ticketsmodule_stat_deals WHERE company_id IS NOT NULL`),
    pool.query('SELECT company_id, group_name, bdm_bitrix_id FROM ticketsmodule_project_clients'),
    pool.query('SELECT id, company_id, name, kind FROM ticketsmodule_kam_units'),
    loadAssignments(),
    loadStageNames().catch(() => null),
  ]);
  const pcByCo = {}; pcs.forEach(p => { pcByCo[String(p.company_id)] = p; });

  // Компания → её группа (из project_clients.group_name, иначе mode(group_ref))
  const groupRefByCo = {}; // company_id → наиболее частый group_ref
  const refCount = {};
  deals.forEach(d => {
    if (!d.group_ref) return;
    const k = String(d.company_id); refCount[k] = refCount[k] || {};
    refCount[k][d.group_ref] = (refCount[k][d.group_ref] || 0) + 1;
  });
  Object.keys(refCount).forEach(k => {
    groupRefByCo[k] = Object.entries(refCount[k]).sort((a, b) => b[1] - a[1])[0][0];
  });

  // Резолвим имена групп
  const coGroup = {}; // company_id → {name, ref}
  for (const d of deals) {
    const cid = String(d.company_id);
    if (coGroup[cid]) continue;
    const pc = pcByCo[cid];
    const ref = groupRefByCo[cid] || null;
    const name = await groupNameOf(ref, pc && pc.group_name);
    coGroup[cid] = { name: name || 'Без группы', ref };
  }

  return { deals, pcByCo, units, assign, coGroup };
}

// Эффективный КАМ (с наследованием)
function effKam(assign, { groupKey, companyId, unitId }) {
  const at = (lvl, k) => { const a = assign[lvl][String(k)]; return a && a.length ? a : null; };
  let a;
  if (unitId != null && (a = at('unit', unitId))) return { bid: a[0], bids: a, level: 'unit' };
  if (companyId != null && (a = at('company', companyId))) return { bid: a[0], bids: a, level: 'company', inherited: unitId != null };
  if (groupKey != null && (a = at('group', groupKey))) return { bid: a[0], bids: a, level: 'group', inherited: companyId != null || unitId != null };
  return { bid: null, bids: [], level: null };
}

function dealStats(ds) {
  let sum = 0, pre = 0, post = 0, failed = 0, preSum = 0, postSum = 0;
  ds.forEach(d => { const v = Number(d.opportunity) || 0; sum += v; const ph = dealPhase(d);
    if (ph === 'post') { post++; postSum += v; } else if (ph === 'pre') { pre++; preSum += v; } else failed++; });
  return { count: ds.length, sum, pre, post, failed, preSum, postSum };
}

// ── Дерево: Группы → Компании → Подразделения (+ прямые проекты) ─────────────
// scope: { full:bool, userBid:number } — непривилегированный КАМ видит только узлы,
// где он эффективный КАМ (компания/подразделение/группа). Не назначен → пусто.
async function getTree(scope) {
  const { deals, units, assign, coGroup } = await loadModel();
  // company_id → {name, group, deals[]}
  const coMap = {};
  deals.forEach(d => {
    const cid = String(d.company_id);
    if (!coMap[cid]) coMap[cid] = { id: cid, name: d.company_name || ('Компания #' + cid), group: coGroup[cid] || { name: 'Без группы' }, deals: [] };
    coMap[cid].deals.push(d);
  });
  // реестр подразделений по компании
  const unitsByCo = {}; units.forEach(u => { (unitsByCo[String(u.company_id)] = unitsByCo[String(u.company_id)] || []).push(u); });

  // Группируем по группам
  const groups = {};
  Object.values(coMap).forEach(co => {
    const gk = co.group.name;
    if (!groups[gk]) groups[gk] = { key: gk, name: gk, companies: [] };
    // подразделения компании: из unit_tag сделок + реестра
    const unitNames = new Set();
    co.deals.forEach(d => { if (d.unit_tag) unitNames.add(d.unit_tag); });
    (unitsByCo[co.id] || []).forEach(u => unitNames.add(u.name));
    const ekCoEff = effKam(assign, { groupKey: gk, companyId: co.id });   // эфф. КАМ компании (для наследования подразделению)
    const grpKamName = kamNames(effKam(assign, { groupKey: gk }).bids);        // КАМ группы (наследование компании)
    const labs = [...unitNames].map(nm => {
      const reg = (unitsByCo[co.id] || []).find(u => u.name === nm);
      const ds = co.deals.filter(d => d.unit_tag === nm);
      const ek = effKam(assign, { groupKey: gk, companyId: co.id, unitId: reg ? reg.id : null });
      return {
        id: reg ? reg.id : null, name: nm, kind: reg ? reg.kind : 'lab',
        kam: ek.bid, kams: ek.bids, kamList: kamList(ek.bids), kamName: kamNames(ek.bids), inherited: !!ek.inherited || ek.level !== 'unit',
        ownKam: reg && assign.unit[String(reg.id)] ? assign.unit[String(reg.id)][0] : null,
        ownKams: reg ? (assign.unit[String(reg.id)] || []) : [],
        inheritName: kamNames(ekCoEff.bids),
        ...dealStats(ds),
      };
    });
    const directDeals = co.deals.filter(d => !d.unit_tag);
    groups[gk].companies.push({
      id: co.id, name: co.name, kam: ekCoEff.bid, kams: ekCoEff.bids, kamList: kamList(ekCoEff.bids), kamName: kamNames(ekCoEff.bids), inherited: !!ekCoEff.inherited,
      ownKam: assign.company[String(co.id)] ? assign.company[String(co.id)][0] : null,
      ownKams: assign.company[String(co.id)] || [],
      inheritName: grpKamName,
      labs, directDeals: dealStats(directDeals), ...dealStats(co.deals),
    });
  });
  // КАМ группы + агрегаты
  let out = Object.values(groups).map(g => {
    const ekG = effKam(assign, { groupKey: g.key });
    const allDeals = g.companies.reduce((a, c) => a + c.count, 0);
    const sum = g.companies.reduce((a, c) => a + c.sum, 0);
    return { ...g, kam: ekG.bid, kams: ekG.bids, kamList: kamList(ekG.bids), kamName: kamNames(ekG.bids), companiesCount: g.companies.length, dealsCount: allDeals, sumMln: mln(sum), sum };
  }).sort((a, b) => b.dealsCount - a.dealsCount);
  // Скоуп по КАМ: показать только свои узлы (если не админ/координатор)
  const scoped = !!(scope && !scope.full);
  if (scoped && scope.userBid != null) {
    const uid = Number(scope.userBid);
    out = out.map(g => {
      const my = x => (x.kams || []).includes(uid);
      if (my(g)) return g; // владеет всей группой
      const comps = (g.companies || []).filter(c => my(c) || (c.labs || []).some(my));
      if (!comps.length) return null;
      const dc = comps.reduce((a, c) => a + c.count, 0), sm = comps.reduce((a, c) => a + c.sum, 0);
      return { ...g, companies: comps, companiesCount: comps.length, dealsCount: dc, sumMln: mln(sm), sum: sm };
    }).filter(Boolean);
  }
  return { groups: out, scoped };
}

// ── Дерево «От проектов»: Проект → Компании (с эфф. КАМ) → сделки ─────────────
// Верхний уровень — проект (project_tag). Внутри — компании, у которых есть сделки
// по этому проекту, с их эффективным КАМ. Клик по компании раскрывает сделки
// (frontend зовёт /deals?type=company&key=<cid>&project=<proj>).
// scope: непривилегированный КАМ видит только проекты со своими компаниями.
async function getProjectTree(scope) {
  const { deals, units, assign, coGroup } = await loadModel();
  const unitsByCo = {}; units.forEach(u => { (unitsByCo[String(u.company_id)] = unitsByCo[String(u.company_id)] || []).push(u); });
  const uid = scope && !scope.full && scope.userBid != null ? Number(scope.userBid) : null;

  // Множество эфф. КАМ компании (сам уровень компании + её подразделения) — для скоупа.
  const ownsCompany = (gk, cid, kuid) => {
    if (hasKam(effKam(assign, { groupKey: gk, companyId: cid }), kuid)) return true;
    return (unitsByCo[cid] || []).some(u => hasKam(effKam(assign, { groupKey: gk, companyId: cid, unitId: u.id }), kuid));
  };

  // project_tag → company_id → {deals[]}
  const projMap = {};
  deals.forEach(d => {
    const p = d.project_tag || '— вне проекта —';
    const cid = String(d.company_id);
    const pm = (projMap[p] = projMap[p] || {});
    (pm[cid] = pm[cid] || { id: cid, name: d.company_name || ('Компания #' + cid), deals: [] }).deals.push(d);
  });

  let out = Object.entries(projMap).map(([pname, comps]) => {
    let companies = Object.values(comps).map(co => {
      const gk = (coGroup[co.id] || {}).name;
      const ek = effKam(assign, { groupKey: gk, companyId: co.id });
      const st = dealStats(co.deals);
      return { id: co.id, name: co.name, group: gk, kam: ek.bid, kams: ek.bids, kamList: kamList(ek.bids), kamName: kamNames(ek.bids), inherited: !!ek.inherited, ...st, sumMln: mln(st.sum) };
    });
    if (uid != null) companies = companies.filter(c => ownsCompany(c.group, c.id, uid));
    companies.sort((a, b) => b.sum - a.sum);
    const dc = companies.reduce((a, c) => a + c.count, 0), sm = companies.reduce((a, c) => a + c.sum, 0);
    const ps = companies.reduce((a, c) => a + (c.postSum || 0), 0), pr = companies.reduce((a, c) => a + (c.preSum || 0), 0);
    return { name: pname, companies, companiesCount: companies.length, dealsCount: dc, sumMln: mln(sm), sum: sm, postSum: ps, preSum: pr };
  }).filter(p => p.companies.length).sort((a, b) => b.sum - a.sum);

  // Реестр проектов (компания проекта + карточка). Проекты без сделок, но с компанией,
  // тоже показываем — под их компанией (иначе только что созданный проект не виден).
  let reg = {};
  try { reg = await require('./kam-projects').byName(); } catch (e) { console.warn('kam projects registry:', e.message); }
  const seen = new Set(out.map(p => p.name));
  for (const m of Object.values(reg)) {
    if (seen.has(m.name) || !m.companyId) continue;
    const gk = (coGroup[m.companyId] || {}).name;
    if (uid != null && !ownsCompany(gk, m.companyId, uid)) continue;
    const ek = effKam(assign, { groupKey: gk, companyId: m.companyId });
    out.push({ name: m.name, companies: [{ id: m.companyId, name: m.companyName || ('Компания #' + m.companyId), group: gk, kam: ek.bid, kams: ek.bids, kamName: kamNames(ek.bids), inherited: !!ek.inherited, count: 0, sum: 0, pre: 0, post: 0, sumMln: 0 }],
      companiesCount: 1, dealsCount: 0, sumMln: 0, sum: 0 });
  }
  out.forEach(p => { p.meta = reg[p.name] || null; });

  return { projects: out, scoped: uid != null };
}

// Проекты узла (группа/компания/подразделение)
function projectsOf(deals) {
  const by = {};
  deals.forEach(d => { const p = d.project_tag || '— вне проекта —'; (by[p] = by[p] || []).push(d); });
  return Object.entries(by).map(([name, ds]) => ({ name, ...dealStats(ds), sumMln: mln(dealStats(ds).sum) }))
    .sort((a, b) => b.sum - a.sum);
}

// Карточка узла
async function getNode(type, key) {
  const { deals, units, assign, coGroup } = await loadModel();
  let subset = [], title = key, group = null, companyId = null, unitId = null, nl = 0, nc = 0;
  if (type === 'group') {
    subset = deals.filter(d => (coGroup[String(d.company_id)] || {}).name === key);
    const cos = new Set(subset.map(d => String(d.company_id))); nc = cos.size;
    const us = new Set(subset.filter(d => d.unit_tag).map(d => String(d.company_id) + '|' + d.unit_tag)); nl = us.size;
    group = key;
  } else if (type === 'company') {
    subset = deals.filter(d => String(d.company_id) === String(key));
    title = (subset[0] && subset[0].company_name) || ('Компания #' + key);
    companyId = String(key); nc = 1; group = (coGroup[String(key)] || {}).name;
    nl = new Set(subset.filter(d => d.unit_tag).map(d => d.unit_tag)).size;
  } else if (type === 'unit') {
    // key = "companyId|unitName"
    const [cid, ...rest] = String(key).split('|'); const un = rest.join('|');
    subset = deals.filter(d => String(d.company_id) === cid && d.unit_tag === un);
    title = un; companyId = cid; nc = 1; nl = 1; group = (coGroup[cid] || {}).name;
    const reg = units.find(u => String(u.company_id) === cid && u.name === un); unitId = reg ? reg.id : null;
  }
  const ek = effKam(assign, { groupKey: group, companyId, unitId });
  const st = dealStats(subset);
  return {
    type, key, title, group,
    kam: ek.bid, kams: (ek.bids || []).map(b => ({ bid: b, name: uname(b) })), kamName: kamNames(ek.bids), kamLevel: ek.level, inherited: !!ek.inherited,
    companies: nc, units: nl, projects: projectsOf(subset).length,
    deals: st.count, pre: st.pre, post: st.post, sumMln: mln(st.sum), sum: st.sum, postSum: st.postSum, preSum: st.preSum,
    projectsList: projectsOf(subset),
  };
}

// Сделки узла (для раскрытия карточки проекта). project — фильтр по проекту.
async function nodeDeals(type, key, project) {
  await loadStageNames();
  const { deals, coGroup } = await loadModel();
  let subset = [];
  if (type === 'group') subset = deals.filter(d => (coGroup[String(d.company_id)] || {}).name === key);
  else if (type === 'company') subset = deals.filter(d => String(d.company_id) === String(key));
  else if (type === 'unit') { const [cid, ...r] = String(key).split('|'); const un = r.join('|'); subset = deals.filter(d => String(d.company_id) === cid && d.unit_tag === un); }
  else if (type === 'project') { subset = deals.filter(d => (d.project_tag || '') === key); project = key; }
  if (project) subset = subset.filter(d => (d.project_tag || '— вне проекта —') === project);
  subset.sort((a, b) => (Number(b.opportunity) || 0) - (Number(a.opportunity) || 0));
  let meta = null;
  if (project && project !== '— вне проекта —') { try { meta = (await require('./kam-projects').byName())[project] || null; } catch (_) {} }
  const list = subset.slice(0, 400);
  // Договоры (Регистрация контрактов 1036): внутри проекта сделки группируются по договору.
  let contracts = {}; const cOf = {};
  if (project && project !== '— вне проекта —') {
    try {
      const cm = require('./contract-map');
      const postIds = list.filter(d => dealPhase(d) === 'post').map(d => d.deal_id);
      await cm.ensure();
      const { rows: sc } = await pool.query("SELECT deal_id FROM ticketsmodule_contract_deals_scan WHERE deal_id = ANY($1::int[]) AND scanned_at > NOW() - INTERVAL '1 day'", [postIds]);
      const fresh = new Set(sc.map(r => r.deal_id));
      const stale = postIds.filter(id => !fresh.has(id)).slice(0, 150);
      if (stale.length) await cm.scanDeals(stale);
      const byDeal = await cm.contractsOfDeals(list.map(d => d.deal_id));
      // Группа = номер договора (у разных сделок могут быть разные записи 1036 с одним номером).
      list.forEach(d => { const c = (byDeal[d.deal_id] || [])[0]; if (!c) return; cOf[d.deal_id] = c;
        const g = contracts[c.key] || (contracts[c.key] = { id: c.key, key: c.key, title: c.title, ids: [], url: c.url });
        if (!g.ids.includes(c.id)) g.ids.push(c.id); });
      const onec = await cm.onecByContracts(Object.values(contracts));
      Object.values(contracts).forEach(c => { c.onec = onec[c.key] || null; });
    } catch (e) { console.warn('kam contracts:', e.message); }
  }
  return { deals: list.map(d => { const c = cOf[d.deal_id]; return dealOut(d, c ? { contractId: c.key, contractKey: c.key, contractTitle: c.title, contractRecord: c.id } : null); }), contracts,
    project: meta ? { id: meta.id, name: meta.name, contractSum: meta.contractSum, currency: meta.currency } : null };
}

// Портфель КАМ
async function getKamPortfolio(bid) {
  const { deals, units, assign, coGroup } = await loadModel();
  bid = Number(bid);
  const coMap = {};
  deals.forEach(d => { const cid = String(d.company_id); (coMap[cid] = coMap[cid] || []).push(d); });
  const unitsByCo = {}; units.forEach(u => { (unitsByCo[String(u.company_id)] = unitsByCo[String(u.company_id)] || []).push(u); });
  const rows = [];
  Object.entries(coMap).forEach(([cid, ds]) => {
    const g = (coGroup[cid] || {}).name;
    const unitNames = new Set(); ds.forEach(d => { if (d.unit_tag) unitNames.add(d.unit_tag); });
    (unitsByCo[cid] || []).forEach(u => unitNames.add(u.name));
    const labs = [...unitNames].filter(nm => {
      const reg = (unitsByCo[cid] || []).find(u => u.name === nm);
      return hasKam(effKam(assign, { groupKey: g, companyId: cid, unitId: reg ? reg.id : null }), bid);
    }).map(nm => {
      const reg = (unitsByCo[cid] || []).find(u => u.name === nm);
      const own = effKam(assign, { groupKey: g, companyId: cid, unitId: reg ? reg.id : null }).level === 'unit';
      return { name: nm, own, projects: projectsOf(ds.filter(d => d.unit_tag === nm)).length };
    });
    const directOwner = unitNames.size === 0 && hasKam(effKam(assign, { groupKey: g, companyId: cid }), bid);
    if (labs.length || directOwner) {
      rows.push({ companyId: cid, company: ds[0].company_name, group: g, direct: directOwner, labs,
        projects: projectsOf(ds).length });
    }
  });
  const flatDeals = [];
  rows.forEach(r => { (coMap[r.companyId] || []).forEach(d => flatDeals.push(d)); });
  const st = dealStats(flatDeals);
  return { bid, name: uname(bid), companies: rows.length, sumMln: mln(st.sum), sum: st.sum, deals: st.count, rows };
}

// Подразделения компании (для зависимого дропдауна): реестр + значения из сделок
async function listUnits(companyId) {
  const [{ rows: reg }, { rows: used }] = await Promise.all([
    pool.query('SELECT id, name, kind FROM ticketsmodule_kam_units WHERE company_id=$1 ORDER BY name', [String(companyId)]),
    pool.query("SELECT DISTINCT unit_tag FROM ticketsmodule_stat_deals WHERE company_id=$1 AND unit_tag IS NOT NULL AND unit_tag<>''", [String(companyId)]),
  ]);
  const names = new Set(reg.map(r => r.name));
  const extra = used.map(u => u.unit_tag).filter(n => !names.has(n)).map(n => ({ id: null, name: n, kind: 'lab', fromDeals: true }));
  return { units: [...reg, ...extra] };
}

// ── WRITE (админка) ──────────────────────────────────────────────────────────
// Назначить/снять КАМ на узле. level: group|company|unit; key: имя группы /
// company_id / unit id. КАМ хранится только в ЦУП (поля на сделке в Б24 нет).
// mode: 'set' — заменить всех КАМов узла одним (bid=null — снять всех);
//       'add' — добавить ещё одного КАМа; 'remove' — снять одного.
async function assignKam(level, key, bid, by, mode) {
  if (!['group', 'company', 'unit'].includes(level)) throw new Error('bad level');
  await migrateAssign();
  mode = mode || 'set';
  const b = bid === null || bid === '' || bid === undefined ? null : parseInt(bid, 10);
  if (mode === 'remove') {
    if (b == null) throw new Error('Не указан КАМ');
    await pool.query('DELETE FROM ticketsmodule_kam_assign WHERE level=$1 AND node_key=$2 AND kam_bitrix_id=$3', [level, String(key), b]);
  } else {
    if (mode === 'set') await pool.query('DELETE FROM ticketsmodule_kam_assign WHERE level=$1 AND node_key=$2', [level, String(key)]);
    if (b != null) await pool.query(
      `INSERT INTO ticketsmodule_kam_assign (level, node_key, kam_bitrix_id, updated_at, updated_by)
       VALUES ($1,$2,$3,NOW(),$4) ON CONFLICT (level, node_key, kam_bitrix_id) DO UPDATE SET updated_by=$4`,
      [level, String(key), b, by || null]);
  }
  bust('kam:');
  return { ok: true };
}

// Реестр подразделений (отдел/лаборатория/факультет) per компания.
async function createUnit(companyId, name, kind, by) {
  name = String(name || '').trim();
  if (!companyId) throw new Error('no company');
  if (!name) throw new Error('empty name');
  const { rows } = await pool.query(
    `INSERT INTO ticketsmodule_kam_units (company_id, name, kind, bitrix_value, created_by)
     VALUES ($1,$2,$3,$2,$4)
     ON CONFLICT (company_id, name) DO UPDATE SET kind=$3 RETURNING id`,
    [String(companyId), name, kind || 'lab', by || null]);
  bust('kam:');
  return { ok: true, id: rows[0] && rows[0].id };
}
async function deleteUnit(id) {
  await pool.query('DELETE FROM ticketsmodule_kam_units WHERE id=$1', [parseInt(id, 10)]);
  bust('kam:');
  return { ok: true };
}

// name → id элемента справочника «Группа компаний» (обратная карта)
async function reverseGroupMap() {
  const map = await resolveGroupMap();
  const rev = {};
  Object.entries(map).forEach(([id, name]) => { if (name) rev[String(name).trim()] = id; });
  return rev;
}

// Обновление поля сделки с понятной ошибкой. Битрикс при update прогоняет сделку
// через валидацию: если в ней не заполнено ОБЯЗАТЕЛЬНОЕ поле — отбивает весь запрос.
// Переводим «HTTP 400: Поле X обязательно» в человеческое указание, что поправить.
async function dealUpdate(dealId, fields) {
  try { return await b24('crm.deal.update', { id: parseInt(dealId, 10), fields }); }
  catch (e) {
    const m = String((e && e.message) || e);
    const fm = m.match(/Поле\s+["«]?(.+?)["»]?\s+обязательн/i);
    if (fm) throw new Error('Битрикс не даёт сохранить: в этой сделке не заполнено обязательное поле «' + fm[1].trim() + '». Заполните его в карточке сделки в Битриксе и повторите.');
    throw e;
  }
}

// Пакетная запись одного поля сделкам (Bitrix batch, до 50 за вызов).
async function batchUpdateDeals(dealIds, fieldCode, value) {
  let written = 0;
  for (let i = 0; i < dealIds.length; i += 50) {
    const chunk = dealIds.slice(i, i + 50);
    const cmd = {};
    chunk.forEach((id, k) => { cmd['u' + k] = `crm.deal.update?id=${id}&fields[${fieldCode}]=${encodeURIComponent(value)}`; });
    try { await b24('batch', { halt: 0, cmd }); written += chunk.length; }
    catch (e) { console.error('kam batchUpdateDeals:', e.message); }
  }
  return written;
}

// Перенести компанию в группу. ЦУП-авторитетно (project_clients.group_name → дерево
// перегруппируется сразу) + зеркалим group_ref в Б24 на сделки компании.
async function moveCompanyGroup(companyId, companyName, group, by) {
  companyId = String(companyId);
  group = String(group || '').trim() || null;
  await pool.query(
    `INSERT INTO ticketsmodule_project_clients (company_id, company_name, group_name, updated_at, updated_by)
     VALUES ($1,$2,$3,NOW(),$4)
     ON CONFLICT (company_id) DO UPDATE SET group_name=$3,
       company_name=COALESCE(EXCLUDED.company_name, ticketsmodule_project_clients.company_name),
       updated_at=NOW(), updated_by=$4`,
    [companyId, companyName || null, group, by || null]);
  // Зеркалирование в Б24: id элемента справочника для группы (пусто → очистка поля)
  let groupId = '';
  if (group) { const rev = await reverseGroupMap(); groupId = rev[group] || ''; }
  const { rows } = await pool.query('SELECT deal_id FROM ticketsmodule_stat_deals WHERE company_id=$1', [companyId]);
  const dealIds = rows.map(r => r.deal_id);
  let mirrored = 0, mirrorNote = null;
  if (group && !groupId) { mirrorNote = 'группы «' + group + '» нет в справочнике Б24 — записана только в ЦУП'; }
  else if (dealIds.length) {
    mirrored = await batchUpdateDeals(dealIds, 'UF_CRM_1731862481', groupId);
    await pool.query('UPDATE ticketsmodule_stat_deals SET group_ref=$1 WHERE company_id=$2', [groupId || null, companyId]);
  }
  bust('kam:');
  return { ok: true, group, mirrored, deals: dealIds.length, mirrorNote };
}

// Сделки узла (для назначения подразделения прямо на сделке).
async function listDeals(companyId, unit) {
  const params = [String(companyId)];
  let where = 'company_id=$1';
  if (unit === '__none__') where += " AND (unit_tag IS NULL OR unit_tag='')";
  else if (unit) { where += ' AND unit_tag=$2'; params.push(unit); }
  const { rows } = await pool.query(
    `SELECT deal_id, deal_title, unit_tag, stage_id, category_id, opportunity, contract_date, project_tag
       FROM ticketsmodule_stat_deals WHERE ${where} ORDER BY date_create DESC NULLS LAST LIMIT 300`, params);
  return {
    deals: rows.map(r => ({
      dealId: r.deal_id, title: r.deal_title || ('Сделка #' + r.deal_id), unit: r.unit_tag || '',
      project: r.project_tag || '', stage: r.stage_id, sumMln: mln(r.opportunity), sum: Number(r.opportunity) || 0,
      post: dealPhase(r) === 'post', url: 'https://crm.prolabsupport.kz/crm/deal/details/' + r.deal_id + '/',
    })),
  };
}

// Проставить подразделение конкретной сделке → пишем в Б24 (текстовое поле) + зеркало.
async function setDealUnit(dealId, unit, by) {
  dealId = parseInt(dealId, 10);
  unit = String(unit == null ? '' : unit).trim();
  await dealUpdate(dealId, { [UNIT_FIELD]: unit });
  await pool.query('UPDATE ticketsmodule_stat_deals SET unit_tag=$1 WHERE deal_id=$2', [unit || null, dealId]);
  bust('kam:');
  return { ok: true };
}

// Опции проекта (enum «В рамках проекта») для назначения сделке. Кэш 6ч.
let projOptCache = null, projOptAt = 0;
async function listProjectOptions() {
  if (projOptCache && Date.now() - projOptAt < 6 * 3600 * 1000) return projOptCache;
  try {
    const { result } = await b24('crm.deal.userfield.list', { filter: { FIELD_NAME: PROJECT_FIELD } });
    const f = (result || [])[0];
    const opts = ((f && f.LIST) || []).map(it => ({ id: String(it.ID), value: it.VALUE, companyId: null }))
      .filter(o => o.value && !NO_PROJECT_RE.test(String(o.value).trim()))
      .sort((a, b) => a.value.localeCompare(b.value, 'ru'));
    projOptCache = opts; projOptAt = Date.now();
    return opts;
  } catch (e) { return projOptCache || []; }
}

// Присвоить сделке проект → пишем enum в Б24 (множественное поле) + зеркало project_tag.
async function setDealProject(dealId, projectId, by) {
  dealId = parseInt(dealId, 10);
  projectId = String(projectId == null ? '' : projectId).trim();
  let value = null;
  if (projectId) { const opts = await listProjectOptions(); const o = opts.find(x => x.id === projectId); value = o ? o.value : null; }
  await dealUpdate(dealId, { [PROJECT_FIELD]: projectId ? [projectId] : '' });
  await pool.query('UPDATE ticketsmodule_stat_deals SET project_tag=$1 WHERE deal_id=$2', [value, dealId]);
  bust('kam:');
  return { ok: true, project: value };
}

// ── Права: может ли пользователь управлять компанией (назначать проект/подразделение,
// создавать их). Админ/координатор — всегда. Иначе — только эффективный КАМ компании
// (назначен на уровне компании, её группы или любого её подразделения). ───────────
const MANAGE_ALL_ROLES = ['admin', 'superadmin', 'coordinator'];
async function companyGroupName(companyId) {
  const cid = String(companyId);
  const { rows: pc } = await pool.query('SELECT group_name FROM ticketsmodule_project_clients WHERE company_id=$1', [cid]);
  if (pc[0] && pc[0].group_name) return pc[0].group_name;
  const { rows: gr } = await pool.query(
    "SELECT group_ref, COUNT(*) c FROM ticketsmodule_stat_deals WHERE company_id=$1 AND group_ref IS NOT NULL GROUP BY group_ref ORDER BY c DESC LIMIT 1", [cid]);
  if (gr[0] && gr[0].group_ref) { const map = await resolveGroupMap(); return map[String(gr[0].group_ref)] || null; }
  return null;
}
async function canManageCompany(userBid, role, companyId) {
  if (MANAGE_ALL_ROLES.includes(role)) return true;
  userBid = userBid != null ? parseInt(userBid, 10) : null;
  if (!userBid || !companyId) return false;
  const assign = await loadAssignments();
  const inc = a => (a || []).includes(userBid);
  if (inc(assign.company[String(companyId)])) return true;
  const gname = await companyGroupName(companyId);
  if (gname && inc(assign.group[gname])) return true;
  const { rows } = await pool.query('SELECT id FROM ticketsmodule_kam_units WHERE company_id=$1', [String(companyId)]);
  for (const u of rows) { if (inc(assign.unit[String(u.id)])) return true; }
  return false;
}
async function dealCompanyId(dealId) {
  const { rows } = await pool.query('SELECT company_id FROM ticketsmodule_stat_deals WHERE deal_id=$1', [parseInt(dealId, 10)]);
  return rows[0] ? String(rows[0].company_id) : null;
}

// Создать новый проект (элемент enum «В рамках проекта») прямо в Битриксе.
// Пересобираем весь список значений (существующие по ID + новое) и шлём update —
// опущенные значения Битрикс удаляет, поэтому передаём их все. Возвращаем {id,value}.
async function createProject(name, by) {
  name = String(name || '').trim();
  if (!name) throw new Error('пустое название');
  if (NO_PROJECT_RE.test(name)) throw new Error('недопустимое название');
  const { result } = await b24('crm.deal.userfield.list', { filter: { FIELD_NAME: PROJECT_FIELD } });
  const f = (result || [])[0];
  if (!f) throw new Error('поле проекта не найдено');
  const existing = (f.LIST || []);
  const hit = existing.find(it => String(it.VALUE).trim().toLowerCase() === name.toLowerCase());
  if (hit) { projOptCache = null; return { ok: true, id: String(hit.ID), value: hit.VALUE, existed: true }; }
  const LIST = existing.map(it => ({ ID: it.ID, VALUE: it.VALUE }));
  LIST.push({ VALUE: name });
  await b24('crm.deal.userfield.update', { id: f.ID, ID: f.ID, fields: { LIST } });
  projOptCache = null;
  // Перечитываем, чтобы получить присвоенный Битриксом ID нового значения.
  let addedId = null;
  try {
    const { result: r2 } = await b24('crm.deal.userfield.list', { filter: { FIELD_NAME: PROJECT_FIELD } });
    const f2 = (r2 || [])[0];
    const added = ((f2 && f2.LIST) || []).find(it => String(it.VALUE).trim() === name);
    addedId = added ? String(added.ID) : null;
  } catch (e) { /* id подтянется при следующем listProjectOptions */ }
  bust('kam:');
  return { ok: true, id: addedId, value: name };
}

// Планируемый срок покупки (п.6): по одной сделке → Битрикс (date-поле) + зеркало.
async function setDealPlanned(dealId, date, by) {
  dealId = parseInt(dealId, 10);
  const val = bxDate(date);
  await dealUpdate(dealId, { [PLANNED_PURCHASE_FIELD]: val });
  await pool.query('UPDATE ticketsmodule_stat_deals SET planned_purchase_date=$1 WHERE deal_id=$2', [date || null, dealId]);
  bust('kam:');
  return { ok: true };
}
// Планируемый срок покупки на весь проект → во все его сделки (из тех, что пользователь
// вправе менять). Возвращает сколько проставлено / сколько пропущено по правам.
async function setProjectPlanned(projectName, date, userBid, role, by) {
  projectName = String(projectName || '').trim();
  const { rows } = await pool.query('SELECT deal_id, company_id FROM ticketsmodule_stat_deals WHERE project_tag=$1', [projectName]);
  if (!rows.length) return { ok: true, applied: 0, skipped: 0 };
  let targets = rows;
  if (!MANAGE_ALL_ROLES.includes(role)) {
    const okCo = {};
    for (const cid of [...new Set(rows.map(r => String(r.company_id)))]) okCo[cid] = await canManageCompany(userBid, role, cid);
    targets = rows.filter(r => okCo[String(r.company_id)]);
  }
  const skipped = rows.length - targets.length;
  if (!targets.length) return { ok: true, applied: 0, skipped };
  const dealIds = targets.map(r => r.deal_id);
  await batchUpdateDeals(dealIds, PLANNED_PURCHASE_FIELD, bxDate(date));
  await pool.query('UPDATE ticketsmodule_stat_deals SET planned_purchase_date=$1 WHERE deal_id=ANY($2)', [date || null, dealIds]);
  bust('kam:');
  return { ok: true, applied: dealIds.length, skipped };
}

// Комментарий на весь проект (п.5): тот же текст в таймлайн ВСЕХ сделок проекта
// (из тех, что пользователь вправе менять). Автор — в тексте «[Имя]: …»
// (Битрикс через вебхук всегда ставит автором владельца вебхука).
async function addProjectComment(projectName, text, user) {
  projectName = String(projectName || '').trim();
  text = String(text || '').trim();
  if (!text) throw new Error('пустой комментарий');
  const bid = user && user.bitrix_user_id ? parseInt(user.bitrix_user_id, 10) : null;
  const role = user && user.role;
  const { rows } = await pool.query('SELECT deal_id, company_id FROM ticketsmodule_stat_deals WHERE project_tag=$1', [projectName]);
  if (!rows.length) return { ok: true, applied: 0, skipped: 0 };
  let targets = rows;
  if (!MANAGE_ALL_ROLES.includes(role)) {
    const okCo = {};
    for (const cid of [...new Set(rows.map(r => String(r.company_id)))]) okCo[cid] = await canManageCompany(bid, role, cid);
    targets = rows.filter(r => okCo[String(r.company_id)]);
  }
  const skipped = rows.length - targets.length;
  const COMMENT = require('./comment-author').authored(user, text);
  let applied = 0;
  for (const r of targets) {
    const fields = { ENTITY_ID: r.deal_id, ENTITY_TYPE: 'deal', COMMENT };
    try { await b24('crm.timeline.comment.add', { fields }); applied++; } catch (e) { /* продолжаем остальные */ }
  }
  return { ok: true, applied, skipped };
}

// Глубокая детализация компании по стадиям (п.8): воронка P10–P80 (всегда 4),
// послеконтрактные стадии, разрез по отделам, и все сделки с ключом стадии/отдела.
async function getCompanyStages(companyId) {
  await loadStageNames();
  const cid = String(companyId);
  const { rows } = await pool.query(
    `SELECT deal_id, deal_title, company_id, company_name, stage_id, category_id, opportunity, contract_date,
            department_id, project_tag, unit_tag, planned_purchase_date, assigned_by_id
       FROM ticketsmodule_stat_deals WHERE company_id=$1 ORDER BY opportunity DESC NULLS LAST`, [cid]);
  const buckets = {};
  const ensure = (key, label, phase, sort) => buckets[key] || (buckets[key] = { key, label, phase, count: 0, sum: 0, sort: sort == null ? 9999 : sort });
  ['P10', 'P30', 'P60', 'P80'].forEach((k, i) => ensure(k, PRE_LABELS[k], 'pre', i)); // воронка всегда полная
  const dept = {};
  const deals = [];
  rows.forEach(d => {
    const info = stageInfo(d.stage_id);
    const phase = dealPhase(d);
    let key, label;
    // Послеконтрактные — по реальной стадии Битрикса; одинаковые названия разных воронок
    // («Контракт» у приборов и у расходки) складываются в одну карточку.
    if (phase === 'pre') { key = info.kind === 'pipeline' ? info.step : 'P10'; label = PRE_LABELS[key]; }
    else if (phase === 'post') { label = postStageLabel(d.stage_id); key = 'POST:' + label; }
    else { label = stageNameOf(d.stage_id) || (info.kind === 'lost' ? 'Проиграна' : 'Заморожена'); key = 'FAIL:' + label; }
    const b = ensure(key, label, phase, phase === 'pre' ? null : stageSortOf(d.stage_id));
    b.count++; b.sum += Number(d.opportunity) || 0; b.sort = Math.min(b.sort, stageSortOf(d.stage_id));
    if (phase === 'pre') b.sort = ['P10', 'P30', 'P60', 'P80'].indexOf(key);
    const dn = productOf(d); (dept[dn] = dept[dn] || { count: 0, sum: 0 }); dept[dn].count++; dept[dn].sum += Number(d.opportunity) || 0;
    deals.push(dealOut(d, { stageKey: key }));
  });
  const order = [];
  ['P10', 'P30', 'P60', 'P80'].forEach(k => order.push(buckets[k]));
  Object.values(buckets).filter(b => b.phase === 'post').sort((a, b) => a.sort - b.sort).forEach(b => order.push(b));
  Object.values(buckets).filter(b => b.phase === 'failed').sort((a, b) => b.sum - a.sum).forEach(b => order.push(b));
  const total = rows.reduce((a, d) => a + (Number(d.opportunity) || 0), 0);
  return {
    companyId: cid, company: (rows[0] && rows[0].company_name) || ('Компания ' + cid),
    totalDeals: rows.length, totalSumMln: mln(total), totalSum: total,
    stages: order.map(b => ({ key: b.key, label: b.label, phase: b.phase, count: b.count, sumMln: mln(b.sum), sum: b.sum })),
    byDept: Object.entries(dept).map(([name, v]) => ({ dept: name, count: v.count, sumMln: mln(v.sum), sum: v.sum })).sort((a, b) => b.sum - a.sum),
    deals,
  };
}

// Сумма сделки — правит КАМ в ЦУП, пишем в Битрикс (OPPORTUNITY, ручная сумма) + зеркало;
// в ленту сделки — комментарий «было → стало», чтобы менеджер видел правку.
async function setDealSum(dealId, amount, user) {
  dealId = parseInt(dealId, 10);
  const v = Number(String(amount == null ? '' : amount).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(v) || v < 0) throw new Error('Сумма — неотрицательное число');
  const val = Math.round(v * 100) / 100;
  const { rows } = await pool.query('SELECT opportunity, currency_id FROM ticketsmodule_stat_deals WHERE deal_id=$1', [dealId]);
  const old = rows[0] ? Number(rows[0].opportunity) || 0 : null;
  await dealUpdate(dealId, { OPPORTUNITY: val, IS_MANUAL_OPPORTUNITY: 'Y' });
  await pool.query('UPDATE ticketsmodule_stat_deals SET opportunity=$1 WHERE deal_id=$2', [val, dealId]);
  const f = x => Number(x).toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  try {
    const COMMENT = require('./comment-author').authored(user, `Сумма сделки изменена в ЦУП: ${old != null ? f(old) + ' → ' : ''}${f(val)} ${(rows[0] && rows[0].currency_id) || 'KZT'}`);
    await b24('crm.timeline.comment.add', { fields: { ENTITY_ID: dealId, ENTITY_TYPE: 'deal', COMMENT } });
  } catch (_) {}
  bust('kam:');
  return { ok: true, sum: val, old };
}

// ── Аналитика КАМ (вкладка «Аналитика») — акцент на Key Account Management ────
// Концентрация ключевых клиентов (Парето), портфели КАМов, покрытие (ключевые
// клиенты без КАМа = «белые пятна»/риск), холдинги-группы, взвешенный прогноз
// воронки (value × вероятность стадии P10–P80), win-rate. scope как у дерева.
const STAGE_PROB = { P10: 0.1, P30: 0.3, P60: 0.6, P80: 0.8 };
async function getAnalytics(scope) {
  scope = scope || {};
  const { deals, assign, coGroup, units } = await loadModel();
  const unitsByCo = {}; units.forEach(u => (unitsByCo[String(u.company_id)] = unitsByCo[String(u.company_id)] || []).push(u));
  const _coK = {};
  const coKams = cid => { // эффективные КАМы компании (компания → группа → подразделения)
    if (_coK[cid]) return _coK[cid];
    const g = (coGroup[cid] || {}).name;
    const e = effKam(assign, { groupKey: g, companyId: cid });
    let out = e.bids.slice();
    if (!out.length) for (const u of (unitsByCo[cid] || [])) { const eu = effKam(assign, { groupKey: g, companyId: cid, unitId: u.id }); eu.bids.forEach(b => { if (!out.includes(b)) out.push(b); }); }
    return (_coK[cid] = out);
  };
  const coKam = cid => coKams(cid)[0] != null ? coKams(cid)[0] : null;
  let ds = deals;
  if (!scope.full && scope.userBid) ds = deals.filter(d => coKams(String(d.company_id)).includes(Number(scope.userBid)));

  let preSum = 0, preCnt = 0, postSum = 0, postCnt = 0, failSum = 0, failCnt = 0, weighted = 0;
  const funnel = { P10: { c: 0, s: 0 }, P30: { c: 0, s: 0 }, P60: { c: 0, s: 0 }, P80: { c: 0, s: 0 } };
  const byDept = {}, byMonth = {}, comp = {};
  const add = (o, k, s) => { (o[k] = o[k] || { c: 0, s: 0 }); o[k].c++; o[k].s += s; };
  ds.forEach(d => {
    const cid = String(d.company_id); const g = (coGroup[cid] || {}).name || 'Без группы';
    const c = comp[cid] || (comp[cid] = { name: d.company_name || ('Компания #' + cid), group: g, kamBid: coKam(cid), kamBids: coKams(cid), pre: 0, preCnt: 0, weighted: 0, won: 0, wonCnt: 0, fail: 0, failCnt: 0 });
    const opp = Number(d.opportunity) || 0; const ph = dealPhase(d);
    if (ph === 'pre') {
      preSum += opp; preCnt++; c.pre += opp; c.preCnt++;
      const st = stageInfo(d.stage_id).step;
      if (funnel[st]) { funnel[st].c++; funnel[st].s += opp; const w = opp * (STAGE_PROB[st] || 0); weighted += w; c.weighted += w; }
      add(byDept, productOf(d), opp);
      add(byMonth, d.planned_purchase_date ? ymd(d.planned_purchase_date).slice(0, 7) : '—', opp);
    } else if (ph === 'post') { postSum += opp; postCnt++; c.won += opp; c.wonCnt++; }
    else { failSum += opp; failCnt++; c.fail += opp; c.failCnt++; }
  });
  const comps = Object.values(comp);

  // Портфели КАМов (по эффективному КАМу компании)
  const kam = {};
  // Компания с несколькими КАМами входит в портфель каждого из них.
  comps.forEach(c => { const list = c.kamBids && c.kamBids.length ? c.kamBids : [null];
    list.forEach(b => { const key = b == null ? 'none' : String(b);
      const k = kam[key] || (kam[key] = { bid: b, companies: 0, pre: 0, weighted: 0, wonCnt: 0, failCnt: 0 });
      k.companies++; k.pre += c.pre; k.weighted += c.weighted; k.wonCnt += c.wonCnt; k.failCnt += c.failCnt; });
  });
  const byKam = Object.values(kam).filter(k => k.bid != null)
    .map(k => ({ name: uname(k.bid), companies: k.companies, sumMln: mln(k.pre), weightedMln: mln(k.weighted), winRate: (k.wonCnt + k.failCnt) > 0 ? Math.round(k.wonCnt / (k.wonCnt + k.failCnt) * 100) : 0, sum: k.pre }))
    .sort((a, b) => b.sum - a.sum);

  // Покрытие ключевых клиентов КАМами + «белые пятна» (без КАМа, но с пайплайном)
  const assignedCos = comps.filter(c => c.kamBid != null);
  const assignedPre = assignedCos.reduce((a, c) => a + c.pre, 0);
  const unassignedPre = comps.filter(c => c.kamBid == null).reduce((a, c) => a + c.pre, 0);
  const coverage = { companies: comps.length, assigned: assignedCos.length, unassigned: comps.length - assignedCos.length, pct: comps.length ? Math.round(assignedCos.length / comps.length * 100) : 0, assignedMln: mln(assignedPre), unassignedMln: mln(unassignedPre) };
  const topUnassigned = comps.filter(c => c.kamBid == null && c.pre > 0).sort((a, b) => b.pre - a.pre).slice(0, 10)
    .map(c => ({ name: c.name, group: c.group === 'Без группы' ? '' : c.group, sumMln: mln(c.pre), sum: c.pre, count: c.preCnt }));

  // Топ ключевых клиентов по пайплайну (Парето с накопленной долей)
  const sortedAcc = comps.filter(c => c.pre > 0).sort((a, b) => b.pre - a.pre);
  const totalAcc = sortedAcc.reduce((a, c) => a + c.pre, 0) || 1;
  let cum = 0;
  const topAccounts = sortedAcc.slice(0, 15).map(c => { cum += c.pre; return { name: c.name, kam: c.kamBid != null ? kamNames(c.kamBids) : null, sumMln: mln(c.pre), sum: c.pre, count: c.preCnt, cumPct: Math.round(cum / totalAcc * 100) }; });

  // По холдингам-группам
  const grp = {};
  comps.forEach(c => { const k = grp[c.group] || (grp[c.group] = { s: 0, c: 0, co: 0 }); k.s += c.pre; k.c += c.preCnt; k.co++; });
  const byGroup = Object.entries(grp).filter(([g]) => g !== 'Без группы').map(([g, v]) => ({ name: g, sumMln: mln(v.s), count: v.c, companies: v.co, sum: v.s })).sort((a, b) => b.sum - a.sum).slice(0, 12);

  const toArr = o => Object.entries(o).map(([k, v]) => ({ name: k, count: v.c, sumMln: mln(v.s), sum: v.s })).sort((a, b) => b.sum - a.sum);
  const months = Object.entries(byMonth).filter(([m]) => m !== '—').map(([m, v]) => ({ month: m, count: v.c, sumMln: mln(v.s), sum: v.s })).sort((a, b) => a.month.localeCompare(b.month));
  return {
    scoped: !scope.full,
    kpi: {
      accounts: comps.length, groups: byGroup.length, coveragePct: coverage.pct, unassigned: coverage.unassigned,
      pipelineMln: mln(preSum), weightedMln: mln(weighted), wonMln: mln(postSum), pipeline: preSum, weighted, won: postSum, avg: preCnt ? preSum / preCnt : 0,
      winRate: (postCnt + failCnt) > 0 ? Math.round(postCnt / (postCnt + failCnt) * 100) : 0, avgMln: mln(preCnt ? preSum / preCnt : 0),
    },
    book: { preMln: mln(preSum), postMln: mln(postSum), failMln: mln(failSum), pre: preSum, post: postSum, fail: failSum },
    funnel: ['P10', 'P30', 'P60', 'P80'].map(k => ({ step: k, count: funnel[k].c, sumMln: mln(funnel[k].s), sum: funnel[k].s, prob: STAGE_PROB[k] * 100 })),
    byKam, coverage, topUnassigned, topAccounts, byGroup,
    byDept: toArr(byDept).slice(0, 12),
    months, noDate: byMonth['—'] ? { count: byMonth['—'].c, sumMln: mln(byMonth['—'].s), sum: byMonth['—'].s } : { count: 0, sumMln: 0 },
  };
}

async function listUsers() {
  return Object.entries(USERS).filter(([id]) => id !== '1')
    .map(([id, name]) => ({ id: Number(id), name })).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}
async function listGroups() {
  const { rows } = await pool.query("SELECT DISTINCT group_name FROM ticketsmodule_project_clients WHERE group_name IS NOT NULL AND group_name<>''");
  const names = new Set(rows.map(r => r.group_name));
  try { const map = await resolveGroupMap(); Object.values(map).forEach(n => names.add(n)); } catch (e) {}
  return [...names].sort((a, b) => a.localeCompare(b, 'ru'));
}

module.exports = {
  setDealSum, loadStageNames, dealPhase,
  getTree, getProjectTree, getNode, getKamPortfolio, listUnits, resolveGroupMap, uname,
  assignKam, createUnit, deleteUnit, moveCompanyGroup, setDealUnit, setDealProject, listProjectOptions, listUsers, listGroups, listDeals, nodeDeals,
  canManageCompany, dealCompanyId, createProject, companyGroupName,
  setDealPlanned, setProjectPlanned, addProjectComment, getCompanyStages, getAnalytics,
};
