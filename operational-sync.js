// ─────────────────────────────────────────────────────────────────────────────
// Operational cache sync — keeps ticketsmodule_operational_deals fresh.
//
// Three refresh paths (same idea as the Статистика module):
//   • syncOneDeal(id)  — called from the ONCRMDEALADD/UPDATE webhook (live)
//   • fullSync()       — nightly reconciliation + one-shot on boot + the
//                        manual "Обновить" button; re-pulls every execution
//                        deal and prunes anything that left the scope
//   • runAutomationSweep() — recomputes per-deal child-process/task counts
//
// The board then reads straight from Postgres (see operational.getBoard), so a
// dashboard open costs one SQL query and zero Bitrix calls.
// ─────────────────────────────────────────────────────────────────────────────
const { b24 } = require('./bitrix');
const { pool } = require('./auth');
const {
  F, PIPELINES, ENUM_FIELDS, PAY_SUPPLIER_LABELS, CLIENT_PAY_LABELS,
  getPipelineStages, scopeStages, buildEnumMap, resolveCompanies, fetchDeals,
  getClientPayMap, getBizprocTemplates, getActiveBizproc, matchActiveBp, invalidateDealDetail,
  getBizprocTasksByWorkflow, getDealDetail,
} = require('./operational');
const { findChildrenOfDeal, resolveStageName } = require('./relations');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const firstOf = v => Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
const dateOnly = v => v ? String(v).slice(0, 10) : null;
const truthyBool = v => { const s = String(firstOf(v)); return s === '1' || s === 'Y' || s === 'true'; };

// ── Fields sourced from CHILD smart processes (not the deal itself) ──────────
// Закупки (1066): дата отгрузки от завода + условия оплаты (УС, iblock 21 → 83-86).
const PURCHASE_FIELDS = {
  factoryShip: 'ufCrm10_1732858508586', // Дата отгрузки от завода
  payClient:   'ufCrm10_1732858644',    // Условия оплаты для клиента (УС)
  payFactory:  'ufCrm10_1746431292',    // Условия оплаты поставщикам (УС)
};
// Заявка на сервис (1058): ответственный инженер. Берём с той 1058, что создана
// из «Запланированных работ» (parentId1050). Не назначен → пусто.
const SERVICE_ENGINEER_FIELD = 'ufCrm8_1732856367';

// Pull the child-sourced fields for one deal (uses the already-fetched children).
async function computeEnrichment(dealId, children) {
  const out = { factory_ship_date: null, pay_client: '', pay_factory: '', engineer_id: null };
  // «Основная закупка» (источник даты отгрузки от завода и условий оплаты) — это закупка,
  // созданная РОБОТОМ Битрикса при переводе контракт→логистика (по основному прибору).
  // Закупки, созданные ЦУПом (подбор допов / модуль «Закупки», помечены xmlId PLS-DOP и
  // ведутся в ticketsmodule_procurement), теперь часто создаются РАНЬШЕ логистической и
  // НЕ несут дату отгрузки — поэтому как «самые ранние» их НЕ учитываем. Берём самую
  // раннюю закупку, НЕ созданную ЦУПом; если таких нет — откат на самую раннюю любую.
  const purchases = children.filter(c => Number(c.entityTypeId) === 1066);
  let purchase = null;
  if (purchases.length) {
    const ids = purchases.map(p => Number(p.id)).filter(Boolean);
    let cupSet = new Set();
    if (ids.length) {
      try {
        const { rows } = await pool.query('SELECT bitrix_item_id FROM ticketsmodule_procurement WHERE bitrix_item_id = ANY($1::int[])', [ids]);
        cupSet = new Set(rows.map(r => Number(r.bitrix_item_id)));
      } catch (e) { /* таблицы может не быть — тогда не фильтруем */ }
    }
    const byTime = arr => arr.slice().sort((a, b) => new Date(a.createdTime || 0) - new Date(b.createdTime || 0));
    const bitrixMade = byTime(purchases.filter(p => !cupSet.has(Number(p.id))));
    purchase = bitrixMade[0] || byTime(purchases)[0];
  }
  if (purchase) {
    try {
      const { result } = await b24('crm.item.get', { entityTypeId: 1066, id: purchase.id });
      const it = result?.item || {};
      out.factory_ship_date = dateOnly(it[PURCHASE_FIELDS.factoryShip]);
      const pc = firstOf(it[PURCHASE_FIELDS.payClient]);
      const pf = firstOf(it[PURCHASE_FIELDS.payFactory]);
      out.pay_client = (pc != null && pc !== '') ? (CLIENT_PAY_LABELS[String(pc)] || String(pc)) : '';
      out.pay_factory = (pf != null && pf !== '') ? (CLIENT_PAY_LABELS[String(pf)] || String(pf)) : '';
    } catch (e) { console.error(`enrichment 1066 (deal ${dealId}):`, e.message); }
  }
  const planned = children.find(c => Number(c.entityTypeId) === 1050);
  if (planned) {
    try {
      const { result } = await b24('crm.item.list', { entityTypeId: 1058, filter: { parentId1050: planned.id }, select: ['id', SERVICE_ENGINEER_FIELD] });
      for (const it of (result?.items || [])) { const eng = firstOf(it[SERVICE_ENGINEER_FIELD]); if (eng) { out.engineer_id = parseInt(eng, 10); break; } }
    } catch (e) { console.error(`enrichment 1058 (deal ${dealId}):`, e.message); }
  }
  return out;
}

