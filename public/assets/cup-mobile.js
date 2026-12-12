/* Присутствие ЦУП: пока у сотрудника открыта ЛЮБАЯ страница приложения — держим
   его «в сети» (пинг присутствия мессенджера). Так онлайн считается не только на
   странице мессенджера, а по всему приложению. Работает на всех размерах экрана. */
(function () {
  if (window.__cupPresence) return; window.__cupPresence = 1;
  function ping() { try { fetch('/api/msg/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', credentials: 'same-origin' }).catch(function () {}); } catch (e) {} }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ping); else ping();
  setInterval(ping, 30000); // раз в 30с — порог «в сети» 70с, так что не мигает
  document.addEventListener('visibilitychange', function () { if (!document.hidden) ping(); });
})();

/* Верхний ряд иконок (десктоп, по центру у бренда): шорткаты Мессенджер + База
   знаний(админ), затем собранные глобальные иконки (AI · помощь · поиск · связь ·
   тема) — ровно в один ряд. На телефоне скрыт (там своя мобильная шапка). */
(function () {
  if (window.__cupTopbar) return; window.__cupTopbar = 1;
  var st = document.createElement('style');
  st.textContent =
    '#pls-toolbar{position:fixed;top:11px;left:50%;transform:translateX(-50%);display:flex;gap:7px;align-items:center;z-index:99999;opacity:0;pointer-events:none;transition:opacity .18s}' +
    // Док показываем, только когда страница дорисовалась и место выбрано — без «прыжков».
    '#pls-toolbar.pls-ready{opacity:1;pointer-events:auto}' +
    '#pls-toolbar>*{position:relative!important;left:auto!important;top:auto!important;right:auto!important;bottom:auto!important;width:30px!important;height:30px!important;min-width:0!important;margin:0!important;transform:none!important;box-shadow:none!important;border-radius:9px!important}' +
    '#pls-toolbar>* svg{width:16px;height:16px}' +
    '.pls-tb-ic{display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--line-2,#d6dbe4);background:var(--surface,#fff);color:var(--text-2,#384254);text-decoration:none;cursor:pointer}' +
    '.pls-tb-ic:hover{color:var(--accent,#C53B2F);border-color:var(--accent,#C53B2F)}' +
    '.pls-tb-ic.cur{color:var(--accent,#C53B2F);border-color:var(--accent,#C53B2F)}' +
    '#pls-toolbar.pls-tb-compact{gap:4px}#pls-toolbar.pls-tb-compact>*{width:26px!important;height:26px!important;border-radius:7px!important}#pls-toolbar.pls-tb-compact>* svg{width:14px;height:14px}' +
    '#pls-tb-more{display:none!important}#pls-toolbar.pls-tb-collapsed>*{display:none!important}#pls-toolbar.pls-tb-collapsed>#pls-tb-more{display:inline-flex!important}' +
    '#pls-toolbar.pls-tb-collapsed.open{flex-direction:column;align-items:flex-end;padding:6px;gap:5px;background:var(--surface,#fff);border:1px solid var(--line-2,#d6dbe4);border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.14)}' +
    '#pls-toolbar.pls-tb-collapsed.open>*{display:inline-flex!important}' +
    '@media(max-width:640px){#pls-toolbar{display:none!important}}' +
    // Колокольчик и его панель — свои стили, чтобы работали и на страницах без cup-ui.css.
    '.cup-bell-ov{position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,.42); display:flex;align-items:flex-start;justify-content:center;padding:64px 14px 14px} .cup-bell-card{width:100%;max-width:520px;max-height:76vh;overflow:auto;background:var(--surface,#fff); border:1px solid var(--line,#e3e6ec);border-radius:16px;box-shadow:0 24px 60px rgba(0,0,0,.35)} .cup-bell-h{display:flex;align-items:center;gap:9px;padding:14px 16px;border-bottom:1px solid var(--line,#e3e6ec); position:sticky;top:0;background:var(--surface,#fff)} .cup-bell-h b{font-size:15px} .cup-bell-cnt{background:var(--accent,#C53B2F);color:#fff;font-size:11px;font-weight:800;border-radius:9px;padding:1px 7px} .cup-bell-x{margin-left:auto;width:32px;height:32px;border:1px solid var(--line,#e3e6ec);border-radius:9px;background:var(--surface,#fff); color:var(--text-3,#7b8494);display:flex;align-items:center;justify-content:center;cursor:pointer} .cup-bell-x svg{width:16px;height:16px} .cup-bell-rows{padding:9px 10px 2px} .cup-bell-row{display:flex;align-items:center;gap:10px;padding:11px 12px;border:1px solid var(--line,#e3e6ec);border-radius:11px; text-decoration:none;color:var(--text,#1b1f27);margin-bottom:7px} .cup-bell-row span{flex:1} .cup-bell-row b{font-variant-numeric:tabular-nums;color:var(--accent,#C53B2F)} .cup-bell-list{padding:0 10px 10px} .cup-bell-itw{display:flex;align-items:center;border-top:1px solid var(--line,#e3e6ec)} .cup-bell-it{flex:1;display:flex;flex-direction:column;gap:2px;padding:10px 12px; text-decoration:none;color:var(--text,#1b1f27)} .cup-bell-dis{flex:none;width:30px;height:30px;margin-right:4px;border:0;border-radius:8px;background:none;color:var(--text-3,#7b8494);display:flex;align-items:center;justify-content:center;cursor:pointer} .cup-bell-dis:hover{background:var(--surface-2,#f1f3f6);color:var(--accent,#C53B2F)} .cup-bell-dis svg{width:14px;height:14px} .cup-bell-it-t{font-size:13.5px} .cup-bell-it-s{font-size:12px;color:var(--text-3,#7b8494)} .cup-bell-empty{padding:42px 16px;text-align:center;color:var(--text-3,#7b8494);font-size:14px}#pls-toolbar>#pls-tb-bell{position:relative!important}#pls-tb-bell .cup-bell-badge{position:absolute;top:-5px;right:-5px;min-width:15px;height:15px;padding:0 4px;box-sizing:border-box;border-radius:8px;background:var(--accent,#C53B2F);color:#fff;font:700 9.5px/15px system-ui,sans-serif;text-align:center;box-shadow:0 0 0 2px var(--surface,#fff)}.cup-fb-badge{position:absolute;top:-5px;right:-5px;min-width:15px;height:15px;padding:0 4px;box-sizing:border-box;border-radius:8px;background:var(--accent,#C53B2F);color:#fff;font:700 9.5px/15px system-ui,sans-serif;text-align:center;box-shadow:0 0 0 2px var(--surface,#fff);pointer-events:none}';
  (document.head || document.documentElement).appendChild(st);
  var SVG = {
    msg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11.5a7.5 7.5 0 0 1-10.9 6.7L4 20l1.8-4.9A7.5 7.5 0 1 1 20 11.5z"/><path d="M8.5 10.5h7M8.5 13.5h4.5"/></svg>',
    kb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19v3H6.5A2.5 2.5 0 0 1 4 20.5z"/></svg>',
    cal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9h18M8 2.5v4M16 2.5v4"/></svg>',
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>'
  };
  var here = (location.pathname || '');
  var isAdmin = false;
  // ЕДИНЫЙ порядок иконок во всех модулях ЦУП (идентично messenger.html/knowledge.html):
  // Мессенджер · База знаний · Календарь · Агент · Поиск · Помощь · Связь · Тема.
  var ORDER = ['pls-tb-bell', 'pls-tb-msg', 'pls-tb-kb', 'pls-tb-cal', 'pai-fab', 'pls-sr-btn', 'pls-help-btn', 'pls-fb-btn', 'themeToggle'];
  function bar() { var b = document.getElementById('pls-toolbar'); if (!b) { b = document.createElement('div'); b.id = 'pls-toolbar'; document.body.appendChild(b); } return b; }
  function mk(id, href, title, svg, cur) { if (document.getElementById(id)) return document.getElementById(id); var a = document.createElement('a'); a.id = id; a.href = href; a.title = title; a.className = 'pls-tb-ic' + (cur ? ' cur' : ''); a.innerHTML = svg; return a; }
  function toRight(b, px) { b.style.left = 'auto'; b.style.transform = 'none'; b.style.right = px + 'px'; }
  // Стабильность: место выбирается, пока док скрыт (страница догружается). После показа
  // док больше не «ищет место получше» — двигается, только если на него наехал контент
  // шапки (или изменили размер окна).
  var placed = false, ready = false;
  function collides(b, h, r) {
    var br = b.getBoundingClientRect();
    return busyIntervals(b, h, r).some(function (x) { return x[0] < br.right - 2 && x[1] > br.left + 2; });
  }
  function align(b, force) {
    if (!ready) force = true;
    var h = null, cands = document.querySelectorAll('.topbar, header, .header, .hdr, .top, .appbar');
    for (var ci = 0; ci < cands.length; ci++) { var cr = cands[ci].getBoundingClientRect(); if (cands[ci].id !== 'pls-toolbar' && cr.height >= 24 && cr.top < 120 && cr.bottom > 0 && cr.width > window.innerWidth * 0.5) { h = cands[ci]; break; } }
    if (!h) { b.style.top = '11px'; toRight(b, 16); return; }
    var r = h.getBoundingClientRect();
    // Защита от ложного якоря: ".top" — слишком общий селектор и на некоторых страницах
    // попадает в элемент посреди контента (напр. строки ".hbar .top" на «Складе»), из-за
    // чего панель уезжала в середину. Якорь должен быть ВЕРХНЕЙ шапкой: если он не у верха
    // вьюпорта — пробуем настоящий <header>, иначе держим дефолтный верх (11px).
    if (r.top > 120) { var hdr = document.querySelector('header'); if (hdr) { h = hdr; r = hdr.getBoundingClientRect(); } if (r.top > 120) { b.style.top = '11px'; toRight(b, 16); return; } }
    var bh = b.offsetHeight || 30;
    b.style.top = Math.max(4, Math.round(r.top + (r.height - bh) / 2)) + 'px';
    // ГОРИЗОНТ: ставим док в СВОБОДНЫЙ промежуток строки шапки, чтобы не наезжал на
    // текст и кнопки. Собираем занятые участки (листовые элементы строки шапки),
    // ищем промежутки, куда док влезает, и берём самый правый (ближе к кнопкам
    // справа). Не влезает — уменьшаем иконки; всё равно нет — самый широкий промежуток.
    if (placed && !force) { try { if (!collides(b, h, r)) return; } catch (e) { return; } }
    try { placeInGap(b, h, r); placed = true; } catch (e) { toRight(b, 16); }
  }
  function makeReady() {
    if (ready) return;
    var b = document.getElementById('pls-toolbar'); if (!b) return;
    align(b, true); ready = true; b.classList.add('pls-ready');
  }
  if (document.readyState === 'complete') setTimeout(makeReady, 500);
  else window.addEventListener('load', function () { setTimeout(makeReady, 500); });
  setTimeout(makeReady, 3500); // страховка: медленная загрузка — всё равно показать
  // Занятые участки строки шапки — по тому, что реально нарисовано на экране:
  // пробегаем строку по горизонтали (elementFromPoint) и смотрим, что под точкой.
  // Точка занята, если там текст, кнопка, ссылка, картинка, поле ввода; пустое место
  // внутри контейнера-обёртки — свободно. Не зависит от вёрстки конкретной страницы.
  function isContent(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (/^(A|BUTTON|IMG|SVG|PATH|INPUT|SELECT|TEXTAREA|LABEL|CANVAS|VIDEO)$/i.test(el.tagName)) return true;
    if (el.closest && el.closest('a,button,input,select,textarea,label,svg')) return true;
    if (!el.firstElementChild) return !!(el.textContent || '').trim();
    for (var c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 3 && c.nodeValue.trim()) return true;
    return false;
  }
  function busyIntervals(b, h, r) {
    var vw = window.innerWidth, step = 6, m = [], cur = null;
    var ys = [r.top + r.height / 2, r.top + r.height / 2 - 7, r.top + r.height / 2 + 7];
    var prevVis = b.style.visibility; b.style.visibility = 'hidden';
    try {
      for (var x = 2; x < vw; x += step) {
        var busy = false;
        for (var j = 0; j < ys.length && !busy; j++) {
          var el = document.elementFromPoint(x, ys[j]);
          if (el && !b.contains(el) && isContent(el)) busy = true;
        }
        if (busy) { if (cur) cur[1] = x + step; else { cur = [Math.max(0, x - step), x + step]; m.push(cur); } }
        else cur = null;
      }
    } finally { b.style.visibility = prevVis; }
    return m;
  }
  function gaps(m, vw) {
    var g = [], prev = 0;
    m.forEach(function (x) { if (x[0] > prev) g.push([prev, x[0]]); prev = Math.max(prev, x[1]); });
    if (prev < vw) g.push([prev, vw]);
    return g;
  }
  function moreBtn(b) {
    var m = document.getElementById('pls-tb-more');
    if (!m) {
      m = document.createElement('button'); m.id = 'pls-tb-more'; m.type = 'button'; m.className = 'pls-tb-ic'; m.title = 'Ещё';
      m.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg>';
      m.addEventListener('click', function (e) { e.stopPropagation(); b.classList.toggle('open'); });
      document.addEventListener('click', function (e) { if (!b.contains(e.target)) b.classList.remove('open'); });
    }
    if (m.parentNode !== b) b.insertBefore(m, b.firstChild);
    return m;
  }
  function placeInGap(b, h, r) {
    var vw = window.innerWidth, PAD = 12;
    if (b.classList.contains('open')) return;   // открыт список «Ещё» — не дёргаем
    moreBtn(b);
    b.classList.remove('pls-tb-compact'); b.classList.remove('pls-tb-collapsed');
    var m = busyIntervals(b, h, r), g = gaps(m, vw);
    function pick() {
      var bw = b.offsetWidth || 300, best = null;
      for (var i = 0; i < g.length; i++) if (g[i][1] - g[i][0] >= bw + PAD * 2) best = g[i];   // самый правый подходящий
      return best;
    }
    var gap = pick();
    if (!gap) { b.classList.add('pls-tb-compact'); gap = pick(); }
    // Совсем тесно — сворачиваем все иконки в одну кнопку «⋯» (список по клику).
    if (!gap) { b.classList.add('pls-tb-collapsed'); gap = pick(); }
    if (!gap) { gap = g.slice().sort(function (x, y) { return (y[1] - y[0]) - (x[1] - x[0]); })[0] || [0, vw]; }
    toRight(b, Math.max(8, Math.round(vw - gap[1] + PAD)));
  }
  function build() {
    var b = bar();
    // Колокольчик: то же число, что на иконке приложения; клик — список «что ждёт меня».
    var bl = mk('pls-tb-bell', '#', 'Уведомления — что ждёт ваших действий', SVG.bell, false);
    if (!bl.__wired) { bl.__wired = 1; bl.classList.add('cup-tb-bell'); bl.style.position = 'relative';
      bl.addEventListener('click', function (e) { e.preventDefault(); if (window.cupOpenBell) window.cupOpenBell(); }); }
    if (bl.parentNode !== b) b.appendChild(bl);
    if (window.cupRefreshBells) window.cupRefreshBells();
    var m = mk('pls-tb-msg', '/messenger.html', 'Мессенджер', SVG.msg, /messenger\.html/.test(here)); if (m.parentNode !== b) b.appendChild(m);
    if (isAdmin) { var k = mk('pls-tb-kb', '/knowledge.html', 'База знаний', SVG.kb, /knowledge\.html/.test(here)); if (k.parentNode !== b) b.appendChild(k); }
    var cl = mk('pls-tb-cal', '/calendar.html', 'Календарь', SVG.cal, /calendar\.html/.test(here)); if (cl.parentNode !== b) b.appendChild(cl);
    ['pai-fab', 'pls-help-btn', 'pls-sr-btn', 'pls-fb-btn', 'themeToggle'].forEach(function (id) { var el = document.getElementById(id); if (el && el.parentNode !== b) b.appendChild(el); });
    ORDER.forEach(function (id) { var el = document.getElementById(id); if (el && el.parentNode === b) b.appendChild(el); });
    align(b);
  }
  try { fetch('/auth/me').then(function (r) { return r.json(); }).then(function (d) { var role = (d && d.user && d.user.role) || ''; isAdmin = (role === 'admin' || role === 'superadmin'); build(); }).catch(function () {}); } catch (e) {}
  [150, 500, 1200, 2500, 4000].forEach(function (t) { setTimeout(build, t); });
  window.addEventListener('resize', function () { var b = document.getElementById('pls-toolbar'); if (b) align(b, true); });
  // Шапка меняется на лету («Обновляю… (до ~1–2 мин)», время синка) — перепроверяем место раз в 1.5 с.
  setInterval(function () { if (document.hidden) return; var b = document.getElementById('pls-toolbar'); if (b) align(b); }, 1500);
  // Когда открыт правый слайд-овер или полноэкранная модалка (фикс., поверх шапки) —
  // прячем док, чтобы иконки не наезжали на кнопки панели (регрессия от прижатия вправо).
  function rightOverlayOpen() {
    try {
      var dock = document.getElementById('pls-toolbar'); var vw = innerWidth, vh = innerHeight;
      var els = document.body ? document.body.children : [];
      for (var i = 0; i < els.length; i++) {
        var e = els[i]; if (!e || e === dock || e.id === 'pls-toolbar') continue;
        var cs = getComputedStyle(e);
        if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
        if ((parseInt(cs.zIndex, 10) || 0) < 40) continue;
        var r = e.getBoundingClientRect();
        if (r.height < vh * 0.6 || r.width < 60) continue;        // не оверлей
        if (r.top <= 72 && r.right >= vw - 4) return true;         // правая панель/модалка поверх шапки
      }
    } catch (x) {}
    return false;
  }
  setInterval(function () { var b = document.getElementById('pls-toolbar'); if (b) b.style.visibility = rightOverlayOpen() ? 'hidden' : ''; }, 500);
})();

