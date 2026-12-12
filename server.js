require('dotenv').config();
const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
// Validate required env at startup
const REQUIRED = ['BITRIX_WEBHOOK','TG_TOKEN','TG_OPS_CHAT','TG_MGT_CHAT','JWT_SECRET','DATABASE_URL','ADMIN_USERNAME','ADMIN_PASSWORD','RESEND_API_KEY'];
for (const key of REQUIRED) {
  if (!process.env[key]) { console.error(`❌ Missing env: ${key}`); process.exit(1); }
}
const { b24, flattenInto } = require('./bitrix');
const { initDB, requireAuth, requirePageAuth, requireModule, requireAnyModule, requireKpPage, auditLog, canEdit, canDelete, pool } = require('./auth');
// Коды плиток Тренинг-центра (6 отдельных модулей, одна страница /tc.html).
const TC_CODES = ['TC', 'TC_WK', 'TC_EQ', 'TC_ST', 'TC_QM', 'TC_AN'];
const { tgMgt, tgOps, tgBoth, notifyNewTicket, notifyOverdueNew } = require('./notifications');
const equipmentRoutes = require('./routes/equipment-routes');
const { USERS, SERVICE_TYPES, COORDINATORS } = require('./constants');
const app = express();
const PORT = process.env.PORT || 3000;
const ENTITY_TYPE_ID = 1058;
const CATEGORY_ID = 11;
// ── Security middleware ────────────────────────────────────────────────────────
app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
}));
// Rate limiting.
// ВАЖНО: ключ лимита — по ПОЛЬЗОВАТЕЛЮ (id из JWT-cookie), а не по IP. Весь офис
// выходит в интернет под одним публичным IP, поэтому привязка к IP превращала
// лимит в общий бюджет «на всех сразу»: при массовом входе (и даже при ~10
// активных — мессенджер опрашивает сервер каждые 3.5с) все упирались в общий
// потолок и ловили 429 («превышено количество…»). Теперь у каждого свой бюджет;
// для неавторизованных запросов — откат на IP.
const _jwtRL = require('jsonwebtoken');
const _ipHelper = (typeof rateLimit.ipKeyGenerator === 'function') ? rateLimit.ipKeyGenerator : null;
function _ipKey(req) { try { return _ipHelper ? _ipHelper(req.ip) : (req.ip || 'ip'); } catch (e) { return req.ip || 'ip'; } }
function userRateKey(req) {
  const raw = req.headers.cookie || '';
  const m = raw.match(/(?:^|;\s*)token=([^;]+)/);
  if (m) {
    try { const p = _jwtRL.verify(decodeURIComponent(m[1]), process.env.JWT_SECRET); if (p && p.userId) return 'u:' + p.userId; } catch (e) { /* невалидный токен → ниже по IP */ }
  }
  return 'ip:' + _ipKey(req);
}
const apiLimiter = rateLimit({
  windowMs: 60000, max: 600,                 // на каждого пользователя в минуту (с запасом на поллинг мессенджера и несколько вкладок)
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: userRateKey,
  skip: (req) => req.path === '/api/health',
  validate: false,
  message: { ok: false, error: 'Слишком много запросов за минуту. Подождите немного и повторите.' },
});
const authLimiter = rateLimit({
  windowMs: 60000, max: 150,                 // вход/2FA: с запасом на массовый вход из офиса под одним IP
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => 'ip:' + _ipKey(req),
  validate: false,
  message: { ok: false, error: 'Слишком много попыток входа. Подождите минуту и попробуйте снова.' },
});
app.use('/api/', apiLimiter);
app.use('/auth/login', authLimiter);
app.use('/auth/totp', authLimiter);
// Крупные загрузки (файлы закупок, ТТН) парсит РОУТ-специфичный express.json
// (45–90 МБ). Глобальный лимит 1 МБ иначе режет их 413-й до роутов — на iOS это
// всплывает как «The string did not match the expected pattern». Пропускаем их.
const _globalJson = express.json({ limit: '1mb' });
const _bigUploadRe = /\/(files|files-batch|ship-close|ship-file|excel-upload|debt\/comments|logx\/import)$/;
app.use((req, res, next) => {
  if (req.method === 'POST' && _bigUploadRe.test(req.path)) return next();
  return _globalJson(req, res, next);
});
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(cookieParser());

// ── Мониторинг: замер каждого запроса (длительность, статус, онлайн-юзеры) ──
const monitoring = require('./monitoring');
app.use((req, res, next) => { const _t = Date.now(); res.on('finish', () => { monitoring.onRequestFinish(req, res, Date.now() - _t); }); next(); });

// ── PWA: делаем дашборд устанавливаемым приложением на телефоне ──────────────
// Патчим res.sendFile так, чтобы в КАЖДУЮ html-страницу (все они отдаются через
// sendFile после проверки авторизации) автоматически подставлялись манифест,
// иконки и регистрация service worker. Правим один раз здесь — не 19 файлов.
const fs = require('fs');
// PWA-основа (манифест, иконки, регистрация SW) — подставляется в КАЖДУЮ страницу.
const PWA_BASE = [
  '<link rel="manifest" href="/manifest.webmanifest">',
  '<meta name="apple-mobile-web-app-capable" content="yes">',
  '<meta name="mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
  '<meta name="apple-mobile-web-app-title" content="ЦУП">',
  '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">',
  "<script>if('serviceWorker' in navigator){addEventListener('load',function(){navigator.serviceWorker.register('/sw.js').catch(function(){})})}</script>",
].join('\n');
// Легаси-тема (тёмная по умолчанию) — ТОЛЬКО для страниц, ещё не переведённых на новую
// дизайн-систему. Переведённые страницы подключают /assets/cup-ui.css и cup-theme.js
// сами (светлая по умолчанию) + свой theme-color, поэтому старую тему им НЕ подставляем,
// иначе два движка темы конфликтуют (тёмная тема переставала работать).
const LEGACY_THEME = [
  '<meta name="theme-color" content="#14171d">',
  "<script>(function(){try{if(localStorage.getItem('pls-theme')==='light')document.documentElement.setAttribute('data-theme','light')}catch(e){}})();</script>",
  '<link rel="stylesheet" href="/assets/theme.css">',
  '<script src="/assets/theme.js" defer></script>',
].join('\n');
// Бейдж на иконке приложения (число действий пользователя) — см. assets/badge.js.
const PWA_BADGE = '<script src="/assets/badge.js" defer></script>';
// ProLab AI — маленькая статичная кнопка-ассистент. Подставляется на КАЖДУЮ страницу
// новой дизайн-системы (кроме входа), чтобы ассистент был доступен везде одинаково.
// Пропускаем, если страница уже подключает pls-ai.js своим тегом (чтобы не задвоить).
const PWA_AI = '<script src="/assets/pls-ai.js?v=18" defer></script>';
// Фирменный фон-орнамент (ою). Добавляет слой #cup-bg (стили в cup-ui.css,
// картинки тема-зависимые). Подставляется на КАЖДУЮ страницу новой дизайн-системы
// (включая вход). Пропускаем, если страница уже подключает cup-bg.js.
const CUP_BG = '<script src="/assets/cup-bg.js" defer></script>';
// Плашка «Вход от имени» — показывается, только если сессия в режиме импersonation
// (/auth/me вернул impersonatedBy). Подставляется на каждую страницу, кроме входа.
const IMP_BAR = '<script src="/assets/impersonation.js?v=1" defer></script>';
// Переиспользуемый индикатор прогресса фоновой синхронизации (SyncBar.run). На
// всех страницах, кроме входа, чтобы любой модуль с фоновым синком мог показать бар.
const SYNC_BAR = '<script src="/assets/sync-bar.js?v=1" defer></script>';
// Кнопка обратной связи «💬» — на всех страницах, кроме входа.
const FEEDBACK = '<script src="/assets/feedback.js?v=1" defer></script>';
// Глобальный поиск + командная палитра (Ctrl+K) «🔍» — на всех страницах, кроме входа.
const SEARCH = '<script src="/assets/search.js?v=1" defer></script>';
// Онбординг-тур + контекстные подсказки «?» — на всех страницах, кроме входа.
const TOUR = '<script src="/assets/tour.js?v=1" defer></script>';
// Мобильная нижняя навигация (app-shell). На всех страницах дизайн-системы,
// кроме входа; видна только на узких экранах (≤640px).
const MOBILE_NAV = '<script src="/assets/cup-mobile.js?v=19" defer></script>';
app.use((req, res, next) => {
  const orig = res.sendFile.bind(res);
  res.sendFile = (fp, opts, cb) => {
    if (typeof fp === 'string' && fp.endsWith('.html')) {
      fs.readFile(fp, 'utf8', (err, html) => {
        if (err) return orig(fp, opts, cb);
        let out = html;
        if (out.includes('</head>') && !out.includes('/manifest.webmanifest')) {
          const usesNewUI = out.includes('/assets/cup-ui.css');  // страница на новой дизайн-системе
          const isLogin = /login\.html$/.test(fp);
          // Справка (help.html) со своей встроенной темой — старую тему НЕ подставляем,
          // иначе два движка темы конфликтуют и нижняя кнопка работает неверно.
          const isSelfThemed = /help\.html$/.test(fp);
          const needAI = usesNewUI && !isLogin && !out.includes('/assets/pls-ai.js');
          const needBG = usesNewUI && !out.includes('/assets/cup-bg.js');
          const needImp = !isLogin && !out.includes('/assets/impersonation.js');
          const needSync = !isLogin && !out.includes('/assets/sync-bar.js');
          const needFb = !isLogin && !out.includes('/assets/feedback.js');
          const needSearch = !isLogin && !out.includes('/assets/search.js');
          const needTour = !isLogin && !out.includes('/assets/tour.js');
          const needMob = usesNewUI && !isLogin && !out.includes('/assets/cup-mobile.js');
          const head = PWA_BASE + '\n' + ((usesNewUI || isSelfThemed) ? '' : LEGACY_THEME + '\n') + PWA_BADGE + '\n' + (needAI ? PWA_AI + '\n' : '') + (needBG ? CUP_BG + '\n' : '') + (needImp ? IMP_BAR + '\n' : '') + (needSync ? SYNC_BAR + '\n' : '') + (needFb ? FEEDBACK + '\n' : '') + (needSearch ? SEARCH + '\n' : '') + (needTour ? TOUR + '\n' : '') + (needMob ? MOBILE_NAV + '\n' : '');
          out = out.replace('</head>', head + '</head>');
        }
        res.set('Content-Type', 'text/html; charset=utf-8');
        res.send(out);
      });
      return;
    }
    return orig(fp, opts, cb);
  };
  next();
});