// ── Build the deal-level DB record from a raw Bitrix deal ────────────────────
async function buildDealRecord(d, ctx) {
  try { await require('./operational').resolveExtraFields(); } catch (e) { /* поля PO — не критично */ }
  const categoryId = Number(d.__categoryId ?? d.CATEGORY_ID);
  const stageMeta = ctx.stageMeta[categoryId] || await getPipelineStages(categoryId);
  const semantic = stageMeta.byId?.[d.STAGE_ID]?.semantics || 'P';
  return {
    deal_id: parseInt(d.ID, 10),
    category_id: categoryId,
    stage_id: d.STAGE_ID,
    stage_semantic: semantic,
    opportunity: parseFloat(d.OPPORTUNITY) || 0,
    currency_id: d.CURRENCY_ID || 'KZT',
    assigned_by_id: d.ASSIGNED_BY_ID ? parseInt(d.ASSIGNED_BY_ID, 10) : null,
    department_id: firstOf(d[F.department]) || null,
    deal_title: d.TITLE || '',
    company_id: d.COMPANY_ID ? parseInt(d.COMPANY_ID, 10) : null,
    company_name: d.COMPANY_ID ? (ctx.companyMap[String(d.COMPANY_ID)] || '') : '',
    contract_no: firstOf(d[F.contractNo]) || '',
    po_no: F.poNo ? String(firstOf(d[F.poNo]) || '') : '',
    client_contract_no: F.clientContractNo ? String(firstOf(d[F.clientContractNo]) || '') : '',
    contract_date: dateOnly(d[F.contractDate]),
    delivery_by_date: dateOnly(d[F.deliveryByDate]), // "Срок поставки заказа по договору"
    install_date: dateOnly(d[F.installDate]),        // "Дата установки / Начало гарантии" (факт поставки)
    comment: firstOf(d[F.comment]) || '',
    red_flag: truthyBool(d[F.redFlag]),
    date_modify: d.DATE_MODIFY || null,
  };
}

