// КАМ → «Статус проекта» (07.12.2026). Сводка по проекту в любой момент:
//   • до контракта — насколько близки к подписанию (вероятность сделки);
//   • после контракта — насколько близки к завершению (исполнение).
// Проект = всё, что в поле сделки «В рамках проекта» (UF_CRM_1791972186) привязано
// к проекту. В проектах вроде BMT одна сделка = одна позиция договора / ДС.
//
// Исполнение сделки (веса как в еженедельном отчёте проекта):
//   не размещён 0 · заказ размещён / в пути / таможня 0,5 · на складе PLS 0,9 ·
//   передано заказчику 1,0. Берём максимум из стадии сделки и вехи закупки/логистики
//   (модуль «Логистика»: смарт «Закупки» 1066 → «Логистика» 1070).
//   Документы — сервисные заявки 1058 по сделке с типами «Подготовка документов»,
//   «Подбор доп. оборудования», «Чек-лист готовности»: доля закрытых.
//   Итог позиции = 93% × поставка + 7% × документы.
// Вероятность (до контракта): стадия (историческая доходимость до договора) +
//   поправка по комментариям — ИИ читает последние комментарии; без ИИ — словари.
// Оплаты: 1С (сумма договора − задолженность по сделке) + ручной ввод.
const { pool } = require('./auth');
const { b24 } = require('./bitrix');
const { USERS } = require('./constants');
const { STEP_STAGES, CONTRACT_SET } = require('./plsai-calc');

const W_DOCS = 0.07;
const DOC_TYPES = { 402: 'Подготовка документов', 111: 'Подбор доп. оборудования', 730: 'Чек-лист готовности' };
const SVC_TYPES_FIELD = 'ufCrm8_1744300223';
const STEP_PROB = { P10: 0.10, P30: 0.30, P60: 0.60, P80: 0.80 };
const STEP_LABEL = { P10: 'Новый', P30: 'Подготовка', P60: 'КП выставлено', P80: 'Покупка ≤3 мес' };
const CONTRACT = new Set(CONTRACT_SET);
// Стадия сделки после договора → вес исполнения
const DEAL_W = { FINAL_INVOICE: 0, '1': 0, UC_Q9J6VV: 0.9, UC_3MVK90: 0.9, UC_9MBFR2: 1, UC_3SCB5K: 1, UC_YYTFYG: 1, '2': 1, '3': 1, WON: 1 };
const LABEL_W = { 0: 'Не размещён', 0.5: 'Заказ размещён', 0.9: 'На складе PLS', 1: 'Передано заказчику' };
const CACHE_HOURS = 6;
const BASE = () => String(process.env.PUBLIC_URL || process.env.DASH_URL || 'https://nms.prolabsupport.kz').replace(/\/+$/, '');

let _ready = null;
function ensure() {
  if (_ready) return _ready;
  _ready = pool.query(`
    CREATE TABLE IF NOT EXISTS ticketsmodule_kam_status (
      project_id VARCHAR(20) PRIMARY KEY, data JSONB, state VARCHAR(12) DEFAULT 'idle', error TEXT,
      started_at TIMESTAMPTZ, computed_at TIMESTAMPTZ);
    CREATE TABLE IF NOT EXISTS ticketsmodule_kam_status_snap (
      project_id VARCHAR(20) NOT NULL, day DATE NOT NULL, progress NUMERIC, supply NUMERIC, pre_weighted NUMERIC,
      post_sum NUMERIC, PRIMARY KEY (project_id, day));
    CREATE TABLE IF NOT EXISTS ticketsmodule_kam_payments (
      id SERIAL PRIMARY KEY, project_id VARCHAR(20) NOT NULL, deal_id INTEGER, amount NUMERIC NOT NULL,
      paid_on DATE, note TEXT, created_by VARCHAR(120), created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE INDEX IF NOT EXISTS idx_kam_pay_project ON ticketsmodule_kam_payments(project_id);
  `).catch(e => { _ready = null; throw e; });
  return _ready;
}

const kzDay = (d = new Date()) => new Date(d.getTime() + 5 * 3600e3).toISOString().slice(0, 10);
const bare = s => String(s || '').replace(/^C\d+:/, '');
const stepOf = id => { for (const s of ['P80', 'P60', 'P30', 'P10']) if ((STEP_STAGES[s] || []).includes(id)) return s; return null; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const uname = bid => (bid && USERS[bid]) || (bid ? '#' + bid : '');
const stripBB = s => String(s || '').replace(/\[[^\]]{1,40}\]/g, '').replace(/\s+/g, ' ').trim();

