// Договор (смарт «Регистрация контрактов», 1036) ↔ сделки (07.12.2026).
// Одиночная сделка = свой договор, в 1С в поле «ID сделки» пишут ID сделки.
// Комплексный/проектный договор: при переходе на «Контракт» менеджеры выбирают
// один основной контракт для всех сделок → у всех сделок общий элемент 1036.
// Бухгалтер (1С) вписывает в поле «ID сделки» код договора «K-<ID элемента 1036>»
// (напр. K-717) — и ЦУП относит договор 1С, его оплаты и долг ко всем его сделкам.
//
// Связь сделка → контракт читаем из Битрикса пакетно (batch по 50 сделок,
// crm.item.list 1036 filter parentId2) и храним в ticketsmodule_contract_deals.
const { pool } = require('./auth');
const { b24 } = require('./bitrix');

const CONTRACT_TYPE = 1036;
// «K-717», «К-717» (кириллица), «k717», «K 717» → 717; иначе null.
function contractKeyOf(v) {
  const m = String(v == null ? '' : v).trim().match(/^[KkКк]\s*-?\s*(\d{1,9})$/);
  return m ? parseInt(m[1], 10) : null;
}
const keyFor = id => 'K-' + id;
const contractUrl = id => `https://crm.prolabsupport.kz/crm/type/${CONTRACT_TYPE}/details/${id}/`;

let _ready = null;
function ensure() {
  if (_ready) return _ready;
  _ready = pool.query(`
    CREATE TABLE IF NOT EXISTS ticketsmodule_contract_deals (
      contract_id INTEGER NOT NULL, deal_id INTEGER NOT NULL, contract_title TEXT, synced_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (contract_id, deal_id));
    CREATE INDEX IF NOT EXISTS idx_contract_deals_deal ON ticketsmodule_contract_deals(deal_id);
    CREATE TABLE IF NOT EXISTS ticketsmodule_contract_deals_scan (
      deal_id INTEGER PRIMARY KEY, scanned_at TIMESTAMPTZ DEFAULT NOW());
  `).catch(e => { _ready = null; throw e; });
  return _ready;
}

// Прочитать контракты для набора сделок из Битрикса и сохранить связи.
async function scanDeals(dealIds) {
  await ensure();
  const ids = [...new Set((dealIds || []).map(n => parseInt(n, 10)).filter(Boolean))];
  let links = 0;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const cmd = {};
    chunk.forEach(id => { cmd['d' + id] = `crm.item.list?entityTypeId=${CONTRACT_TYPE}&filter[parentId2]=${id}&select[]=id&select[]=title`; });
    let res;
    try { res = await b24('batch', { halt: 0, cmd }); } catch (e) { console.warn('contract-map batch:', e.message); continue; }
    const out = (res && res.result && res.result.result) || {};
    for (const id of chunk) {
      const r = out['d' + id];
      if (r === undefined) continue;                 // подзапрос упал — пересканируем позже
      const items = (r && r.items) || [];
      await pool.query('DELETE FROM ticketsmodule_contract_deals WHERE deal_id=$1', [id]);
      for (const it of items) {
        await pool.query(`INSERT INTO ticketsmodule_contract_deals (contract_id, deal_id, contract_title, synced_at) VALUES ($1,$2,$3,NOW())
          ON CONFLICT (contract_id, deal_id) DO UPDATE SET contract_title=EXCLUDED.contract_title, synced_at=NOW()`, [parseInt(it.id, 10), id, String(it.title || '').trim() || null]);
        links++;
      }
      await pool.query(`INSERT INTO ticketsmodule_contract_deals_scan (deal_id, scanned_at) VALUES ($1,NOW())
        ON CONFLICT (deal_id) DO UPDATE SET scanned_at=NOW()`, [id]);
    }
  }
  return { deals: ids.length, links };
}

// Ежедневно: все сделки после контракта, которые давно не сканировали (новые — сразу).
let _dailyDay = null, _running = false;
async function tick({ force } = {}) {
  const day = new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
  if (_running || (!force && _dailyDay === day)) return null;
  _running = true;
  try {
    await ensure();
    const { CONTRACT_SET } = require('./plsai-calc');
    const { rows } = await pool.query(`SELECT d.deal_id FROM ticketsmodule_stat_deals d
        LEFT JOIN ticketsmodule_contract_deals_scan s ON s.deal_id=d.deal_id
       WHERE (d.stage_id = ANY($1::text[]) OR d.contract_date IS NOT NULL)
         AND (s.scanned_at IS NULL OR s.scanned_at < NOW() - INTERVAL '3 days')
       ORDER BY s.scanned_at NULLS FIRST LIMIT 1500`, [CONTRACT_SET]);
    const r = await scanDeals(rows.map(x => x.deal_id));
    _dailyDay = day;
    return r;
  } finally { _running = false; }
}

// Контракты сделок: { dealId: [{ id, key, title, url }] }
async function contractsOfDeals(dealIds) {
  await ensure();
  const ids = (dealIds || []).map(n => parseInt(n, 10)).filter(Boolean);
  if (!ids.length) return {};
  const { rows } = await pool.query('SELECT contract_id, deal_id, contract_title FROM ticketsmodule_contract_deals WHERE deal_id = ANY($1::int[])', [ids]);
  const by = {};
  rows.forEach(r => { (by[r.deal_id] = by[r.deal_id] || []).push({ id: r.contract_id, key: keyFor(r.contract_id), title: r.contract_title || '', url: contractUrl(r.contract_id) }); });
  return by;
}
// Все сделки контракта (из сохранённых связей).
async function dealsOfContract(contractId) {
  await ensure();
  const { rows } = await pool.query('SELECT deal_id FROM ticketsmodule_contract_deals WHERE contract_id=$1', [parseInt(contractId, 10)]);
  return rows.map(r => r.deal_id);
}

// Сводка 1С по договорам с кодом K-… для набора контрактов: сумма договора, долг, оплачено.
async function onecByContracts(contractIds) {
  const want = new Set((contractIds || []).map(Number));
  if (!want.size) return {};
  let rows = [];
  try { ({ rows } = await pool.query("SELECT bitrix_deal_id, contract, contractor, debt, contract_sum, overdue_days FROM ticketsmodule_onec_debt WHERE bitrix_deal_id ~* '^\\s*[KkКк]'")); } catch (_) { return {}; }
  const by = {};
  for (const r of rows) {
    const cid = contractKeyOf(r.bitrix_deal_id);
    if (!cid || !want.has(cid)) continue;
    const b = by[cid] || (by[cid] = { contractSum: null, debt: 0, overdue: 0, onecContract: r.contract || '', contractor: r.contractor || '' });
    b.debt += Number(r.debt) || 0;
    if (r.contract_sum != null) b.contractSum = Math.max(b.contractSum || 0, Number(r.contract_sum) || 0);
    b.overdue = Math.max(b.overdue, Number(r.overdue_days) || 0);
  }
  Object.values(by).forEach(b => { b.paid = b.contractSum != null ? Math.max(0, b.contractSum - b.debt) : null; });
  return by;
}

module.exports = { CONTRACT_TYPE, contractKeyOf, keyFor, contractUrl, ensure, scanDeals, tick, contractsOfDeals, dealsOfContract, onecByContracts };