// Upsert deal-level columns only. Child-sourced fields (factory_ship_date,
// pay_client, pay_factory, engineer_id) and automation counts are written
// separately by updateAutomation, so a fast deal-level sync doesn't wipe them.
let _poCols = null;
async function upsertDealLevel(r) {
  if (!_poCols) _poCols = pool.query(`ALTER TABLE ticketsmodule_operational_deals ADD COLUMN IF NOT EXISTS po_no VARCHAR(200);
    ALTER TABLE ticketsmodule_operational_deals ADD COLUMN IF NOT EXISTS client_contract_no VARCHAR(300)`).catch(e => { _poCols = null; console.warn('op po cols:', e.message); });
  await _poCols;
  await pool.query(
    `INSERT INTO ticketsmodule_operational_deals
      (deal_id, category_id, stage_id, stage_semantic, opportunity, currency_id, assigned_by_id, department_id,
       deal_title, company_id, company_name, contract_no, contract_date, delivery_by_date, comment, red_flag, date_modify, install_date, synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NOW())
     ON CONFLICT (deal_id) DO UPDATE SET
       category_id=$2, stage_id=$3, stage_semantic=$4, opportunity=$5, currency_id=$6, assigned_by_id=$7, department_id=$8,
       deal_title=$9, company_id=$10, company_name=$11, contract_no=$12, contract_date=$13, delivery_by_date=$14,
       comment=$15, red_flag=$16, date_modify=$17, install_date=$18, synced_at=NOW()`,
    [r.deal_id, r.category_id, r.stage_id, r.stage_semantic, r.opportunity, r.currency_id, r.assigned_by_id, r.department_id,
     r.deal_title, r.company_id, r.company_name, r.contract_no, r.contract_date, r.delivery_by_date, r.comment, r.red_flag, r.date_modify, r.install_date]
  );
  await pool.query('UPDATE ticketsmodule_operational_deals SET po_no=$2, client_contract_no=$3 WHERE deal_id=$1', [r.deal_id, r.po_no || null, r.client_contract_no || null]).catch(() => {});
}

// Writes automation counts + the child-sourced enrichment fields.
async function updateAutomation(dealId, a) {
  const e = a.enrichment || {};
  const bpCols = a.openBp === undefined ? '' : ', open_bp=$9';
  const params = [dealId, a.open, a.overdue, a.total,
    e.factory_ship_date || null, e.pay_client || '', e.pay_factory || '', e.engineer_id || null];
  if (a.openBp !== undefined) params.push(a.openBp);
  await pool.query(
    `UPDATE ticketsmodule_operational_deals
       SET open_processes=$2, overdue_tasks=$3, total_tasks=$4,
           factory_ship_date=$5, pay_client=$6, pay_factory=$7, engineer_id=$8${bpCols}
     WHERE deal_id=$1`,
    params
  );
}

// ── Per-deal automation snapshot: open child processes + overdue tasks + БП ───
// Pass bp={instances, tpl} to also count active business processes on the deal
// and its smart children; omit it (webhook path) to leave open_bp untouched.
async function computeAutomation(dealId, bp) {
  let open = 0, openBp;
  let children = [];
  try {
    children = await findChildrenOfDeal(dealId);
    for (const c of children) {
      // findChildrenOfDeal doesn't select categoryId — recover it from the
      // stage code prefix ("DT1058_11:SUCCESS" → category 11) so the stage
      // semantics resolve; otherwise every child defaulted to open ('P').
      const m = String(c.stageId).match(/^DT\d+_(\d+):/);
      const catId = c.categoryId ?? (m ? m[1] : null);
      let sem = 'P';
      try { sem = (await resolveStageName(c.entityTypeId, catId, c.stageId)).semantics || 'P'; } catch (e) { /* keep P */ }
      if (sem === 'P') open++;
    }
  } catch (e) { console.error(`computeAutomation children (deal ${dealId}):`, e.message); }

  let total = 0, overdue = 0;
  try {
    const { result } = await b24('tasks.task.list', {
      filter: { UF_CRM_TASK: `D_${dealId}` },
      select: ['ID', 'STATUS', 'DEADLINE'],
    });
    const tasks = result?.tasks || result || [];
    const now = Date.now();
    for (const t of tasks) {
      total++;
      const status = parseInt(t.status ?? t.STATUS, 10);
      const deadline = t.deadline ?? t.DEADLINE;
      if (status !== 5 && deadline && new Date(deadline).getTime() < now) overdue++;
    }
  } catch (e) { console.error(`computeAutomation tasks (deal ${dealId}):`, e.message); }

  if (bp && bp.instances) {
    const matched = matchActiveBp(bp.instances, dealId, children, bp.tpl);
    // Count only BPs that WAIT ON A HUMAN (have a pending bizproc task) — perpetual
    // auto-BPs (e.g. template 85 on Регистрация контрактов, 451 always-active
    // instances) don't require action and would otherwise flag almost every deal.
    openBp = bp.taskMap
      ? matched.filter(m => (bp.taskMap[String(m.id)] || []).length > 0).length
      : matched.length;
  }

  const enrichment = await computeEnrichment(dealId, children);
  return { open, overdue, total, openBp, enrichment };
}

