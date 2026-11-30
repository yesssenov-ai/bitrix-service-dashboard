const express = require('express');
const router = express.Router();
const { pool, auditLog, bcrypt, requireAuth, jwt, JWT_SECRET, SESSION_HOURS } = require('../auth');
const { USERS, VALID_ROLES } = require('../constants');

const IMP_COOKIE = (maxAge) => ({ httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', maxAge });

// Весь раздел /admin/* — это «Управление» (учётки, роли, журнал) и «Доступ к
// модулям». По распоряжению — только суперадмины. Обычный admin сюда не входит.
const MIN_PASSWORD_LENGTH = 8;

function validateRole(role) {
  return VALID_ROLES.has(role);
}

// Массовое назначение роли сотрудникам отдела Bitrix (по умолчанию — Тренинг-центр).
// apply:false → только превью (кого затронет), apply:true → применить.
// Никогда не трогает admin/superadmin. Сопоставление ЦУП↔Bitrix по bitrix_user_id.
router.post('/assign-role-by-department', requireAuth(['superadmin']), async (req, res) => {
  try {
    const { b24 } = require('../bitrix');
    const role = String((req.body && req.body.role) || '');
    const apply = !!(req.body && req.body.apply);
    if (!VALID_ROLES.has(role)) return res.status(400).json({ ok: false, error: 'Недопустимая роль' });
    let deptId = (req.body && req.body.departmentId) ? String(req.body.departmentId) : null;
    if (!deptId) {
      try {
        let start = 0;
        for (let g = 0; g < 15 && !deptId; g++) {
          const dr = await b24('department.get', { start });
          const list = (dr && dr.result) || [];
          const d = list.find(x => /тренинг|training|учебн/i.test(x.NAME || ''));
          if (d) deptId = String(d.ID);
          const next = dr && dr.next; if (next == null) break; start = next;
        }
      } catch (e) {}
    }
    if (!deptId) return res.status(400).json({ ok: false, error: 'Не удалось определить отдел «Тренинг-центр» в Bitrix' });
    const members = []; let start = 0;
    for (let g = 0; g < 15; g++) {
      let r; try { r = await b24('user.get', { FILTER: { UF_DEPARTMENT: deptId, ACTIVE: true }, start }); } catch (e) { break; }
      const us = (r && r.result) || [];
      for (const u of us) members.push({ bid: String(u.ID), name: [u.NAME, u.LAST_NAME].filter(Boolean).join(' ') || ('#' + u.ID) });
      const next = r && r.next; if (next == null) break; start = next;
    }
    if (!members.length) return res.json({ ok: true, departmentId: deptId, membersCount: 0, matched: [], applied: 0, note: 'В отделе не найдено активных сотрудников Bitrix.' });
    const bidSet = new Set(members.map(m => m.bid));
    const { rows } = await pool.query(`SELECT id, display_name, role, bitrix_user_id FROM ticketsmodule_users WHERE active=true AND bitrix_user_id IS NOT NULL`);
    const matched = rows.filter(u => bidSet.has(String(u.bitrix_user_id))).map(u => ({
      id: u.id, name: u.display_name, currentRole: u.role, bid: String(u.bitrix_user_id),
      willChange: u.role !== role && !['admin', 'superadmin'].includes(u.role),
    }));
    let applied = 0; const changed = [];
    if (apply) {
      for (const m of matched) {
        if (!m.willChange) continue;
        await pool.query(`UPDATE ticketsmodule_users SET role=$1, updated_at=NOW() WHERE id=$2`, [role, m.id]);
        applied++; changed.push(m.name);
      }
      try { await auditLog(req.user.id, req.user.username, 'BULK_ROLE_BY_DEPT', null, { departmentId: deptId, role, applied, changed }, req.ip, req.headers['user-agent']); } catch (e) {}
    }
    res.json({ ok: true, departmentId: deptId, membersCount: members.length, matched, applied, changed });
  } catch (e) { console.error('assign-role-by-department:', e.message); res.status(500).json({ ok: false, error: 'Ошибка' }); }
});

function sanitizeError(e, res) {
  console.error('Admin route error:', e.message);
  res.status(500).json({ ok: false, error: 'Внутренняя ошибка сервера' });
}

// GET /admin/tg-links
router.get('/tg-links', requireAuth(['superadmin']), async (req, res) => {
  try {
    const links = await pool.query(
      'SELECT bitrix_user_id, telegram_chat_id, linked_at FROM ticketsmodule_telegram_links'
    );
    const linkMap = {};
    for (const row of links.rows) linkMap[row.bitrix_user_id] = row;

    const users = Object.entries(USERS)
      .filter(([id]) => Number(id) > 10)
      .map(([id, name]) => ({
        id: Number(id), name,
        linked: !!linkMap[id],
        linkedAt: linkMap[id]?.linked_at || null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'));

    res.json({ ok: true, users });
  } catch(e) { sanitizeError(e, res); }
});

// POST /admin/tg-link-code { bitrixUserId } — одноразовая ссылка на сутки для сотрудника
// (переслать ему). Привязка идёт к учётке ЦУП с этим сотрудником Bitrix.
router.post('/tg-link-code', requireAuth(['superadmin']), async (req, res) => {
  try {
    const bid = parseInt((req.body || {}).bitrixUserId, 10);
    if (!bid) return res.status(400).json({ ok: false, error: 'Не указан сотрудник' });
    const u = (await pool.query('SELECT id FROM ticketsmodule_users WHERE bitrix_user_id=$1 AND active=true ORDER BY id LIMIT 1', [bid])).rows[0];
    if (!u) return res.status(404).json({ ok: false, error: 'У этого сотрудника нет учётки ЦУП — сначала заведите и привяжите её' });
    const r = await require('../tg-bot').createLinkCode(u.id, 24 * 60);
    try { await auditLog(req.user.id, req.user.username, 'TG_LINK_CODE_ISSUED', null, { bitrixUserId: bid, userId: u.id }, req.ip, req.headers['user-agent']); } catch (e) {}
    res.json({ ok: true, url: r.url });
  } catch (e) { sanitizeError(e, res); }
});

// ── Google Диск ЦУП (общий диск; учётка подключается через /google/drive/connect) ──
router.get('/drive', requireAuth(['superadmin']), async (req, res) => {
  try {
    const dl = require('../drive-lib');
    const st = await dl.status();
    let drives = [];
    if (st.connected) { try { drives = await dl.listSharedDrives(); } catch (e) { st.error = e.message; } }
    res.json({ ok: true, ...st, drives });
  } catch (e) { sanitizeError(e, res); }
});
router.post('/drive/select', requireAuth(['superadmin']), async (req, res) => {
  try {
    const dr = await require('../drive-lib').selectDrive(String((req.body || {}).driveId || ''));
    try { await auditLog(req.user.id, req.user.username, 'GOOGLE_DRIVE_SELECTED', null, { drive: dr.name }, req.ip, req.headers['user-agent']); } catch (e) {}
    res.json({ ok: true, drive: dr });
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});
// Разовая выгрузка на Диск файлов, сохранённых в модулях ДО подключения (идёт в фоне).
router.post('/drive/backfill', requireAuth(['superadmin']), async (req, res) => {
  try {
    const b = require('../drive-lib').startBackfill();
    try { await auditLog(req.user.id, req.user.username, 'GOOGLE_DRIVE_BACKFILL', null, {}, req.ip, req.headers['user-agent']); } catch (e) {}
    res.json({ ok: true, backfill: b });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
router.get('/drive/usage', requireAuth(['superadmin']), async (req, res) => {
  try { res.json({ ok: true, usage: await require('../drive-lib').storageUsage(req.query.refresh === '1') }); }
  catch (e) { res.json({ ok: false, error: e.message }); }
});
router.get('/drive/backfill/plan', requireAuth(['superadmin']), async (req, res) => {
  try { res.json({ ok: true, plan: await require('../drive-lib').backfillPlan() }); }
  catch (e) { res.json({ ok: false, error: e.message }); }
});
router.get('/drive/backfill', requireAuth(['superadmin']), (req, res) => res.json({ ok: true, backfill: require('../drive-lib').backfillStatus() }));
router.post('/drive/disconnect', requireAuth(['superadmin']), async (req, res) => {
  try {
    await require('../drive-lib').disconnect();
    try { await auditLog(req.user.id, req.user.username, 'GOOGLE_DRIVE_DISCONNECTED', null, {}, req.ip, req.headers['user-agent']); } catch (e) {}
    res.json({ ok: true });
  } catch (e) { sanitizeError(e, res); }
});

// GET /admin/employee-options — все сотрудники для привязки учётки к Bitrix.
// В отличие от /tg-links (там фильтр id>10 для служебных учёток) здесь показываем
// ВСЕХ реальных людей, включая ID ≤ 10 (напр. Куаныш Есенов = 4), исключая только
// настоящие служебные аккаунты.
const SERVICE_ACCOUNTS = new Set(['Администратор', 'Power BI']);
router.get('/employee-options', requireAuth(['superadmin']), async (req, res) => {
  try {
    const users = Object.entries(USERS)
      .map(([id, name]) => ({ id: Number(id), name }))
      .filter(u => u.name && !SERVICE_ACCOUNTS.has(u.name))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    res.json({ ok: true, users });
  } catch (e) { sanitizeError(e, res); }
});

// GET /admin/users
router.get('/users', requireAuth(['superadmin']), async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT u.id,u.username,u.display_name,u.role,u.totp_enabled,u.active,u.engineer_name,u.mail_mailbox,u.kp_categories,u.bitrix_user_id,u.created_at,
              (SELECT MAX(l.created_at) FROM ticketsmodule_audit_logs l
                WHERE l.user_id=u.id AND l.action IN ('LOGIN_SUCCESS','LOGIN_2FA_SUCCESS')) AS last_login
       FROM ticketsmodule_users u`
    );
    // Всегда по алфавиту (кириллица корректно — через localeCompare 'ru').
    r.rows.sort((a, b) => String(a.display_name || '').localeCompare(String(b.display_name || ''), 'ru', { sensitivity: 'base' }));
    res.json({ ok: true, users: r.rows });
  } catch(e) { sanitizeError(e, res); }
});

// POST /admin/impersonate/:id — «Войти от имени» выбранного сотрудника.
// Только суперадмин. Выдаём токен на userId цели + claim imp (кто вошёл), чтобы
// показать плашку и дать кнопку «вернуться к себе». Полная сессия сотрудника —
// суперадмин видит ровно то, что видит он (как «войти под пользователем» в Битриксе).
router.post('/impersonate/:id', requireAuth(['superadmin']), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ ok: false, error: 'Неверный ID' });
    if (id === req.user.id) return res.status(400).json({ ok: false, error: 'Нельзя войти от своего же имени' });
    const r = await pool.query('SELECT id, username, display_name, role FROM ticketsmodule_users WHERE id=$1 AND active=true', [id]);
    if (!r.rows.length) return res.status(404).json({ ok: false, error: 'Пользователь не найден или деактивирован' });
    const target = r.rows[0];
    if (target.role === 'superadmin') return res.status(400).json({ ok: false, error: 'Нельзя войти от имени другого суперадмина' });
    const maxAge = SESSION_HOURS * 3600000;
    const token = jwt.sign(
      { userId: target.id, imp: { by: req.user.id, byName: req.user.display_name } },
      JWT_SECRET, { expiresIn: `${SESSION_HOURS}h` }
    );
    res.cookie('token', token, IMP_COOKIE(maxAge));
    await auditLog(req.user.id, req.user.username, 'IMPERSONATE_START', null,
      { target_user_id: target.id, target_username: target.username, target_role: target.role },
      req.headers['x-forwarded-for'] || req.ip, req.headers['user-agent']);
    res.json({ ok: true, as: target.display_name });
  } catch (e) { sanitizeError(e, res); }
});

// POST /admin/users
router.post('/users', requireAuth(['superadmin']), async (req, res) => {
  try {
    const { username, displayName, password, role, engineerName, mailMailbox, kpCategories, bitrixUserId } = req.body;
    const bitrixId = (bitrixUserId === '' || bitrixUserId == null) ? null : parseInt(bitrixUserId, 10) || null;

    if (!username || !password || !role) {
      return res.status(400).json({ ok: false, error: 'Заполните все обязательные поля' });
    }
    if (typeof username !== 'string' || username.trim().length < 3) {
      return res.status(400).json({ ok: false, error: 'Логин минимум 3 символа' });
    }
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ ok: false, error: `Пароль минимум ${MIN_PASSWORD_LENGTH} символов` });
    }
    if (!validateRole(role)) {
      return res.status(400).json({ ok: false, error: 'Недопустимая роль' });
    }

    const hash = await bcrypt.hash(password, 12);
    const r = await pool.query(
      `INSERT INTO ticketsmodule_users (username, display_name, password_hash, role, engineer_name, mail_mailbox, kp_categories, bitrix_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [username.trim().toLowerCase(), (displayName || username).trim(), hash, role, engineerName || null, mailMailbox || null, JSON.stringify(kpCategories || []), bitrixId]
    );
    await auditLog(req.user.id, req.user.username, 'USER_CREATED', null,
      { newUser: username, role }, req.ip, req.headers['user-agent']);
    res.json({ ok: true, userId: r.rows[0].id });
  } catch(e) {
    if (e.code === '23505') return res.status(400).json({ ok: false, error: 'Пользователь с таким логином уже существует' });
    sanitizeError(e, res);
  }
});

// PUT /admin/users/:id
router.put('/users/:id', requireAuth(['superadmin']), async (req, res) => {
  try {
    const { displayName, role, active, engineerName, mailMailbox, kpCategories, password, username, bitrixUserId } = req.body;
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).json({ ok: false, error: 'Неверный ID' });
    const bitrixId = (bitrixUserId === '' || bitrixUserId == null) ? null : parseInt(bitrixUserId, 10) || null;

    if (role && !validateRole(role)) {
      return res.status(400).json({ ok: false, error: 'Недопустимая роль' });
    }
    // Prevent removing last admin
    if (role && role !== 'admin') {
      const adminCount = await pool.query(
        "SELECT COUNT(*) FROM ticketsmodule_users WHERE role='admin' AND active=true AND id!=$1", [id]
      );
      if (parseInt(adminCount.rows[0].count) === 0) {
        return res.status(400).json({ ok: false, error: 'Нельзя убрать роль admin у последнего администратора' });
      }
    }
    if (username?.trim()) {
      const newUsername = username.trim();
      const dupe = await pool.query('SELECT 1 FROM ticketsmodule_users WHERE username=$1 AND id!=$2', [newUsername, id]);
      if (dupe.rows.length) return res.status(400).json({ ok: false, error: 'Такой логин уже занят' });
      await pool.query('UPDATE ticketsmodule_users SET username=$1, updated_at=NOW() WHERE id=$2', [newUsername, id]);
    }
    if (password?.trim()) {
      if (password.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ ok: false, error: `Пароль минимум ${MIN_PASSWORD_LENGTH} символов` });
      }
      const hash = await bcrypt.hash(password, 12);
      await pool.query('UPDATE ticketsmodule_users SET password_hash=$1, updated_at=NOW() WHERE id=$2', [hash, id]);
    }
    await pool.query(
      `UPDATE ticketsmodule_users SET display_name=$1, role=$2, active=$3, engineer_name=$4, mail_mailbox=$5, kp_categories=$6, bitrix_user_id=$7, updated_at=NOW() WHERE id=$8`,
      [(displayName||'').trim(), role, Boolean(active), engineerName||null, mailMailbox||null, JSON.stringify(kpCategories || []), bitrixId, id]
    );
    await auditLog(req.user.id, req.user.username, 'USER_UPDATED', null,
      { targetId: id, role, active, usernameChanged: !!username?.trim() }, req.ip, req.headers['user-agent']);
    res.json({ ok: true });
  } catch(e) { sanitizeError(e, res); }
});

// POST /admin/users/:id/reset-2fa — сбросить 2FA сотруднику (потерял аутентификатор).
// После сброса при следующем входе он пройдёт обязательную настройку 2FA заново
// (новый QR). Только админ.
router.post('/users/:id/reset-2fa', requireAuth(['superadmin']), async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).json({ ok: false, error: 'Неверный ID' });
    const r = await pool.query('UPDATE ticketsmodule_users SET totp_secret=NULL, totp_enabled=false, updated_at=NOW() WHERE id=$1 RETURNING username', [id]);
    if (!r.rows.length) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });
    await auditLog(req.user.id, req.user.username, 'USER_2FA_RESET', null, { targetId: id }, req.ip, req.headers['user-agent']);
    res.json({ ok: true, username: r.rows[0].username });
  } catch (e) { sanitizeError(e, res); }
});

