// Встречи Google Meet — /api/meet/* (см. meet-lib.js).
const express = require('express');
const router = express.Router();
const { requireAuth, auditLog } = require('../auth');
const meet = require('../meet-lib');

const fail = (res, e) => res.status(e.code && Number.isInteger(e.code) && e.code < 600 ? e.code : (e.code === 'NO_MEET' || e.code === 'NOT_CONNECTED' ? 409 : 500))
  .json({ ok: false, error: e.message, needConnect: e.code === 'NO_MEET' || e.code === 'NOT_CONNECTED' });
const okDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

// Готов ли пользователь назначать встречи (подключён ли Google с правами на встречи).
router.get('/status', requireAuth(), async (req, res) => {
  try {
    const st = await require('../gmail-lib').status(req.user.id);
    res.json({ ok: true, configured: st.configured, connected: st.connected, meet: st.meet, email: st.email });
  } catch (e) { fail(res, e); }
});

router.get('/people', requireAuth(), async (req, res) => {
  try {
    const ppl = await meet.people();
    res.json({ ok: true, people: ppl.filter(p => p.uid !== req.user.id).map(p => ({ uid: p.uid, name: p.name, hasEmail: !!p.email })) });
  } catch (e) { fail(res, e); }
});

// Протокол из уже готовой записи Meet (встреча была назначена не через ЦУП).
router.get('/recordings', requireAuth(), async (req, res) => {
  try { res.json({ ok: true, recordings: await meet.myRecordings(req.user) }); } catch (e) { fail(res, e); }
});
router.post('/import', requireAuth(), express.json(), async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.fileId) return res.status(400).json({ ok: false, error: 'Не выбрана запись' });
    const r = await meet.importRecording(req.user, String(b.fileId), b.title);
    try { await auditLog(req.user.id, req.user.username, 'MEET_IMPORT', null, { id: r.id }); } catch (e) {}
    res.json(r);
  } catch (e) { fail(res, e); }
});

router.get('/', requireAuth(), async (req, res) => {
  try {
    const from = okDate(req.query.from) ? req.query.from : new Date().toISOString().slice(0, 10);
    const to = okDate(req.query.to) ? req.query.to : from;
    res.json({ ok: true, meetings: await meet.listFor(req.user, from, to) });
  } catch (e) { fail(res, e); }
});

router.post('/', requireAuth(), express.json(), async (req, res) => {
  try {
    if (req.user._imp) return res.status(403).json({ ok: false, error: 'В режиме «вход от имени» встречи не создаются' });
    const r = await meet.create(req.user, req.body || {});
    try { await auditLog(req.user.id, req.user.username, 'MEET_CREATE', null, { id: r.id, title: (req.body || {}).title }); } catch (e) {}
    res.json(r);
  } catch (e) { fail(res, e); }
});

router.get('/:id', requireAuth(), async (req, res) => {
  try {
    const m = await meet.get(req.params.id);
    if (!m || !meet.canSee(req.user, m)) return res.status(404).json({ ok: false, error: 'Встреча не найдена или не ваша' });
    res.json({ ok: true, meeting: meet.publicView(req.user, m) });
  } catch (e) { fail(res, e); }
});

router.put('/:id', requireAuth(), express.json(), async (req, res) => {
  try {
    const r = await meet.update(req.user, req.params.id, req.body || {});
    try { await auditLog(req.user.id, req.user.username, 'MEET_EDIT', null, { id: req.params.id }); } catch (e) {}
    res.json(r);
  } catch (e) { fail(res, e); }
});

router.delete('/:id', requireAuth(), async (req, res) => {
  try {
    const r = await meet.remove(req.user, req.params.id);
    try { await auditLog(req.user.id, req.user.username, 'MEET_CANCEL', null, { id: req.params.id }); } catch (e) {}
    res.json(r);
  } catch (e) { fail(res, e); }
});

router.post('/:id/reprocess', requireAuth(), express.json(), async (req, res) => {
  try { res.json(await meet.reprocess(req.user, req.params.id, (req.body || {}).via)); } catch (e) { fail(res, e); }
});

router.post('/:id/tasks', requireAuth(), express.json(), async (req, res) => {
  try {
    const r = await meet.createTasks(req.user, req.params.id, (req.body || {}).idx);
    try { await auditLog(req.user.id, req.user.username, 'MEET_TASKS', null, { id: req.params.id, created: r.created }); } catch (e) {}
    res.json(r);
  } catch (e) { fail(res, e); }
});

module.exports = { router };
