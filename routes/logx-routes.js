// API нового модуля «Логистика» (logx.js). Доступ — по гранту модуля LOG.
const express = require('express');
const router = express.Router();
const { requireModuleApi, requireAuth } = require('../auth');
const lx = require('../logx');

const GATE = requireModuleApi('LOG');
const by = req => req.user;

router.get('/board', ...GATE, async (req, res) => {
  try { res.set('Cache-Control', 'no-store'); res.json(await lx.getBoard(req.query.force === '1')); }
  catch (e) { console.error('logx board:', e); res.status(500).json({ error: e.message }); }
});
router.post('/row/:id', ...GATE, express.json({ limit: '256kb' }), async (req, res) => {
  try { res.json(await lx.saveFields(req.params.id, req.body || {}, by(req))); } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/hist/:id', ...GATE, express.json({ limit: '256kb' }), async (req, res) => {
  try { res.json(await lx.saveHist(req.params.id, req.body || {}, by(req))); } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/seed/:id', ...GATE, express.json({ limit: '256kb' }), async (req, res) => {
  try { res.json(await lx.saveSeed(req.params.id, req.body || {}, by(req))); } catch (e) { res.status(400).json({ error: e.message }); }
});
// Разовый импорт таблицы Excel логистов (история + текущий лист). Только суперадмин.
router.post('/import', requireAuth(['superadmin']), express.json({ limit: '4mb' }), async (req, res) => {
  try { res.json(await lx.importSeed(req.body || {}, req.query.force === '1')); } catch (e) { res.status(400).json({ error: e.message }); }
});

module.exports = { router };
