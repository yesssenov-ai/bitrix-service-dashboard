// Глобальные уведомления/бейдж: доступны ЛЮБОМУ авторизованному пользователю
// (не только закупщикам) — бейдж на иконке приложения нужен всем.
const express = require('express');
const router = express.Router();
const { requireAuth } = require('../auth');

// Число невыполненных действий пользователя по всем модулям (для бейджа).
router.get('/pending-count', requireAuth(), async (req, res) => {
  try {
    const bid = req.user && req.user.bitrix_user_id;
    if (!bid) return res.json({ count: 0, breakdown: {}, items: [] });
    res.set('Cache-Control', 'no-store');
    res.json(await require('../pending-actions').pendingForBid(bid));
  } catch (e) {
    console.error('GET /api/notify/pending-count error:', e.message);
    res.status(500).json({ count: 0, error: e.message });
  }
});

// Скрыть уведомление из колокольчика (крестик). Действие в модуле не меняется —
// пропадает только напоминание у этого пользователя.
router.post('/dismiss', requireAuth(), express.json(), async (req, res) => {
  try {
    const bid = req.user && req.user.bitrix_user_id;
    res.json(await require('../procurement-calc').dismissPending(bid, (req.body || {}).key));
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

// Счётчики уведомлений/действий ПО МОДУЛЯМ для бейджей на карточках портала.
// Возвращает карту { CODE: n } — код кладём ТОЛЬКО когда n>0 (карта легко
// расширяется новыми источниками). Каждый модуль считаем в своём try/catch —
// падение одного источника даёт 0, а не рушит весь ответ.
router.get('/module-counts', requireAuth(), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const counts = {};
  const bid = req.user && req.user.bitrix_user_id;
  // PROC — «Закупки»: число действий, за которые отвечает пользователь.
  try {
    if (bid) {
      const { pendingActionsFor } = require('../procurement-calc');
      const proc = await pendingActionsFor(bid);
      const n = (proc && proc.count) || 0;
      if (n > 0) counts.PROC = n;
    }
  } catch (e) { /* best-effort: модуль без источника → 0 */ }
  // MSG — «Мессенджер»: число непрочитанных сообщений (красный счётчик на плитке).
  try {
    if (bid) {
      const n = await require('../pending-actions').msgUnreadForBid(bid);
      if (n > 0) counts.MSG = n;
    }
  } catch (e) { /* best-effort */ }
  // ADM — «Управление»: новые обращения обратной связи (только суперадмину).
  try {
    if (bid) {
      const n = await require('../pending-actions').feedbackNewForBid(bid);
      if (n > 0) counts.ADM = n;
    }
  } catch (e) { /* best-effort */ }
  // Новые источники по другим модулям добавляй здесь по тому же шаблону.
  res.json({ ok: true, counts });
});

// Публичный VAPID-ключ для оформления подписки на пуши.
router.get('/push-key', requireAuth(), (req, res) => {
  const push = require('../push');
  res.json({ enabled: push.enabled(), key: push.enabled() ? push.publicKey() : null });
});

// Сохранить подписку на пуши текущего пользователя.
router.post('/subscribe', requireAuth(), express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const bid = req.user && req.user.bitrix_user_id;
    const sub = (req.body && req.body.subscription) || req.body;
    res.json(await require('../push').saveSubscription(bid, sub));
  } catch (e) {
    console.error('POST /api/notify/subscribe error:', e.message);
    res.status(400).json({ error: e.message });
  }
});

// Отписаться (endpoint).
router.post('/unsubscribe', requireAuth(), express.json({ limit: '64kb' }), async (req, res) => {
  try {
    const endpoint = (req.body && req.body.endpoint) || '';
    res.json(await require('../push').removeSubscription(endpoint));
  } catch (e) {
    console.error('POST /api/notify/unsubscribe error:', e.message);
    res.status(400).json({ error: e.message });
  }
});

// Тест утреннего дайджеста (админ/суперадмин). Без тела — только себе (onlyBid =
// bitrix_user_id вызывающего); { all:true } — всем, как по расписанию.
router.post('/digest-test', requireAuth(['admin', 'superadmin']), express.json(), async (req, res) => {
  try {
    const all = req.body && req.body.all === true;
    const onlyBid = all ? null : (req.user && req.user.bitrix_user_id);
    if (!all && !onlyBid) return res.status(400).json({ ok: false, error: 'У вашей учётки не привязан Bitrix-ID — укажите {all:true} или привяжите ID.' });
    const stat = await require('../morning-digest').sendMorningDigests({ onlyBid });
    res.json({ ok: true, stat });
  } catch (e) {
    console.error('POST /api/notify/digest-test error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Тесты умных триггеров (админ/суперадмин). ?what=warranty|debt|alerts (по умолчанию warranty).
router.post('/triggers-test', requireAuth(['admin', 'superadmin']), express.json(), async (req, res) => {
  try {
    const st = require('../smart-triggers');
    const what = String((req.query && req.query.what) || (req.body && req.body.what) || 'warranty');
    let stat;
    if (what === 'debt') stat = await st.sendDebtWeekly();
    else if (what === 'alerts') stat = await st.checkDebtAlerts();
    else stat = await st.sendWarrantyWeekly();
    res.json({ ok: true, what, stat });
  } catch (e) {
    console.error('POST /api/notify/triggers-test error:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = { router };