// ── Page routes — MUST be registered before express.static, or static's
// default file-serving would hand out these pages to anyone, auth or not. ──
// Public-facing subdomains for client-facing forms — no auth, any path.
// Must come before the auth-gated routes below.
app.use((req, res, next) => {
  if (req.hostname === 'service.prolabsupport.kz') {
    return res.sendFile(path.join(__dirname, 'public', 'service-redirect.html'));
  }
  if (req.hostname === 'feedback.prolabsupport.kz') {
    return res.sendFile(path.join(__dirname, 'public', 'feedback-redirect.html'));
  }
  if (req.hostname === 'review.prolabsupport.kz') {
    return res.sendFile(path.join(__dirname, 'public', 'review-redirect.html'));
  }
  next();
});
app.get('/login', (_, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/login.html', (_, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/', requirePageAuth(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'portal.html')));
app.get('/portal.html', requirePageAuth(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'portal.html')));
app.get('/board.html', requirePageAuth(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'board.html')));
app.get('/calendar.html', requirePageAuth(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'calendar.html')));
app.get('/tc.html', requireAnyModule(TC_CODES, ['tc']), (_, res) => res.sendFile(path.join(__dirname, 'public', 'tc.html')));
app.get('/messenger.html', requirePageAuth(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'messenger.html')));
app.get('/knowledge.html', requirePageAuth(['admin']), (_, res) => res.sendFile(path.join(__dirname, 'public', 'knowledge.html')));
// Доступ к модулям — ПО ВЫДАННЫМ ГРАНТАМ (requireModule), а не по роли: кому
// выдан модуль, тот может его открыть (в т.ч. viewer — в режиме просмотра).
// admin видит всё. Роль дальше определяет право правки/удаления внутри модуля.
app.get('/index.html', requireModule('SVC'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/planner.html', requireModule('PLN'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'planner.html')));
app.get('/leaves.html', requireModule('PLN'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'leaves.html')));
app.get('/meetings.html', requireModule('PLN'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'meetings.html')));
app.get('/trips.html', requireModule('PLN'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'trips.html')));
app.get('/equipment-map.html', requireModule('EQP'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'equipment-map.html')));
app.get('/licenses-map.html', requireModule('LIC'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'licenses-map.html')));
app.get('/relations.html', requireModule('REL'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'relations.html')));
app.get('/admin.html', requirePageAuth(['superadmin']), (_, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/mail.html', requireModule('MAIL'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'mail.html')));
app.get('/kp.html', requireKpPage(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'kp.html')));
app.get('/kp-hub.html', requireKpPage(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'kp-hub.html')));
app.get('/kp-service.html', requireModule('KP'), (req, res) => {
  // Подмодуль «Сервис» — только координатор/админ/суперадмин (доступ к самому КП — по гранту).
  if (!['admin', 'superadmin', 'coordinator'].includes(req.user && req.user.role)) return res.redirect('/kp-hub.html');
  res.sendFile(path.join(__dirname, 'public', 'kp-service.html'));
});
app.get('/bonus.html', requireModule('BONUS'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'bonus.html')));
app.get('/stats.html', requireModule('STATS'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'stats.html')));
app.get('/contracts.html', requireModule('CONTR'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'contracts.html')));
app.get('/plansales.html', requireModule('SALE'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'plansales.html')));
app.get('/nct.html', requireModule('NKT'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'nct.html')));
app.get('/meet.html', requirePageAuth(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'meet.html')));
app.get('/kam.html', requireAnyModule(['PROJ'], ['admin', 'superadmin', 'coordinator', 'manager', 'sales', 'sales_head']), (_, res) => res.sendFile(path.join(__dirname, 'public', 'kam.html')));
app.get('/kam-dashboard.html', requireAnyModule(['PROJ'], ['admin', 'superadmin', 'coordinator', 'manager', 'sales', 'sales_head']), (_, res) => res.sendFile(path.join(__dirname, 'public', 'kam-dashboard.html')));
app.get('/kam-status.html', requireAnyModule(['PROJ'], ['admin', 'superadmin', 'coordinator', 'manager', 'sales', 'sales_head']), (_, res) => res.sendFile(path.join(__dirname, 'public', 'kam-status.html')));
app.get('/projects.html', requireModule('PROJ'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'projects.html')));
app.get('/logistics.html', requireModule('LOG'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'logistics.html')));
// Прежний модуль логистики (самолёт, вехи) — переименован в «Logistics», только админам.
app.get('/logistics-legacy.html', requirePageAuth(['admin']), (_, res) => res.sendFile(path.join(__dirname, 'public', 'logistics-legacy.html')));
app.get('/operational.html', requireModule('OPS'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'operational.html')));
app.get('/procurement.html', requireModule('PROC'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'procurement.html')));
app.get('/campaigns.html', requireModule('CAM'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'campaigns.html')));
app.get('/finance-debt.html', requireModule('DEBT'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'finance-debt.html')));
app.get('/finance-stock.html', requireModule('STOCK'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'finance-stock.html')));
app.get('/finance-quality.html', requireModule('QUALITY'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'finance-quality.html')));
app.get('/finance-advances.html', requireModule('ADV'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'finance-advances.html')));
app.get('/finance-cashflow.html', requireModule('CASHFLOW'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'finance-cashflow.html')));
app.get('/companies.html', requireModule('CMP'), (_, res) => res.sendFile(path.join(__dirname, 'public', 'companies.html')));
app.get('/cup-admin.html', requirePageAuth(['superadmin']), (_, res) => res.sendFile(path.join(__dirname, 'public', 'cup-admin.html')));
app.get('/account.html', requirePageAuth(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'account.html')));
// Справка (руководство пользователя) — доступна всем залогиненным.
app.get('/help.html', requirePageAuth(), (_, res) => res.sendFile(path.join(__dirname, 'public', 'help.html')));
// Мониторинг системы — только суперадмины.
app.get('/monitoring.html', requirePageAuth(['superadmin']), (_, res) => res.sendFile(path.join(__dirname, 'public', 'monitoring.html')));
// `index:false` — without this, static would auto-serve public/index.html
// for "/" and silently undo everything above.
app.use(express.static(path.join(__dirname, 'public'), { index: false }));
// ── Routes ────────────────────────────────────────────────────────────────────
app.use('/auth', require('./routes/auth-routes'));
app.use('/admin', require('./routes/admin-routes'));
app.use('/api/account', require('./routes/account-routes'));
app.use('/tg', require('./routes/tg-routes'));   // вебхук Telegram (проверка секрета внутри)
app.use('/google', require('./routes/google-routes')); // подключение личной почты Google (OAuth, только чтение)
equipmentRoutes.setB24(b24);
app.use('/equipment', equipmentRoutes.router);
app.use('/licenses', require('./routes/licenses-routes'));
app.use('/api/planner', require('./routes/planner-routes').router);
app.use('/api/mail', require('./routes/mail-routes').router);
app.use('/api/kp', require('./routes/kp-routes').router);
app.use('/api/kp-service', require('./routes/kp-service-routes').router);
app.use('/api/bonus', require('./routes/bonus-routes').router);
app.use('/api/stats', require('./routes/stats-routes').router);
app.use('/api/contracts', require('./routes/contracts-routes').router);
app.use('/api/plansales', require('./routes/plansales-routes').router);
app.use('/api/nct', require('./routes/nct-routes').router);
app.use('/api/projects', require('./routes/projects-routes').router);
app.use('/api/kam', require('./routes/kam-routes').router);
app.use('/api/meet', require('./routes/meet-routes').router);
app.use('/api/feedback', require('./routes/feedback-routes').router);
app.use('/api/myday', require('./routes/myday-routes').router);
app.use('/api/search', require('./routes/search-routes').router);
app.use('/api/board', require('./routes/board-routes').router);
app.use('/api/calendar', require('./routes/calendar-routes').router);
app.use('/api/msg', require('./routes/messenger-routes').router);
app.use('/api/kb', require('./routes/knowledge-routes').router);
app.use('/api/plsai', require('./routes/plsai-routes').router);
app.use('/api/logistics', require('./routes/logistics-routes').router);
app.use('/api/logx', require('./routes/logx-routes').router); // новый модуль «Логистика»
app.use('/api/operational', require('./routes/operational-routes').router);
app.use('/api/procurement', require('./routes/procurement-routes').router);
app.use('/api/campaigns', require('./routes/campaigns-routes').router);
app.use('/api/finance', require('./routes/finance-routes').router);
app.use('/api/companies', require('./routes/companies-routes').router);
app.use('/api/notify', require('./routes/notify-routes').router);
app.use('/api/monitoring', require('./routes/monitoring-routes').router);
app.use('/api/tc', require('./routes/tc-routes').router);
const { router: relationsRouter, handleBitrixWebhook } = require('./routes/relations-routes');
app.use('/relations', relationsRouter);
app.post('/webhook/bitrix-update', express.urlencoded({ extended: true }), handleBitrixWebhook);
app.get('/api/health', (_, res) => res.json({ ok: true, ts: new Date().toISOString() }));
// ── Config ────────────────────────────────────────────────────────────────────
const STAGES = {
  'DT1058_11:UC_N8RQ0V': { name:'Заявки клиентов',      color:'#468ee5', order:0, active:true },
  'DT1058_11:NEW':        { name:'Необработанные',       color:'#22B9FF', order:1, active:true },
  'DT1058_11:PREPARATION':{ name:'Досбор / Назначение',  color:'#88B9FF', order:2, active:true },
  'DT1058_11:CLIENT':     { name:'Заявка в работе',      color:'#10e5fc', order:3, active:true },
  'DT1058_11:1':          { name:'Срочная в работе',     color:'#FF6B35', order:4, active:true },
  'DT1058_11:2':          { name:'Заявка на обучение',   color:'#9B59B6', order:5, active:true },
  'DT1058_11:3':          { name:'Заявка исполнена',     color:'#55D0E0', order:6, active:true },
  'DT1058_11:4':          { name:'Претензия',            color:'#FF5752', order:7, active:true },
  'DT1058_11:SUCCESS':    { name:'Заявка закрыта',       color:'#00C851', order:8, active:false },
  'DT1058_11:FAIL':       { name:'Заявка отменена',      color:'#ff4444', order:9, active:false },
};
const COORDINATOR_STAGES = new Set(['DT1058_11:NEW','DT1058_11:PREPARATION']);
const URGENCY_MAP = {'1809':'Срочная','1810':'Не срочная','1811':'Обучение ТЦ'};
const NEW_ENTRY_STAGES = ['DT1058_11:UC_N8RQ0V','DT1058_11:NEW'];
const PRESET_SVC = {
  tickets: new Set(['619']),
  docs: new Set(['402','111']),
  obligations: new Set(['103','104','105','106','108','109','110','114']),
};
// "E-mail (CRM форма)" — client email captured when the CRM webform is
// submitted. Confirmed via find-ticket-email-field.js against ticket #1701.
const CLIENT_EMAIL_FIELD = 'ufCrm8_1766050253061';
function enrichItem(t) {
  const uid = t.assignedById;
  const userName = USERS[uid] || `Пользователь ${uid}`;
  const isCoordUser = COORDINATORS.has(uid);
  const isCoordStage = COORDINATOR_STAGES.has(t.stageId);
  const svcIds = Array.isArray(t.ufCrm8_1744300223)
    ? t.ufCrm8_1744300223.map(String)
    : t.ufCrm8_1744300223 ? [String(t.ufCrm8_1744300223)] : [];
  const clientEmailRaw = t[CLIENT_EMAIL_FIELD];
  const clientEmail = Array.isArray(clientEmailRaw) ? (clientEmailRaw[0] || null) : (clientEmailRaw || null);
  return {
    id: t.id,
    title: t.title || '—',
    stageId: t.stageId,
    stageName: STAGES[t.stageId]?.name || t.stageId,
    stageColor: STAGES[t.stageId]?.color || '#ccc',
    isActive: STAGES[t.stageId]?.active ?? true,
    createdTime: t.createdTime,
    urgency: URGENCY_MAP[t.ufCrm8_1732856252874] || null,
    isOverdue: t.ufCrm8_1732856215147 === '1807',
    coordinator: isCoordUser ? userName : null,
    engineer: (!isCoordUser && !isCoordStage) ? userName : null,
    serviceTypes: svcIds.map(id => SERVICE_TYPES[id] || `Тип ${id}`),
    serviceTypeIds: svcIds,
    description: t.ufCrm8_1760688207256 || t.ufCrm8_1732855669306 || null,
    comment: t.ufCrm8_1732856926809 || null,
    movedTime: t.movedTime || null,
    daysOnStage: t.movedTime ? Math.floor((Date.now() - new Date(t.movedTime)) / 86400000) : null,
    clientEmail,
    bitrixUrl: `https://crm.prolabsupport.kz/crm/type/${ENTITY_TYPE_ID}/details/${t.id}/`,
  };
}
// ── GET /api/tickets ──────────────────────────────────────────────────────────
app.get('/api/tickets', requireAuth(), async (req, res) => {
  try {
    const { urgent, overdue, search, engineer, coordinator, serviceType, presetSvcTypes, stageFilter } = req.query;
    const filter = { categoryId: CATEGORY_ID };
    filter.stageId = Object.entries(STAGES).filter(([,v]) => v.active).map(([k]) => k);
    if (stageFilter && stageFilter !== 'all') filter.stageId = [stageFilter];
    if (urgent && urgent !== 'all') filter['ufCrm8_1732856252874'] = urgent;
    if (overdue === 'yes') filter['ufCrm8_1732856215147'] = '1807';
    if (serviceType && serviceType !== 'all') filter['ufCrm8_1744300223'] = serviceType;
    let items = [], start = 0, total = Infinity;
    while (items.length < Math.min(total, 500)) {
      const data = await b24('crm.item.list', {
        entityTypeId: ENTITY_TYPE_ID, filter,
        select: ['id','title','stageId','createdTime','assignedById',
          'ufCrm8_1744300223','ufCrm8_1732856252874','ufCrm8_1732856215147',
          'ufCrm8_1760688207256','ufCrm8_1732855669306','ufCrm8_1732856926809','movedTime',
          CLIENT_EMAIL_FIELD],
        order: { createdTime: 'DESC' }, start,
      });
      if (!data.result?.items?.length) break;
      items = items.concat(data.result.items);
      total = data.total ?? items.length;
      start = items.length;
      if (!data.next || items.length >= total) break;
    }
    const engineerSet = new Set(), coordSet = new Set();
    let enriched = items.map(t => {
      const e = enrichItem(t);
      if (e.engineer) engineerSet.add(e.engineer);
      if (e.coordinator) coordSet.add(e.coordinator);
      return e;
    });
    if (engineer && engineer !== 'all') enriched = enriched.filter(t => t.engineer === engineer);
    if (coordinator && coordinator !== 'all') enriched = enriched.filter(t => t.coordinator === coordinator);
    if (presetSvcTypes && presetSvcTypes !== '') {
      const allowed = new Set(presetSvcTypes.split(',').map(s => s.trim()));
      enriched = enriched.filter(t => t.serviceTypeIds.some(id => allowed.has(id)));
    }
    if (search?.trim()) {
      const q = search.toLowerCase();
      enriched = enriched.filter(t =>
        (t.title||'').toLowerCase().includes(q) ||
        (t.description||'').toLowerCase().includes(q) ||
        (t.engineer||'').toLowerCase().includes(q) ||
        (t.coordinator||'').toLowerCase().includes(q)
      );
    }
    const allEnriched = items.map(t => enrichItem(t));
    const presetCounts = { all: allEnriched.length };
    for (const [key, svcSet] of Object.entries(PRESET_SVC)) {
      presetCounts[key] = allEnriched.filter(t => t.serviceTypeIds.some(id => svcSet.has(id))).length;
    }
    presetCounts.overdue = allEnriched.filter(t => t.isOverdue).length;
    const stats = {
      total: enriched.length,
      urgent: enriched.filter(t => t.urgency === 'Срочная').length,
      overdue: enriched.filter(t => t.isOverdue).length,
      byStage: Object.fromEntries(Object.entries(STAGES).map(([sid, cfg]) => [
        sid, { name: cfg.name, color: cfg.color, count: enriched.filter(t => t.stageId === sid).length }
      ])),
    };
    res.json({
      ok: true, items: enriched, stats, stages: STAGES,
      engineers: [...engineerSet].sort(),
      coordinators: [...coordSet].sort(),
      serviceTypes: SERVICE_TYPES,
      presetCounts,
      currentUser: { role: req.user.role, engineerName: req.user.engineer_name, displayName: req.user.display_name },
    });
  } catch(err) {
    console.error('/api/tickets error:', err.message);
    res.status(500).json({ ok: false, error: 'Внутренняя ошибка сервера' });
  }
});
// ── POST /api/comment ─────────────────────────────────────────────────────────
// ── Переписка с клиентом (Написать клиенту) ────────────────────────────────
app.post('/api/settings/app-password', requireAuth(['admin','coordinator','engineer']), async (req, res) => {
  try {
    const { appPassword } = req.body;
    if (!appPassword) return res.status(400).json({ ok: false, error: 'Пароль не указан' });
    const { encrypt } = require('./crypto-helper');
    await pool.query('UPDATE ticketsmodule_users SET smtp_app_password_encrypted=$1 WHERE id=$2', [encrypt(appPassword), req.user.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error('/api/settings/app-password error:', e.message);
    res.status(500).json({ ok: false, error: 'Внутренняя ошибка сервера' });
  }
});
app.get('/api/settings/app-password/status', requireAuth(['admin','coordinator','engineer']), async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT smtp_app_password_encrypted IS NOT NULL AS configured, job_title, mobile_phone FROM ticketsmodule_users WHERE id=$1', [req.user.id]);
    res.json({ configured: rows[0]?.configured || false, jobTitle: rows[0]?.job_title || '', mobilePhone: rows[0]?.mobile_phone || '' });
  } catch (e) {
    res.status(500).json({ configured: false });
  }
});
app.post('/api/settings/signature', requireAuth(['admin','coordinator','engineer']), async (req, res) => {
  try {
    const { jobTitle, mobilePhone } = req.body;
    await pool.query('UPDATE ticketsmodule_users SET job_title=$1, mobile_phone=$2 WHERE id=$3', [jobTitle || null, mobilePhone || null, req.user.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error('/api/settings/signature error:', e.message);
    res.status(500).json({ ok: false, error: 'Внутренняя ошибка сервера' });
  }
});
app.post('/api/ticket-email/send', requireAuth(['admin','coordinator','engineer','manager','logist']), async (req, res) => {
  try {
    const { ticketId, to, cc, subject, bodyHtml } = req.body;
    if (!ticketId || !to || !subject || !bodyHtml) return res.status(400).json({ ok: false, error: 'Заполните все поля' });
    if (!req.user.username.includes('@')) return res.status(400).json({ ok: false, error: 'Ваш логин должен быть корпоративной почтой для отправки писем' });
    const { sendTicketEmail } = require('./ticket-mail');
    await sendTicketEmail({
      ticketId, engineerUserId: req.user.id, engineerEmail: req.user.username,
      engineerName: req.user.display_name, to, cc, subject, bodyHtml,
    });
    await b24('crm.timeline.comment.add', {
      fields: { ENTITY_ID: ticketId, ENTITY_TYPE: 'dynamic_1058', COMMENT: `📧 ${req.user.display_name} → ${to}\n${subject}\n\n${bodyHtml}` }
    }).catch(() => {});
    await auditLog(req.user.id, req.user.username, 'CLIENT_EMAIL_SENT', ticketId, { to, subject }, req.headers['x-forwarded-for'] || req.ip, req.headers['user-agent']);
    res.json({ ok: true });
  } catch (e) {
    console.error('/api/ticket-email/send error:', e.message);
    res.status(500).json({ ok: false, error: e.message || 'Не удалось отправить письмо' });
  }
});
app.post('/api/ticket-email/poll-now', requireAuth(['admin','coordinator','engineer','manager','logist']), async (req, res) => {
  try {
    const { pollTicketMailbox } = require('./ticket-mail-poller');
    await pollTicketMailbox();
    res.json({ ok: true });
  } catch (e) {
    console.error('/api/ticket-email/poll-now error:', e.message);
    res.status(500).json({ ok: false, error: 'Не удалось проверить почту' });
  }
});
app.get('/api/ticket-email/:ticketId', requireAuth(['admin','coordinator','engineer','manager','logist','viewer']), async (req, res) => {
  try {
    const { getTicketEmails } = require('./ticket-mail');
    const emails = await getTicketEmails(req.params.ticketId);
    res.json({ emails });
  } catch (e) {
    console.error('/api/ticket-email/:ticketId error:', e.message);
    res.status(500).json({ emails: [] });
  }
});
app.post('/api/comment', requireAuth(['admin','coordinator','engineer','manager','logist']), async (req, res) => {
  try {
    const { ticketId, comment, stageId, engineerId, sendTg } = req.body;
    if (!ticketId) return res.status(400).json({ ok: false, error: 'Не указан ID заявки' });
    const authorName = req.user.display_name;
    const ip = req.headers['x-forwarded-for'] || req.ip;
    if (req.user.role === 'engineer') {
      const data = await b24('crm.item.get', { entityTypeId: ENTITY_TYPE_ID, id: ticketId });
      const t = enrichItem(data.result?.item || {});
      if (!canEdit(req.user, t)) return res.status(403).json({ ok: false, error: 'Нет прав на редактирование этой заявки' });
    }
    const fields = {};
    if (comment) fields['ufCrm8_1732856926809'] = comment;
    if (stageId) fields.stageId = stageId;
    if (engineerId) fields.assignedById = engineerId;
    if (Object.keys(fields).length > 0) {
      await b24('crm.item.update', { entityTypeId: ENTITY_TYPE_ID, id: ticketId, fields });
    }
    if (comment) {
      await b24('crm.timeline.comment.add', {
        fields: { ENTITY_ID: ticketId, ENTITY_TYPE: 'dynamic_1058', COMMENT: `💬 ${authorName}: ${comment}` }
      }).catch(() => {});
    }
    if (comment) await auditLog(req.user.id, req.user.username, 'COMMENT_ADDED', ticketId, { comment: comment.slice(0,100) }, ip, req.headers['user-agent']);
    if (stageId) await auditLog(req.user.id, req.user.username, 'STAGE_CHANGED', ticketId, { to: STAGES[stageId]?.name || stageId }, ip, req.headers['user-agent']);
    if (engineerId) await auditLog(req.user.id, req.user.username, 'ENGINEER_ASSIGNED', ticketId, { engineer: USERS[engineerId] || engineerId }, ip, req.headers['user-agent']);
    if (sendTg !== false) {
      const data = await b24('crm.item.get', { entityTypeId: ENTITY_TYPE_ID, id: ticketId })
        .catch(() => ({ result: { item: { id: ticketId, title: '', stageId: '' } } }));
      const t = enrichItem(data.result?.item || { id: ticketId, title: '', stageId: '' });
      const cleanTitle = (t.title||'').replace(/^[-\s–—]+/,'').replace(/[-\s–—]+$/,'').trim() || `Заявка #${ticketId}`;
      const sc = stageId ? `\n📌 Стадия → <b>${STAGES[stageId]?.name || stageId}</b>` : '';
      const ec = engineerId ? `\n👤 Инженер → <b>${USERS[engineerId] || engineerId}</b>` : '';
      const cc = comment ? `\n💬 <b>${authorName}:</b> ${comment}` : '';
      await tgBoth(`✏️ <b>Обновление заявки #${ticketId}</b>\n📋 ${cleanTitle}${sc}${ec}${cc}\n🔗 <a href="${t.bitrixUrl}">Открыть в Битрикс24</a>`);
    }
    res.json({ ok: true });
  } catch(err) {
    console.error('/api/comment error:', err.message);
    res.status(500).json({ ok: false, error: 'Внутренняя ошибка сервера' });
  }
});
// ── POST /api/remind ──────────────────────────────────────────────────────────
app.post('/api/remind', requireAuth(['admin','coordinator','manager','logist']), async (req, res) => {
  try {
    const { ticketId, message, delayMinutes, targetChat, sendTg } = req.body;
    if (!ticketId) return res.status(400).json({ ok: false, error: 'Не указан ID заявки' });
    const authorName = req.user.display_name;
    const ip = req.headers['x-forwarded-for'] || req.ip;
    const data = await b24('crm.item.get', { entityTypeId: ENTITY_TYPE_ID, id: ticketId })
      .catch(() => ({ result: { item: { id: ticketId, title: '', stageId: '' } } }));
    const t = enrichItem(data.result?.item || { id: ticketId, title: '', stageId: '' });
    const cleanTitle = (t.title||'').replace(/^[-\s–—]+/,'').replace(/[-\s–—]+$/,'').trim() || `Заявка #${ticketId}`;
    const sendReminder = async () => {
      const tgText = `🔔 <b>Напоминание по заявке #${ticketId}</b>\n📋 ${cleanTitle}\n${message ? `📝 ${message}\n` : ''}👤 От: ${authorName}\n🔗 <a href="${t.bitrixUrl}">Открыть в Битрикс24</a>`;
      if (targetChat === 'mgt') await tgMgt(tgText);
      else if (targetChat === 'both') await tgBoth(tgText);
      else await tgOps(tgText);
    };
    const delay = Math.max(0, Math.min(parseInt(delayMinutes) || 0, 1440)) * 60000;
    if (delay > 0) setTimeout(sendReminder, delay);
    else if (sendTg !== false) await sendReminder();
    await auditLog(req.user.id, req.user.username, 'REMIND_SENT', ticketId, { delay: delayMinutes, chat: targetChat }, ip, req.headers['user-agent']);
    res.json({ ok: true, scheduledIn: delay / 60000 });
  } catch(err) {
    console.error('/api/remind error:', err.message);
    res.status(500).json({ ok: false, error: 'Внутренняя ошибка сервера' });
  }
});
// ── POST /api/task ────────────────────────────────────────────────────────────
app.post('/api/task', requireAuth(['admin','coordinator','manager','logist']), async (req, res) => {
  try {
    const { ticketId, taskTitle, taskDesc, responsibleId, deadline, sendTg } = req.body;
    if (!ticketId) return res.status(400).json({ ok: false, error: 'Не указан ID заявки' });
    const authorName = req.user.display_name;
    const ip = req.headers['x-forwarded-for'] || req.ip;
    const data = await b24('crm.item.get', { entityTypeId: ENTITY_TYPE_ID, id: ticketId })
      .catch(() => ({ result: { item: { id: ticketId, title: '', stageId: '' } } }));
    const t = enrichItem(data.result?.item || { id: ticketId, title: '', stageId: '' });
    const cleanTitle = (t.title||'').replace(/^[-\s–—]+/,'').replace(/[-\s–—]+$/,'').trim() || `Заявка #${ticketId}`;
    const taskData = await b24('tasks.task.add', { fields: {
      TITLE: taskTitle || cleanTitle.slice(0, 100),
      DESCRIPTION: taskDesc || '',
      RESPONSIBLE_ID: responsibleId || 26,
      DEADLINE: deadline || '',
      UF_CRM_TASK: [`D_${ENTITY_TYPE_ID}_${ticketId}`],
    }});
    const taskId = taskData.result?.task?.id;
    await auditLog(req.user.id, req.user.username, 'TASK_CREATED', ticketId, { taskId, taskTitle, responsibleId: USERS[responsibleId] || responsibleId }, ip, req.headers['user-agent']);
    if (sendTg !== false) {
      await tgBoth(`📋 <b>Создана задача в Битрикс24</b>\n🎫 Заявка #${ticketId}: ${cleanTitle}\n📝 ${taskTitle || 'Без названия'}\n${deadline ? `⏰ Дедлайн: ${new Date(deadline).toLocaleDateString('ru')}\n` : ''}👤 Ответственный: ${USERS[responsibleId] || '—'}\n👤 Создал: ${authorName}\n🔗 <a href="${t.bitrixUrl}">Открыть заявку</a>`);
    }
    res.json({ ok: true, taskId });
  } catch(err) {
    console.error('/api/task error:', err.message);
    res.status(500).json({ ok: false, error: 'Внутренняя ошибка сервера' });
  }
});
// ── GET /api/users ────────────────────────────────────────────────────────────
app.get('/api/users', requireAuth(), (_, res) => {
  const engineers = Object.entries(USERS)
    .filter(([id]) => !COORDINATORS.has(Number(id)) && Number(id) > 10)
    .map(([id, name]) => ({ id: Number(id), name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  res.json({ ok: true, users: engineers, coordinators: [...COORDINATORS].map(id => ({ id, name: USERS[id] })) });
});
// GET /api/portal/my-access — which ЦУП modules the current user can see.
// Строгий режим: сотрудник видит ТОЛЬКО модули, явно выданные администратором
// («Доступ к модулям»), независимо от роли. Роль больше не даёт модули по умолчанию.
// Админ видит всё. Связка с Bitrix — по полю bitrix_user_id из карточки (надёжно),
// с фолбэком на совпадение по имени для старых учёток без явной привязки.
app.get('/api/portal/my-access', requireAuth(), async (req, res) => {
  try {
    if (req.user.role === 'admin' || req.user.role === 'superadmin') return res.json({ ok: true, admin: true });
    // Роль «тренинг-центр»: видит ровно плитки матрицы ТЦ (constants.TC_TILE_CODES),
    // без привязки к Bitrix и таблице грантов. Пять финансовых модулей сюда не входят.
    if (req.user.role === 'tc') return res.json({ ok: true, enforced: true, modules: require('./constants').TC_TILE_CODES.slice() });
    let bitrixUserId = req.user.bitrix_user_id || null;
    if (!bitrixUserId && req.user.engineer_name) {
      const found = Object.entries(USERS).find(([, name]) => name === req.user.engineer_name);
      if (found) bitrixUserId = parseInt(found[0], 10);
    }
    if (!bitrixUserId) return res.json({ ok: true, enforced: true, modules: [] });
    const { rows } = await pool.query('SELECT modules FROM ticketsmodule_module_access WHERE bitrix_user_id=$1', [bitrixUserId]);
    const modules = rows.length ? (rows[0].modules || []) : [];
    res.json({ ok: true, enforced: true, modules });
  } catch (e) {
    console.error('GET /api/portal/my-access error:', e.message);
    // Строгий режим: при ошибке не раскрываем лишнего — только личный кабинет.
    res.json({ ok: true, enforced: true, modules: [] });
  }
});

// ── Блок «Сегодня в компании» на главной портала ──────────────────────────────
const portalToday = require('./portal-today');
app.get('/api/portal/today', requireAuth(), async (req, res) => {
  try {
    const data = await portalToday.build(pool, new Date());
    res.json(Object.assign({ ok: true }, data));
  } catch (e) {
    console.error('GET /api/portal/today error:', e.message);
    res.json({ ok: true, birthdays: { today: [], upcoming: [] }, onThisDay: [], absences: [], pulse: {}, fact: '' });
  }
});
// ── Персонализация: учёт открытий модулей (блок «Часто») ─────────────────────
app.post('/api/portal/track-module', requireAuth(), express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const code = String((req.body && req.body.code) || '').trim().slice(0, 32);
    if (!code || !/^[A-Za-z0-9_]+$/.test(code)) return res.json({ ok: false });
    await pool.query(
      `INSERT INTO ticketsmodule_module_usage (user_id, code, hits, last_at)
       VALUES ($1, $2, 1, NOW())
       ON CONFLICT (user_id, code) DO UPDATE
         SET hits = ticketsmodule_module_usage.hits + 1, last_at = NOW()`,
      [req.user.id, code]);
    res.json({ ok: true });
  } catch (e) { res.json({ ok: false }); }
});
// Топ-модули пользователя (для блока «Часто» в мобильном «Все разделы»).
app.get('/api/portal/my-top-modules', requireAuth(), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT code FROM ticketsmodule_module_usage WHERE user_id=$1 AND hits>0 ORDER BY hits DESC, last_at DESC LIMIT 8',
      [req.user.id]);
    res.json({ ok: true, items: rows.map(r => r.code) });
  } catch (e) { res.json({ ok: true, items: [] }); }
});
// Дебаг смарт-процесса «Командировки» — сверить поля дат/сотрудника на реальных данных.
app.get('/api/portal/trips-debug', requireAuth(['admin', 'superadmin']), async (req, res) => {
  try { res.json(Object.assign({ ok: true }, await portalToday.tripsDebug())); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// Отсутствия компании: список (все авторизованные), правка — админ.
app.get('/api/portal/absences', requireAuth(), async (req, res) => {
  try { const { rows } = await pool.query('SELECT * FROM ticketsmodule_portal_absences ORDER BY from_date DESC, id DESC');
    res.json({ ok: true, items: rows }); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/portal/absences', requireAuth(['admin', 'superadmin']), express.json({ limit: '256kb' }), async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 200);
    if (!name) return res.status(400).json({ ok: false, error: 'Укажите сотрудника' });
    const kind = ['vacation', 'trip', 'sick'].includes(b.kind) ? b.kind : 'vacation';
    const by = String(req.user.display_name || req.user.username || '').slice(0, 100);
    const { rows } = await pool.query(
      `INSERT INTO ticketsmodule_portal_absences (name, kind, from_date, to_date, note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [name, kind, String(b.from_date || '').slice(0, 10), String(b.to_date || '').slice(0, 10), String(b.note || '').slice(0, 500), by]);
    res.json({ ok: true, item: rows[0] });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.delete('/api/portal/absences/:id(\\d+)', requireAuth(['admin', 'superadmin']), async (req, res) => {
  try { await pool.query('DELETE FROM ticketsmodule_portal_absences WHERE id=$1', [req.params.id]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── SPA fallback — must be LAST ───────────────────────────────────────────────
app.get('*', requirePageAuth(), (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'portal.html'));
});
// ── Background: check new & overdue tickets (single interval) ─────────────────
const notifiedNewTickets = new Set();
let lastKnownTicketIds = new Set();
let isFirstLoad = true;
async function fetchEntryStageTickets() {
  const enriched = [];
  for (const stageId of NEW_ENTRY_STAGES) {
    const data = await b24('crm.item.list', {
      entityTypeId: ENTITY_TYPE_ID,
      filter: { categoryId: CATEGORY_ID, stageId },
      select: ['id','title','stageId','createdTime','movedTime','assignedById',
        'ufCrm8_1744300223','ufCrm8_1732856252874','ufCrm8_1732856215147','ufCrm8_1760688207256'],
      order: { createdTime: 'DESC' },
      start: 0,
    });
    enriched.push(...(data.result?.items || []).map(t => enrichItem(t)));
  }
  return enriched;
}
async function checkNewAndOverdue() {
  try {
    const enriched = await fetchEntryStageTickets();
    const currentIds = new Set(enriched.map(t => t.id));
    if (!isFirstLoad) {
      for (const t of enriched) {
        if (!lastKnownTicketIds.has(t.id) && !notifiedNewTickets.has(t.id)) {
          notifiedNewTickets.add(t.id);
          await notifyNewTicket(t);
        }
      }
      // Clean up IDs that are no longer in entry stages (safe to remove)
      for (const id of notifiedNewTickets) {
        if (!currentIds.has(id)) notifiedNewTickets.delete(id);
      }
    } else {
      enriched.forEach(t => notifiedNewTickets.add(t.id));
      isFirstLoad = false;
    }
    lastKnownTicketIds = currentIds;
    // Clean DB: remove tickets that left entry stages
    if (currentIds.size > 0) {
      const ids = [...currentIds];
      await pool.query(
        `DELETE FROM ticketsmodule_notified_overdue WHERE ticket_id NOT IN (${ids.map((_,i) => `$${i+1}`).join(',')})`,
        ids
      ).catch(() => {});
    } else {
      await pool.query('DELETE FROM ticketsmodule_notified_overdue').catch(() => {});
    }
    // Overdue: notify only once (persisted in DB)
    const EIGHT_HOURS = 8 * 60 * 60 * 1000;
    const newlyOverdue = [];
    for (const t of enriched) {
      if (!t.movedTime || (Date.now() - new Date(t.movedTime)) <= EIGHT_HOURS) continue;
      const exists = await pool.query('SELECT 1 FROM ticketsmodule_notified_overdue WHERE ticket_id=$1', [t.id]);
      if (exists.rows.length === 0) newlyOverdue.push(t);
    }
    if (newlyOverdue.length > 0) {
      for (const t of newlyOverdue) {
        await pool.query('INSERT INTO ticketsmodule_notified_overdue (ticket_id) VALUES ($1) ON CONFLICT DO NOTHING', [t.id]);
      }
      await notifyOverdueNew(newlyOverdue);
    }
  } catch(e) {
    console.error('checkNewAndOverdue error:', e.message);
  }
}
// ── Start ─────────────────────────────────────────────────────────────────────
initDB().then(() => {
  app.listen(PORT, () => {
    console.log(`✅ Dashboard running on port ${PORT}`);
    // Глобально дозагружаем справочник сотрудников из Bitrix (чинит «#49/#66/#92»
    // во ВСЕХ модулях сразу — Логистика, Контракты, Реализация и т.д.).
    const { hydrateUsers } = require('./constants');
    setTimeout(() => hydrateUsers().catch(e => console.error('hydrateUsers boot error:', e.message)), 3000);
    // Мониторинг: семплер метрик раз в минуту (лёгкая запись для истории/графиков).
    monitoring.startSampler(pool);
    // Single interval: check new tickets every 30 min + overdue every run
    checkNewAndOverdue();
    setInterval(checkNewAndOverdue, 30 * 60 * 1000);
    // USD/KZT exchange rate — refresh once on boot, then daily. Bonus
    // calculations read from the cache this keeps warm.
    const { refreshDailyRate } = require('./nbrk-exchange-rate');
    setTimeout(() => refreshDailyRate(), 5000);
    setInterval(() => refreshDailyRate(), 24 * 60 * 60 * 1000);
    // Статистика deals cache — полная сверка идёт НОЧЬЮ в 01:00 по Кызылорде
    // (в ночном блоке ниже, сразу после операционной сверки, чтобы не грузить
    // Битрикс двумя тяжёлыми прогонами одновременно). Живые точечные апдейты —
    // через тот же вебхук ONCRMDEALADD/UPDATE.
    const { fullSync: fullSyncStatsDeals } = require('./stats-sync');
    // Операционный модуль «Реализация»: кэш сделок исполнительной фазы. Один
    // полный прогон при старте (наполнить кэш после деплоя), затем ночная
    // сверка в 01:00 по Кызылорде (UTC+5) = 20:00 UTC. Живые точечные апдейты
    // приходят через вебхук ONCRMDEALADD/UPDATE (см. relations-routes).
    const { fullSync: operationalFullSync, isSyncing: opIsSyncing } = require('./operational-sync');
    const { getSyncMeta: getOpSyncMeta } = require('./operational');
    // Boot: быстрый прогон БЕЗ автоматизаций — данные по сделкам коммитятся быстро
    // (не зависнет на медленном пересчёте автоматизаций, если контейнер передеплоят).
    // Полный пересчёт с автоматизациями делает ночной прогон.
    setTimeout(() => operationalFullSync({ source: 'boot', withAutomation: false }).catch(e => console.error('operational boot sync error:', e.message)), 20000);
    // Разовый бэкофилл ветки «подбор → закупка» + прогрев кэша деталей.
    // Сначала (один раз) проставляем parentId1058 у уже созданных авто-закупок,
    // затем пересобираем детали, если кэш пуст ИЛИ бэкофилл что-то поменял —
    // чтобы вложенность подбор→закупка сразу попала в кэш. Дальше кэш деталей
    // держат ночной (01:00) и утренний вторничный (09:00) прогоны.
    setTimeout(async () => {
      try {
        let changed = false;
        try {
          const bf = await require('./procurement-calc').backfillServiceParent();
          changed = !!(bf && bf.ok > 0);
        } catch (e) { console.error('procurement backfill parentId1058 error:', e.message); }
        // Прогрев нужен, если детали: (а) вообще отсутствуют, (б) собраны НЕ для всех
        // сделок доски, (в) СТАРШЕ последней синхронизации доски, (г) бэкофилл поменял
        // привязки, или (д) поменялась ВЕРСИЯ логики сборки деталей (DETAIL_BUILD_VERSION
        // ниже) — тогда пересобираем разово, чтобы новые правила (напр. ветка закупок)
        // сразу попали в кэш, не дожидаясь ночи.
        const DETAIL_BUILD_VERSION = 2; // ↑ бампать при изменении логики сборки деталей
        await pool.query('ALTER TABLE ticketsmodule_operational_meta ADD COLUMN IF NOT EXISTS detail_build_version INTEGER DEFAULT 0').catch(() => {});
        const dc = await pool.query('SELECT COUNT(*)::int n, MAX(synced_at) m FROM ticketsmodule_operational_detail').catch(() => ({ rows: [{ n: 0, m: null }] }));
        const bc = await pool.query('SELECT deal_count, last_full_sync, detail_build_version FROM ticketsmodule_operational_meta WHERE id=1').catch(() => ({ rows: [] }));
        const detailN = dc.rows[0] ? dc.rows[0].n : 0;
        const detailMax = dc.rows[0] ? dc.rows[0].m : null;
        const dealCount = bc.rows[0] ? (bc.rows[0].deal_count || 0) : 0;
        const boardSync = bc.rows[0] ? bc.rows[0].last_full_sync : null;
        const storedVer = bc.rows[0] ? (bc.rows[0].detail_build_version || 0) : 0;
        const empty = detailN === 0;
        const incomplete = dealCount > 0 && detailN < dealCount;
        const stale = boardSync && (!detailMax || new Date(detailMax) < new Date(boardSync));
        const verChanged = storedVer < DETAIL_BUILD_VERSION;
        if ((empty || incomplete || stale || changed || verChanged) && !opIsSyncing()) {
          console.log(`operational: прогрев кэша деталей (пусто=${empty}, неполно=${incomplete} [${detailN}/${dealCount}], устарело=${stale}, бэкофилл=${changed}, версия=${storedVer}→${DETAIL_BUILD_VERSION})`);
          operationalFullSync({ source: 'warm-details', withAutomation: false, withDetails: true })
            .catch(e => console.error('operational warm-details error:', e.message));
          await pool.query('UPDATE ticketsmodule_operational_meta SET detail_build_version=$1 WHERE id=1', [DETAIL_BUILD_VERSION]).catch(() => {});
        } else {
          console.log(`operational: детали свежие (${detailN}/${dealCount}, версия ${storedVer}) — прогрев не нужен`);
        }
      } catch (e) { console.error('operational warm/backfill error:', e.message); }
    }, 90000);
    // Авто-рассылка операционного отчёта руководству (вт 18:00 Алматы = 13:00 UTC).
    try { require('./ops-report-scheduler').startOpsReportScheduler(); } catch (e) { console.error('ops-report scheduler start error:', e.message); }
    // Рассылки: авто-доотправка прерванных кампаний (напр. после рестарта/деплоя) —
    // продолжаем с места остановки без дублей. На старте + подстраховка раз в 10 мин.
    setTimeout(() => { try { require('./campaigns-calc').resumeInterrupted(); } catch (e) { console.error('campaigns resume boot error:', e.message); } }, 15000);
    setInterval(() => { try { require('./campaigns-calc').resumeInterrupted(); } catch (e) {} }, 10 * 60 * 1000);
    // Логистика: считается тяжело (~1 мин), поэтому НЕ на каждый заход страницы, а
    // в фоне — прогрев кэша на старте + освежение раз в час. Страница отдаёт кэш
    // мгновенно; кнопка «Обновить» пересчитывает по требованию.
    const { refreshBoard: refreshLogistics } = require('./logistics-calc');
    const { runLogisticsAlerts } = require('./logistics-notify');
    const refreshAndAlert = tag => refreshLogistics()
      .then(() => runLogisticsAlerts())
      .catch(e => console.error(`logistics ${tag} refresh/alert error:`, e.message));
    setTimeout(() => refreshAndAlert('boot'), 25000);
    setInterval(() => refreshAndAlert('hourly'), 60 * 60 * 1000);
    // Карта оборудования: кэш в БД, карта открывается мгновенно. Поднимаем кэш из
    // БД на старте; если пусто — полная сборка в фоне.
    setTimeout(() => equipmentRoutes.bootPreload().catch(e => console.error('equipment bootPreload error:', e.message)), 30000);
    let lastOpNightlyDate = null, lastEquipSyncDate = null, lastOpCatchup = 0, lastOpTueDate = null;
    // ── Ночной синк «Реализации» + самолечение (устойчиво к рестартам) ─────────
    // Прежняя схема падала так: (1) ночной прогон срабатывал только если процесс
    // жив ровно в 20:00 UTC — пропущенный тик = нет обновления; (2) догоняющая
    // сверка блокировалась «залипшим» флагом синка (при обрыве/рестарте mid-sync,
    // а деплоим часто). Итог — данные «замерзали» на неделю.
    // Теперь: ночной прогон привязан к ДАТЕ (не к точному часу) — если тик 20:00
    // пропущен, добьём при следующем тике после 20:00 UTC. Плюс самолечение при
    // устаревании >20ч. isSyncing() теперь игнорирует залипший флаг, так что
    // catchup уже ничем не блокируется.
    const runOpNightly = async () => {
      try {
        const now = new Date();
        const dateKey = now.toISOString().slice(0, 10);
        const meta = await getOpSyncMeta().catch(() => ({}));
        const okAt = meta.lastOkAt || meta.lastFullSync;
        const ageH = okAt ? (Date.now() - new Date(okAt).getTime()) / 3600000 : Infinity;
        // Ночной прогон: после 20:00 UTC (01:00 Кызылорда) и ещё не делали сегодня.
        const nightlyDue = now.getUTCHours() >= 20 && lastOpNightlyDate !== dateKey;
        // Самолечение: данные старше 20ч (при живом ночном такого быть не должно).
        const staleDue = ageH > 20;
        // Утренний прогон по ВТОРНИКАМ к планёрке: митинг в 10:00 по Кызылорде
        // (UTC+5), запускаем в 04:00 UTC = 09:00 местного — есть час пересобрать
        // всё (сделки + автоматизации + детали) до митинга. getUTCDay()===2 = вторник.
        const tueMorningDue = now.getUTCDay() === 2 && now.getUTCHours() >= 4 && now.getUTCHours() < 8 && lastOpTueDate !== dateKey;
        if ((nightlyDue || staleDue || tueMorningDue) && !opIsSyncing() && Date.now() - lastOpCatchup > 20 * 60 * 1000) {
          lastOpCatchup = Date.now();
          let source;
          if (nightlyDue) { source = 'nightly'; lastOpNightlyDate = dateKey; }
          else if (tueMorningDue) { source = 'tue-morning'; lastOpTueDate = dateKey; }
          else source = 'catchup';
          console.log(`operational ${source}: age=${ageH === Infinity ? '∞' : Math.round(ageH) + 'ч'} → запускаю сверку`);
          // Все плановые прогоны здесь (nightly / tue-morning / catchup) — полные:
          // сделки + автоматизации + предсборка деталей (withDetails по умолчанию =
          // withAutomation = true). Так на планёрке всё открывается мгновенно из кэша.
          const chain = operationalFullSync({ source })
            .catch(e => console.error(`operational ${source} sync error:`, e.message));
          // Тяжёлые статистику+логистику гоним только в НОЧНОМ прогоне.
          if (nightlyDue) {
            chain
              .then(() => fullSyncStatsDeals().catch(e => console.error('stats nightly sync error:', e.message)))
              .then(() => refreshAndAlert('nightly'));
          }
        }
      } catch (e) { console.error('runOpNightly error:', e.message); }
    };
    setInterval(runOpNightly, 5 * 60 * 1000);
    setTimeout(runOpNightly, 90 * 1000); // ранняя проверка вскоре после старта (догнать, если данные устарели)

    // ── Автообновление финмодулей из 1С (будни, по расписанию Алматы) ──────────
    // 1С отдаёт данные по запросу; обновляем зеркало Postgres к ключевым точкам
    // рабочего дня, чтобы к приходу людей цифры были свежими — без ручного «Обновить».
    // Время Алматы (UTC+5, без переходов): 09:00, 11:00, 13:30, 16:00, 18:00.
    // Тик раз в минуту; каждый слот срабатывает ОДИН раз в день в окне [слот, слот+15мин]
    // (окно переживает короткий рестарт/пропуск тика и не ретро-запускает прошлые слоты).
    // Модули тянем ПОСЛЕДОВАТЕЛЬНО (debt→advances→stock→cashflow), чтобы не грузить
    // туннель Tailscale параллельными тяжёлыми запросами. Сбой одного не рушит остальные.
    const FIN_SLOTS = [540, 660, 810, 960, 1080]; // минуты от полуночи Алматы: 9:00/11:00/13:30/16:00/18:00
    const finFired = new Set();   // ключи "YYYY-MM-DD:slot" — слот уже отработал сегодня
    let finSyncing = false, finSyncStartedAt = 0;
    const FIN_RU = { debt: 'дебет', advances: 'авансы', stock: 'склад', cashflow: 'cashflow' };
    const FIN_STALE_MS = 20 * 60 * 1000;        // «идёт» дольше 20 мин ⇒ считаем залипшим, сбрасываем
    const FIN_STEP_TIMEOUT_MS = 6 * 60 * 1000;  // жёсткий потолок на ОДИН модуль (защита от зависшего запроса к 1С/туннелю)
    // Гарантированно завершаемый await: если fn() не ответил за ms — reject, а не вечное ожидание
    // (иначе зависший запрос навсегда заблокировал бы планировщик — причина «тишины» после сбоя).
    const finWithTimeout = (p, ms, label) => Promise.race([
      Promise.resolve().then(() => p),
      new Promise((_, rej) => setTimeout(() => rej(new Error(`таймаут модуля ${label} (${Math.round(ms / 1000)}с)`)), ms)),
    ]);
    const runFinanceSync = async (source) => {
      // Самолечение залипания: если предыдущий запуск «висит» дольше FIN_STALE_MS — не ждём вечно.
      if (finSyncing && (Date.now() - finSyncStartedAt) < FIN_STALE_MS) { console.log(`finance sync: уже идёт, пропускаю (${source})`); return; }
      if (finSyncing) console.warn(`finance sync: предыдущий запуск завис (${Math.round((Date.now() - finSyncStartedAt) / 60000)} мин) — сбрасываю и запускаю заново (${source})`);
      finSyncing = true; finSyncStartedAt = Date.now();
      const steps = [
        ['debt', () => require('./finance-debt-calc').syncDebt()],
        ['advances', () => require('./finance-advances-calc').syncAdvances()],
        ['stock', () => require('./finance-stock-calc').syncStock()],
        ['cashflow', () => require('./finance-cashflow-calc').syncCashflow()],
      ];
      const results = {};          // ru-ключ → "ok 123" | "сбой: …"
      let anyFail = false;
      const startedMs = Date.now();
      try {
        for (const [name, fn] of steps) {
          try {
            const r = await finWithTimeout(fn(), FIN_STEP_TIMEOUT_MS, name);
            if (r && r.ok) {
              results[FIN_RU[name]] = `ok${r.count != null ? ' ' + r.count : ''}`;
              console.log(`finance ${source}/${name}: ok (${r.count != null ? r.count : '—'})`);
            } else {
              anyFail = true;
              results[FIN_RU[name]] = `сбой: ${String((r && r.error) || 'неизвестно').slice(0, 200)}`;
              console.log(`finance ${source}/${name}: НЕ УДАЛОСЬ ${(r && r.error) || ''}`);
            }
          } catch (e) {
            anyFail = true;
            results[FIN_RU[name]] = `ошибка: ${String(e.message || e).slice(0, 200)}`;
            console.error(`finance ${source}/${name} error:`, e.message);
          }
        }
      } finally {
        // ВСЕГДА снимаем флаг — даже при неожиданном исключении, иначе планировщик «залипнет».
        finSyncing = false;
      }
      // Системный журнал: одна запись на прогон (успех ИЛИ сбой — чтобы тихих
      // падений больше не было). Пишется в ticketsmodule_audit_logs без user_id.
      try {
        await auditLog(
          null, 'Система · 1С',
          anyFail ? 'FIN_AUTOSYNC_1C_FAIL' : 'FIN_AUTOSYNC_1C',
          null,
          Object.assign({ источник: source, итог: anyFail ? 'есть сбои' : 'успешно', 'сек': Math.round((Date.now() - startedMs) / 1000) }, results),
          null, 'scheduler'
        );
      } catch (e) { console.error('finance autosync auditLog error:', e.message); }
    };
    // Догоняющий синк вскоре после старта: после каждого деплоя/рестарта цифры свежие
    // сразу, и в журнале видно, что планировщик жив (а не ждать первого слота).
    setTimeout(() => runFinanceSync('boot').catch(e => console.error('finance boot sync error:', e.message)), 120 * 1000);
    setInterval(() => {
      const now = new Date();
      const dow = now.getUTCDay();            // слоты в UTC 04–13 → тот же день, что Алматы
      if (dow === 0 || dow === 6) return;     // только будни (пн–пт)
      const almatyMin = (now.getUTCHours() * 60 + now.getUTCMinutes() + 300) % 1440; // UTC+5
      const dateKey = now.toISOString().slice(0, 10);
      for (const slot of FIN_SLOTS) {
        const key = dateKey + ':' + slot;
        if (!finFired.has(key) && almatyMin >= slot && almatyMin < slot + 15) {
          finFired.add(key);
          const hh = String(Math.floor(slot / 60)).padStart(2, '0'), mm = String(slot % 60).padStart(2, '0');
          runFinanceSync(`sched ${hh}:${mm}`);
        }
      }
      for (const k of finFired) if (!k.startsWith(dateKey + ':')) finFired.delete(k); // чистим вчерашние ключи
    }, 60 * 1000);
    setInterval(() => {
      const now = new Date();
      const dateKey = now.toISOString().slice(0, 10);
      // 03:00 Алматы (UTC+5) = 22:00 UTC — полная сборка Карты оборудования + геокодирование.
      if (now.getUTCHours() === 22 && lastEquipSyncDate !== dateKey) {
        lastEquipSyncDate = dateKey;
        equipmentRoutes.nightlyFullSync().catch(e => console.error('equipment nightly full sync error:', e.message));
      }
    }, 5 * 60 * 1000);
    // Planner ↔ Bitrix reconciliation — webhooks are best-effort, this catches
    // anything a missed/failed webhook delivery would otherwise leave stale.
    const { reconcileAllPlannerEvents } = require('./routes/relations-routes');
    setTimeout(() => reconcileAllPlannerEvents().catch(e => console.error('reconcileAllPlannerEvents error:', e.message)), 10000);
    setInterval(() => reconcileAllPlannerEvents().catch(e => console.error('reconcileAllPlannerEvents error:', e.message)), 10 * 60 * 1000);
    // Fallback авто-создания закупок из завершённых подборов (если вебхук из Bitrix
    // не доходит). Дедуп по source_item_id — повторных закупок не будет.
    try {
      const { scanServiceForAutoCreate } = require('./procurement-calc');
      setTimeout(() => scanServiceForAutoCreate().catch(e => console.error('procurement scan boot error:', e.message)), 45000);
      setInterval(() => scanServiceForAutoCreate().catch(e => console.error('procurement scan error:', e.message)), 15 * 60 * 1000);
    } catch (e) { console.error('procurement scan init error:', e.message); }
    // Пуши/бейджи: пересчёт числа действий у подписанных пользователей и тихое
    // обновление бейджа на иконке приложения (работает даже когда оно закрыто).
    try {
      const push = require('./push');
      if (push.enabled()) {
        setTimeout(() => push.broadcastBadges().catch(e => console.error('push broadcastBadges boot error:', e.message)), 20000);
        setInterval(() => push.broadcastBadges().catch(e => console.error('push broadcastBadges error:', e.message)), 3 * 60 * 1000);
        console.log('✅ Web Push (бейджи на иконке) активны');
      }
    } catch (e) { console.error('push init error:', e.message); }
    // Telegram-бот ЦУП (tg-bot.js): привязка по одноразовому коду + ответы ProLab AI.
    // С TG_WEBHOOK_SECRET — вебхук /tg/hook (ставится сам), без него — безопасный long polling.
    // Старый опрос telegram-link-bot (/start <bitrix_id>) выключен: чужой id не секрет.
    require('./tg-bot').start().catch(e => console.error('tg-bot start error:', e.message));
    // Склад → Заказы: частый лёгкий синк остатков 1С в рабочее время (оперативные уведомления).
    try { require('./stock-orders').startTicker(); } catch (e) { console.error('po ticker start:', e.message); }
    // ProLab AI грузится лениво (при первом вопросе). Подгружаем его через минуту после
    // старта, когда схлынет пик подключений, — тогда его самопроверка роли только на
    // чтение (PLSAI_READONLY_DATABASE_URL) отпишется в лог сама: «✅ …» или «🚨 …».
    setTimeout(() => { try { require('./plsai-agent'); } catch (e) { console.error('plsai-agent load:', e.message); } }, 60 * 1000);
    // Mail tracker (модуль «Почта»): poll inbox, alert on unanswered client emails, daily digest/report.
    // ПРИОСТАНОВЛЕН по просьбе: ни поллинга, ни писем, пока MAIL_TRACKER_ENABLED !== 'true'.
    // Ничего не удалено — чтобы снова включить, задай на Railway переменную MAIL_TRACKER_ENABLED=true.
    if (process.env.MAIL_TRACKER_ENABLED === 'true') {
      const { pollInbox } = require('./mail-poller');
      const mailLib = require('./mail-lib');
      const { notifyPendingEmails, sendDailyDigest } = require('./mail-telegram');
      const { sendEmailReport } = require('./mail-mailer');
      const MAIL_ALERT_AFTER = parseInt(process.env.MAIL_ALERT_AFTER_MINUTES || '60');
      const MAIL_POLL_INTERVAL = parseInt(process.env.MAIL_POLL_INTERVAL_MINUTES || '3');
      pollInbox().catch(e => console.error('mail pollInbox error:', e.message));
      setInterval(() => pollInbox().catch(e => console.error('mail pollInbox error:', e.message)), MAIL_POLL_INTERVAL * 60 * 1000);
      setInterval(async () => {
        try {
          const pending = await mailLib.getUnnotified(MAIL_ALERT_AFTER);
          if (pending.length > 0) {
            await notifyPendingEmails(pending);
            for (const e of pending) await mailLib.markNotified(e.id);
          }
        } catch (e) { console.error('mail unanswered-check error:', e.message); }
      }, 15 * 60 * 1000);
      // Daily digest at 04:00 and 13:00 UTC (~09:00 and 18:00 Almaty)
      let lastDigestHour = null;
      setInterval(async () => {
        const h = new Date().getUTCHours();
        if ((h === 4 || h === 13) && lastDigestHour !== h) {
          lastDigestHour = h;
          try { await sendDailyDigest(await mailLib.getStats()); } catch (e) { console.error('mail daily digest error:', e.message); }
        }
      }, 5 * 60 * 1000);
      // Daily email report at 13:00 UTC (18:00 Almaty)
      let lastReportDate = null;
      setInterval(async () => {
        const now = new Date();
        const dateKey = now.toISOString().slice(0, 10);
        if (now.getUTCHours() === 13 && lastReportDate !== dateKey) {
          lastReportDate = dateKey;
          try {
            const stats = await mailLib.getStats();
            const pending = await mailLib.getPendingEmails();
            await sendEmailReport(stats, pending);
          } catch (e) { console.error('mail daily report error:', e.message); }
        }
      }, 5 * 60 * 1000);
      console.log('✅ Mail tracker (модуль «Почта») активен');
    } else {
      console.log('⏸ Mail tracker (модуль «Почта») ПРИОСТАНОВЛЕН — поллинг и письма отключены (MAIL_TRACKER_ENABLED != true)');
    }
    // Client reply catcher for "Написать клиенту" — polls the Yandex 360
    // lost-mail catch-all inbox for replies to svc-{ticketId}@ addresses.
    // (Отдельная живая функция тикетов — НЕ часть паузы модуля «Почта».)
    const { pollTicketMailbox } = require('./ticket-mail-poller');
    const TICKET_MAIL_POLL_INTERVAL = parseInt(process.env.TICKET_MAIL_POLL_INTERVAL_MINUTES || '3');
    pollTicketMailbox().catch(e => console.error('ticket-mail pollTicketMailbox error:', e.message));
    setInterval(() => pollTicketMailbox().catch(e => console.error('ticket-mail pollTicketMailbox error:', e.message)), TICKET_MAIL_POLL_INTERVAL * 60 * 1000);

    // Утренний персональный дайджест: будни в 03:00 UTC (08:00 Алматы), раз в день.
    let lastDigestDate = null;
    setInterval(async () => {
      const now = new Date();
      const dateKey = now.toISOString().slice(0, 10);
      const dow = now.getUTCDay(); // 1–5 = пн–пт (в 03:00 UTC дата в Алматы та же)
      if (now.getUTCHours() === 3 && dow >= 1 && dow <= 5 && lastDigestDate !== dateKey) {
        lastDigestDate = dateKey;
        try { await require('./morning-digest').sendMorningDigests(); }
        catch (e) { console.error('morning digest error:', e.message); }
      }
      // Сводка по личной почте Google — тот же цикл (второе расписание = второе место
      // поломки). Порядок важен: сначала уведомления выше, потом почта.
      require('./mail-digest').tick().catch(e => console.error('mail digest error:', e.message));
      // Плановые запросы ProLab AI («каждое утро присылай …») — тот же цикл.
      require('./plsai-schedules').tick().catch(e => console.error('plsai schedules error:', e.message));
      // Встречи Google Meet: после конца встречи — расшифровка → протокол участникам.
      require('./meet-lib').tick().catch(e => console.error('meet tick error:', e.message));
      // КАМ → статус проектов: ежедневный снимок исполнения (для графика динамики).
      require('./kam-status').tick().catch(e => console.error('kam status tick error:', e.message));
      // Связи «договор (1036) ↔ сделки» для сопоставления с 1С по коду K-… — раз в сутки.
      require('./contract-map').tick().catch(e => console.error('contract map tick error:', e.message));
    }, 5 * 60 * 1000);

    // Автосинхронизация Компаний из Bitrix — КАЖДЫЙ день в 03:00 UTC (08:00 Алматы).
    // Раньше зеркало компаний обновлялось только вручную по кнопке, поэтому данные
    // «замирали» между запусками. Прогон тяжёлый (полный скан сделок + 2594 компании),
    // поэтому держим его в раннее утро, раз в сутки.
    let lastCompaniesSync = null;
    setInterval(async () => {
      const now = new Date();
      const dateKey = now.toISOString().slice(0, 10);
      if (now.getUTCHours() === 3 && lastCompaniesSync !== dateKey) {
        lastCompaniesSync = dateKey;
        try {
          const r = await require('./companies-calc').syncCompanies();
          console.log('✅ Автосинк Компаний (08:00 Алматы):', JSON.stringify(r));
        } catch (e) { console.error('companies auto-sync error:', e.message); }
      }
    }, 5 * 60 * 1000);

    // Умные триггеры — еженедельно в ПОНЕДЕЛЬНИК 04:00 UTC (09:00 Алматы):
    //   🛡 гарантии → чат Руководства + координаторы; 💸 дебиторка-отчёт → лично админам.
    let lastWeeklyTrig = null;
    setInterval(async () => {
      const now = new Date();
      const dateKey = now.toISOString().slice(0, 10);
      if (now.getUTCHours() === 4 && now.getUTCDay() === 1 && lastWeeklyTrig !== dateKey) {
        lastWeeklyTrig = dateKey;
        const st = require('./smart-triggers');
        try { await st.sendWarrantyWeekly(); } catch (e) { console.error('warranty weekly error:', e.message); }
        try { await st.sendDebtWeekly(); } catch (e) { console.error('debt weekly error:', e.message); }
      }
    }, 5 * 60 * 1000);
    // 💸 Дебиторка — событийные алерты (новый долг / переход в просрочку): проверка раз в час.
    setInterval(() => { require('./smart-triggers').checkDebtAlerts().catch(e => console.error('debt alerts error:', e.message)); }, 60 * 60 * 1000);
    setTimeout(() => { require('./smart-triggers').checkDebtAlerts().catch(e => console.error('debt alerts boot error:', e.message)); }, 4 * 60 * 1000);
    // 📋 Напоминания по задачам доски: проверка каждые 5 минут.
    setInterval(() => { require('./routes/board-routes').sendDueReminders().catch(e => console.error('board reminders error:', e.message)); }, 5 * 60 * 1000);
  });
}).catch(err => {
  console.error('DB init failed:', err);
  process.exit(1);
});