async function listAll(entityTypeId, filter, select) {
  let out = [], start = 0;
  for (let guard = 0; guard < 40; guard++) {
    const { result } = await b24('crm.item.list', { entityTypeId, filter, select, start });
    const batch = (result && result.items) || [];
    out = out.concat(batch);
    start += batch.length;
    if (batch.length < 50) break;
  }
  return out;
}
// Дочерние элементы для набора родителей: фильтр «@поле» (IN); если портал его не
// понимает — по одному родителю.
async function childrenOf(entityTypeId, field, ids, select) {
  if (!ids.length) return [];
  const out = [];
  for (let i = 0; i < ids.length; i += 40) {
    const part = ids.slice(i, i + 40);
    try { out.push(...await listAll(entityTypeId, { ['@' + field]: part }, select)); }
    catch (e) { for (const id of part) { try { out.push(...await listAll(entityTypeId, { [field]: id }, select)); } catch (_) {} } }
  }
  return out;
}

async function stageInfo(kind, cat, stageId) {
  const rel = require('./relations');
  try { return await rel.resolveStageName(kind, cat, stageId); } catch (_) { return { name: stageId, semantics: null }; }
}

async function lastComments(dealId) {
  try {
    const { result } = await b24('crm.timeline.comment.list', { filter: { ENTITY_ID: dealId, ENTITY_TYPE: 'deal' }, order: { CREATED: 'DESC' }, select: ['COMMENT', 'CREATED', 'AUTHOR_ID'] });
    return (result || []).slice(0, 5).map(c => ({ at: String(c.CREATED || '').slice(0, 10), who: uname(parseInt(c.AUTHOR_ID, 10)), text: stripBB(c.COMMENT).slice(0, 400) })).filter(c => c.text);
  } catch (_) { return []; }
}
async function mapLimit(items, limit, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch (_) { out[k] = null; } } }));
  return out;
}

// ── Сбор данных по проекту ────────────────────────────────────────────────────
async function collect(project) {
  const { rows: deals } = await pool.query(
    `SELECT deal_id, category_id, stage_id, deal_title, opportunity, currency_id, assigned_by_id, contract_date, date_create,
            instrument_name, manufacturer, planned_purchase_date, company_name
       FROM ticketsmodule_stat_deals WHERE project_tag=$1 ORDER BY opportunity DESC NULLS LAST LIMIT 150`, [project.name]);
  const ids = deals.map(d => d.deal_id);

  // Закупки и логистика — из готовой доски модуля «Логистика» (кэш 10 мин).
  let board = { orders: [] };
  try { board = await require('./logistics-calc').getBoard(); } catch (e) { console.warn('kam-status board:', e.message); }
  const ordersByDeal = {};
  for (const o of (board.orders || [])) if (o.dealId && ids.includes(Number(o.dealId))) (ordersByDeal[o.dealId] = ordersByDeal[o.dealId] || []).push(o);

  // Сервисные заявки по сделке: прямые дети и через «Запланированные работы» (1050).
  const sel = ['id', 'title', 'stageId', 'categoryId', 'parentId2', 'parentId1050', 'assignedById', 'updatedTime', SVC_TYPES_FIELD];
  const direct = await childrenOf(1058, 'parentId2', ids, sel).catch(() => []);
  const planned = await childrenOf(1050, 'parentId2', ids, ['id', 'parentId2']).catch(() => []);
  const viaPlanned = await childrenOf(1058, 'parentId1050', planned.map(p => p.id), sel).catch(() => []);
  const plannedDeal = {}; planned.forEach(p => { plannedDeal[p.id] = p.parentId2; });
  const svcByDeal = {}, seen = new Set();
  for (const s of [...direct, ...viaPlanned]) {
    if (seen.has(s.id)) continue; seen.add(s.id);
    const dealId = s.parentId2 || plannedDeal[s.parentId1050];
    if (!dealId) continue;
    const types = (Array.isArray(s[SVC_TYPES_FIELD]) ? s[SVC_TYPES_FIELD] : [s[SVC_TYPES_FIELD]]).map(Number).filter(Boolean);
    const docTypes = types.filter(t => DOC_TYPES[t]);
    if (!docTypes.length) continue;
    const st = await stageInfo(1058, s.categoryId, s.stageId);
    (svcByDeal[dealId] = svcByDeal[dealId] || []).push({ id: s.id, types: docTypes.map(t => DOC_TYPES[t]), stage: st.name, sem: st.semantics || 'P', resp: uname(parseInt(s.assignedById, 10)), updated: String(s.updatedTime || '').slice(0, 10) });
  }

  // 1С: оплачено = сумма договора − задолженность (по сделке).
  const pay1c = {};
  try {
    const { rows } = await pool.query('SELECT bitrix_deal_id, SUM(debt) debt, MAX(contract_sum) cs, MAX(overdue_days) od FROM ticketsmodule_onec_debt WHERE bitrix_deal_id = ANY($1::text[]) GROUP BY bitrix_deal_id', [ids.map(String)]);
    rows.forEach(r => { pay1c[r.bitrix_deal_id] = { debt: Number(r.debt) || 0, contractSum: r.cs != null ? Number(r.cs) : null, overdue: Number(r.od) || 0 }; });
  } catch (_) {}
  const { rows: manual } = await pool.query('SELECT id, deal_id, amount, paid_on, note, created_by, created_at FROM ticketsmodule_kam_payments WHERE project_id=$1 ORDER BY paid_on DESC NULLS LAST, id DESC', [project.id]);

  // Договоры (K-…): одна запись 1С на весь договор с несколькими сделками.
  let contractOf = {}, onecC = {};
  try {
    const cm = require('./contract-map');
    await cm.scanDeals(ids.slice(0, 150));
    const byDeal = await cm.contractsOfDeals(ids);
    Object.entries(byDeal).forEach(([d, cs]) => { contractOf[d] = cs[0]; });
    const gs = {}; Object.values(contractOf).forEach(c => { const g = gs[c.key] || (gs[c.key] = { key: c.key, ids: [] }); if (!g.ids.includes(c.id)) g.ids.push(c.id); });
    onecC = await cm.onecByContracts(Object.values(gs));
  } catch (e) { console.warn('kam-status contracts:', e.message); }
  const comments = {};
  await mapLimit(deals, 3, async d => { comments[d.deal_id] = await lastComments(d.deal_id); });
  return { deals, ordersByDeal, svcByDeal, pay1c, manual, comments, contractOf, onecC };
}

