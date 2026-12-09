// ─────────────────────────────────────────────────────────────────────────────
// КАМ · Дашборд проекта (по макету Capital Stroy V): паспорт, договорные сроки,
// статус размещения по категориям, движение денег (план/факт).
//
// Источники:
//   • сделки, статусы поставки, договоры — из анализа «Статус проекта» (kam-status)
//   • поступления от заказчика — 1С (авансы + оплаты по номеру договора) + ручные оплаты
//   • позиции — товары сделки в Битрикс24 (crm.deal.productrows)
//   • то, чего нет в системах (сроки в днях, график оплат, план расходов, категории
//     сделок) — вводит КАМ один раз в настройках дашборда (ticketsmodule_kam_dashboard)
// ─────────────────────────────────────────────────────────────────────────────
const { pool } = require('./auth');
const { b24 } = require('./bitrix');

const CATS = ['Оборудование', 'Мебель', 'Расходные материалы', 'Услуга'];
const DEFAULT_VAT = 16;

let _ready = null;
function ensure() {
  if (_ready) return _ready;
  _ready = pool.query(`CREATE TABLE IF NOT EXISTS ticketsmodule_kam_dashboard (
      project_id VARCHAR(40) PRIMARY KEY,
      cfg JSONB DEFAULT '{}'::jsonb,
      updated_by VARCHAR(120),
      updated_at TIMESTAMPTZ DEFAULT NOW())`).catch(e => { _ready = null; throw e; });
  return _ready;
}

async function getCfg(projectId) {
  await ensure();
  const { rows } = await pool.query('SELECT cfg, updated_by, updated_at FROM ticketsmodule_kam_dashboard WHERE project_id=$1', [String(projectId)]);
  return rows[0] ? { cfg: rows[0].cfg || {}, by: rows[0].updated_by, at: rows[0].updated_at } : { cfg: {}, by: null, at: null };
}

// ── Нормализация ввода ───────────────────────────────────────────────────────
const num = v => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) ? n : null; };
const ymd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
const ym = v => /^\d{4}-\d{2}$/.test(String(v || '')) ? String(v) : null;
const txt = (v, n) => String(v == null ? '' : v).slice(0, n || 200);

function cleanCfg(b) {
  const c = {};
  c.contractNo = txt(b.contractNo, 80).trim() || null;
  c.contractSum = num(b.contractSum);
  c.vat = num(b.vat); if (c.vat == null || c.vat < 0 || c.vat > 50) c.vat = DEFAULT_VAT;
  c.advanceDate = ymd(b.advanceDate);
  c.terms = (Array.isArray(b.terms) ? b.terms : []).slice(0, 20)
    .map(t => ({ cat: txt(t.cat, 80).trim(), days: num(t.days), date: ymd(t.date), note: txt(t.note, 200).trim() }))
    .filter(t => t.cat && (t.days != null || t.date));
  c.schedule = (Array.isArray(b.schedule) ? b.schedule : []).slice(0, 30)
    .map(s => ({ label: txt(s.label, 80).trim(), amount: num(s.amount), month: ym(s.month), cond: txt(s.cond, 200).trim() }))
    .filter(s => s.amount != null && s.amount > 0);
  c.outflow = (Array.isArray(b.outflow) ? b.outflow : []).slice(0, 60)
    .map(s => ({ month: ym(s.month), amount: num(s.amount), note: txt(s.note, 200).trim() }))
    .filter(s => s.month && s.amount != null && s.amount > 0);
  c.dealCat = {};
  Object.entries(b.dealCat || {}).forEach(([k, v]) => { if (/^\d+$/.test(k) && CATS.includes(v)) c.dealCat[k] = v; });
  return c;
}

async function saveCfg(project, user, body) {
  await ensure();
  const prev = (await getCfg(project.id)).cfg;
  const c = cleanCfg({ ...prev, ...(body || {}) });
  await pool.query(`INSERT INTO ticketsmodule_kam_dashboard (project_id, cfg, updated_by, updated_at) VALUES ($1,$2::jsonb,$3,NOW())
    ON CONFLICT (project_id) DO UPDATE SET cfg=$2::jsonb, updated_by=$3, updated_at=NOW()`, [String(project.id), JSON.stringify(c), (user && (user.display_name || user.username)) || null]);
  // Сумма договора — та же, что в карточке проекта КАМ (одно поле на всё).
  if (body && body.contractSum !== undefined) {
    try { await require('./kam-projects').update(project.id, { contractSum: c.contractSum == null ? '' : c.contractSum }, user && user.username); } catch (e) { console.warn('kam-dashboard contractSum:', e.message); }
  }
  return c;
}

