// 表结构：时间一律存本地时间字符串 YYYY-MM-DDTHH:MM（定宽，字典序 = 时间序）
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA foreign_keys = ON;",
  "",
  "-- 账号：role = admin（管理员）| member（成员，可自助预订）",
  "CREATE TABLE IF NOT EXISTS users (",
  "  id INTEGER PRIMARY KEY AUTOINCREMENT,",
  "  username TEXT NOT NULL UNIQUE,",
  "  password_hash TEXT NOT NULL,",
  "  role TEXT NOT NULL CHECK (role IN ('admin','member')),",
  "  active INTEGER NOT NULL DEFAULT 1,",
  "  created_at TEXT NOT NULL",
  ");",
  "",
  "CREATE TABLE IF NOT EXISTS sessions (",
  "  token_hash TEXT PRIMARY KEY,",
  "  username TEXT NOT NULL,",
  "  created_at TEXT NOT NULL,",
  "  expires_at TEXT NOT NULL",
  ");",
  "",
  "CREATE TABLE IF NOT EXISTS rooms (",
  "  id INTEGER PRIMARY KEY AUTOINCREMENT,",
  "  code TEXT NOT NULL UNIQUE,",
  "  name TEXT NOT NULL DEFAULT '',",
  "  color TEXT NOT NULL,",
  "  active INTEGER NOT NULL DEFAULT 1,",
  "  created_at TEXT NOT NULL",
  ");",
  "",
  "CREATE TABLE IF NOT EXISTS bookings (",
  "  id INTEGER PRIMARY KEY AUTOINCREMENT,",
  "  room_id INTEGER NOT NULL REFERENCES rooms(id),",
  "  title TEXT NOT NULL,",
  "  start_at TEXT NOT NULL,",
  "  end_at TEXT NOT NULL,",
  "  owner TEXT,",
  "  created_at TEXT NOT NULL,",
  "  CHECK (start_at < end_at)",
  ");",
  "CREATE INDEX IF NOT EXISTS idx_bookings_room_time ON bookings(room_id, start_at, end_at);",
  "",
  "-- 同一会议室时间不得重叠：数据库层硬约束，应用层再查一次给出友好报错",
  "CREATE TRIGGER IF NOT EXISTS bookings_no_overlap_insert",
  "BEFORE INSERT ON bookings",
  "WHEN EXISTS (",
  "  SELECT 1 FROM bookings b",
  "  WHERE b.room_id = NEW.room_id",
  "    AND b.start_at < NEW.end_at",
  "    AND NEW.start_at < b.end_at",
  ")",
  "BEGIN",
  "  SELECT RAISE(ABORT, 'ROOM_TIME_CONFLICT');",
  "END;",
  "",
  "CREATE TRIGGER IF NOT EXISTS bookings_no_overlap_update",
  "BEFORE UPDATE ON bookings",
  "WHEN EXISTS (",
  "  SELECT 1 FROM bookings b",
  "  WHERE b.room_id = NEW.room_id",
  "    AND b.id <> NEW.id",
  "    AND b.start_at < NEW.end_at",
  "    AND NEW.start_at < b.end_at",
  ")",
  "BEGIN",
  "  SELECT RAISE(ABORT, 'ROOM_TIME_CONFLICT');",
  "END;",
  "",
  "CREATE TABLE IF NOT EXISTS requests (",
  "  id INTEGER PRIMARY KEY AUTOINCREMENT,",
  "  requester TEXT NOT NULL,",
  "  title TEXT NOT NULL,",
  "  room_id INTEGER REFERENCES rooms(id),",
  "  start_at TEXT NOT NULL,",
  "  end_at TEXT NOT NULL,",
  "  note TEXT NOT NULL DEFAULT '',",
  "  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),",
  "  booking_id INTEGER REFERENCES bookings(id),",
  "  created_at TEXT NOT NULL,",
  "  decided_at TEXT",
  ");",
  "CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status, created_at);",
  "",
  "CREATE TABLE IF NOT EXISTS settings (",
  "  key TEXT PRIMARY KEY,",
  "  value TEXT NOT NULL",
  ");",
  ""
].join("\n");

// 老库升级：单管理员表 admin -> users；bookings 补 owner 列
function migrate(db) {
  const legacy = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admin'").get();
  if (legacy) {
    const rows = db.prepare('SELECT username, password_hash, created_at FROM admin').all();
    const ins = db.prepare("INSERT OR IGNORE INTO users(username, password_hash, role, active, created_at) VALUES (?, ?, 'admin', 1, ?)");
    for (const r of rows) ins.run(r.username, r.password_hash, r.created_at);
    db.exec('DROP TABLE admin');
  }
  const cols = db.prepare('PRAGMA table_info(bookings)').all().map((c) => c.name);
  if (cols.indexOf('owner') < 0) db.exec('ALTER TABLE bookings ADD COLUMN owner TEXT');
}

export function openDb(file) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  migrate(db);
  return db;
}