// ── Расчёт ────────────────────────────────────────────────────────────────────
async function compute(project) {
  await ensure();
  const raw = await collect(project);
  let probs = STEP_PROB;
  try { probs = (await require('./plsai-wave2').empiricalStageProbs()).probs || STEP_PROB; } catch (_) {}
  const today = kzDay();
  const out = [];
  for (const d of raw.deals) {
    const st = await stageInfo('deal', d.category_id, d.stage_id);
    const lost = st.semantics === 'F' || /(^|:)(LOSE|APOLOGY)$/.test(d.stage_id || '');
    const step = stepOf(d.stage_id);
    const post = !lost && (CONTRACT.has(d.stage_id) || !!d.contract_date && !step);
    const orders = raw.ordersByDeal[d.deal_id] || [];
    const best = orders.slice().sort((a, b) => b.milestone - a.milestone)[0] || null;
    const sum = Number(d.opportunity) || 0;
    const row = {
      id: d.deal_id, title: String(d.deal_title || '').replace(/\s+-\s+-\s+/g, ' - ').trim(), sum, stage: st.name, stageId: d.stage_id,
      phase: lost ? 'lost' : post ? 'post' : 'pre', resp: uname(d.assigned_by_id), respBid: d.assigned_by_id || null,
      instrument: d.instrument_name || '', manufacturer: d.manufacturer || '', contractDate: d.contract_date ? kzDay(new Date(d.contract_date)) : null,
      url: `https://crm.prolabsupport.kz/crm/deal/details/${d.deal_id}/`, comments: raw.comments[d.deal_id] || [],
      lastComment: (raw.comments[d.deal_id] || [])[0] || null,
    };
    if (post) {
      let w = DEAL_W[bare(d.stage_id)] != null ? DEAL_W[bare(d.stage_id)] : 0;
      let src = 'стадия сделки';
      if (best) {
        const mw = best.milestone >= 9 ? 1 : best.milestone >= 7 ? 0.9 : best.milestone >= 1 ? 0.5 : 0;
        if (mw > w) { w = mw; src = 'закупка · ' + best.milestoneLabel; }
        else if (w < 0.9 && best.milestone >= 1) src = 'закупка · ' + best.milestoneLabel;
      }
      const svc = raw.svcByDeal[d.deal_id] || [];
      const act = svc.filter(s => s.sem !== 'F');
      const docs = act.length ? act.filter(s => s.sem === 'S').length / act.length : null;
      row.supply = w; row.supplyLabel = LABEL_W[w]; row.supplySrc = src;
      row.docs = docs; row.docItems = svc;
      row.progress = (1 - W_DOCS) * w + W_DOCS * (docs == null ? w : docs);
      if (best) row.logistics = { label: best.milestoneLabel, eta: best.transitEta || null, warehouseDate: best.warehouseDate || null, deadline: best.deadline || null,
        deadlineLeft: best.deadlineLeft, overdue: !!best.deadlineOverdue, soon: !!best.deadlineSoon, stuck: !!best.stuck, customs: best.customsExpected || null, po: best.po || null, purchUrl: best.purchUrl };
      const ct = raw.contractOf[d.deal_id];
      if (ct) row.contract = { id: ct.key, key: ct.key, title: ct.title, url: ct.url, record: ct.id };
      const p1 = raw.pay1c[String(d.deal_id)];
      row.pay1c = p1 ? { paid: p1.contractSum != null ? Math.max(0, p1.contractSum - p1.debt) : null, debt: p1.debt, overdue: p1.overdue } : null;
    } else if (!lost) {
      const base = step ? (probs[step] != null ? probs[step] : STEP_PROB[step]) : 0.1;
      row.step = step; row.stepLabel = step ? STEP_LABEL[step] : st.name;
      row.probBase = base; row.prob = base; row.probReason = '';
      // запасной путь без ИИ: словари комментариев и давность
      const { NEAR_RE, STALL_RE } = require('./plsai-comments');
      const txt = row.comments.map(c => c.text.toLowerCase()).join(' \n ');
      if (STALL_RE.test(txt)) { row.prob = clamp(base - 0.2, 0.02, 0.95); row.probReason = 'в комментариях: пауза / перенос'; }
      else if (NEAR_RE.test(txt)) { row.prob = clamp(base + 0.15, 0.02, 0.95); row.probReason = 'в комментариях: близко к подписанию'; }
      const lastAt = row.lastComment ? row.lastComment.at : null;
      if (!lastAt || (Date.parse(today) - Date.parse(lastAt)) / 864e5 > 45) { row.prob = clamp(row.prob - 0.1, 0.02, 0.95); row.probReason = (row.probReason ? row.probReason + '; ' : '') + (lastAt ? 'нет движения больше 45 дней' : 'нет комментариев'); }
    }
    out.push(row);
  }

  const postD = out.filter(r => r.phase === 'post'), preD = out.filter(r => r.phase === 'pre');
  const S = (a, f) => a.reduce((s, r) => s + f(r), 0);
  const postSum = S(postD, r => r.sum), preSum = S(preD, r => r.sum);
  const summary = {
    postSum, preSum, lostSum: S(out.filter(r => r.phase === 'lost'), r => r.sum),
    supply: postSum ? S(postD, r => r.sum * r.supply) / postSum : null,
    progress: postSum ? S(postD, r => r.sum * r.progress) / postSum : null,
    done: S(postD, r => r.sum * r.supply),
    left: S(postD.filter(r => r.supply < 0.9), r => r.sum),
    leftCount: postD.filter(r => r.supply < 0.9).length,
    docsOk: postD.filter(r => r.docs === 1).length, docsTotal: postD.filter(r => r.docs != null).length,
    preWeighted: S(preD, r => r.sum * r.prob),
    budget: project.budget, signedOfBudget: project.budget ? postSum / project.budget : null,
    buckets: [1, 0.9, 0.5, 0].map(w => ({ w, label: LABEL_W[w], sum: S(postD.filter(r => r.supply === w), r => r.sum), count: postD.filter(r => r.supply === w).length })),
  };
  // Оплаты
  const paid1c = S(postD.filter(r => r.pay1c && r.pay1c.paid != null), r => r.pay1c.paid);
  const debt1c = S(postD.filter(r => r.pay1c), r => r.pay1c.debt);
  const manualSum = raw.manual.reduce((s, m) => s + Number(m.amount || 0), 0);
  // Договоры с несколькими сделками: 1С ведёт один договор (код K-…) — оплаты/долг на весь договор.
  const cmap = {};
  postD.forEach(r => { if (!r.contract) return; const c = cmap[r.contract.id] || (cmap[r.contract.id] = { ...r.contract, dealIds: [], dealsSum: 0, onec: raw.onecC[r.contract.key] || null }); c.dealIds.push(r.id); c.dealsSum += r.sum; });
  const contracts = Object.values(cmap).sort((a, b) => b.dealsSum - a.dealsSum);
  const paidC = contracts.reduce((s, c) => s + (c.onec && c.onec.paid != null ? c.onec.paid : 0), 0);
  const debtC = contracts.reduce((s, c) => s + (c.onec ? c.onec.debt : 0), 0);
  const covered = new Set(contracts.filter(c => c.onec).flatMap(c => c.dealIds));
  const payments = {
    contracts, paid1c: paid1c + paidC, debt1c: debt1c + debtC, manualSum, paid: paid1c + paidC + manualSum, noData: postD.filter(r => !r.pay1c && !covered.has(r.id)).length,
    manual: raw.manual.map(m => ({ id: m.id, dealId: m.deal_id, amount: Number(m.amount), paidOn: m.paid_on ? kzDay(new Date(m.paid_on)) : null, note: m.note || '', by: m.created_by || '' })),
  };

  const data = { project: { id: project.id, name: project.name, companyName: project.companyName, budget: project.budget, currency: project.currency, status: project.statusLabel },
    computedAt: new Date().toISOString(), today, deals: out, summary, payments, weights: { docs: W_DOCS, labels: LABEL_W } };
  data.ai = await analyze(data).catch(e => ({ error: e.message }));
  // ИИ-поправки вероятности
  if (data.ai && Array.isArray(data.ai.probAdj)) {
    for (const a of data.ai.probAdj) {
      const r = out.find(x => x.id === Number(a.dealId) && x.phase === 'pre');
      if (!r || !isFinite(Number(a.delta))) continue;
      r.prob = clamp(r.probBase + clamp(Number(a.delta), -0.4, 0.25), 0.02, 0.97); r.probReason = String(a.reason || '').slice(0, 240); r.probAi = true;
    }
    summary.preWeighted = S(preD, r => r.sum * r.prob);
  }
  // дневной снимок для динамики
  try {
    await pool.query(`INSERT INTO ticketsmodule_kam_status_snap (project_id, day, progress, supply, pre_weighted, post_sum) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (project_id, day) DO UPDATE SET progress=$3, supply=$4, pre_weighted=$5, post_sum=$6`, [project.id, today, summary.progress, summary.supply, summary.preWeighted, postSum]);
  } catch (_) {}
  const { rows: hist } = await pool.query('SELECT day, progress, supply FROM ticketsmodule_kam_status_snap WHERE project_id=$1 ORDER BY day DESC LIMIT 60', [project.id]);
  data.history = hist.reverse().map(h => ({ day: kzDay(new Date(h.day)), progress: h.progress != null ? Number(h.progress) : null, supply: h.supply != null ? Number(h.supply) : null }));
  // сравнение с прошлой неделей
  const weekAgo = data.history.filter(h => h.day <= kzDay(new Date(Date.now() - 6 * 864e5))).pop();
  summary.weekDelta = weekAgo && weekAgo.supply != null && summary.supply != null ? summary.supply - weekAgo.supply : null;
  return data;
}