// ── Webhook path: sync exactly one deal (or drop it if it left the scope) ────
async function syncOneDeal(dealId) {
  const { result } = await b24('crm.deal.get', { id: dealId });
  if (!result) return;
  const d = result;
  const categoryId = Number(d.CATEGORY_ID);
  const cfg = PIPELINES[categoryId];
  const inScope = cfg && (await scopeStages(categoryId)).includes(d.STAGE_ID);
  if (!inScope) {
    await pool.query('DELETE FROM ticketsmodule_operational_deals WHERE deal_id=$1', [dealId]).catch(() => {});
    await invalidateDealDetail(dealId);
    return;
  }
  const stageMeta = { [categoryId]: await getPipelineStages(categoryId) };
  const enumMaps = {};
  for (const code of ENUM_FIELDS) enumMaps[code] = await buildEnumMap(code);
  const companyMap = await resolveCompanies([d.COMPANY_ID]);
  const clientPayMap = await getClientPayMap();
  const rec = await buildDealRecord({ ...d, __categoryId: categoryId }, { stageMeta, enumMaps, companyMap, clientPayMap });
  await upsertDealLevel(rec);
  // Webhook path: recompute processes/tasks (cheap); leave open_bp to the
  // fuller nightly/manual sync so we don't pull all BP instances per event.
  try { await updateAutomation(dealId, await computeAutomation(dealId)); } catch (e) { /* best-effort */ }
  // НЕ сбрасываем кэш drill-down при вебхуке: по требованию бизнеса сделка на
  // планёрке должна открываться мгновенно данными последнего ночного/утреннего
  // синка. Обновлённая деталь подтягивается либо следующим полным прогоном
  // (предсборка деталей), либо вручную кнопкой «↻ Обновить» внутри сделки.
}

// Удаление сделки из операционного зеркала (вебхук ONCRMDEALDELETE).
async function deleteDeal(dealId) {
  await pool.query('DELETE FROM ticketsmodule_operational_deals WHERE deal_id=$1', [dealId]).catch(() => {});
  await invalidateDealDetail(dealId).catch(() => {});
}

// ── Full reconciliation (nightly / boot / manual button) ─────────────────────
let syncing = false, syncingSince = 0;
const LOCK_STALE_MS = 15 * 60 * 1000; // если прошлый синк «завис» дольше — снимаем блокировку

// ВАЖНО: считаем «идёт синк» только если блокировка СВЕЖАЯ. Если прошлый запуск
// завис/был убит рестартом дольше LOCK_STALE_MS — флаг «залип», и раньше это
// намертво блокировало догоняющую сверку (самолечение не срабатывало). Теперь
// залипший флаг = «не синкается» → catchup спокойно перезапустит (fullSync внутри
// сам снимет залипшую блокировку).
function isSyncing() { return syncing && (Date.now() - syncingSince) < LOCK_STALE_MS; }