// DELETE /admin/users/:id (soft delete)
router.delete('/users/:id', requireAuth(['superadmin']), async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (id === req.user.id) return res.status(400).json({ ok: false, error: 'Нельзя деактивировать себя' });
    await pool.query('UPDATE ticketsmodule_users SET active=false, updated_at=NOW() WHERE id=$1', [id]);
    await auditLog(req.user.id, req.user.username, 'USER_DEACTIVATED', null, { targetId: id }, req.ip, req.headers['user-agent']);
    res.json({ ok: true });
  } catch(e) { sanitizeError(e, res); }
});

// DELETE /admin/users/:id/permanent — безвозвратное удаление учётки.
// Нельзя удалить себя и последнего активного администратора. Журнал действий
// сохраняется (user_id обнулится по ON DELETE SET NULL, имя останется в записях).
router.delete('/users/:id/permanent', requireAuth(['superadmin']), async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).json({ ok: false, error: 'Неверный ID' });
    if (id === req.user.id) return res.status(400).json({ ok: false, error: 'Нельзя удалить себя' });
    const u = await pool.query('SELECT username, display_name, role FROM ticketsmodule_users WHERE id=$1', [id]);
    if (!u.rows.length) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });
    if (u.rows[0].role === 'admin') {
      const admins = await pool.query("SELECT COUNT(*) FROM ticketsmodule_users WHERE role='admin' AND active=true AND id!=$1", [id]);
      if (parseInt(admins.rows[0].count) === 0) {
        return res.status(400).json({ ok: false, error: 'Нельзя удалить последнего администратора' });
      }
    }
    await pool.query('DELETE FROM ticketsmodule_users WHERE id=$1', [id]);
    await auditLog(req.user.id, req.user.username, 'USER_DELETED', null,
      { targetId: id, username: u.rows[0].username, name: u.rows[0].display_name }, req.ip, req.headers['user-agent']);
    res.json({ ok: true });
  } catch(e) { sanitizeError(e, res); }
});