// ── ИИ: сводка, риски, задачи, поправки вероятности ───────────────────────────
const AI_SYSTEM = `Ты — аналитик проектов поставки лабораторного оборудования в компании ProLabSupport (Казахстан).
Тебе дают JSON по одному проекту: сделки «до контракта» (вероятность подписания) и «после контракта» (исполнение: поставка, документы, логистика, оплаты), последние комментарии менеджеров.
Верни ТОЛЬКО JSON без пояснений:
{"summary":"3–5 предложений: прогресс, что изменилось, что осталось, главный риск — конкретно, с суммами в млн ₸ и названиями позиций",
 "risks":[{"level":"high|mid","title":"коротко","text":"почему это риск, 1–2 предложения","dealId":число|null}],
 "tasks":[{"title":"конкретное действие в повелительном наклонении","ownerBid":число из списка people,"due":"YYYY-MM-DD","dealId":число|null,"why":"на чём основано — дата/комментарий"}],
 "probAdj":[{"dealId":число,"delta":число от -0.4 до 0.25,"reason":"коротко, со ссылкой на комментарий и его дату"}]}
Правила: факты бери только из данных, ничего не выдумывай. probAdj — только для сделок до контракта и только если комментарии дают основание (перенос, нет бюджета, тишина — минус; выбрали нас, на подписании — плюс). Задачи — не больше 8, только полезные (просрочки, нет документов, обещанные сроки прошли, нужно выставить оплату). ownerBid — ответственный по сделке или закупке из people. Сроки задач — ближайшие рабочие дни от today. Пиши по-русски, деловым стилем, без эмодзи.`;