/* cup-mobile.js — мобильный app-shell ЦУП (модель Analytical Network Control Panel).
   Нижняя навигация с именованными вкладками (без FAB) + полноэкранный экран
   «Все разделы» (поиск + модули по секциям). Подставляется сервером на все
   страницы дизайн-системы; виден только ≤640px. Строгие line-иконки, один акцент. */
(function () {
  if (window.__cupMobile) return; window.__cupMobile = 1;

  function esc(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
  function clickId(id){ var e=document.getElementById(id); if(e){e.click();return true;} return false; }
  function go(h){ location.href=h; }
  function openSearch(){ if(!clickId('pls-sr-btn')) go('/portal.html'); }

  var NAV = {
    home:'<path d="M3 11l9-7 9 7"/><path d="M5 10v10h5v-6h4v6h5V10"/>',
    tasks:'<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    search:'<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
    grid:'<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
    close:'<path d="M6 6l12 12M18 6L6 18"/>'
  };
  function nsvg(n){ return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">'+NAV[n]+'</svg>'; }
  var TBIC = {
    back:'<path d="M15 18l-6-6 6-6"/>',
    refresh:'<path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 4v5h-5"/>',
    logout:'<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/>'
  };
  function ticon(n){ return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">'+TBIC[n]+'</svg>'; }
  // Статичные действия в шапке: Ассистент / Тема / Обратная связь (проксируют
  // клик на свои плавающие кнопки, которые на телефоне скрыты).
  var TACT = {
    bell:'<path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>',
    ai:'<rect x="4.5" y="8" width="15" height="11" rx="3"/><path d="M12 8V4.5M8.5 4.5h7"/><circle cx="9.5" cy="13.3" r="1.1"/><circle cx="14.5" cy="13.3" r="1.1"/>',
    theme:'<path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8z"/>',
    fb:'<path d="M21 15a2 2 0 0 1-2 2H8l-4 3V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"/>',
    msg:'<path d="M20 11.5a7.5 7.5 0 0 1-10.9 6.7L4 20l1.8-4.9A7.5 7.5 0 1 1 20 11.5z"/><path d="M8.5 10.5h7M8.5 13.5h4.5"/>',
    cal:'<rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9h18M8 2.5v4M16 2.5v4"/>'
  };
  function tactSvg(n){ return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'+TACT[n]+'</svg>'; }
  function clusterHTML(){
    return '<button class="cup-tb-ic" data-act="msg" aria-label="Мессенджер">'+tactSvg('msg')+'</button>'+
           '<button class="cup-tb-ic" data-act="cal" aria-label="Календарь">'+tactSvg('cal')+'</button>'+
           '<button class="cup-tb-ic cup-tb-bell" data-act="bell" aria-label="Уведомления">'+tactSvg('bell')+'</button>'+
           '<button class="cup-tb-ic" data-act="ai" aria-label="Ассистент">'+tactSvg('ai')+'</button>'+
           '<button class="cup-tb-ic" data-act="theme" aria-label="Тема">'+tactSvg('theme')+'</button>'+
           '<button class="cup-tb-ic" data-act="fb" aria-label="Обратная связь">'+tactSvg('fb')+'</button>';
  }
  function wireCluster(root){
    root.addEventListener('click',function(e){ var b=e.target.closest('button[data-act]'); if(!b) return;
      var a=b.getAttribute('data-act');
      if(a==='msg') go('/messenger.html');
      else if(a==='cal') go('/calendar.html');
      else if(a==='bell') openBell();
      else if(a==='ai') clickId('pai-fab');
      else if(a==='theme') clickId('themeToggle');
      else if(a==='fb') clickId('pls-fb-btn'); });
  }
  // ── Колокольчик: невыполненные действия пользователя (задачи + закупки) ───────
  var BELL={count:0,breakdown:{},items:[]};
  function refreshBells(){
    var bs=document.querySelectorAll('.cup-tb-bell');
    for(var i=0;i<bs.length;i++){ var b=bs[i]; var old=b.querySelector('.cup-bell-badge'); if(old) old.remove();
      if(BELL.count>0){ var s=document.createElement('span'); s.className='cup-bell-badge';
        s.textContent=BELL.count>99?'99+':String(BELL.count); b.appendChild(s); } }    // Обратная связь: красная точка с числом новых обращений на кнопке-облачке (только суперадмину).
    var fbn=(BELL.breakdown&&BELL.breakdown.feedback)||0;
    var fbs=document.querySelectorAll('#pls-fb-btn, .cup-tb-ic[data-act="fb"]');
    for(var k=0;k<fbs.length;k++){ var f=fbs[k]; var o=f.querySelector('.cup-fb-badge'); if(o) o.remove();
      if(fbn>0){ if(getComputedStyle(f).position==='static') f.style.position='relative';
        var d=document.createElement('span'); d.className='cup-fb-badge'; d.textContent=fbn>99?'99+':String(fbn); f.appendChild(d);
        f.title='Новые обращения обратной связи: '+fbn+'. Просмотреть — Управление → Обратная связь'; } }
  }
  function loadPending(){
    try{ fetch('/api/notify/pending-count').then(function(r){return r.json();}).then(function(d){
      BELL={count:(d&&d.count)||0, breakdown:(d&&d.breakdown)||{}, items:(d&&d.items)||[], tasksUrl:(d&&d.tasksUrl)||''}; refreshBells(); setTimeout(refreshBells,1500);
      if(document.getElementById('cupBellOv')) openBell();
    }).catch(function(){}); }catch(e){}
  }
  window.cupRefreshBells=refreshBells; window.cupLoadPending=loadPending;
  function closeBell(){ var e=document.getElementById('cupBellOv'); if(e) e.remove(); }
  function openBell(){
    closeBell();
    var bd=BELL.breakdown||{}; var rows='';
    if(bd.messages) rows+='<a class="cup-bell-row" href="/messenger.html"><span>Непрочитанные сообщения</span><b>'+bd.messages+'</b></a>';
    if(bd.tasks) rows+='<a class="cup-bell-row" href="'+esc(BELL.tasksUrl||'/board.html')+'" target="_blank" rel="noopener"><span>Задачи Битрикс24 в работе <small style="display:block;color:var(--text-3);font-size:11.5px">ждут выполнения — на вас ответственным</small></span><b>'+bd.tasks+'</b></a>';
    if(bd.feedback) rows+='<a class="cup-bell-row" href="/admin.html#feedback"><span>Обратная связь — новые обращения <small style="display:block;color:var(--text-3);font-size:11.5px">идеи и проблемы от сотрудников</small></span><b>'+bd.feedback+'</b></a>';
    if(bd.procurement) rows+='<a class="cup-bell-row" href="/procurement.html"><span>Закупки — ждут вашего действия</span><b>'+bd.procurement+'</b></a>';
    var items=(BELL.items&&BELL.items.length)?BELL.items.slice(0,12).map(function(it){
      var t=esc(it.title||it.label||it.name||'Действие'); var href=it.url||it.href||'';
      var sub=it.subtitle||it.module||it.stage||'';
      return '<div class="cup-bell-itw"><a class="cup-bell-it" href="'+(href||'#')+'"><span class="cup-bell-it-t">'+t+'</span>'+(sub?'<span class="cup-bell-it-s">'+esc(sub)+'</span>':'')+'</a>'+
        (it.key?'<button class="cup-bell-dis" data-key="'+esc(it.key)+'" title="Убрать уведомление" aria-label="Убрать уведомление">'+nsvg('close')+'</button>':'')+'</div>';
    }).join(''):'';
    var body = BELL.count ? (rows?'<div class="cup-bell-rows">'+rows+'</div>':'')+(items?'<div class="cup-bell-list">'+items+'</div>':'')
                          : '<div class="cup-bell-empty">Новых действий нет</div>';
    var ov=document.createElement('div'); ov.id='cupBellOv'; ov.className='cup-bell-ov';
    ov.innerHTML='<div class="cup-bell-card"><div class="cup-bell-h"><b>Уведомления</b>'+
      (BELL.count?'<span class="cup-bell-cnt">'+BELL.count+'</span>':'')+
      '<button class="cup-bell-x" aria-label="Закрыть">'+nsvg('close')+'</button></div>'+body+'</div>';
    document.body.appendChild(ov);
    ov.addEventListener('click',function(e){ if(e.target===ov) closeBell(); });
    ov.querySelector('.cup-bell-x').onclick=closeBell;
    var dis=ov.querySelectorAll('.cup-bell-dis');
    for(var j=0;j<dis.length;j++) dis[j].onclick=function(e){ e.preventDefault(); e.stopPropagation(); var k=this.getAttribute('data-key'); this.disabled=true;
      fetch('/api/notify/dismiss',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:k})}).then(function(r){return r.json();}).then(function(){ loadPending(); }).catch(function(){}); };
  }

  // ── Каталог модулей (снято с портала) ───────────────────────────────────────
  var MODULES = [
    {c:'PLN',n:'Планировщик',h:'/planner.html',g:'service'},
    {c:'SVC',n:'Сервисные заявки',h:'/index.html',g:'service'},
    {c:'EQP',n:'Карта оборудования',h:'/equipment-map.html',g:'service'},
    {c:'LIC',n:'Карта лицензий ГМК',h:'/licenses-map.html',g:'sales'},
    {c:'REL',n:'Связи сделок',h:'/relations.html',g:'sales'},
    {c:'MAIL',n:'Почта',h:'/mail.html',g:'analytics'},
    {c:'KP',n:'Коммерческие предложения',h:'/kp-hub.html',g:'sales'},
    {c:'BONUS',n:'Бонусы инженеров',h:'/bonus.html',g:'service'},
    {c:'STATS',n:'Статистика',h:'/stats.html',g:'analytics'},
    {c:'CONTR',n:'Контракты',h:'/contracts.html',g:'finance'},
    {c:'DEBT',n:'Дебет',h:'/finance-debt.html',g:'finance'},
    {c:'STOCK',n:'Склад',h:'/finance-stock.html',g:'supply'},
    {c:'QUALITY',n:'Качество',h:'/finance-quality.html',g:'finance'},
    {c:'ADV',n:'Авансы',h:'/finance-advances.html',g:'finance'},
    {c:'CASHFLOW',n:'Cash Flow',h:'/finance-cashflow.html',g:'finance'},
    {c:'CMP',n:'Компании',h:'/companies.html',g:'sales'},
    {c:'SALE',n:'План продаж',h:'/plansales.html',g:'sales'},
    {c:'NKT',n:'НКТ',h:'/nct.html',g:'supply'},
    {c:'PROJ',n:'КАМ',h:'/kam.html',g:'sales'},
    {c:'LOG',n:'Логистика',h:'/logistics.html',g:'supply'},
    {c:'LGX',n:'Logistics',h:'/logistics-legacy.html',g:'supply'},
    {c:'OPS',n:'Реализация',h:'/operational.html',g:'supply'},
    {c:'PROC',n:'Закупки',h:'/procurement.html',g:'supply'},
    {c:'CAM',n:'Рассылки',h:'/campaigns.html',g:'analytics'},
    {c:'TC',n:'Курсы ТЦ',h:'/tc.html#training',g:'lab'},
    {c:'TC_WK',n:'Исследования',h:'/tc.html#works',g:'lab'},
    {c:'TC_EQ',n:'Приборы лаборатории',h:'/tc.html#equipment',g:'lab'},
    {c:'TC_ST',n:'Склад лаборатории',h:'/tc.html#stock',g:'lab'},
    {c:'TC_QM',n:'СМК (ISO 17025)',h:'/tc.html#qms',g:'lab'},
    {c:'TC_AN',n:'Аналитика ТЦ',h:'/tc.html#analytics',g:'lab'},
    {c:'MSG',n:'Мессенджер',h:'/messenger.html',g:'system'},
    {c:'CAL',n:'Календарь',h:'/calendar.html',g:'system'},
    {c:'KB',n:'База знаний',h:'/knowledge.html',g:'system'},
    {c:'ADM',n:'Управление',h:'/admin.html',g:'system'}
  ];
  var CATS = [
    {id:'sales',name:'Продажи и клиенты',c:'#2f6ad9'},
    {id:'service',name:'Сервис и инженеры',c:'#13a08a'},
    {id:'supply',name:'Поставки и склад',c:'#d98a12'},
    {id:'finance',name:'Финансы',c:'#C53B2F'},
    {id:'analytics',name:'Аналитика и связь',c:'#7a5cd0'},
    {id:'lab',name:'Лаборатория и ТЦ',c:'#1a7f54'},
    {id:'system',name:'Система',c:'#6a7488'}
  ];
  var CICON = {
    sales:'<path d="M3 17l5-5 4 4 8-8"/><path d="M16 4h4v4"/>',
    service:'<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2-2 2.3-2.3z"/>',
    supply:'<path d="M3 7l9-4 9 4-9 4-9-4z"/><path d="M3 7v10l9 4 9-4V7"/><path d="M12 11v10"/>',
    finance:'<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
    analytics:'<path d="M12 3a9 9 0 1 0 9 9h-9V3z"/><path d="M14 3.5A9 9 0 0 1 20.5 10H14V3.5z"/>',
    lab:'<path d="M9 3h6M10 3v6l-4.5 8a1.5 1.5 0 0 0 1.3 2.2h10.4a1.5 1.5 0 0 0 1.3-2.2L14 9V3M7.5 15h9"/>',
    system:'<circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1l2-1.5-2-3.5-2.4 1a7 7 0 0 0-1.7-1l-.3-2.5h-4l-.3 2.5a7 7 0 0 0-1.7 1l-2.4-1-2 3.5 2 1.5a7 7 0 0 0 0 2l-2 1.5 2 3.5 2.4-1a7 7 0 0 0 1.7 1l.3 2.5h4l.3-2.5a7 7 0 0 0 1.7-1l2.4 1 2-3.5-2-1.5c.1-.3.1-.6.1-1z"/>'
  };
  function cicon(g){ return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'+(CICON[g]||CICON.system)+'</svg>'; }
  // Уникальная иконка под каждый модуль (как в AN). Фолбэк — иконка секции.
  var MICON = {
    PLN:'<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/>',
    SVC:'<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2-2 2.3-2.3z"/>',
    EQP:'<path d="M12 21s7-6.2 7-11a7 7 0 1 0-14 0c0 4.8 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/>',
    LIC:'<path d="M6 3h12v18l-6-4-6 4z"/>',
    REL:'<path d="M9 15l6-6"/><path d="M14 7l1-1a3.5 3.5 0 0 1 5 5l-1 1"/><path d="M10 17l-1 1a3.5 3.5 0 0 1-5-5l1-1"/>',
    MAIL:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
    KP:'<path d="M7 3h7l5 5v13H5V5a2 2 0 0 1 2-2z"/><path d="M14 3v5h5M9 13h6M9 17h5"/>',
    BONUS:'<circle cx="12" cy="9" r="5"/><path d="M9 13.5L8 21l4-2 4 2-1-7.5"/>',
    STATS:'<path d="M4 4v16h16"/><rect x="7" y="11" width="3" height="6"/><rect x="12" y="7" width="3" height="10"/><rect x="17" y="13" width="3" height="4"/>',
    CONTR:'<path d="M7 3h7l5 5v13H5V5a2 2 0 0 1 2-2z"/><path d="M14 3v5h5"/><path d="M8.5 15l2 2 4-4"/>',
    DEBT:'<path d="M3 7a2 2 0 0 1 2-2h12v4"/><path d="M3 7v10a2 2 0 0 0 2 2h14V9H5a2 2 0 0 1-2-2z"/><circle cx="16" cy="13.5" r="1.3"/>',
    STOCK:'<path d="M3 7l9-4 9 4-9 4-9-4z"/><path d="M3 7v10l9 4 9-4V7"/><path d="M12 11v10"/>',
    QUALITY:'<path d="M12 3l8 3v5c0 5-3.5 8-8 10-4.5-2-8-5-8-10V6z"/><path d="M9 12l2 2 4-4"/>',
    ADV:'<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 10v4M18 10v4"/>',
    CASHFLOW:'<path d="M3 12h4l3 8 4-16 3 8h4"/>',
    CMP:'<rect x="5" y="3" width="14" height="18" rx="1"/><path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2"/>',
    SALE:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>',
    NKT:'<path d="M4 5v14M7.5 5v14M11 5v14M13.5 5v10M17 5v14M20 5v14"/>',
    PROJ:'<circle cx="9" cy="8" r="3.2"/><path d="M3 20v-1a6 6 0 0 1 12 0v1"/><path d="M16 5.6a3 3 0 0 1 0 5.4M18.5 20v-1a5 5 0 0 0-3-4.6"/>',
    LOG:'<rect x="2" y="6" width="13" height="10" rx="1"/><path d="M15 9h4l3 3v4h-7z"/><circle cx="6" cy="18" r="1.6"/><circle cx="18" cy="18" r="1.6"/>',
    OPS:'<path d="M4 4h16l-6 8v6l-4 2v-8z"/>',
    PROC:'<circle cx="9" cy="20" r="1.3"/><circle cx="18" cy="20" r="1.3"/><path d="M3 4h2l2.3 11a1.5 1.5 0 0 0 1.5 1.2h8.4a1.5 1.5 0 0 0 1.5-1.2L21 7H6"/>',
    CAM:'<path d="M3 11v2a1 1 0 0 0 1 1h2l9 5V5l-9 5H4a1 1 0 0 0-1 1z"/><path d="M18 9.5a3 3 0 0 1 0 5"/>',
    TC:'<path d="M12 5 2 9.5 12 14l10-4.5z"/><path d="M6 11.5V16c0 1.3 2.7 2.5 6 2.5s6-1.2 6-2.5v-4.5"/>',
    TC_WK:'<path d="M9 3h6M10 3v6l-4.5 8a1.5 1.5 0 0 0 1.3 2.2h10.4a1.5 1.5 0 0 0 1.3-2.2L14 9V3M7.5 15h9"/>',
    TC_EQ:'<rect x="6" y="3" width="12" height="7" rx="1"/><path d="M9 10v8M15 10v8M6 18h12"/>',
    TC_ST:'<rect x="4" y="7" width="16" height="13" rx="1"/><path d="M4 11h16M9 7V4h6v3"/>',
    TC_QM:'<path d="M7 3h7l5 5v13H5V5a2 2 0 0 1 2-2z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/>',
    TC_AN:'<path d="M12 3a9 9 0 1 0 9 9h-9V3z"/><path d="M14 3.5A9 9 0 0 1 20.5 10H14V3.5z"/>',
    ADM:'<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2 2M16.7 16.7l2 2M18.7 5.3l-2 2M7.3 16.7l-2 2"/>',
    MSG:'<path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.4 9 9 0 0 1-3.9-.9L3 21l1.9-5.1A8.4 8.4 0 0 1 4 11.5 8.5 8.5 0 0 1 12.5 3 8.5 8.5 0 0 1 21 11.5z"/>',
    KB:'<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19a2 2 0 0 1 2-2h13"/><path d="M8 7h7M8 11h7"/>',
    CAL:'<rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9h18M8 2.5v4M16 2.5v4"/>'
  };
  function micon(code, g){ var p=MICON[code]||CICON[g]||CICON.system;
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'+p+'</svg>'; }

  // ── Персонализация: «Часто» (топ модулей пользователя) ──────────────────────
  var TOP = null;
  function currentCode(){
    var p=(location.pathname||'').toLowerCase();
    var h=(location.hash||'').toLowerCase().replace(/^#/,'');
    var same=MODULES.filter(function(m){return m.h.split('#')[0].toLowerCase()===p;});
    if(!same.length) return null;
    if(same.length===1) return same[0].c;
    var byHash=same.filter(function(m){return (m.h.split('#')[1]||'').toLowerCase()===h;});
    return byHash.length ? byHash[0].c : same[0].c;
  }
  function track(){
    var c=currentCode(); if(!c) return;
    try{ fetch('/api/portal/track-module',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({code:c})}).catch(function(){}); }catch(e){}
  }
  function loadTop(cb){
    try{ fetch('/api/portal/my-top-modules').then(function(r){return r.json();})
      .then(function(d){ TOP=(d&&d.items)||[]; if(cb)cb(); })
      .catch(function(){ TOP=TOP||[]; if(cb)cb(); }); }
    catch(e){ TOP=TOP||[]; if(cb)cb(); }
  }

  // Доступ: admin → всё; иначе — выданные коды; ADM только суперадмину.
  var ALLOWED = null, ROLE = '', NAME = '';
  var ROLE_RU = { superadmin:'Суперадмин', admin:'Администратор', coordinator:'Координатор',
    manager:'Менеджер', engineer:'Инженер', tc:'Тренинг-центр', viewer:'Просмотр',
    logist:'Логист', store:'Склад', accountant:'Бухгалтер', marketolog:'Маркетолог' };
  function loadAccess(cb){
    var done=0, acc=null, me=null;
    function fin(){ if(++done<2) return;
      var set=null;
      if(acc && acc.admin) set=null;                 // всё
      else set = new Set((acc && acc.modules)||[]);
      ALLOWED=set; ROLE=(me&&me.role)||''; NAME=(me&&(me.displayName||me.username))||''; cb(); }
    try{ fetch('/auth/me').then(function(r){return r.json();}).then(function(d){me=(d&&d.user)||{};fin();}).catch(fin); }catch(e){fin();}
    try{ fetch('/api/portal/my-access').then(function(r){return r.json();}).then(function(d){acc=d||{};fin();}).catch(fin); }catch(e){fin();}
  }
  function visibleModules(){
    return MODULES.filter(function(m){
      if(m.c==='MSG'||m.c==='CAL') return true;     // мессенджер и календарь — всем сотрудникам
      if(m.c==='KB') return ROLE==='admin'||ROLE==='superadmin'; // база знаний — админам
      if(m.c==='ADM') return ROLE==='superadmin';
      if(ALLOWED===null) return true;               // admin
      return ALLOWED.has(m.c);
    });
  }

  // ── Экран «Все разделы» ──────────────────────────────────────────────────────
  var allov=null;
  function closeAll(){ if(allov){allov.remove();allov=null;} }
  function openAll(){
    var mods=visibleModules();
    closeAll();
    allov=document.createElement('div'); allov.className='cup-allov';
    var html='<div class="cup-allov-top"><div class="cup-allov-t">Все разделы</div>'+
      '<button class="cup-allov-x" aria-label="Закрыть">'+nsvg('close')+'</button></div>'+
      '<div class="cup-allov-srch"><span>'+nsvg('search')+'</span><input id="cupAllQ" placeholder="Найти раздел…" autocomplete="off"></div>'+
      '<div class="cup-allov-body" id="cupAllBody"></div>'+
      (NAME ? '<a class="cup-allov-user" href="/account.html"><span class="cup-allov-av">'+esc(NAME.slice(0,1).toUpperCase())+'</span>'+
        '<span class="cup-allov-un"><b>'+esc(NAME)+'</b><small>'+esc(ROLE_RU[ROLE]||ROLE||'')+'</small></span></a>' : '')+
      '<div class="cup-allov-foot">'+
        '<button data-a="acc">Кабинет</button>'+
        '<button data-a="help">Помощь</button>'+
        '<button data-a="out">Выйти</button>'+
      '</div>';
    allov.innerHTML=html;
    document.body.appendChild(allov);
    var foot=allov.querySelector('.cup-allov-foot');
    foot.addEventListener('click',function(e){ var b=e.target.closest('button'); if(!b) return; var a=b.getAttribute('data-a');
      if(a==='acc'){ closeAll(); go('/account.html'); }
      else if(a==='help'){ closeAll(); clickId('pls-help-btn'); }
      else if(a==='out'){ closeAll(); doLogout(); } });
    function topSection(q){
      if(q || !TOP || !TOP.length) return '';
      var byCode={}; mods.forEach(function(m){byCode[m.c]=m;});
      var catc={}; CATS.forEach(function(x){catc[x.id]=x.c;});
      var list=TOP.map(function(c){return byCode[c];}).filter(Boolean).slice(0,6);
      if(list.length<2) return '';          // показываем, только когда реально есть что подтянуть
      return '<div class="cup-allsec cup-allsec-top"><div class="cup-allsec-h">Часто</div><div class="cup-allgrid">'+
        list.map(function(m){ var cc=catc[m.g]||'#6a7488';
          return '<a class="cup-alltile" href="'+m.h+'">'+
            '<span class="cup-alltile-i" style="color:'+cc+';background:color-mix(in srgb,'+cc+' 12%,var(--surface))">'+micon(m.c,m.g)+'</span>'+
            '<span class="cup-alltile-n">'+esc(m.n)+'</span></a>'; }).join('')+
        '</div></div>';
    }
    function render(q){
      q=(q||'').toLowerCase().trim();
      var body=document.getElementById('cupAllBody'); var out=topSection(q);
      CATS.forEach(function(cat){
        var list=mods.filter(function(m){return m.g===cat.id && (!q || m.n.toLowerCase().indexOf(q)>=0);});
        if(!list.length) return;
        out+='<div class="cup-allsec"><div class="cup-allsec-h">'+esc(cat.name)+'</div><div class="cup-allgrid">'+
          list.map(function(m){ return '<a class="cup-alltile" href="'+m.h+'">'+
            '<span class="cup-alltile-i" style="color:'+cat.c+';background:color-mix(in srgb,'+cat.c+' 12%,var(--surface))">'+micon(m.c,cat.id)+'</span>'+
            '<span class="cup-alltile-n">'+esc(m.n)+'</span></a>'; }).join('')+
          '</div></div>';
      });
      body.innerHTML = out || '<div class="cup-allov-empty">Ничего не найдено</div>';
    }
    render('');
    if(TOP===null) loadTop(function(){ if(allov){ var q=document.getElementById('cupAllQ'); render(q?q.value:''); } });
    allov.querySelector('.cup-allov-x').onclick=closeAll;
    var qi=document.getElementById('cupAllQ'); if(qi) qi.addEventListener('input',function(){render(qi.value);});
    allov.addEventListener('click',function(e){ if(e.target===allov) closeAll(); });
  }

  // ── Нижняя навигация ─────────────────────────────────────────────────────────
  var path=(location.pathname||'/').replace(/\/+$/,'')||'/';
  var isHome=(path===''||path==='/'||/\/portal\.html$/.test(path));
  var isTasks=/\/board\.html$/.test(path);
  var NAV_MORE='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg>';
  function build(){
    if(document.getElementById('cupMobNav')) return;
    var nav=document.createElement('nav'); nav.id='cupMobNav'; nav.className='cup-mobnav';
    function tab(svgHtml,label,active){ return '<a href="javascript:void(0)" class="'+(active?'on':'')+'">'+svgHtml+'<span>'+label+'</span></a>'; }
    nav.innerHTML =
      tab(nsvg('home'),'Главная',isHome)+
      tab(nsvg('tasks'),'Задачи',isTasks)+
      tab(nsvg('search'),'Поиск',false)+
      tab(NAV_MORE,'Ещё',false);
    document.body.appendChild(nav);
    var a=nav.querySelectorAll('a');
    a[0].onclick=function(){ go('/portal.html'); };
    a[1].onclick=function(){ go('/board.html'); };
    a[2].onclick=openSearch;
    a[3].onclick=openAll;
  }

  // ── Единая мобильная шапка модуля ────────────────────────────────────────────
  // Все родные шапки модулей (разной вёрстки) заменяем одной геометрически
  // выверенной полосой: [←] [Название модуля] [⟳] [⎋]. Родную шапку прячем
  // только на ≤640px; её кнопки обновления/выхода проксируем кликом.
  function findByText(sel, re){ var els=document.querySelectorAll(sel);
    for(var i=0;i<els.length;i++){ var t=(els[i].textContent||'').trim(); if(re.test(t)) return els[i]; } return null; }
  function moduleTitle(){
    var c=currentCode();
    if(c){ for(var i=0;i<MODULES.length;i++){ if(MODULES[i].c===c) return MODULES[i].n; } }
    var el=document.querySelector('.hsub,.h-sub,.top h1,header h1,.hdr h1,.hdr .hsub,h1');
    var t=el?(el.textContent||'').trim():'';
    if(!t){ t=(document.title||'').split(/[—·|]/)[0].trim(); }
    return t.replace(/^[^\wА-Яа-яЁё]+/,'').trim();   // срезаем ведущие эмодзи/символы
  }
  function nativeRefresh(){ return document.querySelector('#refreshBtn,#btnRef,#refresh,[data-refresh]') || findByText('button,a', /обнов/i); }
  function nativeLogout(){ return document.querySelector('[onclick*="logout"]') || findByText('button,a', /^выйти$/i); }
  function nativeBack(){ return findByText('a,button', /все модули|^←?\s*ЦУП$/i); }
  function buildTopbar(){
    if(isHome) return;                                  // на главной своя шапка
    if(document.getElementById('cupTopbar')) return;
    var back=nativeBack();
    var native=back ? (back.closest('header,.header,.hdr,.top,.topbar,.appbar') || back.parentElement)
                    : document.querySelector('header,.header,.hdr,.top');
    if(native) native.classList.add('cup-nativehdr-hide');
    var ref=nativeRefresh();
    var bar=document.createElement('header'); bar.id='cupTopbar'; bar.className='cup-topbar';
    bar.innerHTML=
      '<button class="cup-tb-ic cup-tb-back" aria-label="Назад">'+ticon('back')+'</button>'+
      '<div class="cup-tb-title">'+esc(moduleTitle())+'</div>'+
      '<div class="cup-tb-act">'+
        clusterHTML()+
        (ref?'<button class="cup-tb-ic" data-a="refresh" aria-label="Обновить">'+ticon('refresh')+'</button>':'')+
      '</div>';
    document.body.appendChild(bar);
    document.body.classList.add('cup-has-topbar');
    bar.querySelector('.cup-tb-back').onclick=function(){ go('/portal.html'); };
    var act=bar.querySelector('.cup-tb-act');
    wireCluster(act);
    if(act) act.addEventListener('click',function(e){ var b=e.target.closest('button[data-a]'); if(!b) return;
      if(b.getAttribute('data-a')==='refresh' && ref){ try{ref.click();}catch(_){} } });
  }

  // ── Бургер на главной: открывает экран «Все разделы» ─────────────────────────
  function buildBurger(){
    if(!isHome) return;
    if(document.getElementById('cupBurger')) return;
    var btn=document.createElement('button');
    btn.id='cupBurger'; btn.className='cup-burger'; btn.setAttribute('aria-label','Разделы');
    btn.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';
    btn.onclick=openAll;
    var bar=document.querySelector('.topbar');
    if(bar) bar.insertBefore(btn, bar.firstChild);
    else { btn.classList.add('cup-burger-float'); document.body.appendChild(btn); }
  }

  // ── Блок «Часто» на главной (быстрый доступ к топ-модулям пользователя) ───────
  function buildHomeFav(){
    if(!isHome) return;
    var host=document.getElementById('cupHomeFav');
    function render(){
      var mods=visibleModules(); var byCode={}; mods.forEach(function(m){byCode[m.c]=m;});
      var catc={}; CATS.forEach(function(x){catc[x.id]=x.c;});
      // Моб. — ровно 3 (одна строка); веб — сколько плиток (92px) помещается в одну строку главной.
      var vw=window.innerWidth||document.documentElement.clientWidth||360;
      var cap;
      if(vw<=640){ cap=3; }
      else { var mn2=document.querySelector('main'); var w=(mn2&&mn2.clientWidth)||vw||1000; cap=Math.max(4, Math.floor((w-16)/96)); }
      // Мессенджер и База знаний закреплены в начале «Часто», чтобы всегда были на виду.
      var pinned=[]; if(byCode['MSG']) pinned.push(byCode['MSG']); if(byCode['KB']) pinned.push(byCode['KB']);
      var rest=(TOP||[]).map(function(c){return byCode[c];}).filter(Boolean).filter(function(m){return m.c!=='MSG'&&m.c!=='KB';});
      var list=pinned.concat(rest).slice(0,Math.max(cap,pinned.length+1));
      if(list.length<2){ if(host) host.remove(); return; }
      if(!host || !host.isConnected){
        host=document.createElement('div'); host.id='cupHomeFav'; host.className='cup-homefav';
        var anchor=document.getElementById('today');
        if(anchor && anchor.parentNode) anchor.parentNode.insertBefore(host, anchor.nextSibling);
        else { var mn=document.querySelector('main'); if(mn) mn.insertBefore(host, mn.firstChild); else return; }
      }
      host.innerHTML='<div class="cup-allsec cup-allsec-top"><div class="cup-allsec-h">Часто</div><div class="cup-allgrid">'+
        list.map(function(m){ var cc=catc[m.g]||'#6a7488';
          return '<a class="cup-alltile" href="'+m.h+'">'+
            '<span class="cup-alltile-i" style="color:'+cc+';background:color-mix(in srgb,'+cc+' 12%,var(--surface))">'+micon(m.c,m.g)+'</span>'+
            '<span class="cup-alltile-n">'+esc(m.n)+'</span></a>'; }).join('')+
        '</div></div>';
    }
    render();
    if(!buildHomeFav._rz){ buildHomeFav._rz=true; var _t; window.addEventListener('resize',function(){ clearTimeout(_t); _t=setTimeout(render,180); }); }
    if(TOP===null) loadTop(render);
  }

  // ── Приветственная карточка на главной (вместо «фото-героя») ─────────────────
  var GACT={
    req:'<path d="M12 5v14M5 12h14"/>',
    task:'<path d="M9 11l3 3L20 6"/><path d="M20 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"/>',
    search:'<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
    kb:'<path d="M4 5a2 2 0 0 1 2-2h12v18H6a2 2 0 0 1-2-2zM8 7h7M8 11h7"/>',
    msg:'<path d="M21 11.5a8.4 8.4 0 0 1-12 7.6L3 21l1.9-5.7A8.4 8.4 0 1 1 21 11.5z"/>',
    cal:'<rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9h18M8 2.5v4M16 2.5v4"/>'
  };
  function gsvg(n){ return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">'+GACT[n]+'</svg>'; }
  function greetWord(){ var h=new Date().getHours(); return h<6?'Доброй ночи':h<12?'Доброе утро':h<18?'Добрый день':'Добрый вечер'; }
  function firstName(){ var n=(NAME||'').trim(); return n?n.split(/\s+/)[0]:''; }
  function setGreetName(){ var e=document.getElementById('cupGreetName'); if(!e) return;
    var fn=firstName(); e.textContent = fn ? (fn+', на сегодня') : 'на сегодня'; }
  function buildHomeGreet(){
    if(!isHome) return;
    if(document.getElementById('cupGreet')) return;
    var card=document.createElement('div'); card.id='cupGreet'; card.className='cup-greet';
    card.innerHTML=
      '<div class="cup-greet-hi">'+esc(greetWord())+'</div>'+
      '<div class="cup-greet-name" id="cupGreetName">на сегодня</div>'+
      '<div class="cup-greet-acts">'+
        '<button data-g="cal"><span>'+gsvg('cal')+'</span>Календарь</button>'+
        '<button data-g="msg"><span>'+gsvg('msg')+'</span>Мессенджер</button>'+
        '<button data-g="search"><span>'+gsvg('search')+'</span>Поиск</button>'+
      '</div>';
    var anchor=document.getElementById('today');
    var mn=document.querySelector('main');
    if(anchor && anchor.parentNode) anchor.parentNode.insertBefore(card, anchor);
    else if(mn) mn.insertBefore(card, mn.firstChild);
    card.querySelector('.cup-greet-acts').addEventListener('click',function(e){
      var b=e.target.closest('button'); if(!b) return; var g=b.getAttribute('data-g');
      if(g==='cal') go('/calendar.html');
      else if(g==='msg') go('/messenger.html');
      else if(g==='search'){ if(!clickId('pls-sr-btn')) openSearch(); } });
    setGreetName();
    applyGreetAccess();
  }
  // Кнопка «База знаний» — только админам/суперадминам (страница им и доступна).
  function applyGreetAccess(){
    var kb=document.querySelector('.cup-greet-kb'); if(!kb) return;
    kb.style.display=(ROLE==='admin'||ROLE==='superadmin')?'':'none';
  }

  // Статичные иконки (Ассистент/Тема/Связь) в шапке главной — рядом с брендом.
  function buildHomeActions(){
    if(!isHome) return;
    var bar=document.querySelector('.topbar'); if(!bar) return;
    if(bar.querySelector('.cup-topacts')) return;
    var box=document.createElement('div'); box.className='cup-topacts';
    box.innerHTML=clusterHTML();
    bar.appendChild(box);
    wireCluster(box);
  }
  function doLogout(){
    var b=document.querySelector('[onclick*="logout"]')||findByText('button,a',/^выйти$/i);
    if(b){ try{ b.click(); return; }catch(_){} }
    try{ fetch('/auth/logout',{method:'POST'}).finally(function(){ location.href='/login.html'; }); }
    catch(e){ location.href='/login.html'; }
  }

  window.cupOpenBell=function(){ openBell(); loadPending(); };
  function start(){ if(isHome) document.body.classList.add('cup-home');
    // Открыли по пушу «Новых действий: N» — сразу показать список.
    if(/[?&]bell=1/.test(location.search)) setTimeout(function(){ window.cupOpenBell(); }, 900);
    loadAccess(function(){ setGreetName(); applyGreetAccess(); }); build(); buildTopbar(); buildBurger(); buildHomeActions(); buildHomeGreet(); buildHomeFav(); track(); loadTop(); loadPending();
    setInterval(loadPending, 60000);
    document.addEventListener('visibilitychange', function(){ if(document.visibilityState==='visible') loadPending(); }); }
  if(document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();

/* Кнопка «Назад» (телефон: жест/кнопка Android, iOS-свайп) закрывает открытое окно,
   а не уводит со страницы. Любое всплывающее окно/панель (комментарии в Дебиторке,
   карточки КАМ, колокольчик и т.п.) при появлении кладёт запись в историю; «Назад»
   её снимает и закрывает окно — пользователь остаётся в модуле. Если окно закрыли
   крестиком — лишнюю запись истории тихо убираем. Работает на всех страницах. */
(function () {
  if (window.__cupOvBack) return; window.__cupOvBack = 1;
  var SEL = '[class*="ov"],[id*="ov"],[class*="Ov"],[id*="Ov"],[class*="modal"],[id*="modal"],[class*="Modal"],[id*="Modal"],' +
            '[class*="overlay"],[class*="drawer"],[id*="drawer"],[class*="sheet"],[class*="backdrop"],[role="dialog"]';
  var open = [], ignorePop = 0, leaving = false, timer = null;
  // Что видно сразу после загрузки (каркас страницы с position:fixed, фон и т.п.) —
  // не окно: такие элементы не отслеживаем никогда.
  var base = null;
  window.addEventListener('beforeunload', function () { leaving = true; });
  window.addEventListener('pagehide', function () { leaving = true; });
  function isOv(el) {
    if (!el || !el.isConnected || el.id === 'pls-toolbar') return false;
    var cs = getComputedStyle(el);
    if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none' || parseFloat(cs.opacity) < 0.05) return false;
    var r = el.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight;
    return r.width >= vw * 0.5 && r.height >= vh * 0.5;
  }
  function current() {
    var list = [], c = document.querySelectorAll(SEL);
    for (var i = 0; i < c.length; i++) if (isOv(c[i])) list.push(c[i]);
    return list.filter(function (e) { return !list.some(function (o) { return o !== e && o.contains(e); }); });
  }
  function scan() {
    timer = null;
    if (leaving) return;
    var cur = current();
    if (!base) { base = cur; return; }
    cur = cur.filter(function (e) { return base.indexOf(e) < 0; });
    // закрытые (крестиком/фоном) — убираем их запись из истории
    for (var i = open.length - 1; i >= 0; i--) {
      if (cur.indexOf(open[i]) < 0) {
        open.splice(i, 1);
        if (history.state && history.state.cupOv) { ignorePop++; history.back(); }
      }
    }
    cur.forEach(function (e) {
      if (open.indexOf(e) < 0) { open.push(e); try { history.pushState({ cupOv: Date.now() }, ''); } catch (_) {} }
    });
  }
  function later() { if (!timer) timer = setTimeout(scan, 150); }
  function closeEl(el) {
    var btn = el.querySelector('[aria-label*="акрыть"],[title*="акрыть"],[class*="close"],[class*="-x"],.x,.close');
    if (!btn) {
      var bs = el.querySelectorAll('button,a,span,div');
      for (var i = 0; i < bs.length && !btn; i++) {
        var t = (bs[i].textContent || '').trim();
        if (bs[i].children.length <= 1 && /^(×|✕|✖|✗|закрыть|отмена)$/i.test(t)) btn = bs[i];
      }
    }
    if (btn) { try { btn.click(); } catch (_) {} }
    setTimeout(function () {
      if (!isOv(el)) return;
      // нет крестика — «клик по фону» (почти все окна закрываются так)
      try { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); } catch (_) {}
      setTimeout(function () {
        if (!isOv(el)) return;
        ['open', 'show', 'active', 'on', 'visible'].forEach(function (c) { el.classList.remove(c); });
        if (isOv(el)) el.style.display = 'none';
      }, 60);
    }, 60);
  }
  window.addEventListener('popstate', function () {
    if (ignorePop > 0) { ignorePop--; return; }
    var el = open.pop();
    if (el && el.isConnected) closeEl(el);
  });
  function start() {
    try { new MutationObserver(later).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open'] }); } catch (_) {}
    setTimeout(scan, 1200); // базовый снимок — когда страница дорисовалась
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