// POST /admin/import-bitrix-users — массовое создание учёток по сотрудникам Bitrix.
// Логин = корпоративная почта из Bitrix, пароль у всех стартовый «123qwerty»
// (сотрудники сменят сами), роль по умолчанию — viewer (Просмотр), имя как в
// Bitrix, сразу проставляется bitrix_user_id (для уведомлений). Категорию КП и
// почтовый ящик НЕ трогаем. Идемпотентно: существующие учётки (по логину) не
// изменяются — можно запускать повторно при найме новых.
router.post('/import-bitrix-users', requireAuth(['superadmin']), async (req, res) => {
  try {
    const { fetchAllActiveUsers } = require('./planner-routes');
    const users = await fetchAllActiveUsers();
    const SERVICE = new Set(['Администратор', 'Power BI', 'Администратор Портала']);
    const hash = await bcrypt.hash('123qwerty', 12); // один хэш на всех — общий стартовый пароль
    let added = 0, skippedExisting = 0, skippedNoEmail = 0;
    const noEmail = [];
    for (const u of users) {
      const id = parseInt(u.ID, 10);
      const name = `${u.NAME || ''} ${u.LAST_NAME || ''}`.trim();
      if (!id || !name || SERVICE.has(name)) continue;
      const email = String(u.EMAIL || '').trim().toLowerCase();
      if (!email) { skippedNoEmail++; noEmail.push({ id, name }); continue; }
      const r = await pool.query(
        `INSERT INTO ticketsmodule_users (username, display_name, password_hash, role, bitrix_user_id, active)
         VALUES ($1,$2,$3,'viewer',$4,true)
         ON CONFLICT (username) DO NOTHING RETURNING id`,
        [email, name, hash, id]
      );
      if (r.rows.length) added++; else skippedExisting++;
    }
    await auditLog(req.user.id, req.user.username, 'BULK_IMPORT_BITRIX_USERS', null,
      { added, skippedExisting, skippedNoEmail }, req.ip, req.headers['user-agent']);
    res.json({ ok: true, added, skippedExisting, skippedNoEmail, noEmail });
  } catch (e) { sanitizeError(e, res); }
});