async function analyze(data) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return { error: 'Нет ANTHROPIC_API_KEY' };
  const people = {};
  data.deals.forEach(d => { if (d.respBid) people[d.respBid] = d.resp; });
  const compact = {
    today: data.today, project: data.project.name, company: data.project.companyName, budget: data.project.budget,
    summary: { supply: data.summary.supply, progress: data.summary.progress, postSumMln: +(data.summary.postSum / 1e6).toFixed(1), preSumMln: +(data.summary.preSum / 1e6).toFixed(1), paidMln: +(data.payments.paid / 1e6).toFixed(1), debtMln: +(data.payments.debt1c / 1e6).toFixed(1) },
    people: Object.entries(people).map(([bid, name]) => ({ bid: Number(bid), name })),
    deals: data.deals.filter(d => d.phase !== 'lost').map(d => ({
      dealId: d.id, title: d.title.slice(0, 140), sumMln: +(d.sum / 1e6).toFixed(2), phase: d.phase, stage: d.stage, resp: d.resp, respBid: d.respBid,
      ...(d.phase === 'post' ? { supply: d.supplyLabel, src: d.supplySrc, docs: d.docItems && d.docItems.length ? d.docItems.map(s => s.types.join('/') + ': ' + s.stage).join('; ') : 'нет заявок', logistics: d.logistics || null, pay1c: d.pay1c } : { stage: d.stepLabel, probBase: d.probBase }),
      comments: d.comments.slice(0, 4).map(c => c.at + ' ' + c.who + ': ' + c.text.slice(0, 300)),
    })),
  };
  const agent = require('./plsai-agent');
  const res = await agent.callModel({ max_tokens: 3000 }, AI_SYSTEM, [{ role: 'user', content: JSON.stringify(compact) }], key);
  const txt = (res.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  const js = txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1);
  let p; try { p = JSON.parse(js); } catch (e) { return { error: 'ИИ вернул не JSON' }; }
  const bids = new Set(Object.keys(people).map(Number));
  return {
    summary: String(p.summary || ''),
    risks: (p.risks || []).slice(0, 8).map(r => ({ level: r.level === 'high' ? 'high' : 'mid', title: String(r.title || '').slice(0, 160), text: String(r.text || '').slice(0, 400), dealId: Number(r.dealId) || null })),
    tasks: (p.tasks || []).slice(0, 8).map(t => {
      const deal = data.deals.find(d => d.id === Number(t.dealId));
      const ob = Number(t.ownerBid);
      const ownerBid = bids.has(ob) || USERS[ob] ? ob : (deal && deal.respBid) || null;
      return { title: String(t.title || '').slice(0, 250), ownerBid, owner: uname(ownerBid), due: /^\d{4}-\d{2}-\d{2}$/.test(String(t.due || '')) ? t.due : null, dealId: deal ? deal.id : null, why: String(t.why || '').slice(0, 300), b24: null };
    }).filter(t => t.title),
    probAdj: (p.probAdj || []).slice(0, 60),
    model: res.model || null,
  };
}