async function fullSync(opts = {}) {
  const source = opts.source || 'nightly';
  // Снятие «залипшей» блокировки: прошлый запуск умер/завис — не блокируем навсегда.
  if (syncing && Date.now() - syncingSince > LOCK_STALE_MS) {
    console.warn('operational fullSync: снимаю зависшую блокировку (прошлый запуск > 15 мин)');
    syncing = false;
  }
  if (syncing) { console.log('operational fullSync: already running, skipped'); return { skipped: true }; }
  syncing = true; syncingSince = Date.now();
  const withAutomation = opts.withAutomation !== false;
  // Предсборка drill-down (детали каждой сделки) в кэш — чтобы на планёрке сделки
  // открывались мгновенно. По умолчанию идёт вместе с автоматизациями (ночной/
  // утренний полный прогон); быстрый boot и ручное обновление доски её пропускают.
  const withDetails = opts.withDetails !== undefined ? opts.withDetails : withAutomation;
  const startedAt = Date.now();
  await pool.query(
    `INSERT INTO ticketsmodule_operational_meta (id, last_started_at, last_source) VALUES (1, NOW(), $1)
     ON CONFLICT (id) DO UPDATE SET last_started_at=NOW(), last_source=$1`, [source]
  ).catch(() => {});
  try {
    const cats = Object.keys(PIPELINES).map(Number);
    const stageMeta = {};
    for (const c of cats) stageMeta[c] = await getPipelineStages(c);
    const enumMaps = {};
    for (const code of ENUM_FIELDS) enumMaps[code] = await buildEnumMap(code);

    const allDeals = await fetchDeals({ categoryIds: cats }); // execution stages only
    const companyMap = await resolveCompanies(allDeals.map(d => d.COMPANY_ID));
    const clientPayMap = await getClientPayMap();
    const ctx = { stageMeta, enumMaps, companyMap, clientPayMap };

    const seen = [];
    const seenOpen = []; // без «Завершена»: автоматизации и предсборка деталей — только по сделкам в работе
    for (const d of allDeals) {
      try {
        const rec = await buildDealRecord(d, ctx);
        await upsertDealLevel(rec);
        seen.push(rec.deal_id);
        if (rec.stage_semantic !== 'S') seenOpen.push(rec.deal_id);
      } catch (e) { console.error(`fullSync upsert (deal ${d.ID}):`, e.message); }
    }

    // Prune deals that are no longer in the execution scope (moved back, lost, deleted).
    if (seen.length) {
      await pool.query('DELETE FROM ticketsmodule_operational_deals WHERE deal_id <> ALL($1::int[])', [seen]).catch(e => console.error('prune:', e.message));
    } else {
      await pool.query('DELETE FROM ticketsmodule_operational_deals').catch(() => {});
    }

    // ✅ Данные по сделкам уже в базе — фиксируем свежесть СРАЗУ, чтобы медленный
    // расчёт автоматизаций (ниже) не «прятал» факт успешного обновления и чтобы
    // сбой на этом этапе не выглядел как «не обновилось вообще».
    await pool.query(
      `INSERT INTO ticketsmodule_operational_meta (id, last_full_sync, deal_count, last_source, last_error, last_error_at, last_ok_at)
       VALUES (1, NOW(), $1, $2, NULL, NULL, NOW())
       ON CONFLICT (id) DO UPDATE SET last_full_sync=NOW(), deal_count=$1, last_source=$2, last_error=NULL, last_error_at=NULL, last_ok_at=NOW()`,
      [seen.length, source]
    ).catch(() => {});

    if (withAutomation) {
      // Prefetch bizproc templates + all active instances once, then match per deal.
      let bp = null;
      try { bp = { tpl: await getBizprocTemplates(), instances: await getActiveBizproc(true), taskMap: await getBizprocTasksByWorkflow() }; }
      catch (e) { console.error('bizproc prefetch:', e.message); }
      for (const id of seenOpen) {
        try { await updateAutomation(id, await computeAutomation(id, bp)); } catch (e) { /* best-effort */ }
        await sleep(80);
      }
    }

    // Предсборка деталей: собираем drill-down каждой сделки в кэш (force=true →
    // buildDealDetailLive + запись в ticketsmodule_operational_detail). После этого
    // GET /deal/:id отдаёт кэш мгновенно, без обращения к Битриксу.
    if (withDetails && seenOpen.length) {
      let built = 0;
      for (const id of seenOpen) {
        try { await getDealDetail(id, true); built++; } catch (e) { /* по одной сделке — не валим весь прогон */ }
        await sleep(60);
      }
      console.log(`operational fullSync (${source}): предсобрано деталей ${built}/${seenOpen.length}`);
    }

    const mins = ((Date.now() - startedAt) / 60000).toFixed(1);
    console.log(`✅ operational fullSync (${source}): ${seen.length} сделок за ${mins} мин${withAutomation ? '' : ' (без автоматизаций)'}${withDetails ? ' + детали' : ''}`);
    return { count: seen.length };
  } catch (e) {
    // Раньше ошибка молча уходила в .catch() у планировщика, и данные «замирали».
    // Теперь пишем её в мету — видно в модуле и можно точечно чинить причину.
    console.error(`❌ operational fullSync (${source}) FAILED:`, e.message);
    await pool.query(
      `INSERT INTO ticketsmodule_operational_meta (id, last_error, last_error_at, last_source) VALUES (1, $1, NOW(), $2)
       ON CONFLICT (id) DO UPDATE SET last_error=$1, last_error_at=NOW(), last_source=$2`,
      [String(e && e.message || e).slice(0, 500), source]
    ).catch(() => {});
    return { error: String(e && e.message || e) };
  } finally {
    syncing = false;
  }
}