// GET /admin/logs
router.get('/logs', requireAuth(['superadmin']), async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = Math.max(parseInt(req.query.offset) || 0, 0);
    const { userId, action, ticketId, search } = req.query;

    const conditions = [];
    const params = [];
    if (userId && /^\d+$/.test(userId)) { params.push(parseInt(userId)); conditions.push(`l.user_id=$${params.length}`); }
    if (action && /^[A-Z_]+$/.test(action)) { params.push(action); conditions.push(`l.action=$${params.length}`); }
    if (ticketId && /^\d+$/.test(ticketId)) { params.push(parseInt(ticketId)); conditions.push(`l.ticket_id=$${params.length}`); }
    if (search && search.length <= 100) { params.push(`%${search.replace(/[%_]/g, '\\$&')}%`); conditions.push(`(l.username ILIKE $${params.length} OR l.action ILIKE $${params.length})`); }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    params.push(limit, offset);

    const r = await pool.query(
      `SELECT l.id, l.username, l.action, l.ticket_id, l.details, l.ip, l.created_at, u.display_name
       FROM ticketsmodule_audit_logs l
       LEFT JOIN ticketsmodule_users u ON l.user_id=u.id
       ${where} ORDER BY l.created_at DESC LIMIT $${params.length-1} OFFSET $${params.length}`,
      params
    );
    const cnt = await pool.query(`SELECT COUNT(*) FROM ticketsmodule_audit_logs l ${where}`, params.slice(0, -2));
    res.json({ ok: true, logs: r.rows, total: parseInt(cnt.rows[0].count) });
  } catch(e) { sanitizeError(e, res); }
});