// ── Кэш / фоновый пересчёт ───────────────────────────────────────────────────
const running = new Map();
async function getStatus(project, { force } = {}) {
  await ensure();
  const { rows } = await pool.query('SELECT data, state, error, computed_at, started_at FROM ticketsmodule_kam_status WHERE project_id=$1', [project.id]);
  const row = rows[0];
  const fresh = row && row.data && row.computed_at && (Date.now() - new Date(row.computed_at).getTime()) < CACHE_HOURS * 3600e3;
  if ((force || !fresh) && !running.has(project.id)) start(project);
  return { state: running.has(project.id) ? 'computing' : (row ? row.state : 'idle'), error: row ? row.error : null, data: row ? row.data : null, computedAt: row ? row.computed_at : null };
}
function start(project) {
  const p = (async () => {
    await pool.query(`INSERT INTO ticketsmodule_kam_status (project_id, state, started_at) VALUES ($1,'computing',NOW())
      ON CONFLICT (project_id) DO UPDATE SET state='computing', started_at=NOW(), error=NULL`, [project.id]);
    try {
      const data = await compute(project);
      await pool.query(`UPDATE ticketsmodule_kam_status SET data=$2::jsonb, state='ready', error=NULL, computed_at=NOW() WHERE project_id=$1`, [project.id, JSON.stringify(data)]);
    } catch (e) {
      console.error('kam-status', project.name, e.message);
      await pool.query(`UPDATE ticketsmodule_kam_status SET state='error', error=$2 WHERE project_id=$1`, [project.id, e.message.slice(0, 500)]);
    } finally { running.delete(project.id); }
  })();
  running.set(project.id, p);
  return p;
}

// ── Задачи в Битрикс24 ───────────────────────────────────────────────────────
async function createTasks(user, project, idxs) {
  const { rows } = await pool.query('SELECT data FROM ticketsmodule_kam_status WHERE project_id=$1', [project.id]);
  const data = rows[0] && rows[0].data;
  if (!data || !data.ai || !Array.isArray(data.ai.tasks)) throw Object.assign(new Error('Анализа ещё нет'), { code: 404 });
  const pick = new Set((idxs || []).map(Number));
  const made = [], skipped = [];
  for (let i = 0; i < data.ai.tasks.length; i++) {
    const t = data.ai.tasks[i];
    if (!pick.has(i) || t.b24) continue;
    if (!t.ownerBid) { skipped.push(t.title); continue; }
    const fields = {
      TITLE: t.title, RESPONSIBLE_ID: t.ownerBid, CREATED_BY: user.bitrix_user_id || t.ownerBid,
      DEADLINE: t.due ? t.due + 'T18:00:00+05:00' : undefined,
      DESCRIPTION: `Из анализа проекта «${project.name}» (${data.today}).${t.why ? '\nОснование: ' + t.why : ''}\n${BASE()}/kam-status.html?id=${encodeURIComponent(project.id)}`,
    };
    if (t.dealId) fields.UF_CRM_TASK = ['D_' + t.dealId];
    const r = await b24('tasks.task.add', { fields });
    const tid = r && r.result && r.result.task && (r.result.task.id || r.result.task.ID);
    t.b24 = tid ? String(tid) : 'ok'; made.push(t.title);
  }
  await pool.query('UPDATE ticketsmodule_kam_status SET data=$2::jsonb WHERE project_id=$1', [project.id, JSON.stringify(data)]);
  return { ok: true, created: made.length, skipped, tasks: data.ai.tasks };
}

