'use strict';
/**
 * db.js — Pure-JS SQLite via sql.js
 * Persists to ./data/stationwave.db on disk.
 */

const fs   = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE  = path.join(DATA_DIR, 'stationwave.db');

let db;   // sql.js Database instance
let SQL;  // sql.js module

/* ── bootstrap ──────────────────────────────────────────── */
async function init() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  SQL = await require('sql.js')();

  // Load existing db from disk, or create fresh
  if (fs.existsSync(DB_FILE)) {
    const fileBuffer = fs.readFileSync(DB_FILE);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  createTables();
  persist();            // write initial file
  console.log('✅ Database ready:', DB_FILE);
}

/* ── persist to disk (called after every write) ─────────── */
function persist() {
  const data = db.export();
  fs.writeFileSync(DB_FILE, Buffer.from(data));
}

/* ── schema ─────────────────────────────────────────────── */
function createTables() {
  db.run(`
    CREATE TABLE IF NOT EXISTS rooms (
      id           TEXT PRIMARY KEY,
      title        TEXT NOT NULL,
      description  TEXT NOT NULL DEFAULT '',
      genre        TEXT NOT NULL DEFAULT 'Music',
      host_name    TEXT NOT NULL,
      is_live      INTEGER NOT NULL DEFAULT 1,
      listener_count INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      ended_at     INTEGER
    );
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id    TEXT NOT NULL REFERENCES rooms(id),
      author     TEXT NOT NULL,
      content    TEXT NOT NULL,
      is_system  INTEGER NOT NULL DEFAULT 0,
      sent_at    INTEGER NOT NULL
    );
  `);

  db.run(`CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id);`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_rooms_live    ON rooms(is_live, created_at DESC);`);
}

/* ── helpers ─────────────────────────────────────────────── */
function run(sql, params = []) {
  db.run(sql, params);
  persist();
}

function get(sql, params = []) {
  const stmt    = db.prepare(sql);
  const result  = stmt.getAsObject(params);
  stmt.free();
  return Object.keys(result).length === 0 ? null : result;
}

function all(sql, params = []) {
  const stmt   = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

/* ─────────────────────────────────────────────────────────
   ROOMS
───────────────────────────────────────────────────────── */

function createRoom({ id, title, description, genre, host_name }) {
  run(
    `INSERT INTO rooms (id, title, description, genre, host_name, is_live, listener_count, created_at)
     VALUES (?, ?, ?, ?, ?, 1, 1, ?)`,
    [id, title, description || '', genre || 'Music', host_name, Date.now()]
  );
  return getRoomById(id);
}

function getRoomById(id) {
  return get('SELECT * FROM rooms WHERE id = ?', [id]);
}

function getLiveRooms() {
  return all(
    `SELECT * FROM rooms WHERE is_live = 1 ORDER BY listener_count DESC, created_at DESC`
  );
}

function updateListenerCount(roomId, delta) {
  run(
    `UPDATE rooms
     SET listener_count = MAX(0, listener_count + ?)
     WHERE id = ?`,
    [delta, roomId]
  );
}

function setListenerCount(roomId, count) {
  run(`UPDATE rooms SET listener_count = ? WHERE id = ?`, [count, roomId]);
}

function endRoom(roomId) {
  run(
    `UPDATE rooms SET is_live = 0, ended_at = ? WHERE id = ?`,
    [Date.now(), roomId]
  );
}

/* ─────────────────────────────────────────────────────────
   MESSAGES
───────────────────────────────────────────────────────── */

function saveMessage({ room_id, author, content, is_system = false }) {
  run(
    `INSERT INTO messages (room_id, author, content, is_system, sent_at)
     VALUES (?, ?, ?, ?, ?)`,
    [room_id, author, content, is_system ? 1 : 0, Date.now()]
  );
  // return the inserted row
  const stmt   = db.prepare('SELECT last_insert_rowid() AS id');
  const row    = stmt.getAsObject();
  stmt.free();
  return getMessageById(row.id);
}

function getMessageById(id) {
  return get('SELECT * FROM messages WHERE id = ?', [id]);
}

function getRecentMessages(roomId, limit = 50) {
  return all(
    `SELECT * FROM messages
     WHERE room_id = ?
     ORDER BY sent_at DESC
     LIMIT ?`,
    [roomId, limit]
  ).reverse();   // chronological order
}

/* ─────────────────────────────────────────────────────────
   STATS
───────────────────────────────────────────────────────── */

function getStats() {
  return {
    totalRooms:    get('SELECT COUNT(*) AS c FROM rooms')?.c                      ?? 0,
    liveRooms:     get('SELECT COUNT(*) AS c FROM rooms WHERE is_live = 1')?.c    ?? 0,
    totalMessages: get('SELECT COUNT(*) AS c FROM messages')?.c                   ?? 0,
    totalListeners: get('SELECT SUM(listener_count) AS c FROM rooms WHERE is_live = 1')?.c ?? 0,
  };
}

module.exports = {
  init,
  // rooms
  createRoom,
  getRoomById,
  getLiveRooms,
  updateListenerCount,
  setListenerCount,
  endRoom,
  // messages
  saveMessage,
  getRecentMessages,
  // stats
  getStats,
};
