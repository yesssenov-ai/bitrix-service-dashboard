// Плановые запросы ProLab AI: «каждое утро в 9 присылай …».
//
// Сотрудник просит бота (в Telegram или в веб-чате ЦУП) — агент через инструмент
// my_schedules сохраняет вопрос и время. В назначенное время (по Казахстану)
// планировщик задаёт этот вопрос агенту ОТ ИМЕНИ сотрудника — с его правами — и
// присылает ответ ему в личный Telegram. Плановый запуск только читает данные:
// пишущие действия (задачи, письма …) в нём не предлагаются и не выполняются.
//
// Вызывается из того же 5-минутного цикла в server.js, что и утренняя сводка.
const { pool } = require('./auth');

const KZ_MS = 5 * 3600e3;
const nowKz = () => new Date(Date.now() + KZ_MS);
const MAX_PER_USER = 10;
const DAYS = { weekdays: [1, 2, 3, 4, 5], daily: [0, 1, 2, 3, 4, 5, 6] };
const DOW_RU = { 'пн': 1, 'вт': 2, 'ср': 3, 'чт': 4, 'пт': 5, 'сб': 6, 'вс': 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };
const DOW_NAME = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

let _ready = null;
function ensure() {
  if (_ready) return _ready;
  _ready = pool.query(`CREATE TABLE IF NOT EXISTS ticketsmodule_plsai_schedules (
      id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL, question TEXT NOT NULL,
      at TIME NOT NULL, days INTEGER[] NOT NULL DEFAULT '{1,2,3,4,5}', active BOOLEAN DEFAULT TRUE,
      last_sent DATE, last_error TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE INDEX IF NOT EXISTS idx_plsai_sched_user ON ticketsmodule_plsai_schedules(user_id);`)
    .catch(e => { _ready = null; throw e; });
  return _ready;
}

// «будни» / «ежедневно» / «пн,ср,пт» → [1,3,5]
function parseDays(v) {
  const s = String(v || 'weekdays').toLowerCase().trim();
  if (/^(weekdays|будни|по будням|рабочие)/.test(s)) return DAYS.weekdays;
  if (/^(daily|ежедневно|каждый день|все дни)/.test(s)) return DAYS.daily;
  const out = [...new Set(s.split(/[\s,;]+/).map(x => DOW_RU[x.slice(0, 3)] ?? DOW_RU[x.slice(0, 2)]).filter(x => x != null))];
  if (!out.length) throw new Error('Дни: «будни», «ежедневно» или список «пн,ср,пт»');
  return out.sort();
}
const daysText = d => {
  const k = (d || []).slice().sort().join(',');
  if (k === '1,2,3,4,5') return 'по будням';
  if (k === '0,1,2,3,4,5,6') return 'ежедневно';
  return (d || []).map(x => DOW_NAME[x]).join(', ');
};
function parseAt(v) {
  const m = String(v || '').trim().match(/^(\d{1,2})(?::|\.|ч\s*)?(\d{2})?$/);
  if (!m || +m[1] > 23 || (m[2] && +m[2] > 59)) throw new Error('Время в формате ЧЧ:ММ (по Казахстану)');
  return `${String(m[1]).padStart(2, '0')}:${m[2] || '00'}`;
}

async function list(userId) {
  await ensure();
  const r = await pool.query(`SELECT id, question, to_char(at,'HH24:MI') AS at, days, active, last_sent, last_error
    FROM ticketsmodule_plsai_schedules WHERE user_id=$1 ORDER BY at, id`, [userId]);
  return r.rows.map(x => ({ id: x.id, question: x.question, at: x.at, days: daysText(x.days), active: x.active,
    lastSent: x.last_sent ? String(x.last_sent instanceof Date ? x.last_sent.toISOString().slice(0, 10) : x.last_sent).slice(0, 10) : null,
    lastError: x.last_error || undefined }));
}