// ── Ручные оплаты ────────────────────────────────────────────────────────────
async function addPayment(project, user, b) {
  await ensure();
  const amount = Number(String(b.amount || '').replace(/\s/g, '').replace(',', '.'));
  if (!(amount > 0)) throw Object.assign(new Error('Укажите сумму'), { code: 400 });
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(b.paidOn || '')) ? b.paidOn : kzDay();
  await pool.query('INSERT INTO ticketsmodule_kam_payments (project_id, deal_id, amount, paid_on, note, created_by) VALUES ($1,$2,$3,$4,$5,$6)',
    [project.id, parseInt(b.dealId, 10) || null, amount, day, String(b.note || '').slice(0, 500), user.username || null]);
  return { ok: true };
}
async function delPayment(project, id) {
  await ensure();
  await pool.query('DELETE FROM ticketsmodule_kam_payments WHERE id=$1 AND project_id=$2', [parseInt(id, 10), project.id]);
  return { ok: true };
}

// После ручной правки оплат — пересчитать только блок оплат в сохранённом анализе.
async function patchPayments(project) {
  const { rows } = await pool.query('SELECT data FROM ticketsmodule_kam_status WHERE project_id=$1', [project.id]);
  const data = rows[0] && rows[0].data; if (!data) return null;
  const { rows: manual } = await pool.query('SELECT id, deal_id, amount, paid_on, note, created_by FROM ticketsmodule_kam_payments WHERE project_id=$1 ORDER BY paid_on DESC NULLS LAST, id DESC', [project.id]);
  const pm = data.payments;
  pm.manual = manual.map(m => ({ id: m.id, dealId: m.deal_id, amount: Number(m.amount), paidOn: m.paid_on ? kzDay(new Date(m.paid_on)) : null, note: m.note || '', by: m.created_by || '' }));
  pm.manualSum = pm.manual.reduce((a, m) => a + m.amount, 0);
  pm.paid = pm.paid1c + pm.manualSum;   // paid1c уже включает оплаты по договорам K-…
  await pool.query('UPDATE ticketsmodule_kam_status SET data=$2::jsonb WHERE project_id=$1', [project.id, JSON.stringify(data)]);
  return data;
}

// ── Выгрузка Excel ───────────────────────────────────────────────────────────
function exportXlsx(data) {
  const X = require('xlsx');
  const wb = X.utils.book_new();
  const s = data.summary, pct = v => v == null ? '' : Math.round(v * 1000) / 10;
  const head = [
    ['Проект', data.project.name], ['Компания', data.project.companyName || ''], ['Дата анализа', data.today], [],
    ['ИСПОЛНЕНИЕ (после контракта)'], ['Сумма подписанного, ₸', s.postSum], ['Прогресс по поставке, %', pct(s.supply)], ['Прогресс с документами, %', pct(s.progress)],
    ['Выполнено (условно), ₸', s.done], ['Осталось поставить, ₸', s.left], ['Оплачено, ₸', data.payments.paid], ['Задолженность по 1С, ₸', data.payments.debt1c], [],
    ['ДО КОНТРАКТА'], ['Сумма в работе, ₸', s.preSum], ['Взвешенный прогноз, ₸', s.preWeighted], s.budget ? ['Подписано от бюджета проекта, %', pct(s.signedOfBudget)] : [], [],
    ['СВОДКА'], [data.ai && data.ai.summary || ''],
  ];
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet(head), 'Сводка');
  const post = data.deals.filter(d => d.phase === 'post').map(d => ({
    'Сделка': d.title, 'Сумма, ₸': d.sum, 'Стадия': d.stage, 'Статус поставки': d.supplyLabel, 'Источник': d.supplySrc,
    'Документы': d.docItems && d.docItems.length ? d.docItems.map(x => x.types.join('/') + ' — ' + x.stage).join('; ') : 'нет заявок',
    'Поставка, %': pct(d.supply), 'Итог, %': pct(d.progress), 'Оплачено 1С, ₸': d.pay1c ? d.pay1c.paid : '', 'Долг 1С, ₸': d.pay1c ? d.pay1c.debt : '',
    'Логистика': d.logistics ? d.logistics.label : '', 'Срок по договору': d.logistics && d.logistics.deadline || '', 'Ответственный': d.resp, 'Ссылка': d.url,
  }));
  X.utils.book_append_sheet(wb, X.utils.json_to_sheet(post.length ? post : [{ 'Сделка': 'нет' }]), 'Исполнение');
  const pre = data.deals.filter(d => d.phase === 'pre').map(d => ({ 'Сделка': d.title, 'Сумма, ₸': d.sum, 'Стадия': d.stage, 'Вероятность по стадии, %': pct(d.probBase), 'Вероятность, %': pct(d.prob), 'Почему': d.probReason, 'Последний комментарий': d.lastComment ? d.lastComment.at + ' ' + d.lastComment.text : '', 'Ответственный': d.resp, 'Ссылка': d.url }));
  X.utils.book_append_sheet(wb, X.utils.json_to_sheet(pre.length ? pre : [{ 'Сделка': 'нет' }]), 'До контракта');
  const risks = (data.ai && data.ai.risks || []).map(r => ({ 'Уровень': r.level === 'high' ? 'высокий' : 'средний', 'Риск': r.title, 'Описание': r.text }));
  const tasks = (data.ai && data.ai.tasks || []).map(t => ({ 'Задача': t.title, 'Ответственный': t.owner, 'Срок': t.due || '', 'Основание': t.why, 'Битрикс24': t.b24 || '' }));
  X.utils.book_append_sheet(wb, X.utils.json_to_sheet(risks.length ? risks : [{ 'Риск': 'нет' }]), 'Риски');
  X.utils.book_append_sheet(wb, X.utils.json_to_sheet(tasks.length ? tasks : [{ 'Задача': 'нет' }]), 'Задачи');
  X.utils.book_append_sheet(wb, X.utils.json_to_sheet((data.history || []).map(h => ({ 'Дата': h.day, 'Поставка, %': pct(h.supply), 'С документами, %': pct(h.progress) }))), 'Динамика');
  return X.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

