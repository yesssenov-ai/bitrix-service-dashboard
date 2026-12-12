const express = require('express');
const https = require('https');
const http = require('http');
const router = express.Router();
const { requireAuth } = require('../auth');

// Просмотр — любому авторизованному, кому выдан модуль (страница гейтится грантом
// requireModule('LOG')). Логистика — дашборд только для чтения.
const VIEW_ROLES = [];

// Скачиваем содержимое по URL, проходя редиректы (Bitrix отдаёт 302 на файл).
function pipeDownload(url, res, depth = 0, opt = {}) {
  if (depth > 5) { if (!res.headersSent) res.status(502).end('too many redirects'); return; }
  const lib = url.startsWith('https') ? https : http;
  const rq = lib.get(url, up => {
    if ([301, 302, 303, 307, 308].includes(up.statusCode) && up.headers.location) {
      up.resume();
      let loc = up.headers.location;
      if (loc.startsWith('/')) { try { loc = new URL(url).origin + loc; } catch (e) {} }
      return pipeDownload(loc, res, depth + 1, opt);
    }
    const ct = up.headers['content-type'] || '';
    // Bitrix при протухшей/отсутствующей авторизации отдаёт 200 + JSON-ошибку.
    if (ct.includes('application/json')) {
      up.resume();
      if (!res.headersSent) res.status(502).json({ error: 'Bitrix отклонил загрузку файла (нет доступа к файлу через вебхук).' });
      return;
    }
    if (up.statusCode !== 200) { up.resume(); if (!res.headersSent) res.status(502).end('Bitrix ' + up.statusCode); return; }
    if (ct) res.setHeader('Content-Type', ct);
    let cd = up.headers['content-disposition'] || '';
    if (opt.inline) cd = cd ? cd.replace(/^\s*attachment/i, 'inline') : 'inline';
    if (cd) res.setHeader('Content-Disposition', cd);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    if (up.headers['content-length']) res.setHeader('Content-Length', up.headers['content-length']);
    up.pipe(res);
  });
  rq.on('error', e => { if (!res.headersSent) res.status(502).end('fetch error: ' + e.message); });
  rq.setTimeout(30000, () => rq.destroy(new Error('timeout')));
}

// GET /api/logistics/file?e=<entityTypeId>&id=<itemId>&f=<fieldCode>
// Берёт СВЕЖИЙ URL файла из Bitrix на момент клика (кэш борда хранит только ссылку
// на поле, не сам URL — подпись Bitrix недолговечна) и стримит файл через себя,
// поэтому браузеру не нужна интранет-сессия Bitrix.
// Свежая ссылка Bitrix на файл поля (e — тип смарт-процесса, id — элемент, f — поле).
async function resolveLink(e, id, f) {
  const { FILE_FIELDS, bitrixOrigin } = require('../logistics-calc');
  if (!e || !id || !FILE_FIELDS.has(f)) { const er = new Error('bad request'); er.code = 400; throw er; }
  const { b24 } = require('../bitrix');
  const { result } = await b24('crm.item.get', { entityTypeId: e, id });
  const item = result && result.item;
  if (!item) { const er = new Error('Объект не найден'); er.code = 404; throw er; }
  let val = item[f];
  if (Array.isArray(val)) val = val[0];
  let link = (val && (val.urlMachine || val.downloadUrl || val.url)) || null;
  if (!link) { const er = new Error('Файл не заполнен'); er.code = 404; throw er; }
  if (link.startsWith('/')) { const o = bitrixOrigin(); if (o) link = o + link; }
  return link;
}

// Просмотр Word/Excel в Office Online: одноразовая подписанная ссылка на 10 минут.
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const previewSecret = () => String(process.env.JWT_SECRET || 'logi-preview') + ':logi-preview';
function signPreview(p) {
  const crypto = require('crypto');
  const body = Buffer.from(JSON.stringify(p)).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', previewSecret()).update(body).digest('base64url');
}
function verifyPreview(t) {
  const crypto = require('crypto');
  const [body, sig] = String(t || '').split('.');
  if (!body || !sig) return null;
  const exp = crypto.createHmac('sha256', previewSecret()).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(exp);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return null; }
  return p && p.x && Date.now() <= p.x ? p : null;
}
function publicBase(req) {
  if (process.env.PUBLIC_URL) return String(process.env.PUBLIC_URL).replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  return proto + '://' + req.get('host');
}
router.get('/preview-link', requireAuth(VIEW_ROLES), (req, res) => {
  const e = parseInt(req.query.e, 10), id = parseInt(req.query.id, 10), f = String(req.query.f || ''), name = String(req.query.name || 'file').replace(/[\\/]/g, '_').slice(0, 150);
  const { FILE_FIELDS } = require('../logistics-calc');
  if (!e || !id || !FILE_FIELDS.has(f)) return res.status(400).json({ ok: false, error: 'bad request' });
  const token = signPreview({ e, id, f, x: Date.now() + PREVIEW_TTL_MS });
  res.json({ ok: true, url: `${publicBase(req)}/api/logistics/public-file/${token}/${encodeURIComponent(name)}` });
});
// Без входа, только по подписанной ссылке — для просмотрщика Office Online.
router.get('/public-file/:token/:name', async (req, res) => {
  const p = verifyPreview(req.params.token);
  if (!p) return res.status(403).send('Ссылка недействительна или устарела');
  try { pipeDownload(await resolveLink(p.e, p.id, p.f), res, 0, { inline: true }); }
  catch (err) { res.status(err.code || 502).send(err.message); }
});

router.get('/file', requireAuth(VIEW_ROLES), async (req, res) => {
  try {
    const e = parseInt(req.query.e, 10), id = parseInt(req.query.id, 10), f = String(req.query.f || '');
    if (req.query.inline === '1') return pipeDownload(await resolveLink(e, id, f), res, 0, { inline: true });
    const { FILE_FIELDS, fileUrl, bitrixOrigin } = require('../logistics-calc');
    if (!e || !id || !FILE_FIELDS.has(f)) return res.status(400).send('bad request');
    const { b24 } = require('../bitrix');
    const { result } = await b24('crm.item.get', { entityTypeId: e, id });
    const item = result && result.item;
    if (!item) return res.status(404).send('Объект не найден');
    let val = item[f];
    if (Array.isArray(val)) val = val[0];
    if (!val) return res.status(404).send('Файл не заполнен');
    let link = (val && (val.urlMachine || val.downloadUrl || val.url)) || null;
    if (!link) return res.status(404).send('Файл недоступен');
    if (link.startsWith('/')) { const o = bitrixOrigin(); if (o) link = o + link; }
    pipeDownload(link, res);
  } catch (err) {
    console.error('GET /api/logistics/file error:', err.message);
    res.status(502).send('Ошибка получения файла: ' + err.message);
  }
});

// GET /api/logistics/board — все заказы с вехами, ETA, прогрессом (кэш 10 мин).
router.get('/board', requireAuth(VIEW_ROLES), async (req, res) => {
  try {
    const { getBoard } = require('../logistics-calc');
    res.json(await getBoard(req.query.force === '1'));
  } catch (e) {
    console.error('GET /api/logistics/board error:', e.message);
    res.status(500).json({ error: 'Не удалось загрузить: ' + e.message });
  }
});

module.exports = { router };
