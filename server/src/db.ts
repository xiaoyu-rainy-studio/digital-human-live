import fs from 'node:fs'
import { loadConfig } from './config'

export interface DB {
  exec(sql: string): unknown
  prepare(sql: string): {
    all(...parameters: unknown[]): unknown[]
    get(...parameters: unknown[]): unknown
    run(...parameters: unknown[]): { changes: number | bigint }
  }
}

export function openDatabase(create: (file: string) => DB): DB {
  const config = loadConfig()
  fs.mkdirSync(config.uploadsDir, { recursive: true })
  const db = create(config.dbFile)
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  migrate(db)
  return db
}

/**
 * 单租户版默认 user_id = 'local'。
 * 保留 user_id 列是为了未来多用户扩展时迁移成本最低。
 */
export const DEFAULT_USER = 'local'

function migrate(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS live_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT 'local',
      live_id TEXT,
      call_mode TEXT NOT NULL DEFAULT 'audio',
      persona TEXT NOT NULL,
      avatar_uri TEXT NOT NULL,
      voice TEXT,
      knowledge_title TEXT,
      knowledge_uri TEXT,
      knowledge_text TEXT,
      status TEXT NOT NULL DEFAULT 'created',
      rtc_json TEXT NOT NULL DEFAULT '{}',
      live_json TEXT NOT NULL DEFAULT '{}',
      billed_seconds INTEGER NOT NULL DEFAULT 0,
      credits_cost REAL,
      contact_id TEXT,
      client_last_seen_at INTEGER,
      client_network_type TEXT,
      trace_id TEXT,
      hangup_reason TEXT,
      error_message TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      ended_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_live_sessions_user_created ON live_sessions (user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_live_sessions_live_id ON live_sessions (live_id);

    CREATE TABLE IF NOT EXISTS live_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT 'local',
      direction TEXT NOT NULL,
      event_type TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_live_events_session_created ON live_events (session_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS signal_tickets (
      ticket_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT 'local',
      live_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_signal_tickets_expires ON signal_tickets (expires_at);

    CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT 'local',
      name TEXT NOT NULL,
      relation TEXT,
      user_nickname TEXT,
      persona TEXT,
      memory TEXT,
      speech_style TEXT,
      avatar_uri TEXT,
      voice TEXT,
      knowledge_title TEXT,
      knowledge_uri TEXT,
      knowledge_text TEXT,
      last_message TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_contacts_user_updated ON contacts (user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS contact_messages (
      id TEXT PRIMARY KEY,
      contact_id TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT 'local',
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      model TEXT,
      session_id TEXT,
      source_event_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_messages_source_event
      ON contact_messages (contact_id, source_event_id)
      WHERE source_event_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_contact_messages_contact_created ON contact_messages (contact_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_contact_messages_session ON contact_messages (session_id) WHERE session_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS custom_voices (
      voice_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL DEFAULT 'local',
      display_name TEXT NOT NULL,
      source_audio_url TEXT,
      demo_audio_url TEXT,
      preview_text TEXT,
      usage_scope TEXT NOT NULL DEFAULT 'live',
      state TEXT NOT NULL DEFAULT 'processing',
      clone_error TEXT,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_custom_voices_user_updated ON custom_voices (user_id, updated_at DESC);
  `)
}