// Текст для письма (как еженедельный статус).
function mailText(data) {
  const s = data.summary, m = v => Number(v || 0).toLocaleString('ru-RU', { minimumFractionDigits: Math.round(Math.abs(v || 0) * 100) % 100 ? 2 : 0, maximumFractionDigits: 2 }).replace(/\u00a0/g, ' ') + ' ₸', p = v => v == null ? '—' : Math.round(v * 100) + '%';
  const L = [`Проект ${data.project.name} — статус на ${data.today.split('-').reverse().join('.')}`, ''];
  if (s.postSum) {
    L.push(`Прогресс исполнения: ${p(s.supply)} по поставке (${p(s.progress)} с учётом документов).`);
    L.push(`Подписано ${m(s.postSum)}, выполнено условно ${m(s.done)}, осталось поставить ${m(s.left)} (${s.leftCount} поз.).`);
    s.buckets.filter(b => b.count).forEach(b => L.push(`• ${b.label}: ${b.count} поз. на ${m(b.sum)}`));
    L.push(`Оплачено: ${m(data.payments.paid)}${data.payments.debt1c ? `, задолженность по 1С: ${m(data.payments.debt1c)}` : ''}.`);
  }
  if (s.preSum) L.push('', `До контракта: ${m(s.preSum)} в работе, взвешенный прогноз ${m(s.preWeighted)}.`);
  (data.payments.contracts || []).forEach(c => { const o = c.onec; L.push(`Договор ${c.title || '#' + c.id} (код 1С ${c.key}): сделок ${c.dealIds.length} на ${m(c.dealsSum)}${o && o.contractSum != null ? `, в 1С ${m(o.contractSum)}${Math.abs(c.dealsSum - o.contractSum) < 0.5 ? ' — сходится' : ' — расхождение ' + m(Math.abs(c.dealsSum - o.contractSum))}` : ', в 1С код не найден'}.`); });
  if (data.ai && data.ai.summary) L.push('', data.ai.summary);
  if (data.ai && data.ai.risks && data.ai.risks.length) { L.push('', 'Риски:'); data.ai.risks.forEach(r => L.push('• ' + r.title + ' — ' + r.text)); }
  return L.join('\n');
}

// Ежедневный снимок (для графика динамики): один раз в сутки после 07:00 по Астане
// пересчитываем все активные проекты, к которым привязаны сделки, — по одному.
let _dailyDay = null;
async function tick() {
  const now = new Date(Date.now() + 5 * 3600e3);
  const day = now.toISOString().slice(0, 10);
  if (_dailyDay === day || now.getUTCHours() < 7) return;
  _dailyDay = day;
  await ensure();
  const kp = require('./kam-projects');
  const list = (await kp.all()).filter(p => p.status === 'active' || !p.status);
  for (const p of list) {
    const { rows } = await pool.query('SELECT 1 FROM ticketsmodule_stat_deals WHERE project_tag=$1 LIMIT 1', [p.name]);
    if (!rows.length || running.has(p.id)) continue;
    await start(p).catch(() => {});
  }
}

module.exports = { tick, patchPayments, ensure, getStatus, start, compute, createTasks, addPayment, delPayment, exportXlsx, mailText, W_DOCS };