// Категория сделки по названию (КАМ может поменять в дашборде).
function guessCat(title) {
  const t = String(title || '').toLowerCase();
  if (/мебел|belaquilon|кресл|стеллаж/.test(t)) return 'Мебель';
  if (/расходн|реактив|стандарт|consumabl|reagent|колонк|виал/.test(t)) return 'Расходные материалы';
  if (/услуг|обучен|монтаж|пусконаладк|сервисн/.test(t)) return 'Услуга';
  return 'Оборудование';
}

// Число позиций (строк товаров) в сделках — пачкой, кэш 30 мин.
const rowsCache = new Map();
async function productRowCounts(ids) {
  const out = {}, need = [];
  ids.forEach(id => { const c = rowsCache.get(id); if (c && Date.now() - c.at < 30 * 60e3) out[id] = c.n; else need.push(id); });
  for (let i = 0; i < need.length; i += 40) {
    const part = need.slice(i, i + 40), cmd = {};
    part.forEach(id => { cmd['d' + id] = 'crm.deal.productrows.get?id=' + id; });
    let res = null;
    try { res = await b24('batch', { halt: 0, cmd }); } catch (e) { console.warn('kam-dashboard productrows:', e.message); }
    const r = (res && res.result && res.result.result) || {};
    part.forEach(id => { const rows = r['d' + id]; const n = Array.isArray(rows) ? rows.length : 0; out[id] = n; rowsCache.set(id, { n, at: Date.now() }); });
  }
  return out;
}

// Поступления от заказчика в 1С (модуль «Авансы»: авансы 3510 + оплаты 1210) по номеру договора.
async function onecReceived(contractKey) {
  if (!contractKey || /^K-/.test(contractKey)) return null;
  const { contractNoOf } = require('./contract-map');
  let rows = [];
  try { ({ rows } = await pool.query('SELECT contract, contractor, contract_sum, advances, payments FROM ticketsmodule_onec_advances')); } catch (_) { return null; }
  const hit = rows.filter(r => contractNoOf(r.contract) === contractKey);
  if (!hit.length) return null;
  const S = f => hit.reduce((s, r) => s + (Number(r[f]) || 0), 0);
  const m = /от\s*(\d{2})\.(\d{2})\.(\d{4})/.exec(hit[0].contract || '');
  return { received: S('advances') + S('payments'), advances: S('advances'), payments: S('payments'), contractSum: S('contract_sum'),
    title: hit[0].contract, contractor: hit[0].contractor, date: m ? `${m[3]}-${m[2]}-${m[1]}` : null };
}

const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + Math.round(n)); return t.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);

