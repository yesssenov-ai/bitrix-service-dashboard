const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const speakeasy = require('speakeasy');
const { Pool } = require('pg');
const { VALID_ROLES } = require('./constants');

// ── Validate required env vars at startup ────────────────────────────────────
const REQUIRED_ENV = ['DATABASE_URL', 'JWT_SECRET', 'ADMIN_USERNAME', 'ADMIN_PASSWORD'];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`❌ Missing required environment variable: ${key}`);
    process.exit(1);
  }
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  // Пулер Supabase в session-режиме даёт 15 подключений на пользователя БД; при max 20
  // на старте ловили EMAXCONNSESSION. 12 — с запасом под ручные подключения; сверх этого
  // запросы ждут в очереди пула, а не падают. Переопределяется PG_POOL_MAX.
  max: parseInt(process.env.PG_POOL_MAX || '12', 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 8000,
});

const JWT_SECRET = process.env.JWT_SECRET;
const SESSION_HOURS = 8;

// ── DB Init ───────────────────────────────────────────────────────────────────
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ticketsmodule_users (
      id SERIAL PRIMARY KEY,
      username VARCHAR(100) UNIQUE NOT NULL,
      display_name VARCHAR(200) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(50) NOT NULL DEFAULT 'viewer',
      totp_secret VARCHAR(255),
      totp_enabled BOOLEAN DEFAULT false,
      active BOOLEAN DEFAULT true,
      engineer_name VARCHAR(200),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_audit_logs (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES ticketsmodule_users(id) ON DELETE SET NULL,
      username VARCHAR(100),
      action VARCHAR(100) NOT NULL,
      ticket_id INTEGER,
      details JSONB DEFAULT '{}',
      ip VARCHAR(100),
      user_agent TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_telegram_links (
      id SERIAL PRIMARY KEY,
      bitrix_user_id INTEGER UNIQUE NOT NULL,
      telegram_chat_id BIGINT NOT NULL,
      telegram_username VARCHAR(200),
      linked_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_notified_overdue (
      ticket_id INTEGER PRIMARY KEY,
      notified_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_equipment_geo (
      item_id INTEGER PRIMARY KEY,
      address TEXT,
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      geocoded_at TIMESTAMPTZ DEFAULT NOW(),
      geocode_failed BOOLEAN DEFAULT false
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_equipment_cache (
      id INTEGER PRIMARY KEY DEFAULT 1,
      data JSONB NOT NULL,
      device_names JSONB DEFAULT '{}',
      built_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_login_attempts (
      ip VARCHAR(100) NOT NULL,
      attempted_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_login_ip ON ticketsmodule_login_attempts(ip, attempted_at DESC);

    CREATE TABLE IF NOT EXISTS ticketsmodule_planner_events (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL,
      resource VARCHAR(200) NOT NULL,
      title VARCHAR(500) DEFAULT '',
      type VARCHAR(20) NOT NULL DEFAULT 'trip',
      start_at TIMESTAMPTZ NOT NULL,
      end_at TIMESTAMPTZ NOT NULL,
      all_day BOOLEAN DEFAULT false,
      confirmed BOOLEAN DEFAULT false,
      note TEXT DEFAULT '',
      fields JSONB DEFAULT '{}',
      clients JSONB DEFAULT '[]',
      bitrix_item_id INTEGER,
      bitrix_sync_hash VARCHAR(64),
      source VARCHAR(20) NOT NULL DEFAULT 'manual',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_planner_ev_resource ON ticketsmodule_planner_events(resource);
    CREATE INDEX IF NOT EXISTS idx_tm_planner_ev_bitrix ON ticketsmodule_planner_events(bitrix_item_id);
    CREATE INDEX IF NOT EXISTS idx_tm_planner_ev_group ON ticketsmodule_planner_events(group_id);

    CREATE TABLE IF NOT EXISTS ticketsmodule_planner_datafields (
      id VARCHAR(20) PRIMARY KEY,
      name VARCHAR(200) NOT NULL,
      type VARCHAR(20) NOT NULL,
      options JSONB DEFAULT '[]',
      required BOOLEAN DEFAULT false,
      sort_order INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_planner_config (
      key VARCHAR(50) PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_module_access (
      bitrix_user_id INTEGER PRIMARY KEY,
      modules JSONB NOT NULL DEFAULT '[]',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_user_prefs (
      user_id INTEGER NOT NULL,
      key VARCHAR(50) NOT NULL,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, key)
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_notification_log (
      id SERIAL PRIMARY KEY,
      sent_at TIMESTAMPTZ DEFAULT NOW(),
      bitrix_item_id INTEGER,
      reason VARCHAR(100),
      channel VARCHAR(20) NOT NULL,
      recipient_bitrix_id INTEGER,
      recipient_label VARCHAR(300),
      success BOOLEAN NOT NULL,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tm_notiflog_sent ON ticketsmodule_notification_log(sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tm_notiflog_item ON ticketsmodule_notification_log(bitrix_item_id);

    -- Тренинг-центр (модуль TC), Фаза 1 — Курсы. Перенос ProLabOne на стек ЦУП.
    -- method/participants — JSONB; посев реальными данными в routes/tc-routes.js.
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_trainings (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      client TEXT DEFAULT '',
      dates_text TEXT DEFAULT '',
      hours INTEGER DEFAULT 0,
      level TEXT DEFAULT '',
      place TEXT DEFAULT '',
      method JSONB DEFAULT '[]',
      status TEXT DEFAULT 'plan',
      participants JSONB DEFAULT '[]',
      issued BOOLEAN DEFAULT false,
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_tr_status ON ticketsmodule_tc_trainings(status);

    -- Тренинг-центр: журнал исследовательских работ (раздел «Работы»).
    -- stage — числовой этап (список стадий зависит от wtype); methods — JSONB.
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_works (
      id SERIAL PRIMARY KEY,
      code TEXT DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      client TEXT DEFAULT '',
      client_type TEXT DEFAULT '',
      wtype TEXT DEFAULT 'demo',
      stage INTEGER DEFAULT 0,
      matrix TEXT DEFAULT '',
      methods JSONB DEFAULT '[]',
      analytes TEXT DEFAULT '',
      samples INTEGER DEFAULT 0,
      price BIGINT DEFAULT 0,
      currency TEXT DEFAULT 'KZT',
      assignee TEXT DEFAULT '',
      report_at TEXT DEFAULT '',
      recv_at TEXT DEFAULT '',
      due TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_wk_wtype ON ticketsmodule_tc_works(wtype);

    -- Тренинг-центр: приборы лаборатории (раздел «Приборы»). Поверка/ТО — даты
    -- verify_next/to_next; methods — JSONB; comps_count — число комплектующих.
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_equipment (
      id SERIAL PRIMARY KEY,
      short TEXT DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      model TEXT DEFAULT '',
      maker TEXT DEFAULT '',
      country TEXT DEFAULT '',
      year TEXT DEFAULT '',
      ser TEXT DEFAULT '',
      inv TEXT DEFAULT '',
      methods JSONB DEFAULT '[]',
      objects TEXT DEFAULT '',
      room TEXT DEFAULT '',
      dir TEXT DEFAULT '',
      cls TEXT DEFAULT '',
      verify_next TEXT DEFAULT '',
      verify_last TEXT DEFAULT '',
      to_next TEXT DEFAULT '',
      to_last TEXT DEFAULT '',
      warranty TEXT DEFAULT '',
      comps_count INTEGER DEFAULT 0,
      resp TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_eq_dir ON ticketsmodule_tc_equipment(dir);

    -- Тренинг-центр: склад (раздел «Склад»): реактивы, стандарты, расходники.
    -- qty/min_qty — числовые остатки; cat — категория; off_book — не на балансе.
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_stock (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      cat TEXT DEFAULT 'other',
      unit TEXT DEFAULT 'шт',
      qty REAL DEFAULT 0,
      min_qty REAL DEFAULT 0,
      grp TEXT DEFAULT '',
      loc TEXT DEFAULT '',
      pack TEXT DEFAULT '',
      pn TEXT DEFAULT '',
      nom TEXT DEFAULT '',
      note TEXT DEFAULT '',
      off_book BOOLEAN DEFAULT false,
      expiry TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_stock_cat ON ticketsmodule_tc_stock(cat);

    -- Тренинг-центр: СМК (раздел «СМК»): документы системы менеджмента качества
    -- по ISO/IEC 17025 — процедуры, руководства, формы; версии и статусы.
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_qms (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      kind TEXT DEFAULT 'proc',
      status TEXT DEFAULT 'draft',
      clause TEXT DEFAULT '',
      code TEXT DEFAULT '',
      no TEXT DEFAULT '',
      ver TEXT DEFAULT '',
      reg TEXT DEFAULT 'doc',
      files_count INTEGER DEFAULT 0,
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_qms_kind ON ticketsmodule_tc_qms(kind);

    -- Тренинг-центр: карточки файлов (байты — в Supabase Storage, тут метаданные).
    -- entity_type: training|work|equipment|stock|qms; object_key — путь в бакете.
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_files (
      id SERIAL PRIMARY KEY,
      entity_type TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      object_key TEXT NOT NULL,
      filename TEXT NOT NULL DEFAULT '',
      mime TEXT DEFAULT '',
      size_bytes BIGINT DEFAULT 0,
      uploaded_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_files_ent ON ticketsmodule_tc_files(entity_type, entity_id);

    -- ── ТЦ Фаза 1: Команда и занятость ────────────────────────────────────────
    -- Команда ТЦ = сотрудники отдела «Тренинг центр» из Bitrix (имя/должность
    -- приходят оттуда по bitrix_id). В этой таблице — только TC-наложение:
    -- статус занятости, загрузка, допуски и т.п. Привязка строго по bitrix_id.
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_staff (
      id SERIAL PRIMARY KEY,
      bitrix_id INTEGER,                   -- ID сотрудника в Bitrix (ключ наложения)
      name TEXT NOT NULL,
      role_title TEXT DEFAULT '',          -- должность (из Bitrix, можно переопределить)
      dir TEXT DEFAULT '',                 -- направление/группа
      email TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      status TEXT DEFAULT 'free',          -- free|busy|leave|remote|sick|off
      load_pct INTEGER DEFAULT 0,          -- текущая загрузка, %
      busy_on TEXT DEFAULT '',             -- чем занят (работа/курс)
      admits JSONB DEFAULT '[]',           -- допуски: [{method, until}]
      hired_at TEXT DEFAULT '',
      bonus_idx INTEGER DEFAULT 0,         -- индекс для премии
      note TEXT DEFAULT '',
      active BOOLEAN DEFAULT TRUE,
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE ticketsmodule_tc_staff ADD COLUMN IF NOT EXISTS bitrix_id INTEGER;
    CREATE INDEX IF NOT EXISTS idx_tm_tc_staff_status ON ticketsmodule_tc_staff(status);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_tm_tc_staff_bitrix ON ticketsmodule_tc_staff(bitrix_id) WHERE bitrix_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_absences (
      id SERIAL PRIMARY KEY,
      staff_id INTEGER NOT NULL,
      kind TEXT DEFAULT 'vacation',        -- vacation|remote|sick|unpaid
      from_date TEXT DEFAULT '',
      to_date TEXT DEFAULT '',
      reason TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',       -- pending|approved|rejected
      substitute_id INTEGER,               -- замена исполнителя
      decided_by VARCHAR(100),
      decided_at TIMESTAMPTZ,
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_abs_staff ON ticketsmodule_tc_absences(staff_id);
    CREATE INDEX IF NOT EXISTS idx_tm_tc_abs_status ON ticketsmodule_tc_absences(status);

    -- ── ТЦ Фаза 3: Потребности ────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_needs (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      qty NUMERIC DEFAULT 1,
      unit TEXT DEFAULT 'шт',
      link_type TEXT DEFAULT 'office',     -- work|course|equipment|office
      link_ref TEXT DEFAULT '',            -- к чему привязана (код/имя)
      reason TEXT DEFAULT '',
      priority TEXT DEFAULT 'normal',      -- urgent|normal
      status TEXT DEFAULT 'new',           -- new|approved|ordered|done
      est_price NUMERIC DEFAULT 0,
      currency TEXT DEFAULT 'KZT',
      assignee TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_needs_status ON ticketsmodule_tc_needs(status);

    -- ── ТЦ Фаза 5: Лабораторный цикл ──────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_samples (
      id SERIAL PRIMARY KEY,
      code TEXT DEFAULT '',                -- номер PLS
      client TEXT DEFAULT '',
      matrix TEXT DEFAULT '',
      work_code TEXT DEFAULT '',
      received_at TEXT DEFAULT '',
      storage TEXT DEFAULT '',             -- место хранения
      status TEXT DEFAULT 'received',      -- received|in_work|done|returned|disposed
      barcode TEXT DEFAULT '',
      disposed_act TEXT DEFAULT '',        -- акт утилизации
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_samples_status ON ticketsmodule_tc_samples(status);

    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_methods (
      id SERIAL PRIMARY KEY,
      code TEXT DEFAULT '',
      name TEXT NOT NULL,
      analytes JSONB DEFAULT '[]',         -- [{name, unit, limit}]
      demand INTEGER DEFAULT 0,            -- спрос (кол-во работ)
      restrictions TEXT DEFAULT '',
      instruction TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_routines (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      freq TEXT DEFAULT 'weekly',          -- daily|weekly|monthly
      next_at TEXT DEFAULT '',
      last_done TEXT DEFAULT '',
      needs_doc BOOLEAN DEFAULT FALSE,     -- закрытие только с документом
      assignee TEXT DEFAULT '',
      status TEXT DEFAULT 'active',        -- active|paused
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_routines_status ON ticketsmodule_tc_routines(status);

    -- ── ТЦ Фаза 6: Операционка приборов ───────────────────────────────────────
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_columns (
      id SERIAL PRIMARY KEY,
      equipment_id INTEGER,
      equipment_name TEXT DEFAULT '',
      column_name TEXT DEFAULT '',
      method TEXT DEFAULT '',
      injections INTEGER DEFAULT 0,
      left_in TEXT DEFAULT '',             -- в чём оставили (растворитель)
      used_at TEXT DEFAULT '',
      used_by TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_columns_eq ON ticketsmodule_tc_columns(equipment_id);

    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_loggers (
      id SERIAL PRIMARY KEY,
      room TEXT DEFAULT '',
      temp NUMERIC,
      humidity NUMERIC,
      measured_at TEXT DEFAULT '',
      measured_by TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_loggers_room ON ticketsmodule_tc_loggers(room);

    -- ── ТЦ Фаза 7: Обучение — операционка ─────────────────────────────────────
    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_forms (
      id SERIAL PRIMARY KEY,
      kind TEXT DEFAULT 'reg',             -- apply|test_pre|test_post|survey|reg
      training_id INTEGER,
      training_title TEXT DEFAULT '',
      title TEXT DEFAULT '',
      bin TEXT DEFAULT '',
      company TEXT DEFAULT '',
      person TEXT DEFAULT '',
      payload JSONB DEFAULT '{}',
      score INTEGER,
      status TEXT DEFAULT 'new',           -- new|checked|closed
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_forms_kind ON ticketsmodule_tc_forms(kind);

    CREATE TABLE IF NOT EXISTS ticketsmodule_tc_certs (
      id SERIAL PRIMARY KEY,
      cert_no TEXT DEFAULT '',
      training_id INTEGER,
      training_title TEXT DEFAULT '',
      person TEXT DEFAULT '',
      company TEXT DEFAULT '',
      bin TEXT DEFAULT '',
      hours INTEGER DEFAULT 0,
      issued_at TEXT DEFAULT '',
      issued_by TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_tc_certs_no ON ticketsmodule_tc_certs(cert_no);

    -- ── Портал: отсутствия компании (для блока «Сегодня») ─────────────────────
    CREATE TABLE IF NOT EXISTS ticketsmodule_portal_absences (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT DEFAULT 'vacation',        -- vacation|trip|sick
      from_date TEXT DEFAULT '',           -- 'YYYY-MM-DD'
      to_date TEXT DEFAULT '',
      note TEXT DEFAULT '',
      created_by VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_portal_abs_dates ON ticketsmodule_portal_absences(from_date, to_date);

    -- ── Портал: счётчик открытий модулей по пользователю (персонализация «Часто») ──
    CREATE TABLE IF NOT EXISTS ticketsmodule_module_usage (
      user_id INTEGER NOT NULL,
      code VARCHAR(32) NOT NULL,
      hits INTEGER DEFAULT 0,
      last_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, code)
    );
    CREATE INDEX IF NOT EXISTS idx_tm_modusage_user ON ticketsmodule_module_usage(user_id, hits DESC);

    -- ── ProLab AI: банк примеров (самообучение агента на удачных запросах) ──────
    CREATE TABLE IF NOT EXISTS ticketsmodule_plsai_examples (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      user_id INTEGER,
      question TEXT,
      qnorm TEXT,
      keywords TEXT[],
      tables TEXT[],
      final_sql TEXT,
      answer TEXT,
      votes INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_tm_plsai_ex_votes ON ticketsmodule_plsai_examples(votes DESC, updated_at DESC);

    -- ── КП (Коммерческие предложения) module ──────────────────────────────
    CREATE TABLE IF NOT EXISTS ticketsmodule_kp_catalog_versions (
      id SERIAL PRIMARY KEY,
      uploaded_by INTEGER,
      uploaded_at TIMESTAMPTZ DEFAULT NOW(),
      filename VARCHAR(300),
      active BOOLEAN DEFAULT false,
      note TEXT
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_kp_categories (
      id SERIAL PRIMARY KEY,
      slug VARCHAR(50) UNIQUE NOT NULL,
      name VARCHAR(200) NOT NULL,
      sort_order INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_kp_items (
      id SERIAL PRIMARY KEY,
      stable_key VARCHAR(64) NOT NULL,
      catalog_version_id INTEGER NOT NULL REFERENCES ticketsmodule_kp_catalog_versions(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES ticketsmodule_kp_categories(id),
      section_name VARCHAR(300),
      item_no VARCHAR(500),
      name TEXT NOT NULL,
      unit_price NUMERIC(14,2),
      is_included BOOLEAN DEFAULT false,
      specs TEXT,
      power_kw VARCHAR(50),
      sort_order INTEGER,
      UNIQUE(catalog_version_id, stable_key)
    );
    CREATE INDEX IF NOT EXISTS idx_tm_kp_items_version ON ticketsmodule_kp_items(catalog_version_id);
    CREATE INDEX IF NOT EXISTS idx_tm_kp_items_stable ON ticketsmodule_kp_items(stable_key);

    CREATE TABLE IF NOT EXISTS ticketsmodule_kp_requests (
      id SERIAL PRIMARY KEY,
      client_name VARCHAR(300) NOT NULL,
      created_by INTEGER,
      pm_id INTEGER,
      catalog_version_id INTEGER REFERENCES ticketsmodule_kp_catalog_versions(id),
      status VARCHAR(30) NOT NULL DEFAULT 'draft',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_kp_request_categories (
      id SERIAL PRIMARY KEY,
      kp_request_id INTEGER NOT NULL REFERENCES ticketsmodule_kp_requests(id) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES ticketsmodule_kp_categories(id),
      expert_id INTEGER,
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      saved_at TIMESTAMPTZ,
      UNIQUE(kp_request_id, category_id)
    );
    -- Несколько экспертов на категорию (менеджер может назначить сразу нескольких).
    -- expert_id остаётся «первым/основным» для обратной совместимости (генерация КП),
    -- expert_ids — полный список назначенных сотрудников.
    ALTER TABLE ticketsmodule_kp_request_categories ADD COLUMN IF NOT EXISTS expert_ids INTEGER[];

    CREATE TABLE IF NOT EXISTS ticketsmodule_kp_line_items (
      id SERIAL PRIMARY KEY,
      kp_request_id INTEGER NOT NULL REFERENCES ticketsmodule_kp_requests(id) ON DELETE CASCADE,
      item_id INTEGER NOT NULL REFERENCES ticketsmodule_kp_items(id),
      quantity NUMERIC(10,2) NOT NULL,
      unit_price_snapshot NUMERIC(14,2),
      is_included_snapshot BOOLEAN DEFAULT false,
      UNIQUE(kp_request_id, item_id)
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_kp_comments (
      id SERIAL PRIMARY KEY,
      kp_request_id INTEGER NOT NULL REFERENCES ticketsmodule_kp_requests(id) ON DELETE CASCADE,
      category_id INTEGER REFERENCES ticketsmodule_kp_categories(id),
      author_id INTEGER,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_tm_kp_req_categories ON ticketsmodule_kp_request_categories(kp_request_id);
    CREATE INDEX IF NOT EXISTS idx_tm_kp_line_items_req ON ticketsmodule_kp_line_items(kp_request_id);
    CREATE INDEX IF NOT EXISTS idx_tm_kp_comments_req ON ticketsmodule_kp_comments(kp_request_id);

    ALTER TABLE ticketsmodule_users ADD COLUMN IF NOT EXISTS kp_categories JSONB DEFAULT '[]';

    -- ── Статистика module ────────────────────────────────────────────────────
    -- Bitrix's "Производитель" field on deals is an iblock_element field
    -- that turned out unresolvable via REST (returns raw internal IDs that
    -- don't correspond 1:1 with any single manufacturer — confirmed via
    -- extensive testing). Instead, we key off UF_CRM_NAME_PRIOBOR (a plain
    -- reliable text field with the specific instrument name) and look up
    -- its manufacturer here — same pattern as the bonus module's tariff
    -- category mapping, built from a verified Bitrix export.
    CREATE TABLE IF NOT EXISTS ticketsmodule_stat_instrument_manufacturer (
      instrument_name VARCHAR(300) PRIMARY KEY,
      manufacturer VARCHAR(200) NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    -- Local mirror of relevant deal fields for the Статистика module. Kept
    -- in sync via webhooks (ONCRMDEALADD/ONCRMDEALUPDATE) plus a periodic
    -- full reconciliation as a safety net — avoids scanning all of Bitrix
    -- live every time someone opens the dashboard.
    CREATE TABLE IF NOT EXISTS ticketsmodule_stat_deals (
      deal_id INTEGER PRIMARY KEY,
      category_id INTEGER NOT NULL,
      stage_id VARCHAR(60),
      deal_type_id VARCHAR(60),
      deal_title TEXT,
      opportunity NUMERIC(16,2),
      currency_id VARCHAR(10),
      company_id INTEGER,
      assigned_by_id INTEGER,
      contract_date DATE,
      instrument_name VARCHAR(300),
      department_id VARCHAR(60),
      manufacturer VARCHAR(200),
      industry VARCHAR(200),
      synced_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS deal_type_id VARCHAR(60);
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS deal_title TEXT;
    -- Для нового модуля Статистики: дата создания сделки (для «Выдано КП» — где
    -- ещё нет даты договора) и название компании (для вкладки «Компании»).
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS date_create DATE;
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS company_name VARCHAR(400);
    CREATE INDEX IF NOT EXISTS idx_stat_deals_datecreate ON ticketsmodule_stat_deals(date_create);
    -- Для модуля «План продаж»: планируемый срок покупки (по нему сделка попадает
    -- в тот или иной месяц плана) и флаг «Наиболее вероятная сделка».
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS planned_purchase_date DATE;
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS likely_deal BOOLEAN DEFAULT FALSE;
    CREATE INDEX IF NOT EXISTS idx_stat_deals_planned ON ticketsmodule_stat_deals(planned_purchase_date);
    -- Для отчёта «Эффективность/Заведение сделок»: КТО создал сделку (CREATED_BY_ID).
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS created_by_id INTEGER;
    CREATE INDEX IF NOT EXISTS idx_stat_deals_createdby ON ticketsmodule_stat_deals(created_by_id);
    -- Для модуля «КП · Сервис» (таргетинг по установочной базе): дата установки/
    -- начала гарантии и окончание гарантии из сделки Bitrix.
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS install_date DATE;
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS warranty_end DATE;
    CREATE INDEX IF NOT EXISTS idx_stat_deals_warranty ON ticketsmodule_stat_deals(warranty_end);
    -- «Конечный пользователь» сделки (UF_CRM_1731862784, привязка к компании/контакту).
    -- Хранится уже РЕЗОЛВЛЕННОЕ имя; пусто = конечный пользователь совпадает с компанией.
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS end_user VARCHAR(500);

    -- ── Модуль «Проекты» (комплексные сделки / БДМ) ────────────────────────────
    -- kp_type: «Тип КП/Договора» (UF_CRM_DOGOVOR_TYPE), напр. 'Complex' — комплексная
    --   (родительская) сделка, ведёт БДМ.
    -- is_complex: «Комплексная сделка = Да» (UF_CRM_1787574242475) — это дочерняя
    --   продакт-сделка, привязанная к комплексной.
    -- parent_deal_id: «Родительская сделка (Complex)» (UF_CRM_1787572985) — id родителя.
    -- group_ref: «Группа компаний» (UF_CRM_1731862481) — id элемента справочника (как есть).
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS kp_type VARCHAR(60);
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS is_complex BOOLEAN DEFAULT FALSE;
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS parent_deal_id INTEGER;
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS group_ref VARCHAR(100);
    CREATE INDEX IF NOT EXISTS idx_stat_deals_parent ON ticketsmodule_stat_deals(parent_deal_id);
    CREATE INDEX IF NOT EXISTS idx_stat_deals_kptype ON ticketsmodule_stat_deals(kp_type);

    -- Модель КАМ: поле сделки «В рамках проекта» (UF_CRM_1791972186) — список-значение.
    -- Сделка проектная, если project_tag не пуст и не «Без проекта». Проект = значение.
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS project_tag VARCHAR(300);
    CREATE INDEX IF NOT EXISTS idx_stat_deals_project ON ticketsmodule_stat_deals(project_tag);

    -- Справочник ЦУП: Клиент (компания Bitrix) → БДМ и Группа компаний. Управляется
    -- в модуле «Проекты» (можно переназначать; позже — переключение на уровень группы).
    CREATE TABLE IF NOT EXISTS ticketsmodule_project_clients (
      company_id     VARCHAR(50) PRIMARY KEY,
      company_name   VARCHAR(500),
      bdm_bitrix_id  INTEGER,
      group_name     VARCHAR(300),
      updated_at     TIMESTAMPTZ DEFAULT NOW(),
      updated_by     VARCHAR(120)
    );
    CREATE INDEX IF NOT EXISTS idx_project_clients_group ON ticketsmodule_project_clients(group_name);
    CREATE INDEX IF NOT EXISTS idx_project_clients_bdm ON ticketsmodule_project_clients(bdm_bitrix_id);

    -- Справочник ЦУП модели КАМ: Проект (значение поля «В рамках проекта») → КАМ.
    -- Один КАМ на проект; назначается в модуле «Проекты КАМ» (координатор/админ).
    CREATE TABLE IF NOT EXISTS ticketsmodule_project_kam (
      project_tag    VARCHAR(300) PRIMARY KEY,
      kam_bitrix_id  INTEGER,
      updated_at     TIMESTAMPTZ DEFAULT NOW(),
      updated_by     VARCHAR(120)
    );

    -- ── Модуль «КАМ» v2: иерархия Группа → Компания → [Подразделение]? → КАМ ─────
    -- Подразделение (отдел/лаборатория/факультет) сделки — текстовое поле Б24
    -- UF_CRM_1731862825010 → зеркало stat_deals.unit_tag.
    ALTER TABLE ticketsmodule_stat_deals ADD COLUMN IF NOT EXISTS unit_tag VARCHAR(300);
    CREATE INDEX IF NOT EXISTS idx_stat_deals_unit ON ticketsmodule_stat_deals(unit_tag);

    -- Реестр подразделений per компания (зависимый дропдаун «компания → её подразделения»).
    -- kind: dept|lab|faculty. bitrix_value — строка, которую пишем в поле сделки Б24.
    CREATE TABLE IF NOT EXISTS ticketsmodule_kam_units (
      id            SERIAL PRIMARY KEY,
      company_id    VARCHAR(50) NOT NULL,
      name          VARCHAR(300) NOT NULL,
      kind          VARCHAR(16) DEFAULT 'lab',
      bitrix_value  VARCHAR(300),
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      created_by    VARCHAR(120)
    );
    CREATE INDEX IF NOT EXISTS idx_kam_units_company ON ticketsmodule_kam_units(company_id);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_kam_units_company_name ON ticketsmodule_kam_units(company_id, name);

    -- Гибкое назначение КАМ на любом узле (наследуется вниз). КАМ пока только в ЦУП
    -- (поля КАМ на сделке в Б24 нет). level: group|company|unit;
    -- node_key: имя группы / company_id / unit id (как строка).
    CREATE TABLE IF NOT EXISTS ticketsmodule_kam_assign (
      level         VARCHAR(10) NOT NULL,
      node_key      VARCHAR(300) NOT NULL,
      kam_bitrix_id INTEGER NOT NULL,
      updated_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_by    VARCHAR(120),
      PRIMARY KEY (level, node_key, kam_bitrix_id)   -- несколько КАМов на узле (с 08.12.2026)
    );

    -- Обратная связь от сотрудников: «Предложить улучшение / Сообщить о проблеме».
    -- Кнопка есть на всех страницах; падает сюда + уведомление в Telegram/почту.
    CREATE TABLE IF NOT EXISTS ticketsmodule_feedback (
      id           SERIAL PRIMARY KEY,
      user_id      INTEGER,
      username     VARCHAR(100),
      display_name VARCHAR(200),
      kind         VARCHAR(20),          -- 'idea' | 'problem'
      page         VARCHAR(300),         -- путь страницы, откуда отправлено
      module       VARCHAR(120),         -- заголовок/модуль
      text         TEXT NOT NULL,
      user_agent   TEXT,
      status       VARCHAR(20) DEFAULT 'new',  -- new | seen | done
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_created ON ticketsmodule_feedback(created_at DESC);
    -- Вложение к обращению (скрин/файл) — base64 data URL, хранится прямо в БД.
    ALTER TABLE ticketsmodule_feedback ADD COLUMN IF NOT EXISTS attachment_data TEXT;
    ALTER TABLE ticketsmodule_feedback ADD COLUMN IF NOT EXISTS attachment_name VARCHAR(255);
    ALTER TABLE ticketsmodule_feedback ADD COLUMN IF NOT EXISTS attachment_type VARCHAR(100);

    -- ── «Мои задачи»: персональная канбан-доска каждого сотрудника ──────────
    -- Карточки приватны (owner = user_id). column_key: todo|doing|done|later.
    -- position — дробная позиция внутри колонки (для drag-and-drop без переиндексации).
    -- checklist — JSONB [{t:текст, d:bool}]. ref_* — необязательная связь со
    -- сделкой/заявкой/задачей ЦУП (кнопка «+ в задачи»).
    CREATE TABLE IF NOT EXISTS ticketsmodule_board_cards (
      id          SERIAL PRIMARY KEY,
      user_id     INTEGER NOT NULL,
      column_key  VARCHAR(20) NOT NULL DEFAULT 'todo',
      title       TEXT NOT NULL,
      notes       TEXT,
      priority    SMALLINT DEFAULT 0,          -- 0 нет · 1 низкий · 2 средний · 3 высокий
      due_date    DATE,
      label       VARCHAR(20),                 -- цветная метка (ключ)
      position    DOUBLE PRECISION DEFAULT 0,
      checklist   JSONB DEFAULT '[]',
      ref_type    VARCHAR(20),                 -- deal|ticket|task|null
      ref_id      VARCHAR(40),
      ref_url     TEXT,
      archived    BOOLEAN DEFAULT FALSE,
      done_at     TIMESTAMPTZ,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      updated_at  TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_board_user ON ticketsmodule_board_cards(user_id, archived, column_key, position);
    CREATE INDEX IF NOT EXISTS idx_board_due ON ticketsmodule_board_cards(user_id, due_date) WHERE archived = FALSE;
    -- Повтор задачи: none|daily|weekdays|weekly|monthly. При завершении (→ done)
    -- автоматически создаётся следующая карточка со сдвинутым сроком.
    ALTER TABLE ticketsmodule_board_cards ADD COLUMN IF NOT EXISTS recur VARCHAR(10);
    -- Напоминание в конкретное время (remind_at) + отметка об отправке (reminded_at).
    ALTER TABLE ticketsmodule_board_cards ADD COLUMN IF NOT EXISTS remind_at TIMESTAMPTZ;
    ALTER TABLE ticketsmodule_board_cards ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;
    -- Кто поручил карточку (если это делегированная задача) — user_id автора поручения.
    ALTER TABLE ticketsmodule_board_cards ADD COLUMN IF NOT EXISTS assigned_by INTEGER;
    CREATE INDEX IF NOT EXISTS idx_board_remind ON ticketsmodule_board_cards(remind_at)
      WHERE remind_at IS NOT NULL AND reminded_at IS NULL AND archived = FALSE;

    -- Комментарии и вложения к карточке доски. Вложение (скрин/файл) — base64 data URL,
    -- как в обратной связи. Комментарий может быть только текстом, только файлом или и тем и другим.
    CREATE TABLE IF NOT EXISTS ticketsmodule_board_comments (
      id              SERIAL PRIMARY KEY,
      card_id         INTEGER NOT NULL,
      user_id         INTEGER NOT NULL,
      display_name    VARCHAR(200),
      text            TEXT,
      attachment_data TEXT,
      attachment_name VARCHAR(255),
      attachment_type VARCHAR(100),
      created_at      TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_board_comments_card ON ticketsmodule_board_comments(card_id, created_at);

    -- ── Фаза 2 Статистики: история стадий сделок ───────────────────────────
    -- Каждая запись = момент входа сделки в стадию (из crm.stagehistory.list).
    -- По ней считаем РЕАЛЬНЫЕ конверсии между стадиями и время на каждой стадии.
    CREATE TABLE IF NOT EXISTS ticketsmodule_stage_history (
      id BIGINT PRIMARY KEY,
      deal_id INTEGER NOT NULL,
      category_id INTEGER,
      stage_id VARCHAR(60),
      created_time TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_stage_hist_deal ON ticketsmodule_stage_history(deal_id);
    CREATE INDEX IF NOT EXISTS idx_stage_hist_created ON ticketsmodule_stage_history(created_time);

    -- ── Модуль «Закуп доп оборудования» ────────────────────────────────────
    -- Локальные заявки менеджера склада. Каждая создаёт элемент в смарте
    -- «Закупки» (1066) и хранит его bitrix_item_id + снимок полей. Дашборд
    -- показывает ТОЛЬКО заявки, созданные через него (по этой таблице).
    CREATE TABLE IF NOT EXISTS ticketsmodule_procurement (
      id SERIAL PRIMARY KEY,
      bitrix_item_id INTEGER,
      deal_id INTEGER,
      title VARCHAR(400),
      stage_id VARCHAR(60),
      created_by INTEGER,
      payload JSONB DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE ticketsmodule_procurement ADD COLUMN IF NOT EXISTS accountant_bid INTEGER;
    ALTER TABLE ticketsmodule_procurement ADD COLUMN IF NOT EXISTS source_item_id INTEGER;
    CREATE INDEX IF NOT EXISTS idx_procurement_source ON ticketsmodule_procurement(source_item_id);
    CREATE INDEX IF NOT EXISTS idx_procurement_bitrix ON ticketsmodule_procurement(bitrix_item_id);
    CREATE INDEX IF NOT EXISTS idx_procurement_deal ON ticketsmodule_procurement(deal_id);
    CREATE INDEX IF NOT EXISTS idx_procurement_creator ON ticketsmodule_procurement(created_by);

    -- ── Переписка с клиентом по заявке (Написать клиенту) ───────────────────
    -- Each engineer stores their own Yandex 360 app password (encrypted) so
    -- outgoing mail can be sent as their real corporate address via SMTP.
    ALTER TABLE ticketsmodule_users ADD COLUMN IF NOT EXISTS smtp_app_password_encrypted TEXT;
    -- Per-employee signature fields (name comes from display_name; office
    -- phone and address are fixed company-wide, set directly in the template).
    ALTER TABLE ticketsmodule_users ADD COLUMN IF NOT EXISTS job_title VARCHAR(200);
    ALTER TABLE ticketsmodule_users ADD COLUMN IF NOT EXISTS mobile_phone VARCHAR(50);
    -- Связка учётки дашборда с сотрудником Bitrix: нужна для персональных
    -- Telegram-уведомлений и личного лога уведомлений (оба ключуются по Bitrix-ID).
    -- Назначается администратором в карточке пользователя.
    ALTER TABLE ticketsmodule_users ADD COLUMN IF NOT EXISTS bitrix_user_id INTEGER;

    -- Бутстрап суперадминов (распорядители «Управление»/«Доступ к модулям»).
    -- Идемпотентно, срабатывает при старте: повышает назначенных из admin → superadmin.
    UPDATE ticketsmodule_users SET role='superadmin'
      WHERE username IN ('kuanysh.e@prolabsupport.kz','dmitriy.v@prolabsupport.kz') AND role='admin';

    CREATE TABLE IF NOT EXISTS ticketsmodule_ticket_emails (
      id SERIAL PRIMARY KEY,
      ticket_id INTEGER NOT NULL,
      direction VARCHAR(10) NOT NULL, -- 'sent' | 'received'
      from_address VARCHAR(255),
      to_address VARCHAR(255),
      subject TEXT,
      body_text TEXT,
      body_html TEXT,
      sender_user_id INTEGER REFERENCES ticketsmodule_users(id),
      message_id VARCHAR(255),
      references_header TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE ticketsmodule_ticket_emails ADD COLUMN IF NOT EXISTS references_header TEXT;
    CREATE INDEX IF NOT EXISTS idx_ticket_emails_ticket ON ticketsmodule_ticket_emails(ticket_id);
    CREATE INDEX IF NOT EXISTS idx_stat_deals_category ON ticketsmodule_stat_deals(category_id);
    CREATE INDEX IF NOT EXISTS idx_stat_deals_contract_date ON ticketsmodule_stat_deals(contract_date);
    CREATE INDEX IF NOT EXISTS idx_stat_deals_stage ON ticketsmodule_stat_deals(stage_id);

    -- ── Операционный модуль «Реализация» ──────────────────────────────────────
    -- Local cache of execution-phase deals (contract → завершена, all 4
    -- pipelines). Kept fresh three ways: the ONCRMDEALADD/UPDATE webhook
    -- (per-deal), a nightly full sync, and a manual "Обновить" button — so the
    -- board loads instantly from Postgres instead of scanning Bitrix live.
    CREATE TABLE IF NOT EXISTS ticketsmodule_operational_deals (
      deal_id INTEGER PRIMARY KEY,
      category_id INTEGER NOT NULL,
      stage_id VARCHAR(60),
      stage_semantic VARCHAR(4),          -- P (в работе) / S (успех) / F (провал)
      opportunity NUMERIC(16,2),
      currency_id VARCHAR(10),
      assigned_by_id INTEGER,             -- менеджер сделки
      department_id VARCHAR(60),
      deal_title TEXT,
      company_id INTEGER,
      company_name TEXT,
      contract_no TEXT,
      contract_date DATE,
      delivery_by_date DATE,              -- Срок поставки по договору
      factory_ship_date DATE,             -- Срок поставки от завода
      pay_factory TEXT,                   -- Условия оплаты поставщикам (label)
      pay_client TEXT,                    -- Условия оплаты от клиента (label)
      engineer_id INTEGER,
      comment TEXT,
      red_flag BOOLEAN DEFAULT false,
      open_processes INTEGER DEFAULT 0,   -- дочерние смарт-процессы не в финале
      overdue_tasks INTEGER DEFAULT 0,
      total_tasks INTEGER DEFAULT 0,
      date_modify TIMESTAMPTZ,
      synced_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_op_deals_category ON ticketsmodule_operational_deals(category_id);
    CREATE INDEX IF NOT EXISTS idx_op_deals_stage ON ticketsmodule_operational_deals(stage_id);
    -- Активные (незавершённые) бизнес-процессы автоматизации на сделке + её смартах.
    ALTER TABLE ticketsmodule_operational_deals ADD COLUMN IF NOT EXISTS open_bp INTEGER DEFAULT 0;
    -- «Дата установки / Начало гарантии» (факт поставки): если заполнена — просрочку
    -- поставки считаем по ней, а не по сегодня (см. operational.js).
    ALTER TABLE ticketsmodule_operational_deals ADD COLUMN IF NOT EXISTS install_date DATE;

    -- Кэш раскрытия сделки (смарт-процессы/задачи/комментарии/БП). Строится
    -- лениво при первом открытии, отдаётся мгновенно из БД, обновляется по
    -- кнопке «↻ Обновить» и сбрасывается вебхуком при изменении сделки.
    CREATE TABLE IF NOT EXISTS ticketsmodule_operational_detail (
      deal_id INTEGER PRIMARY KEY,
      detail JSONB NOT NULL,
      synced_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_operational_meta (
      id INTEGER PRIMARY KEY DEFAULT 1,
      last_full_sync TIMESTAMPTZ,
      deal_count INTEGER DEFAULT 0,
      last_source VARCHAR(20)
    );
    ALTER TABLE ticketsmodule_operational_meta ADD COLUMN IF NOT EXISTS last_started_at TIMESTAMPTZ;
    ALTER TABLE ticketsmodule_operational_meta ADD COLUMN IF NOT EXISTS last_error TEXT;
    ALTER TABLE ticketsmodule_operational_meta ADD COLUMN IF NOT EXISTS last_error_at TIMESTAMPTZ;
    ALTER TABLE ticketsmodule_operational_meta ADD COLUMN IF NOT EXISTS last_ok_at TIMESTAMPTZ;

    -- Права ролей внутри модуля «Реализация». admin всегда имеет полный доступ
    -- (в таблице не хранится). Настраивается через внутреннюю админку модуля.
    CREATE TABLE IF NOT EXISTS ticketsmodule_operational_perms (
      role VARCHAR(30) PRIMARY KEY,
      can_view        BOOLEAN DEFAULT false,
      can_stage       BOOLEAN DEFAULT false,
      can_responsible BOOLEAN DEFAULT false,
      can_redflag     BOOLEAN DEFAULT false,
      can_comment     BOOLEAN DEFAULT false,
      can_task        BOOLEAN DEFAULT false,
      can_dates       BOOLEAN DEFAULT false
    );
    ALTER TABLE ticketsmodule_operational_perms ADD COLUMN IF NOT EXISTS can_dates BOOLEAN DEFAULT false;
    -- Значения по умолчанию: координатор — полное управление (как просили),
    -- инженер/наблюдатель — без доступа. INSERT только если строки ещё нет,
    -- чтобы не затирать настройки, сделанные админом позже.
    INSERT INTO ticketsmodule_operational_perms (role, can_view, can_stage, can_responsible, can_redflag, can_comment, can_task, can_dates)
      VALUES ('coordinator', true, true, true, true, true, true, true)
      ON CONFLICT (role) DO NOTHING;
    INSERT INTO ticketsmodule_operational_perms (role, can_view) VALUES ('engineer', false) ON CONFLICT (role) DO NOTHING;
    INSERT INTO ticketsmodule_operational_perms (role, can_view) VALUES ('viewer', false) ON CONFLICT (role) DO NOTHING;

    ALTER TABLE ticketsmodule_kp_items ALTER COLUMN item_no TYPE VARCHAR(500);

    -- ── Бонусы инженеров module ─────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS ticketsmodule_exchange_rates (
      rate_date DATE PRIMARY KEY,
      rate NUMERIC(10,4) NOT NULL,
      fetched_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_bonus_tariff_categories (
      id SERIAL PRIMARY KEY,
      slug VARCHAR(50) UNIQUE NOT NULL,
      name VARCHAR(200) NOT NULL,
      install_usd NUMERIC(10,2),
      methodical_usd NUMERIC(10,2)
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_instrument_category_map (
      id SERIAL PRIMARY KEY,
      bitrix_pribor_id INTEGER UNIQUE NOT NULL,
      pribor_name TEXT NOT NULL,
      category_id INTEGER REFERENCES ticketsmodule_bonus_tariff_categories(id),
      install_usd NUMERIC(10,2),
      methodical_usd NUMERIC(10,2)
    );
    -- Per-instrument tariff amounts (filled from instrumentsexport.xlsx). These
    -- take precedence over the category-level amounts when present.
    ALTER TABLE ticketsmodule_instrument_category_map ADD COLUMN IF NOT EXISTS install_usd NUMERIC(10,2);
    ALTER TABLE ticketsmodule_instrument_category_map ADD COLUMN IF NOT EXISTS methodical_usd NUMERIC(10,2);
    CREATE INDEX IF NOT EXISTS idx_tm_instr_cat_map_pribor ON ticketsmodule_instrument_category_map(bitrix_pribor_id);

    CREATE TABLE IF NOT EXISTS ticketsmodule_mail_emails (
      id TEXT PRIMARY KEY,
      message_id TEXT UNIQUE,
      in_reply_to TEXT,
      from_addr TEXT NOT NULL,
      from_name TEXT,
      subject TEXT,
      received_at TIMESTAMPTZ NOT NULL,
      category TEXT DEFAULT 'uncategorized',
      category_source TEXT DEFAULT 'manual',
      answered INTEGER DEFAULT 0,
      answered_at TIMESTAMPTZ,
      answered_by TEXT,
      answer_body TEXT,
      answer_subject TEXT,
      notified INTEGER DEFAULT 0,
      body_preview TEXT,
      mailbox TEXT DEFAULT 'service'
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_mail_rules (
      id SERIAL PRIMARY KEY,
      field TEXT NOT NULL,
      pattern TEXT NOT NULL,
      category TEXT NOT NULL,
      hit_count INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS ticketsmodule_mail_learned_patterns (
      id SERIAL PRIMARY KEY,
      pattern TEXT NOT NULL,
      field TEXT NOT NULL,
      category TEXT NOT NULL,
      confidence INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(pattern, field)
    );

    CREATE INDEX IF NOT EXISTS idx_tm_mail_received ON ticketsmodule_mail_emails(received_at);
    CREATE INDEX IF NOT EXISTS idx_tm_mail_answered ON ticketsmodule_mail_emails(answered);
    CREATE INDEX IF NOT EXISTS idx_tm_mail_category ON ticketsmodule_mail_emails(category);
    CREATE INDEX IF NOT EXISTS idx_tm_mail_msgid ON ticketsmodule_mail_emails(message_id);
    CREATE INDEX IF NOT EXISTS idx_tm_mail_mailbox ON ticketsmodule_mail_emails(mailbox);

    ALTER TABLE ticketsmodule_users ADD COLUMN IF NOT EXISTS mail_mailbox VARCHAR(20);

    CREATE INDEX IF NOT EXISTS idx_tm_audit_created ON ticketsmodule_audit_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tm_audit_user ON ticketsmodule_audit_logs(user_id);
    CREATE INDEX IF NOT EXISTS idx_tm_audit_ticket ON ticketsmodule_audit_logs(ticket_id);
  `);

  // Create default admin if none exists
  const count = await pool.query('SELECT COUNT(*) FROM ticketsmodule_users');
  if (parseInt(count.rows[0].count) === 0) {
    const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
    await pool.query(
      `INSERT INTO ticketsmodule_users (username, display_name, password_hash, role)
       VALUES ($1, $2, $3, 'admin')`,
      [process.env.ADMIN_USERNAME, 'Администратор', hash]
    );
    console.log('✅ Default admin created');
  }

  // Seed default mail classification rules if none exist yet
  const ruleCount = await pool.query('SELECT COUNT(*) FROM ticketsmodule_mail_rules');
  if (parseInt(ruleCount.rows[0].count) === 0) {
    const defaultRules = [
      ['subject', 'тендер', 'tender'], ['subject', 'закупк', 'tender'], ['subject', 'конкурс', 'tender'],
      ['from', 'zakupki.gov', 'tender'], ['from', 'samruk', 'tender'],
      ['subject', 'предложение о сотрудничестве', 'adv'], ['subject', 'реклам', 'adv'],
      ['subject', 'прайс-лист', 'adv'], ['subject', 'акция', 'adv'], ['subject', 'скидк', 'adv'],
      ['from', 'noreply', 'spam'], ['from', 'no-reply', 'spam'], ['from', 'newsletter', 'spam'],
      ['subject', '[spam]', 'spam'], ['from', 'e-tender', 'tender'], ['from', 'tender', 'tender'],
    ];
    for (const [field, pattern, category] of defaultRules) {
      await pool.query(
        'INSERT INTO ticketsmodule_mail_rules (field, pattern, category) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [field, pattern, category]
      );
    }
    console.log('✅ Default mail classification rules created');
  }

  console.log('✅ ticketsmodule DB ready');
}

// ── Audit log ─────────────────────────────────────────────────────────────────
async function auditLog(userId, username, action, ticketId, details, ip, userAgent) {
  try {
    await pool.query(
      `INSERT INTO ticketsmodule_audit_logs (user_id, username, action, ticket_id, details, ip, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [userId||null, username||null, action, ticketId||null,
       JSON.stringify(details||{}), ip||null, userAgent||null]
    );
  } catch(e) { console.error('Audit log error:', e.message); }
}

// ── Brute force protection ────────────────────────────────────────────────────
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000; // 15 minutes

async function checkLoginRateLimit(ip) {
  try {
    const since = new Date(Date.now() - WINDOW_MS);
    const result = await pool.query(
      'SELECT COUNT(*) FROM ticketsmodule_login_attempts WHERE ip=$1 AND attempted_at > $2',
      [ip, since]
    );
    return parseInt(result.rows[0].count) >= MAX_ATTEMPTS;
  } catch(e) { return false; }
}

async function recordLoginAttempt(ip) {
  try {
    await pool.query('INSERT INTO ticketsmodule_login_attempts (ip) VALUES ($1)', [ip]);
    // Clean old attempts
    await pool.query('DELETE FROM ticketsmodule_login_attempts WHERE attempted_at < NOW() - INTERVAL \'1 hour\'');
  } catch(e) {}
}

async function clearLoginAttempts(ip) {
  try {
    await pool.query('DELETE FROM ticketsmodule_login_attempts WHERE ip=$1', [ip]);
  } catch(e) {}
}

// ── JWT token blacklist (for logout invalidation) ─────────────────────────────
const tokenBlacklist = new Set();

// ── Принудительное завершение сессий пользователя («выкинуть» из мониторинга) ──
// Помечаем момент; все токены, выданные ДО него (по iat), становятся недействительны.
const kickedAt = new Map(); // userId -> ms
function kickUser(id) { kickedAt.set(parseInt(id, 10), Date.now()); }
function isKicked(user, payload) { const k = user && kickedAt.get(user.id); return !!(k && payload && payload.iat && payload.iat * 1000 < k); }

// ── Auth middleware ───────────────────────────────────────────────────────────
function requireAuth(roles = []) {
  return async (req, res, next) => {
    try {
      const token = req.cookies?.token || req.headers.authorization?.replace('Bearer ', '');
      if (!token) return res.status(401).json({ ok: false, error: 'Не авторизован', redirect: '/login' });
      if (tokenBlacklist.has(token)) return res.status(401).json({ ok: false, error: 'Сессия завершена', redirect: '/login' });

      const payload = jwt.verify(token, JWT_SECRET);
      if (payload.step) return res.status(401).json({ ok: false, error: 'Требуется 2FA', redirect: '/login' });

      const result = await pool.query(
        'SELECT * FROM ticketsmodule_users WHERE id=$1 AND active=true', [payload.userId]
      );
      if (!result.rows.length) return res.status(401).json({ ok: false, error: 'Пользователь не найден', redirect: '/login' });

      const user = result.rows[0];
      if (isKicked(user, payload)) return res.status(401).json({ ok: false, error: 'Сессия завершена администратором', redirect: '/login' });
      // superadmin проходит везде, где требуется admin (наследует права админа).
      if (roles.length && !roles.includes(user.role) && !(user.role === 'superadmin' && roles.includes('admin'))) {
        return res.status(403).json({ ok: false, error: 'Недостаточно прав' });
      }
      req.user = user;
      req.user._imp = payload.imp || null; // режим «входа от имени» (кто из суперадминов вошёл)
      req.token = token;
      next();
    } catch(e) {
      res.status(401).json({ ok: false, error: 'Сессия истекла', redirect: '/login' });
    }
  };
}

function requirePageAuth(roles = []) {
  return async (req, res, next) => {
    try {
      const token = req.cookies?.token;
      if (!token) return res.redirect('/login.html');
      if (tokenBlacklist.has(token)) return res.redirect('/login.html');
      const payload = jwt.verify(token, JWT_SECRET);
      if (payload.step) return res.redirect('/login.html');
      const result = await pool.query('SELECT * FROM ticketsmodule_users WHERE id=$1 AND active=true', [payload.userId]);
      if (!result.rows.length) return res.redirect('/login.html');
      const user = result.rows[0];
      if (isKicked(user, payload)) return res.redirect('/login.html');
      if (roles.length && !roles.includes(user.role) && !(user.role === 'superadmin' && roles.includes('admin'))) return res.redirect('/');
      req.user = user;
      req.user._imp = payload.imp || null; // режим «входа от имени»
      next();
    } catch (e) {
      res.redirect('/login.html');
    }
  };
}

// ── Роли и доступы ────────────────────────────────────────────────────────────
// admin-подобные роли: обычный админ и суперадмин имеют полные права во всех
// модулях. Разница только в «Управлении»/«Доступе к модулям» — они под superadmin.
const ADMIN_LIKE = new Set(['admin', 'superadmin']);
function isAdminLike(role) { return ADMIN_LIKE.has(role); }

// Может ли пользователь РЕДАКТИРОВАТЬ заявку/сделку.
//  admin/manager/coordinator — любые; engineer — только «свои» (совпадает
//  инженер по имени ИЛИ он ответственный в Bitrix — assignedById); viewer — нет.
function canEdit(user, ticket) {
  if (!user) return false;
  // Полное право правки — у всех «управляющих» ролей.
  if (['admin', 'superadmin', 'manager', 'logist', 'coordinator'].includes(user.role)) return true;
  // engineer и service — правят только «свои» заявки (по имени инженера или
  // ответственному в Bitrix). service — новое имя для сервисных инженеров.
  if (user.role === 'engineer' || user.role === 'service') {
    if (user.engineer_name && ticket && ticket.engineer === user.engineer_name) return true;
    const uid = user.bitrix_user_id;
    if (uid && ticket && String(ticket.assignedById || ticket.responsibleId || ticket.assigned_by_id || '') === String(uid)) return true;
    return false;
  }
  return false; // viewer и прочее
}

// Разрешённые для удаления модули (коды портала) по ролям. admin — все.
const DELETE_MODULES_BY_ROLE = {
  coordinator: new Set(['PLN', 'SVC']),  // Планировщик, Сервисные заявки
  manager: new Set(['OPS']),             // Реализация
  logist: new Set(['LOG']),              // Логистика
};

// Может ли пользователь УДАЛЯТЬ в модуле moduleCode (удаление всегда логируется).
function canDelete(user, moduleCode) {
  if (!user) return false;
  if (isAdminLike(user.role)) return true;
  const set = DELETE_MODULES_BY_ROLE[user.role];
  return !!(set && set.has(String(moduleCode || '')));
}

// Коды выданных пользователю модулей (admin → все). Возвращает Set строк.
async function userModuleCodes(user) {
  if (!user) return new Set();
  if (isAdminLike(user.role)) return null; // null = все модули (admin и superadmin)
  // Роль «тренинг-центр»: модули заданы матрицей роли, а не таблицей грантов.
  // Возвращаем РОВНО разрешённый набор — пять финансовых модулей (LIC, KP,
  // BONUS, ADV, CASHFLOW) в него не входят и попасть не могут, даже если их
  // по ошибке выдали в ticketsmodule_module_access.
  if (user.role === 'tc') {
    const { TC_TILE_CODES } = require('./constants');
    return new Set(TC_TILE_CODES);
  }
  let bid = user.bitrix_user_id || null;
  if (!bid && user.engineer_name) {
    const { USERS } = require('./constants');
    const found = Object.entries(USERS).find(([, n]) => n === user.engineer_name);
    if (found) bid = parseInt(found[0], 10);
  }
  if (!bid) return new Set();
  try {
    const { rows } = await pool.query('SELECT modules FROM ticketsmodule_module_access WHERE bitrix_user_id=$1', [bid]);
    return new Set(rows.length ? (rows[0].modules || []) : []);
  } catch (e) { return new Set(); }
}

// Middleware страницы: пускаем, если модуль ВЫДАН (или admin). Иначе — на портал.
// Так viewer/engineer/manager, которым выдан модуль, могут его ОТКРЫТЬ (просмотр),
// а роль дальше решает, что можно править/удалять.
function requireModule(moduleCode) {
  return async (req, res, next) => {
    try {
      const token = req.cookies?.token;
      if (!token) return res.redirect('/login.html');
      if (tokenBlacklist.has(token)) return res.redirect('/login.html');
      const payload = jwt.verify(token, JWT_SECRET);
      if (payload.step) return res.redirect('/login.html');
      const result = await pool.query('SELECT * FROM ticketsmodule_users WHERE id=$1 AND active=true', [payload.userId]);
      if (!result.rows.length) return res.redirect('/login.html');
      const user = result.rows[0];
      if (isKicked(user, payload)) return res.redirect('/login.html');
      req.user = user; req.token = token;
      const codes = await userModuleCodes(user);
      if (codes === null || codes.has(moduleCode)) return next();
      return res.redirect('/'); // нет доступа к модулю — на портал
    } catch (e) {
      return res.redirect('/login.html');
    }
  };
}

// Middleware API: 403, если модуль не выдан (для эндпоинтов данных модуля).
function requireModuleApi(moduleCode) {
  return [requireAuth(), async (req, res, next) => {
    const codes = await userModuleCodes(req.user);
    if (codes === null || codes.has(moduleCode)) return next();
    return res.status(403).json({ ok: false, error: 'Нет доступа к модулю' });
  }];
}

// Как requireModule, но пускает, если выдан ЛЮБОЙ из codes (или admin). Для
// модуля из нескольких плиток-кодов (напр. Тренинг-центр: TC/TC_WK/TC_EQ/…).
// Пускает, если выдан хотя бы один из moduleCodes ИЛИ роль пользователя входит в
// roles (роль-«быстрый грант», напр. 'tc' = тренинг-центр → все плитки ТЦ сразу).
function requireAnyModule(moduleCodes, roles = []) {
  return async (req, res, next) => {
    try {
      const token = req.cookies?.token;
      if (!token || tokenBlacklist.has(token)) return res.redirect('/login.html');
      const payload = jwt.verify(token, JWT_SECRET);
      if (payload.step) return res.redirect('/login.html');
      const result = await pool.query('SELECT * FROM ticketsmodule_users WHERE id=$1 AND active=true', [payload.userId]);
      if (!result.rows.length) return res.redirect('/login.html');
      const user = result.rows[0];
      if (isKicked(user, payload)) return res.redirect('/login.html');
      req.user = user; req.token = token;
      if (roles.length && roles.includes(user.role)) return next();
      const codes = await userModuleCodes(user);
      if (codes === null || moduleCodes.some(c => codes.has(c))) return next();
      return res.redirect('/');
    } catch (e) { return res.redirect('/login.html'); }
  };
}
// API-вариант: 403, если не выдан ни один из codes и роль не в roles.
function requireAnyModuleApi(moduleCodes, roles = []) {
  return [requireAuth(), async (req, res, next) => {
    if (roles.length && roles.includes(req.user.role)) return next();
    const codes = await userModuleCodes(req.user);
    if (codes === null || moduleCodes.some(c => codes.has(c))) return next();
    return res.status(403).json({ ok: false, error: 'Нет доступа к модулю' });
  }];
}

// Доступ к странице КП: как requireModule('KP'), но дополнительно пускает
// назначенного эксперта МЛК (есть строка в kp_request_categories), даже если
// грант KP ему не выдан — «кого назначили исполнителем, тем и доступ».
function requireKpPage() {
  return async (req, res, next) => {
    try {
      const token = req.cookies?.token;
      if (!token || tokenBlacklist.has(token)) return res.redirect('/login.html');
      const payload = jwt.verify(token, JWT_SECRET);
      if (payload.step) return res.redirect('/login.html');
      const result = await pool.query('SELECT * FROM ticketsmodule_users WHERE id=$1 AND active=true', [payload.userId]);
      if (!result.rows.length) return res.redirect('/login.html');
      const user = result.rows[0]; req.user = user; req.token = token;
      if (isKicked(user, payload)) return res.redirect('/login.html');
      const codes = await userModuleCodes(user);
      if (codes === null || codes.has('KP')) return next();
      try {
        const { rows } = await pool.query(
          'SELECT 1 FROM ticketsmodule_kp_request_categories WHERE expert_id=$1 OR $1 = ANY(expert_ids) LIMIT 1', [user.id]);
        if (rows.length) return next();
      } catch (e) { /* таблицы ещё нет — просто без исключения */ }
      return res.redirect('/');
    } catch (e) { return res.redirect('/login.html'); }
  };
}

// ── Equipment map DB init (kept in same initDB now) ───────────────────────────
async function initEquipmentMapDB() {} // no-op, table created in initDB above

module.exports = {
  pool, initDB, initEquipmentMapDB, auditLog, requireAuth, requirePageAuth, canEdit,
  canDelete, userModuleCodes, requireModule, requireModuleApi, requireAnyModule, requireAnyModuleApi, requireKpPage, isAdminLike,
  checkLoginRateLimit, recordLoginAttempt, clearLoginAttempts, tokenBlacklist, kickUser,
  bcrypt, jwt, speakeasy, JWT_SECRET, SESSION_HOURS, VALID_ROLES,
};