// Действия для агента: list | add | remove | pause | resume | mail_digest
async function manage(user, inp) {
  await ensure();
  const a = (inp && inp.action) || 'list';
  const uid = user.id;
  if (a === 'add') {
    if (!user.telegram_chat_id) throw new Error('Ответы приходят в Telegram, а он не привязан. Привяжите его в ЦУП: «Мой кабинет» → «Telegram-уведомления».');
    const q = String(inp.question || '').trim();
    if (q.length < 5) throw new Error('Нужен сам вопрос, который задавать по расписанию');
    const n = (await pool.query('SELECT COUNT(*)::int n FROM ticketsmodule_plsai_schedules WHERE user_id=$1', [uid])).rows[0].n;
    if (n >= MAX_PER_USER) throw new Error(`Уже ${MAX_PER_USER} плановых запросов — удалите лишние`);
    const at = parseAt(inp.at), days = parseDays(inp.days);
    // Если время сегодня уже прошло — первый раз пришлём со следующего подходящего дня.
    const k = nowKz(), today = k.toISOString().slice(0, 10), passed = k.toISOString().slice(11, 16) >= at;
    await pool.query(`INSERT INTO ticketsmodule_plsai_schedules (user_id, question, at, days, last_sent) VALUES ($1,$2,$3,$4,$5)`,
      [uid, q.slice(0, 500), at, days, passed ? today : null]);
  } else if (a === 'remove' || a === 'pause' || a === 'resume') {
    const id = parseInt(inp.id, 10);
    if (!id) throw new Error('Нужен номер запроса (id из списка)');
    const sql = a === 'remove' ? 'DELETE FROM ticketsmodule_plsai_schedules WHERE id=$1 AND user_id=$2'
      : `UPDATE ticketsmodule_plsai_schedules SET active=${a === 'resume'} WHERE id=$1 AND user_id=$2`;
    const r = await pool.query(sql, [id, uid]);
    if (!r.rowCount) throw new Error('Такого запроса у вас нет');
  } else if (a === 'mail_digest') {
    // Время ежедневной сводки по личной почте Google (она уже есть, тут — только настройка).
    const md = require('./mail-digest');
    const off = /^(off|нет|выкл|stop)/i.test(String(inp.at || ''));
    await md.setSettings(uid, off ? null : parseAt(inp.at), inp.days ? parseDays(inp.days).join(',') === '1,2,3,4,5' : true);
    return { mailDigest: await md.getSettings(uid), schedules: await list(uid) };
  } else if (a !== 'list') throw new Error('Неизвестное действие: ' + a);
  let mailDigest = null;
  try { mailDigest = await require('./mail-digest').getSettings(uid); } catch (e) {}
  return { schedules: await list(uid), mailDigest, morningDigest: 'утренняя сводка ЦУП (задачи, сделки) — по будням в 08:00 всем автоматически' };
}

let _busy = false;
async function tick() {
  if (_busy) return;
  _busy = true;
  try {
    await ensure();
    const k = nowKz();
    const today = k.toISOString().slice(0, 10), hhmm = k.toISOString().slice(11, 16), dow = k.getUTCDay();
    // Окно 3 часа: сервер мог лежать в момент запуска (деплой) — догоняем, но не вчерашнее.
    const { rows } = await pool.query(`
      SELECT s.id, s.question, u.*
        FROM ticketsmodule_plsai_schedules s JOIN ticketsmodule_users u ON u.id = s.user_id AND u.active = true
       WHERE s.active AND u.telegram_chat_id IS NOT NULL AND $3 = ANY(s.days)
         AND to_char(s.at,'HH24:MI') <= $1
         AND to_char(s.at,'HH24:MI') >= to_char(($1::time - INTERVAL '3 hours'),'HH24:MI')
         AND (s.last_sent IS NULL OR s.last_sent < $2::date)
       ORDER BY s.at LIMIT 30`, [hhmm, today, dow]);
    for (const r of rows) {
      const sid = r.id;
      // Отмечаем ДО запуска: перезапуск или сбой не пришлёт ответ дважды.
      await pool.query('UPDATE ticketsmodule_plsai_schedules SET last_sent=$1 WHERE id=$2', [today, sid]);
      const user = Object.assign({}, r, { id: r.user_id });
      delete user.question;
      const tg = require('./tg-bot');
      try {
        const out = await require('./plsai-agent').runAgent(r.question, user, { source: 'tg', scheduled: true });
        if (!out || !out.ok) throw new Error((out && out.error) || 'нет ответа');
        const tbl = tg.tableText(out.table);
        const body = tg.plain(out.answer);
        await tg.say(r.telegram_chat_id, `По расписанию: «${r.question.slice(0, 120)}»\n\n${tbl ? body + '\n\n' + tbl : body}`);
        await pool.query('UPDATE ticketsmodule_plsai_schedules SET last_error=NULL WHERE id=$1', [sid]);
      } catch (e) {
        console.warn('plsai schedule', sid, e.message);
        await pool.query('UPDATE ticketsmodule_plsai_schedules SET last_error=$2 WHERE id=$1', [sid, e.message.slice(0, 300)]).catch(() => {});
        await tg.say(r.telegram_chat_id, `Плановый запрос «${r.question.slice(0, 80)}» сегодня не выполнился: ${e.message}`).catch(() => {});
      }
    }
  } catch (e) { console.error('plsai schedules tick:', e.message); }
  finally { _busy = false; }
}

module.exports = { ensure, tick, manage, list, parseDays, parseAt, daysText };
