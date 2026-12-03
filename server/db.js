// SQLite persistence layer. One file database in DATA_DIR; WAL mode.
// Schema is created idempotently on boot. Keep this file dependency-free and
// boring: query helpers + schema only, no business logic.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(config.assetsDir, { recursive: true });

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'teacher' CHECK (role IN ('admin','teacher')),
  password_hash TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'de',
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS activities (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  template TEXT NOT NULL DEFAULT 'worksheet' CHECK (template IN ('quiz','worksheet')),
  locale TEXT NOT NULL DEFAULT 'de',
  definition TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  activity_id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  code TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  settings TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  due_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS participants (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted','graded')),
  started_at TEXT NOT NULL,
  submitted_at TEXT,
  last_seen_at TEXT,
  score REAL NOT NULL DEFAULT 0,
  max_score REAL NOT NULL DEFAULT 0,
  flags TEXT NOT NULL DEFAULT '[]',
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS responses (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  response TEXT NOT NULL,
  auto_score REAL NOT NULL DEFAULT 0,
  max_score REAL NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  needs_manual INTEGER NOT NULL DEFAULT 0,
  feedback TEXT NOT NULL DEFAULT '',
  manual_score REAL,
  updated_at TEXT NOT NULL,
  UNIQUE (participant_id, item_id)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assignment_id TEXT NOT NULL,
  participant_id TEXT,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- v2: classes (bundles of assignments) --------------------------------------
CREATE TABLE IF NOT EXISTS classes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  code TEXT UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  order_mode TEXT NOT NULL DEFAULT 'free' CHECK (order_mode IN ('free','sequence')),
  unlock_min_percent REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS class_courses (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (class_id, position)
);

CREATE TABLE IF NOT EXISTS class_items (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  course_id TEXT REFERENCES class_courses(id) ON DELETE SET NULL,
  bonus INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL,
  UNIQUE (class_id, assignment_id),
  UNIQUE (class_id, position)
);

CREATE TABLE IF NOT EXISTS class_participants (
  id TEXT PRIMARY KEY,
  class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);

-- v3: student accounts (roster logins with generated passwords) -------------
CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS student_sessions (
  token_hash TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activities_owner ON activities(owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_assignments_owner ON assignments(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assignments_activity ON assignments(activity_id);
CREATE INDEX IF NOT EXISTS idx_participants_assignment ON participants(assignment_id, started_at);
CREATE INDEX IF NOT EXISTS idx_responses_participant ON responses(participant_id);
CREATE INDEX IF NOT EXISTS idx_events_assignment ON events(assignment_id, id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_assets_owner ON assets(owner_id);
CREATE INDEX IF NOT EXISTS idx_classes_owner ON classes(owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_class_courses_class ON class_courses(class_id, position);
CREATE INDEX IF NOT EXISTS idx_class_items_class ON class_items(class_id, position);
-- NOTE: idx_class_items_course is created in migration v7 only — on existing
-- databases the course_id column does not exist yet when SCHEMA runs.
CREATE INDEX IF NOT EXISTS idx_class_participants_class ON class_participants(class_id);
CREATE INDEX IF NOT EXISTS idx_students_owner ON students(owner_id, name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_student_sessions_student ON student_sessions(student_id);
CREATE INDEX IF NOT EXISTS idx_student_sessions_expiry ON student_sessions(expires_at);

-- v4: vocabulary lists (teacher-managed word libraries) ----------------------
CREATE TABLE IF NOT EXISTS vocab_lists (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_lang TEXT NOT NULL DEFAULT 'de',
  target_lang TEXT NOT NULL DEFAULT 'en',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vocab_entries (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES vocab_lists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  term TEXT NOT NULL,
  translation TEXT NOT NULL DEFAULT '',
  alternatives TEXT NOT NULL DEFAULT '[]',
  example TEXT NOT NULL DEFAULT '',
  image_asset_id TEXT,
  audio_asset_id TEXT,
  notes TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_vocab_lists_owner ON vocab_lists(owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_vocab_entries_list ON vocab_entries(list_id, position);

CREATE TABLE IF NOT EXISTS writing_feedback (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  loop INTEGER NOT NULL DEFAULT 1,
  text TEXT NOT NULL DEFAULT '',
  feedback TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_writing_fb_participant ON writing_feedback(participant_id, item_id, loop);

-- v9: live worksheet sessions (ephemeral, teacher-paced rounds) + paged results
CREATE TABLE IF NOT EXISTS live_sessions (
  id TEXT PRIMARY KEY,
  activity_id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  assignment_id TEXT REFERENCES assignments(id) ON DELETE SET NULL,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'lobby' CHECK (status IN ('lobby','live','done')),
  steps TEXT NOT NULL DEFAULT '[]',
  current_step INTEGER NOT NULL DEFAULT 0,
  step_expires_at TEXT,
  audio_policy TEXT NOT NULL DEFAULT '{"broadcast":true,"pupilPlay":true,"maxPlays":null}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS live_audio_plays (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL REFERENCES live_participants(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  plays INTEGER NOT NULL DEFAULT 0,
  UNIQUE (participant_id, item_id)
);

CREATE TABLE IF NOT EXISTS live_participants (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted')),
  joined_at TEXT NOT NULL,
  last_seen_at TEXT,
  submitted_at TEXT,
  score REAL NOT NULL DEFAULT 0,
  max_score REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS live_responses (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL REFERENCES live_participants(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  response TEXT NOT NULL,
  auto_score REAL NOT NULL DEFAULT 0,
  max_score REAL NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE (participant_id, item_id)
);

CREATE TABLE IF NOT EXISTS page_results (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL,
  correct INTEGER NOT NULL DEFAULT 0,
  wrong INTEGER NOT NULL DEFAULT 0,
  answered INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  percent REAL NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  UNIQUE (participant_id, page_id)
);

CREATE INDEX IF NOT EXISTS idx_live_sessions_assignment ON live_sessions(assignment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_live_participants_session ON live_participants(session_id, joined_at);
CREATE INDEX IF NOT EXISTS idx_live_responses_session ON live_responses(session_id, item_id);
CREATE INDEX IF NOT EXISTS idx_live_responses_participant ON live_responses(participant_id);
CREATE INDEX IF NOT EXISTS idx_page_results_participant ON page_results(participant_id, page_id);
CREATE INDEX IF NOT EXISTS idx_live_audio_plays_session ON live_audio_plays(session_id, item_id);
`;

export const db = new DatabaseSync(config.dbPath);

const SCHEMA_VERSION = 14;

/**
 * Migration ladder. When the schema changes in v0.2+, append
 * `{ version: 3, up() { db.exec('ALTER TABLE ...'); } }`. Every migration runs
 * exactly once inside a transaction; `user_version` is the bookkeeping.
 */
const MIGRATIONS = [
  {
    version: 2,
    up() {
      // Link assignment participants to a class participant when they joined
      // through a class (unlock tracking). Guarded so fresh installs (where the
      // column may already exist) do not fail on a duplicate column.
      const cols = db.prepare('PRAGMA table_info(participants)').all().map((col) => col.name);
      if (!cols.includes('class_participant_id')) {
        db.exec(
          'ALTER TABLE participants ADD COLUMN class_participant_id TEXT REFERENCES class_participants(id) ON DELETE SET NULL',
        );
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_participants_class_participant ON participants(class_participant_id)');
    },
  },
  {
    version: 3,
    up() {
      // Student accounts + linking of class participants and assignment
      // participants to a student account (nullable; NULL = anonymous join).
      db.exec(`CREATE TABLE IF NOT EXISTS students (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_login_at TEXT
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS student_sessions (
        token_hash TEXT PRIMARY KEY,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_students_owner ON students(owner_id, name COLLATE NOCASE)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_student_sessions_student ON student_sessions(student_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_student_sessions_expiry ON student_sessions(expires_at)');
      const cpCols = db.prepare('PRAGMA table_info(class_participants)').all().map((col) => col.name);
      if (!cpCols.includes('student_id')) {
        db.exec('ALTER TABLE class_participants ADD COLUMN student_id TEXT REFERENCES students(id) ON DELETE SET NULL');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_class_participants_student ON class_participants(student_id)');
      const pCols = db.prepare('PRAGMA table_info(participants)').all().map((col) => col.name);
      if (!pCols.includes('student_id')) {
        db.exec('ALTER TABLE participants ADD COLUMN student_id TEXT REFERENCES students(id) ON DELETE SET NULL');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_participants_student ON participants(student_id)');
    },
  },
  {
    version: 4,
    up() {
      // Vocabulary lists (teacher word libraries) + entries.
      db.exec(`CREATE TABLE IF NOT EXISTS vocab_lists (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        source_lang TEXT NOT NULL DEFAULT 'de',
        target_lang TEXT NOT NULL DEFAULT 'en',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS vocab_entries (
        id TEXT PRIMARY KEY,
        list_id TEXT NOT NULL REFERENCES vocab_lists(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        term TEXT NOT NULL,
        translation TEXT NOT NULL DEFAULT '',
        alternatives TEXT NOT NULL DEFAULT '[]',
        example TEXT NOT NULL DEFAULT '',
        image_asset_id TEXT,
        audio_asset_id TEXT,
        notes TEXT NOT NULL DEFAULT ''
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_vocab_lists_owner ON vocab_lists(owner_id, updated_at DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_vocab_entries_list ON vocab_entries(list_id, position)');
    },
  },
  {
    version: 5,
    up() {
      // Cached LLM feedback (summary + revision exercises) per participant.
      // Guarded so fresh installs do not fail on a duplicate column.
      const cols = db.prepare('PRAGMA table_info(participants)').all().map((col) => col.name);
      if (!cols.includes('ai_feedback')) {
        db.exec('ALTER TABLE participants ADD COLUMN ai_feedback TEXT');
      }
    },
  },
  {
    version: 6,
    up() {
      // AI writing-feedback loops (interim + final) per participant and item.
      db.exec(`CREATE TABLE IF NOT EXISTS writing_feedback (
        id TEXT PRIMARY KEY,
        participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        loop INTEGER NOT NULL DEFAULT 1,
        text TEXT NOT NULL DEFAULT '',
        feedback TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_writing_fb_participant ON writing_feedback(participant_id, item_id, loop)');
    },
  },
  {
    version: 7,
    up() {
      // Courses within classes: grouping level between class and assignments.
      db.exec(`CREATE TABLE IF NOT EXISTS class_courses (
        id TEXT PRIMARY KEY,
        class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (class_id, position)
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_class_courses_class ON class_courses(class_id, position)');
      const cols = db.prepare('PRAGMA table_info(class_items)').all().map((col) => col.name);
      if (!cols.includes('course_id')) {
        db.exec('ALTER TABLE class_items ADD COLUMN course_id TEXT REFERENCES class_courses(id) ON DELETE SET NULL');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_class_items_course ON class_items(course_id)');
    },
  },
  {
    version: 8,
    up() {
      // Bonus items (⭐) never block the sequence and are never locked.
      const cols = db.prepare('PRAGMA table_info(class_items)').all().map((col) => col.name);
      if (!cols.includes('bonus')) {
        db.exec('ALTER TABLE class_items ADD COLUMN bonus INTEGER NOT NULL DEFAULT 0');
      }
    },
  },
  {
    version: 9,
    up() {
      // Live worksheet sessions (ephemeral teacher-paced rounds) + paged results.
      db.exec(`CREATE TABLE IF NOT EXISTS live_sessions (
        id TEXT PRIMARY KEY,
        activity_id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
        assignment_id TEXT REFERENCES assignments(id) ON DELETE SET NULL,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'lobby' CHECK (status IN ('lobby','live','done')),
        steps TEXT NOT NULL DEFAULT '[]',
        current_step INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS live_participants (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','submitted')),
        joined_at TEXT NOT NULL,
        last_seen_at TEXT,
        submitted_at TEXT,
        score REAL NOT NULL DEFAULT 0,
        max_score REAL NOT NULL DEFAULT 0
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS live_responses (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
        participant_id TEXT NOT NULL REFERENCES live_participants(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        response TEXT NOT NULL,
        auto_score REAL NOT NULL DEFAULT 0,
        max_score REAL NOT NULL DEFAULT 0,
        correct INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        UNIQUE (participant_id, item_id)
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS page_results (
        id TEXT PRIMARY KEY,
        assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
        participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        page_id TEXT NOT NULL,
        correct INTEGER NOT NULL DEFAULT 0,
        wrong INTEGER NOT NULL DEFAULT 0,
        answered INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0,
        percent REAL NOT NULL DEFAULT 0,
        passed INTEGER NOT NULL DEFAULT 0,
        submitted_at TEXT NOT NULL,
        UNIQUE (participant_id, page_id)
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_live_sessions_assignment ON live_sessions(assignment_id, created_at DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_live_participants_session ON live_participants(session_id, joined_at)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_live_responses_session ON live_responses(session_id, item_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_live_responses_participant ON live_responses(participant_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_page_results_participant ON page_results(participant_id, page_id)');
    },
  },
  {
    version: 10,
    up() {
      // Live sessions: per-step timer deadline + audio policy; play counters.
      const cols = db.prepare('PRAGMA table_info(live_sessions)').all().map((col) => col.name);
      if (!cols.includes('step_expires_at')) {
        db.exec('ALTER TABLE live_sessions ADD COLUMN step_expires_at TEXT');
      }
      if (!cols.includes('audio_policy')) {
        db.exec(`ALTER TABLE live_sessions ADD COLUMN audio_policy TEXT NOT NULL DEFAULT '{"broadcast":true,"pupilPlay":true,"maxPlays":null}'`);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS live_audio_plays (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES live_sessions(id) ON DELETE CASCADE,
        participant_id TEXT NOT NULL REFERENCES live_participants(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        plays INTEGER NOT NULL DEFAULT 0,
        UNIQUE (participant_id, item_id)
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_live_audio_plays_session ON live_audio_plays(session_id, item_id)');
    },
  },
  {
    version: 11,
    up() {
      // Live sessions: teacher-triggered check results + solution reveal state.
      const cols = db.prepare('PRAGMA table_info(live_sessions)').all().map((col) => col.name);
      if (!cols.includes('reveal')) {
        db.exec(`ALTER TABLE live_sessions ADD COLUMN reveal TEXT NOT NULL DEFAULT '{\"show\":false,\"items\":{}}'`);
      }
      if (!cols.includes('last_check')) {
        db.exec('ALTER TABLE live_sessions ADD COLUMN last_check TEXT');
      }
    },
  },
  {
    version: 12,
    up() {
      // Self sign-up: new accounts start unapproved (approved = 0) and disabled
      // until an admin unlocks them.
      const cols = db.prepare('PRAGMA table_info(users)').all().map((col) => col.name);
      if (!cols.includes('approved')) {
        db.exec('ALTER TABLE users ADD COLUMN approved INTEGER NOT NULL DEFAULT 1');
      }
    },
  },
  {
    version: 13,
    up() {
      // Live sessions: per-session instant-feedback override
      // (1 = on, 0 = off, NULL = inherit the activity's settings.instantFeedback).
      const cols = db.prepare('PRAGMA table_info(live_sessions)').all().map((col) => col.name);
      if (!cols.includes('instant_feedback')) {
        db.exec('ALTER TABLE live_sessions ADD COLUMN instant_feedback INTEGER');
      }
    },
  },
  {
    version: 14,
    up() {
      // Teacher-side OCR transcripts of handwritten pupil essays (photo → text),
      // one active transcript per participant + writing item.
      db.exec(`CREATE TABLE IF NOT EXISTS writing_transcripts (
        id TEXT PRIMARY KEY,
        assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
        participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (participant_id, item_id)
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_writing_transcripts_assignment ON writing_transcripts(assignment_id)');
    },
  },
];

let initialized = false;

/** Create schema if needed and apply connection pragmas. Safe to call twice. */
export function initDb() {
  if (initialized) return db;
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA synchronous = NORMAL;');

  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${current} is newer than this app supports (${SCHEMA_VERSION}). ` +
        'Refusing to start — upgrade the application instead of downgrading the data.',
    );
  }

  db.exec(SCHEMA);
  if (current < SCHEMA_VERSION) {
    for (const migration of MIGRATIONS) {
      if (current < migration.version) {
        db.exec('BEGIN IMMEDIATE');
        try {
          migration.up();
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw new Error(`Schema migration to v${migration.version} failed: ${err.message}`);
        }
      }
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }
  initialized = true;
  return db;
}

export function one(sql, ...params) {
  return db.prepare(sql).get(...params) ?? null;
}

export function all(sql, ...params) {
  return db.prepare(sql).all(...params);
}

export function run(sql, ...params) {
  return db.prepare(sql).run(...params);
}

export function uid() {
  return crypto.randomUUID();
}

export function now() {
  return new Date().toISOString();
}

/** Short opaque id with a readable prefix, e.g. "it_k3j9x2". */
export function shortId(prefix = 'id') {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `${prefix}_${out}`;
}

export function parseJson(text, fallback = null) {
  if (text === null || text === undefined || text === '') return fallback;
  if (typeof text === 'object') return text;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore rollback errors */
    }
    throw err;
  }
}

/** Bytes used by the database file (including WAL) — for the admin dashboard. */
export function dbSizeBytes() {
  let total = 0;
  for (const file of [config.dbPath, `${config.dbPath}-wal`, `${config.dbPath}-shm`]) {
    try {
      total += fs.statSync(file).size;
    } catch {
      /* file may not exist */
    }
  }
  return total;
}