async function build(project) {
  const st = await require('./kam-status').getStatus(project);
  if (!st || !st.data) return { state: st ? st.state : 'computing', error: st && st.error };
  const D = st.data;
  const { cfg, by, at } = await getCfg(project.id);
  const today = D.today;
  const deals = (D.deals || []).filter(d => d.phase !== 'lost');

  // Договор: заданный КАМом номер, иначе крупнейший договор с номером среди сделок проекта.
  const cons = (D.payments && D.payments.contracts) || [];
  const main = (cfg.contractNo ? cons.find(c => c.key === require('./contract-map').contractNoOf(cfg.contractNo)) : null)
    || cons.filter(c => !/^K-/.test(c.key)).sort((a, b) => b.dealsSum - a.dealsSum)[0] || cons[0] || null;
  const key = cfg.contractNo ? (require('./contract-map').contractNoOf(cfg.contractNo) || cfg.contractNo) : (main && main.key);
  const onec = await onecReceived(key);
  const manualSum = (D.payments && D.payments.manualSum) || 0;
  const received = (onec ? onec.received : 0) + manualSum;
  const dealsSum = deals.reduce((s, d) => s + d.sum, 0);
  const contractSum = cfg.contractSum != null ? cfg.contractSum : (project.contractSum != null ? project.contractSum : null);
  const vat = cfg.vat != null ? cfg.vat : DEFAULT_VAT;
  const baseSum = contractSum != null ? contractSum : dealsSum;
  const passport = {
    contractNo: key && !/^K-/.test(key) ? ('№' + ((onec && require('./contract-map').contractNoShow && require('./contract-map').contractNoShow(onec.title)) || key)) : (main ? main.title : null),
    contractTitle: onec ? onec.title : (main ? main.title : null),
    contractKey: key || null, contractDate: onec && onec.date || null, contractUrl: main ? main.url : null,
    contractSum, contractSumSource: cfg.contractSum != null || project.contractSum != null ? 'КАМ' : 'сумма сделок',
    sum: baseSum, sumNoVat: baseSum / (1 + vat / 100), vat,
    dealsSum, onecContractSum: onec ? onec.contractSum : null,
    received, received1c: onec ? onec.received : null, manualSum, onecFound: !!onec,
    receivedPct: baseSum ? received / baseSum : null,
  };

  // Сроки: дата аванса (вручную или — нет) + дни по договору.
  const advanceDate = cfg.advanceDate || null;
  const terms = (cfg.terms || []).map(t => {
    const date = t.date || (advanceDate && t.days != null ? addDays(advanceDate, t.days) : null);
    return { cat: t.cat, days: t.days, note: t.note || '', date, left: date ? daysBetween(today, date) : null };
  });

  // Размещение по категориям.
  const counts = await productRowCounts(deals.map(d => d.id));
  const drows = deals.map(d => {
    const cat = (cfg.dealCat || {})[d.id] || guessCat(d.title);
    const positions = counts[d.id] || 1;
    const supply = d.phase === 'post' ? (d.supply || 0) : 0;
    return { id: d.id, title: d.title, url: d.url, sum: d.sum, phase: d.phase, stage: d.stage, resp: d.resp, cat, catAuto: !(cfg.dealCat || {})[d.id],
      positions, positionsReal: !!counts[d.id], supply, supplyLabel: d.phase === 'post' ? d.supplyLabel : 'До контракта',
      // для раскрытия категории: где сделка, закупка/логистика, сервисные процессы
      stageId: d.stageId || null, supplySrc: d.supplySrc || null, contractDate: d.contractDate || null,
      contract: d.contract ? { title: d.contract.title, url: d.contract.url } : null,
      logistics: d.logistics || null,
      docs: d.docs != null ? d.docs : null,
      processes: (d.docItems || []).map(x => ({ id: x.id, types: x.types, stage: x.stage, sem: x.sem, resp: x.resp, updated: x.updated,
        url: 'https://crm.prolabsupport.kz/crm/type/1058/details/' + x.id + '/' })),
      lastComment: d.lastComment || null,
      prob: d.phase === 'pre' && d.prob != null ? d.prob : null };
  });
  const byCat = CATS.map(cat => {
    const r = drows.filter(x => x.cat === cat);
    const placed = r.filter(x => x.supply >= 0.5), delivered = r.filter(x => x.supply >= 0.9);
    const P = a => a.reduce((s, x) => s + x.positions, 0), S = a => a.reduce((s, x) => s + x.sum, 0);
    return { cat, deals: r.length, positions: P(r), ordered: P(placed), delivered: P(delivered), sum: S(r), orderedSum: S(placed) };
  }).filter(c => c.deals);
  const tot = byCat.reduce((a, c) => ({ positions: a.positions + c.positions, ordered: a.ordered + c.ordered, delivered: a.delivered + c.delivered, sum: a.sum + c.sum, orderedSum: a.orderedSum + c.orderedSum }),
    { positions: 0, ordered: 0, delivered: 0, sum: 0, orderedSum: 0 });
  const placement = { rows: byCat, total: { ...tot, pct: tot.positions ? tot.ordered / tot.positions : null, sumPct: tot.sum ? tot.orderedSum / tot.sum : null }, deals: drows };

  // Движение денег: график оплат (план), поступившее распределяем по платежам по порядку.
  let rest = received;
  const schedule = (cfg.schedule || []).map((s, i) => {
    const paid = Math.max(0, Math.min(s.amount, rest)); rest -= paid;
    return { ...s, label: s.label || ('Оплата ' + (i + 1)), paid, status: paid >= s.amount - 0.5 ? 'paid' : paid > 0 ? 'part' : 'wait' };
  });
  const months = [...new Set([...schedule.map(s => s.month), ...(cfg.outflow || []).map(o => o.month)].filter(Boolean))].sort();
  let cum = 0;
  const cash = months.map(m => {
    const inPlan = schedule.filter(s => s.month === m).reduce((a, s) => a + s.amount, 0);
    const inFact = schedule.filter(s => s.month === m).reduce((a, s) => a + s.paid, 0);
    const outPlan = (cfg.outflow || []).filter(o => o.month === m).reduce((a, o) => a + o.amount, 0);
    cum += inPlan - outPlan;
    return { month: m, inPlan, inFact, outPlan, net: inPlan - outPlan, cum };
  });
  const unscheduled = Math.max(0, rest); // поступило больше, чем расписано в графике

  return {
    state: st.state, computedAt: D.computedAt, today,
    project: { id: project.id, name: project.name, companyName: project.companyName, status: project.statusLabel },
    passport, advanceDate, terms, placement,
    cash: { months: cash, schedule, outflow: cfg.outflow || [], scheduleTotal: schedule.reduce((a, s) => a + s.amount, 0), unscheduled },
    cfg: { ...cfg, vat }, cfgBy: by, cfgAt: at, cats: CATS,
  };
}

module.exports = { ensure, build, saveCfg, getCfg, CATS };