// Recompute automation counts for every cached deal (background pass after a
// fast manual refresh, so the button returns quickly but counts still update).
async function runAutomationSweep() {
  const { rows } = await pool.query("SELECT deal_id FROM ticketsmodule_operational_deals WHERE COALESCE(stage_semantic,'P') <> 'S'");
  let bp = null;
  try { bp = { tpl: await getBizprocTemplates(), instances: await getActiveBizproc(true), taskMap: await getBizprocTasksByWorkflow() }; }
  catch (e) { console.error('bizproc prefetch:', e.message); }
  for (const { deal_id } of rows) {
    try { await updateAutomation(deal_id, await computeAutomation(deal_id, bp)); } catch (e) { /* best-effort */ }
    await sleep(80);
  }
  console.log(`✅ operational automation sweep: ${rows.length} сделок`);
}

// Manual "Обновить" button: fast deal-level re-pull now, automation in background.
async function refresh() {
  const res = await fullSync({ source: 'manual', withAutomation: false });
  runAutomationSweep().catch(e => console.error('bg automation sweep:', e.message));
  return res;
}

// Write "Дата отгрузки от завода" back to the deal's Закупки (1066) smart item.
// The factory-ship date physically lives on the child Закупки process, not the
// deal, so we locate it and update it there. Returns {ok} or throws with a clear
// message when the deal has no Закупки to write to.
async function updateFactoryShipDate(dealId, ymd) {
  const children = await findChildrenOfDeal(dealId);
  const purchase = children.find(c => Number(c.entityTypeId) === 1066);
  if (!purchase) { const e = new Error('у сделки нет связанной «Закупки» — некуда записать дату отгрузки'); e.userFacing = true; throw e; }
  await b24('crm.item.update', { entityTypeId: 1066, id: purchase.id, fields: { [PURCHASE_FIELDS.factoryShip]: ymd || '' } });
  await syncOneDeal(dealId); // recompute enrichment → refresh factory_ship_date in cache
  return { ok: true, itemId: purchase.id };
}

module.exports = { syncOneDeal, deleteDeal, fullSync, refresh, runAutomationSweep, computeAutomation, updateFactoryShipDate, isSyncing };