// GET /admin/notification-log — who was notified about which planner event, when, and whether it actually went through
router.get('/notification-log', requireAuth(['superadmin']), async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = Math.max(parseInt(req.query.offset) || 0, 0);
    const { itemId, channel, success } = req.query;

    const conditions = [];
    const params = [];
    if (itemId && /^\d+$/.test(itemId)) { params.push(parseInt(itemId)); conditions.push(`bitrix_item_id=$${params.length}`); }
    if (channel && ['telegram','email'].includes(channel)) { params.push(channel); conditions.push(`channel=$${params.length}`); }
    if (success === 'true' || success === 'false') { params.push(success === 'true'); conditions.push(`success=$${params.length}`); }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    params.push(limit, offset);

    const r = await pool.query(
      `SELECT id, sent_at, bitrix_item_id, reason, channel, recipient_bitrix_id, recipient_label, success, error
       FROM ticketsmodule_notification_log
       ${where} ORDER BY sent_at DESC LIMIT $${params.length-1} OFFSET $${params.length}`,
      params
    );
    const cnt = await pool.query(`SELECT COUNT(*) FROM ticketsmodule_notification_log ${where}`, params.slice(0, -2));
    res.json({ ok: true, logs: r.rows, total: parseInt(cnt.rows[0].count) });
  } catch(e) { sanitizeError(e, res); }
});

