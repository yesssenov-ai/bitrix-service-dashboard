// Агрегатор «действий, которые нужно сделать» пользователю — по всем модулям.
// Источники: закупки (локальная таблица) + задачи Bitrix, назначенные на
// пользователя. Легко расширяется — добавь источник в pendingForBid().
const { b24 } = require('./bitrix');

// Кол-во активных задач Bitrix, где пользователь — ответственный (то, что «надо
// сделать»). Считаем статусы 2 (ждёт выполнения) и 3 (выполняется). Завершённые
// (5), на контроле (4) и отклонённые (7) — не считаем.
async function bitrixTaskCount(bid) {
  if (!bid) return 0;
  try {
    const res = await b24('tasks.task.list', {
      filter: { RESPONSIBLE_ID: bid, STATUS: [2, 3], ZOMBIE: 'N' },
      select: ['ID'], start: 0,
    });
    if (res && res.total != null) return Number(res.total) || 0;
    const tasks = (res && res.result && res.result.tasks) || [];
    return tasks.length;
  } catch (e) { return 0; }
}

// Непрочитанные сообщения мессенджера для сотрудника (по его Bitrix-id).
// Это «красная цифра новых сообщений» — считается для всех, онлайн или нет.
async function msgUnreadForBid(bid) {
  try {
    const { pool } = require('./auth');
    const u = await pool.query('SELECT id FROM ticketsmodule_users WHERE bitrix_user_id=$1 AND active=true LIMIT 1', [bid]);
    if (!u.rows.length) return 0;
    const uid = u.rows[0].id;
    const r = await pool.query(`
      SELECT COALESCE(SUM((
        SELECT COUNT(*) FROM ticketsmodule_msg_messages x
        WHERE x.channel_id = m.channel_id AND x.id > m.last_read_id AND x.deleted_at IS NULL
          AND x.author_id IS NOT NULL AND x.author_id <> $1)), 0)::int AS n
      FROM ticketsmodule_msg_members m
      JOIN ticketsmodule_msg_channels c ON c.id = m.channel_id AND c.archived = false AND c.kind <> 'ai'
      WHERE m.user_id = $1`, [uid]);
    return r.rows[0].n || 0;
  } catch (e) { return 0; }
}

// Новые (необработанные) обращения «Обратной связи» — только для суперадминов
// (я и Дима). Для остальных 0. Статус 'new' сбрасывается кнопкой «Просмотрено».
async function feedbackNewForBid(bid) {
  try {
    const { pool } = require('./auth');
    const u = await pool.query("SELECT role FROM ticketsmodule_users WHERE bitrix_user_id=$1 AND active=true LIMIT 1", [bid]);
    if (!u.rows.length || u.rows[0].role !== 'superadmin') return 0;
    const r = await pool.query("SELECT COUNT(*)::int AS n FROM ticketsmodule_feedback WHERE COALESCE(status,'new')='new'");
    return r.rows[0].n || 0;
  } catch (e) { return 0; }
}

// Автору: его обращения обратной связи, отмеченные «Отработано» за последние 14 дней
// и не закрытые крестиком в колокольчике (ключ fb:<id>).
async function feedbackResolvedForBid(bid) {
  try {
    const { pool } = require('./auth');
    await pool.query('ALTER TABLE ticketsmodule_feedback ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ').catch(() => {});
    await pool.query(`CREATE TABLE IF NOT EXISTS ticketsmodule_notify_dismissed (bitrix_user_id VARCHAR(20) NOT NULL, item_key VARCHAR(120) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (bitrix_user_id, item_key))`).catch(() => {});
    const r = await pool.query(`
      SELECT f.id, f.kind, f.text FROM ticketsmodule_feedback f
        JOIN ticketsmodule_users u ON u.id = f.user_id AND u.bitrix_user_id = $1
       WHERE f.status = 'done' AND f.resolved_at > NOW() - INTERVAL '14 days'
         AND NOT EXISTS (SELECT 1 FROM ticketsmodule_notify_dismissed d WHERE d.bitrix_user_id = $2 AND d.item_key = 'fb:' || f.id)
       ORDER BY f.resolved_at DESC LIMIT 10`, [bid, String(bid)]);
    return r.rows.map(x => ({
      key: 'fb:' + x.id,
      title: 'Ваше обращение отработано',
      subtitle: (x.kind === 'problem' ? 'Проблема: ' : 'Идея: ') + String(x.text || '').replace(/\s+/g, ' ').slice(0, 90),
      url: '#',
    }));
  } catch (e) { return []; }
}

// Итоговое число невыполненных действий пользователя + разбивка по источникам.
async function pendingForBid(bid) {
  bid = bid ? String(bid) : '';
  if (!bid) return { count: 0, breakdown: {}, items: [] };
  let proc = { count: 0, items: [] };
  try { proc = await require('./procurement-calc').pendingActionsFor(bid); } catch (e) { /* best-effort */ }
  let tasks = 0;
  try { tasks = await bitrixTaskCount(bid); } catch (e) { /* best-effort */ }
  let messages = 0;
  try { messages = await msgUnreadForBid(bid); } catch (e) { /* best-effort */ }
  let feedback = 0;
  try { feedback = await feedbackNewForBid(bid); } catch (e) { /* best-effort */ }
  let fbDone = [];
  try { fbDone = await feedbackResolvedForBid(bid); } catch (e) { /* best-effort */ }
  const count = (proc.count || 0) + (tasks || 0) + (messages || 0) + (feedback || 0) + fbDone.length;
  return {
    count,
    breakdown: { procurement: proc.count || 0, tasks: tasks || 0, messages: messages || 0, feedback: feedback || 0 },
    items: fbDone.concat(proc.items || []),
    // Задачи — это задачи Битрикс24 (в доске ЦУП их нет): ведём прямо в список задач сотрудника.
    tasksUrl: (() => { try { return new URL(process.env.BITRIX_WEBHOOK).origin + '/company/personal/user/' + bid + '/tasks/'; } catch (e) { return null; } })(),
  };
}

module.exports = { pendingForBid, bitrixTaskCount, msgUnreadForBid, feedbackNewForBid };