// ── ЦУП module access (which portal modules each Bitrix employee can see) ──
// Keep this list in sync with MODULES in public/portal.html and cup-admin.html.
const MODULE_CODES = ['PLN', 'SVC', 'EQP', 'LIC', 'REL', 'MAIL', 'KP', 'BONUS', 'STATS', 'CONTR', 'SALE', 'NKT', 'PROJ', 'LOG', 'OPS', 'PROC', 'CAM', 'DEBT', 'STOCK', 'QUALITY', 'ADV', 'CASHFLOW', 'CMP', 'TC', 'TC_WK', 'TC_EQ', 'TC_ST', 'TC_QM', 'TC_AN', 'ADM'];

// GET /admin/bitrix-employees — every active Bitrix employee + their current module access
router.get('/bitrix-employees', requireAuth(['superadmin']), async (req, res) => {
  try {
    const { fetchAllActiveUsers } = require('./planner-routes');
    const users = await fetchAllActiveUsers();
    const { rows } = await pool.query('SELECT bitrix_user_id, modules FROM ticketsmodule_module_access');
    const accessById = new Map(rows.map(r => [r.bitrix_user_id, r.modules]));
    const SERVICE_ACCOUNT_NAMES = new Set(['Администратор', 'Power BI']);

    const employees = users
      .map(u => ({ id: parseInt(u.ID, 10), name: `${u.NAME || ''} ${u.LAST_NAME || ''}`.trim() }))
      .filter(e => e.name && !SERVICE_ACCOUNT_NAMES.has(e.name))
      .map(e => ({ ...e, modules: accessById.get(e.id) || [] }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'));

    res.json({ ok: true, employees, moduleCodes: MODULE_CODES });
  } catch (e) { sanitizeError(e, res); }
});

// PUT /admin/module-access/:bitrixUserId — save one employee's allowed modules
router.put('/module-access/:bitrixUserId', requireAuth(['superadmin']), async (req, res) => {
  try {
    const bitrixUserId = parseInt(req.params.bitrixUserId, 10);
    const modules = Array.isArray(req.body.modules) ? req.body.modules.filter(m => MODULE_CODES.includes(m)) : [];
    if (!bitrixUserId) return res.status(400).json({ ok: false, error: 'Неверный ID' });
    await pool.query(
      `INSERT INTO ticketsmodule_module_access (bitrix_user_id, modules, updated_at) VALUES ($1,$2,NOW())
       ON CONFLICT (bitrix_user_id) DO UPDATE SET modules=$2, updated_at=NOW()`,
      [bitrixUserId, JSON.stringify(modules)]
    );
    await auditLog(req.user.id, req.user.username, 'MODULE_ACCESS_UPDATED', null, { bitrixUserId, modules }, req.ip, req.headers['user-agent']);
    res.json({ ok: true });
  } catch (e) { sanitizeError(e, res); }
});

// GET /admin/discover-fields — временная разведка полей сделки для настройки
// модуля «Проекты / Комплексные сделки». Дёргает поля рабочим серверным вебхуком
// и показывает совпадения по ключевым словам + значения «Тип КП/Договора».
// Только админ. Можно удалить после настройки.
router.get('/discover-fields', requireAuth(['superadmin']), async (req, res) => {
  try {
    const { b24 } = require('../bitrix');
    const { result } = await b24('crm.deal.fields', {});
    const fields = result || {};
    const RE = /комплексн|родительск|complex|тип\s*(кп|договор)|dogovor|групп.*компан|холдинг|конечн|end.?user|parent|основн.*сделк/i;
    const matches = [];
    let dogovorType = null;
    for (const [code, f] of Object.entries(fields)) {
      const label = f.formLabel || f.title || f.listLabel || '';
      const items = Array.isArray(f.items) ? f.items.map(i => ({ id: i.ID, value: i.VALUE })) : null;
      if (RE.test(label) || RE.test(code)) {
        matches.push({ code, type: (f.type || '') + (f.isMultiple ? '[]' : ''), label, items });
      }
      if (code === 'UF_CRM_DOGOVOR_TYPE') dogovorType = items;
    }
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, total: Object.keys(fields).length, dogovorType, matches });
  } catch (e) {
    console.error('discover-fields error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = router;
