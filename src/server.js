// 会议室预订管理 —— 零依赖：node:http + node:sqlite
import http from 'node:http';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { openDb } from './db.js';
import { hashPassword, verifyPassword, newSessionToken, hashToken } from './auth.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PUBLIC_DIR = join(ROOT, 'public');
const DB_FILE = process.env.MRB_DB || join(ROOT, 'data', 'mrb.sqlite');
const PORT = Number(process.env.PORT || 3210);
const HOST = process.env.HOST || '127.0.0.1';
const COOKIE = 'mrb_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_BODY = 64 * 1024;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
// 待处理申请超过这个小时数就在界面上标红提醒
const REQUEST_SLA_HOURS = Number(process.env.MRB_REQUEST_SLA_HOURS || 4);
const ICAL_PAST_DAYS = 30;
const ICAL_FUTURE_DAYS = 365;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const db = openDb(DB_FILE);

// ---------- 基础工具 ----------
const nowIso = () => new Date().toISOString();
const pad2 = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
const fmtLocal = (d) => fmtDate(d) + 'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max);
}

function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function validTime(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return false;
  const [d, t] = s.split('T');
  if (!validDate(d)) return false;
  const [h, mi] = t.split(':').map(Number);
  return h <= 23 && mi <= 59;
}

function nextDay(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return fmtDate(new Date(y, m - 1, d + 1));
}

function send(res, status, body) {
  const isText = typeof body === 'string';
  const payload = isText ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(payload);
}

const fail = (res, status, error, message, extra) =>
  send(res, status, Object.assign({ error: error, message: message }, extra || {}));

const needAuth = (res) => fail(res, 401, 'UNAUTHORIZED', '需要登录');
const needAdmin = (res) => fail(res, 403, 'FORBIDDEN', '需要管理员权限');

function readJson(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// ---------- 会话与账号 ----------
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function currentUser(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const tokenHash = hashToken(token);
  const row = db.prepare('SELECT username, expires_at FROM sessions WHERE token_hash = ?').get(tokenHash);
  if (!row) return null;
  if (row.expires_at <= nowIso()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  const u = db.prepare('SELECT id, username, role, active FROM users WHERE username = ?').get(row.username);
  if (!u || !u.active) return null;
  return u;
}

function issueSession(res, username) {
  const token = newSessionToken();
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_MS);
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now.toISOString());
  db.prepare('INSERT INTO sessions(token_hash, username, created_at, expires_at) VALUES (?,?,?,?)')
    .run(hashToken(token), username, now.toISOString(), expires.toISOString());
  res.setHeader('set-cookie', COOKIE + '=' + token + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000));
}

function isInitialized() {
  return !!db.prepare('SELECT 1 FROM users LIMIT 1').get();
}

const activeAdminCount = () =>
  db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n;

const publicUser = (u) => ({ id: u.id, username: u.username, role: u.role, active: u.active, created_at: u.created_at });

// 登录失败限速：同一 IP 5 分钟内 5 次失败就拒绝
const loginFails = new Map();
function loginBlocked(ip) {
  const e = loginFails.get(ip);
  if (!e) return false;
  if (Date.now() >= e.until) {
    loginFails.delete(ip);
    return false;
  }
  return e.count >= LOGIN_MAX_FAILS;
}
function noteLoginFail(ip) {
  const e = loginFails.get(ip) || { count: 0, until: 0 };
  e.count += 1;
  e.until = Date.now() + LOGIN_WINDOW_MS;
  loginFails.set(ip, e);
}

// ---------- 设置项（iCal 订阅令牌） ----------
function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

function sameToken(a, b) {
  const ha = Buffer.from(hashToken(a), 'hex');
  const hb = Buffer.from(hashToken(b), 'hex');
  return ha.length === hb.length && timingSafeEqual(ha, hb);
}

// ---------- 校验 ----------
function validateRoom(body) {
  const code = cleanText(body.code, 16);
  if (!code) return { error: '请输入会议室编号（1–16 个字符）' };
  const name = cleanText(body.name == null ? '' : body.name, 40);
  const color = typeof body.color === 'string' ? body.color.toLowerCase() : '';
  if (!/^#[0-9a-f]{6}$/.test(color)) return { error: '颜色必须是 #RRGGBB 格式' };
  return { code: code, name: name, color: color };
}

function validateBooking(body) {
  const roomId = Number(body.room_id);
  if (!Number.isInteger(roomId) || roomId <= 0) return { error: '请选择会议室' };
  const title = cleanText(body.title, 120);
  if (!title) return { error: '请填写标题（谁、干什么）' };
  const start = body.start_at;
  const end = body.end_at;
  if (!validTime(start) || !validTime(end)) return { error: '时间格式应为 YYYY-MM-DDTHH:MM' };
  if (end <= start) return { error: '结束时间必须晚于开始时间' };
  if (start.slice(0, 10) !== end.slice(0, 10)) return { error: '一次预订不能跨天' };

  const mode = body.repeat_mode === undefined || body.repeat_mode === null || body.repeat_mode === ''
    ? 'none'
    : String(body.repeat_mode);
  if (['none', 'daily', 'weekdays', 'weekly'].indexOf(mode) < 0) return { error: '重复方式无效' };
  let count = body.repeat_count === undefined || body.repeat_count === null || body.repeat_count === ''
    ? 1
    : Number(body.repeat_count);
  if (!Number.isInteger(count) || count < 1) return { error: '重复次数无效' };
  if (mode === 'none') count = 1;
  if (count > 5) return { error: '重复最多 5 次' };
  const dates = expandDates(start, mode, count);
  if (dates.length > 5) return { error: '重复最多 5 次' };
  return {
    room_id: roomId,
    title: title,
    start_at: start,
    end_at: end,
    repeat_mode: mode,
    repeat_count: count,
    dates: dates,
  };
}

function validateRequest(body) {
  const requester = cleanText(body.requester, 40);
  if (!requester) return { error: '请填写你的名字' };
  const title = cleanText(body.title, 120);
  if (!title) return { error: '请填写会议主题' };
  const start = body.start_at;
  const end = body.end_at;
  if (!validTime(start) || !validTime(end)) return { error: '时间格式应为 YYYY-MM-DDTHH:MM' };
  if (end <= start) return { error: '结束时间必须晚于开始时间' };
  if (start.slice(0, 10) !== end.slice(0, 10)) return { error: '一次预订不能跨天' };
  let roomId = null;
  if (body.room_id !== undefined && body.room_id !== null && body.room_id !== '') {
    roomId = Number(body.room_id);
    if (!Number.isInteger(roomId) || roomId <= 0) return { error: '会议室选择无效' };
    if (!db.prepare('SELECT 1 FROM rooms WHERE id = ?').get(roomId)) return { error: '会议室不存在' };
  }
  return {
    requester: requester,
    title: title,
    room_id: roomId,
    start_at: start,
    end_at: end,
    note: cleanText(body.note == null ? '' : body.note, 300),
  };
}

// ---------- 预订写入（应用层查重 + 数据库触发器兜底） ----------
const BOOKING_SELECT =
  'SELECT b.id, b.room_id, b.title, b.start_at, b.end_at, b.owner, ' +
  'r.code AS room_code, r.name AS room_name, r.color AS room_color ' +
  'FROM bookings b JOIN rooms r ON r.id = b.room_id ';

const getBooking = (id) => db.prepare(BOOKING_SELECT + 'WHERE b.id = ?').get(id);

function insertBooking(v) {
  const info = db.prepare('INSERT INTO bookings(room_id, title, start_at, end_at, owner, created_at) VALUES (?,?,?,?,?,?)')
    .run(v.room_id, v.title, v.start_at, v.end_at, v.owner || null, nowIso());
  return Number(info.lastInsertRowid);
}

// 该时段还空着的启用中会议室，冲突时直接推荐给用户
function freeRooms(start, end, excludeId) {
  return db.prepare(
    'SELECT r.id, r.code, r.name, r.color FROM rooms r WHERE r.active = 1 AND NOT EXISTS (' +
    'SELECT 1 FROM bookings b WHERE b.room_id = r.id AND b.id <> ? AND b.start_at < ? AND ? < b.end_at' +
    ') ORDER BY r.code'
  ).all(excludeId || 0, end, start);
}

function conflictError(roomId, start, end, excludeId) {
  const conflict = db.prepare(BOOKING_SELECT + 'WHERE b.room_id = ? AND b.id <> ? AND b.start_at < ? AND ? < b.end_at ORDER BY b.start_at LIMIT 1')
    .get(roomId, excludeId || 0, end, start);
  return {
    status: 409,
    body: {
      error: 'ROOM_TIME_CONFLICT',
      message: '这个会议室在这段时间已经被预订：' +
        (conflict ? conflict.start_at.slice(0, 10) + ' ' + conflict.start_at.slice(11, 16) + '–' + conflict.end_at.slice(11, 16) + ' ' + conflict.title : ''),
      conflict: conflict || null,
      alternatives: freeRooms(start, end, excludeId),
    },
  };
}

// 重复预订展开成具体日期：按天 / 只工作日 / 按周，总次数上限 5
function expandDates(startAt, mode, count) {
  const base = startAt.slice(0, 10);
  const out = [];
  if (mode === 'none' || count <= 1) {
    out.push(base);
    return out;
  }
  const [y, m, d] = base.split('-').map(Number);
  let cur = new Date(y, m - 1, d);
  let guard = 0;
  while (out.length < count && guard < 60) {
    const dow = cur.getDay();
    if (mode !== 'weekdays' || (dow !== 0 && dow !== 6)) out.push(fmtDate(cur));
    cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + (mode === 'weekly' ? 7 : 1));
    guard += 1;
  }
  return out;
}

// 一次事务写完所有日期：任何一条冲突就整批回滚
function createBookings(v) {
  const room = db.prepare('SELECT id, active FROM rooms WHERE id = ?').get(v.room_id);
  if (!room) return { error: { status: 404, body: { error: 'ROOM_NOT_FOUND', message: '会议室不存在' } } };
  if (!room.active) return { error: { status: 409, body: { error: 'ROOM_INACTIVE', message: '这个会议室已停用，不能再预订' } } };
  db.exec('BEGIN IMMEDIATE');
  try {
    const ids = [];
    for (const date of v.dates) {
      const start = date + v.start_at.slice(10);
      const end = date + v.end_at.slice(10);
      try {
        ids.push(insertBooking({ room_id: v.room_id, title: v.title, start_at: start, end_at: end, owner: v.owner }));
      } catch (e) {
        if (String(e.message).indexOf('ROOM_TIME_CONFLICT') >= 0) {
          db.exec('ROLLBACK');
          return { error: conflictError(v.room_id, start, end, 0) };
        }
        throw e;
      }
    }
    db.exec('COMMIT');
    return { ids: ids };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
    throw e;
  }
}

// 编辑单条预订：改时间、换会议室、改标题，同样不许重叠
function updateBooking(id, v) {
  const room = db.prepare('SELECT id, active FROM rooms WHERE id = ?').get(v.room_id);
  if (!room) return { error: { status: 404, body: { error: 'ROOM_NOT_FOUND', message: '会议室不存在' } } };
  if (!room.active) return { error: { status: 409, body: { error: 'ROOM_INACTIVE', message: '这个会议室已停用，不能再预订' } } };
  try {
    db.prepare('UPDATE bookings SET room_id = ?, title = ?, start_at = ?, end_at = ? WHERE id = ?')
      .run(v.room_id, v.title, v.start_at, v.end_at, id);
    return { id: id };
  } catch (e) {
    if (String(e.message).indexOf('ROOM_TIME_CONFLICT') >= 0) {
      return { error: conflictError(v.room_id, v.start_at, v.end_at, id) };
    }
    throw e;
  }
}

const canManageBooking = (user, booking) =>
  user.role === 'admin' || (!!booking.owner && booking.owner === user.username);

// ---------- iCal ----------
function icsEscape(s) {
  return String(s == null ? '' : s)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}
const icsLocal = (t) => t.slice(0, 10).replace(/-/g, '') + 'T' + t.slice(11, 16).replace(':', '') + '00';
const icsUtc = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

function buildIcs() {
  const from = fmtLocal(new Date(Date.now() - ICAL_PAST_DAYS * 86400000));
  const to = fmtLocal(new Date(Date.now() + ICAL_FUTURE_DAYS * 86400000));
  const rows = db.prepare(BOOKING_SELECT + 'WHERE b.end_at > ? AND b.start_at < ? ORDER BY b.start_at').all(from, to);
  const stamp = icsUtc(new Date());
  const out = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//simple-mrb//meeting rooms//CN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:会议室预订',
  ];
  for (const b of rows) {
    out.push('BEGIN:VEVENT');
    out.push('UID:booking-' + b.id + '@simple-mrb');
    out.push('DTSTAMP:' + stamp);
    out.push('DTSTART:' + icsLocal(b.start_at));
    out.push('DTEND:' + icsLocal(b.end_at));
    out.push('SUMMARY:' + icsEscape(b.title));
    out.push('LOCATION:' + icsEscape(b.room_code + (b.room_name ? ' ' + b.room_name : '')));
    out.push('DESCRIPTION:' + icsEscape('会议室：' + b.room_code + '，预订人：' + (b.owner || '管理员')));
    out.push('END:VEVENT');
  }
  out.push('END:VCALENDAR');
  return out.join('\r\n') + '\r\n';
}

// ---------- API ----------
async function api(req, res, url) {
  const path = url.pathname;
  const method = req.method;
  const user = currentUser(req);
  const isAdmin = !!user && user.role === 'admin';

  if (path === '/api/bootstrap' && method === 'GET') {
    return send(res, 200, {
      initialized: isInitialized(),
      authenticated: !!user,
      user: user ? { username: user.username, role: user.role } : null,
      request_sla_hours: REQUEST_SLA_HOURS,
    });
  }

  if (path === '/api/now' && method === 'GET') {
    const nowStr = fmtLocal(new Date());
    const today = nowStr.slice(0, 10);
    const current = db.prepare(BOOKING_SELECT + 'WHERE b.start_at <= ? AND b.end_at > ? ORDER BY b.start_at').all(nowStr, nowStr);
    const next = db.prepare(BOOKING_SELECT + 'WHERE b.start_at > ? AND b.start_at < ? ORDER BY b.start_at LIMIT 3')
      .all(nowStr, nextDay(today) + 'T00:00');
    return send(res, 200, { now: nowStr, current: current, next: next });
  }

  if (path === '/api/setup' && method === 'POST') {
    if (isInitialized()) return fail(res, 409, 'ALREADY_INITIALIZED', '管理员已经初始化过了，请直接登录');
    const body = await readJson(req);
    const username = cleanText(body.username, 40);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username) return fail(res, 400, 'VALIDATION_FAILED', '请输入管理员账号');
    if (password.length < 8) return fail(res, 400, 'VALIDATION_FAILED', '密码至少 8 位');
    db.prepare("INSERT INTO users(username, password_hash, role, active, created_at) VALUES (?,?,'admin',1,?)")
      .run(username, hashPassword(password), nowIso());
    issueSession(res, username);
    return send(res, 201, { ok: true, user: { username: username, role: 'admin' } });
  }

  if (path === '/api/login' && method === 'POST') {
    const ip = req.socket.remoteAddress || 'unknown';
    if (loginBlocked(ip)) return fail(res, 429, 'TOO_MANY_ATTEMPTS', '登录失败次数过多，请 5 分钟后再试');
    const body = await readJson(req);
    const username = cleanText(body.username, 40);
    const password = typeof body.password === 'string' ? body.password : '';
    const account = db.prepare('SELECT username, password_hash, role, active FROM users WHERE username = ?').get(username);
    const okPassword = verifyPassword(password, account ? account.password_hash : '');
    if (!account || !okPassword) {
      noteLoginFail(ip);
      return fail(res, 401, 'INVALID_CREDENTIALS', '账号或密码不对');
    }
    if (!account.active) {
      noteLoginFail(ip);
      return fail(res, 403, 'ACCOUNT_DISABLED', '这个账号已被停用');
    }
    loginFails.delete(ip);
    issueSession(res, account.username);
    return send(res, 200, { ok: true, user: { username: account.username, role: account.role } });
  }

  if (path === '/api/logout' && method === 'POST') {
    const token = parseCookies(req)[COOKIE];
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    res.setHeader('set-cookie', COOKIE + '=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return send(res, 200, { ok: true });
  }

  // ---- 会议室（管理员） ----
  if (path === '/api/rooms' && method === 'GET') {
    const rows = user
      ? db.prepare('SELECT id, code, name, color, active FROM rooms ORDER BY code').all()
      : db.prepare('SELECT id, code, name, color, active FROM rooms WHERE active = 1 ORDER BY code').all();
    return send(res, 200, { rooms: rows });
  }

  if (path === '/api/rooms' && method === 'POST') {
    if (!user) return needAuth(res);
    if (!isAdmin) return needAdmin(res);
    const body = await readJson(req);
    const v = validateRoom(body);
    if (v.error) return fail(res, 400, 'VALIDATION_FAILED', v.error);
    try {
      const info = db.prepare('INSERT INTO rooms(code, name, color, active, created_at) VALUES (?,?,?,1,?)')
        .run(v.code, v.name, v.color, nowIso());
      const room = db.prepare('SELECT id, code, name, color, active FROM rooms WHERE id = ?').get(Number(info.lastInsertRowid));
      return send(res, 201, { room: room });
    } catch (e) {
      if (String(e.message).indexOf('UNIQUE') >= 0) return fail(res, 409, 'ROOM_CODE_TAKEN', '这个编号已经存在');
      throw e;
    }
  }

  const roomMatch = path.match(/^\/api\/rooms\/(\d+)$/);
  if (roomMatch) {
    if (!user) return needAuth(res);
    if (!isAdmin) return needAdmin(res);
    const id = Number(roomMatch[1]);
    const room = db.prepare('SELECT id, code, name, color, active FROM rooms WHERE id = ?').get(id);
    if (!room) return fail(res, 404, 'ROOM_NOT_FOUND', '会议室不存在');

    if (method === 'PATCH') {
      const body = await readJson(req);
      const v = validateRoom({
        code: body.code === undefined ? room.code : body.code,
        name: body.name === undefined ? room.name : body.name,
        color: body.color === undefined ? room.color : body.color,
      });
      if (v.error) return fail(res, 400, 'VALIDATION_FAILED', v.error);
      const active = body.active === undefined ? room.active : (body.active ? 1 : 0);
      try {
        db.prepare('UPDATE rooms SET code = ?, name = ?, color = ?, active = ? WHERE id = ?')
          .run(v.code, v.name, v.color, active, id);
      } catch (e) {
        if (String(e.message).indexOf('UNIQUE') >= 0) return fail(res, 409, 'ROOM_CODE_TAKEN', '这个编号已经存在');
        throw e;
      }
      return send(res, 200, { room: db.prepare('SELECT id, code, name, color, active FROM rooms WHERE id = ?').get(id) });
    }

    if (method === 'DELETE') {
      const used = db.prepare('SELECT COUNT(*) AS n FROM bookings WHERE room_id = ?').get(id).n;
      if (used > 0) {
        db.prepare('UPDATE rooms SET active = 0 WHERE id = ?').run(id);
        return send(res, 200, { deleted: false, deactivated: true, room: db.prepare('SELECT id, code, name, color, active FROM rooms WHERE id = ?').get(id) });
      }
      db.prepare('UPDATE requests SET room_id = NULL WHERE room_id = ?').run(id);
      db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
      return send(res, 200, { deleted: true });
    }
  }

  // ---- 预订 ----
  if (path === '/api/bookings' && method === 'GET') {
    const date = url.searchParams.get('date');
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    let rangeFrom;
    let rangeTo;
    if (date) {
      if (!validDate(date)) return fail(res, 400, 'VALIDATION_FAILED', 'date 格式应为 YYYY-MM-DD');
      rangeFrom = date + 'T00:00';
      rangeTo = nextDay(date) + 'T00:00';
    } else if (from && to) {
      if (!validDate(from) || !validDate(to) || to < from) return fail(res, 400, 'VALIDATION_FAILED', 'from/to 格式应为 YYYY-MM-DD 且 from <= to');
      rangeFrom = from + 'T00:00';
      rangeTo = nextDay(to) + 'T00:00';
    } else {
      return fail(res, 400, 'VALIDATION_FAILED', '需要 date 或 from/to 参数');
    }
    const rows = db.prepare(BOOKING_SELECT + 'WHERE b.start_at < ? AND b.end_at > ? ORDER BY b.start_at, r.code').all(rangeTo, rangeFrom);
    return send(res, 200, { bookings: rows });
  }

  if (path === '/api/bookings' && method === 'POST') {
    if (!user) return needAuth(res);
    const body = await readJson(req);
    const v = validateBooking(body);
    if (v.error) return fail(res, 400, 'VALIDATION_FAILED', v.error);
    v.owner = user.username;
    const r = createBookings(v);
    if (r.error) return send(res, r.error.status, r.error.body);
    const created = r.ids.map(getBooking);
    return send(res, 201, { booking: created[0], bookings: created });
  }

  const bookingMatch = path.match(/^\/api\/bookings\/(\d+)$/);
  if (bookingMatch && (method === 'PATCH' || method === 'DELETE')) {
    if (!user) return needAuth(res);
    const id = Number(bookingMatch[1]);
    const existing = db.prepare('SELECT id, room_id, title, start_at, end_at, owner FROM bookings WHERE id = ?').get(id);
    if (!existing) return fail(res, 404, 'BOOKING_NOT_FOUND', '预订不存在');
    if (!canManageBooking(user, existing)) return fail(res, 403, 'FORBIDDEN', '只能改自己的预订');

    if (method === 'DELETE') {
      db.prepare('DELETE FROM bookings WHERE id = ?').run(id);
      db.prepare('UPDATE requests SET booking_id = NULL WHERE booking_id = ?').run(id);
      return send(res, 200, { deleted: true });
    }

    const body = await readJson(req);
    const v = validateBooking({
      room_id: body.room_id === undefined ? existing.room_id : body.room_id,
      title: body.title === undefined ? existing.title : body.title,
      start_at: body.start_at === undefined ? existing.start_at : body.start_at,
      end_at: body.end_at === undefined ? existing.end_at : body.end_at,
    });
    if (v.error) return fail(res, 400, 'VALIDATION_FAILED', v.error);
    const r = updateBooking(id, v);
    if (r.error) return send(res, r.error.status, r.error.body);
    return send(res, 200, { booking: getBooking(id) });
  }

  // ---- 访客申请 ----
  if (path === '/api/requests' && method === 'POST') {
    const body = await readJson(req);
    const v = validateRequest(body);
    if (v.error) return fail(res, 400, 'VALIDATION_FAILED', v.error);
    const info = db.prepare("INSERT INTO requests(requester, title, room_id, start_at, end_at, note, status, created_at) VALUES (?,?,?,?,?,?,'pending',?)")
      .run(v.requester, v.title, v.room_id, v.start_at, v.end_at, v.note, nowIso());
    return send(res, 201, { id: Number(info.lastInsertRowid), status: 'pending' });
  }

  if (path === '/api/requests' && method === 'GET') {
    if (!user) return needAuth(res);
    if (!isAdmin) return needAdmin(res);
    const rows = db.prepare(
      'SELECT q.id, q.requester, q.title, q.room_id, q.start_at, q.end_at, q.note, q.status, q.booking_id, q.created_at, ' +
      'r.code AS room_code, r.color AS room_color ' +
      'FROM requests q LEFT JOIN rooms r ON r.id = q.room_id ' +
      "ORDER BY CASE q.status WHEN 'pending' THEN 0 ELSE 1 END, q.created_at DESC LIMIT 200"
    ).all();
    const now = Date.now();
    for (const q of rows) {
      const waited = Math.max(0, now - Date.parse(q.created_at));
      q.age_hours = Math.round(waited / 360000) / 10;
      q.overdue = q.status === 'pending' && waited >= REQUEST_SLA_HOURS * 3600000;
    }
    return send(res, 200, { requests: rows, sla_hours: REQUEST_SLA_HOURS });
  }

  const decideMatch = path.match(/^\/api\/requests\/(\d+)\/(approve|reject)$/);
  if (decideMatch && method === 'POST') {
    if (!user) return needAuth(res);
    if (!isAdmin) return needAdmin(res);
    const id = Number(decideMatch[1]);
    const action = decideMatch[2];
    const q = db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
    if (!q) return fail(res, 404, 'REQUEST_NOT_FOUND', '申请不存在');
    if (q.status !== 'pending') return fail(res, 409, 'REQUEST_ALREADY_DECIDED', '这条申请已经处理过了');

    if (action === 'reject') {
      db.prepare("UPDATE requests SET status = 'rejected', decided_at = ? WHERE id = ?").run(nowIso(), id);
      return send(res, 200, { ok: true, status: 'rejected' });
    }

    const body = await readJson(req);
    const roomId = body.room_id === undefined || body.room_id === null || body.room_id === '' ? q.room_id : Number(body.room_id);
    const title = cleanText(body.title == null ? '' : body.title, 120) || cleanText(q.requester + '：' + q.title, 120);
    const v = validateBooking({ room_id: roomId, title: title, start_at: q.start_at, end_at: q.end_at });
    if (v.error) return fail(res, 400, 'VALIDATION_FAILED', v.error);
    v.owner = user.username;

    db.exec('BEGIN IMMEDIATE');
    try {
      let bookingId;
      try {
        bookingId = insertBooking(v);
      } catch (e) {
        if (String(e.message).indexOf('ROOM_TIME_CONFLICT') >= 0) {
          db.exec('ROLLBACK');
          const err = conflictError(v.room_id, v.start_at, v.end_at, 0);
          return send(res, err.status, err.body);
        }
        throw e;
      }
      db.prepare("UPDATE requests SET status = 'approved', booking_id = ?, room_id = ?, decided_at = ? WHERE id = ?")
        .run(bookingId, v.room_id, nowIso(), id);
      db.exec('COMMIT');
      return send(res, 200, { ok: true, status: 'approved', booking: getBooking(bookingId) });
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
      throw e;
    }
  }

  // ---- 成员账号（管理员） ----
  if (path === '/api/users' && method === 'GET') {
    if (!user) return needAuth(res);
    if (!isAdmin) return needAdmin(res);
    const rows = db.prepare('SELECT id, username, role, active, created_at FROM users ORDER BY role, username').all();
    return send(res, 200, { users: rows });
  }

  if (path === '/api/users' && method === 'POST') {
    if (!user) return needAuth(res);
    if (!isAdmin) return needAdmin(res);
    const body = await readJson(req);
    const username = cleanText(body.username, 40);
    const password = typeof body.password === 'string' ? body.password : '';
    const role = body.role === 'admin' ? 'admin' : 'member';
    if (!username) return fail(res, 400, 'VALIDATION_FAILED', '请输入账号');
    if (password.length < 8) return fail(res, 400, 'VALIDATION_FAILED', '密码至少 8 位');
    try {
      const info = db.prepare('INSERT INTO users(username, password_hash, role, active, created_at) VALUES (?,?,?,1,?)')
        .run(username, hashPassword(password), role, nowIso());
      const u = db.prepare('SELECT id, username, role, active, created_at FROM users WHERE id = ?').get(Number(info.lastInsertRowid));
      return send(res, 201, { user: u });
    } catch (e) {
      if (String(e.message).indexOf('UNIQUE') >= 0) return fail(res, 409, 'USERNAME_TAKEN', '这个账号已经存在');
      throw e;
    }
  }

  const userMatch = path.match(/^\/api\/users\/(\d+)$/);
  if (userMatch && (method === 'PATCH' || method === 'DELETE')) {
    if (!user) return needAuth(res);
    if (!isAdmin) return needAdmin(res);
    const id = Number(userMatch[1]);
    const target = db.prepare('SELECT id, username, role, active FROM users WHERE id = ?').get(id);
    if (!target) return fail(res, 404, 'USER_NOT_FOUND', '账号不存在');

    if (method === 'DELETE') {
      if (target.id === user.id) return fail(res, 409, 'CANNOT_DELETE_SELF', '不能删除自己');
      if (target.role === 'admin' && target.active && activeAdminCount() <= 1) {
        return fail(res, 409, 'LAST_ADMIN', '至少要留一个可用的管理员');
      }
      db.prepare('DELETE FROM sessions WHERE username = ?').run(target.username);
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      return send(res, 200, { deleted: true });
    }

    const body = await readJson(req);
    const nextRole = body.role === undefined ? target.role : String(body.role);
    if (['admin', 'member'].indexOf(nextRole) < 0) return fail(res, 400, 'VALIDATION_FAILED', '角色无效');
    const nextActive = body.active === undefined ? target.active : (body.active ? 1 : 0);
    if (target.id === user.id && (!nextActive || nextRole !== 'admin')) {
      return fail(res, 409, 'CANNOT_LOCK_SELF', '不能停用或降级自己');
    }
    if (target.role === 'admin' && target.active && (nextRole !== 'admin' || !nextActive) && activeAdminCount() <= 1) {
      return fail(res, 409, 'LAST_ADMIN', '至少要留一个可用的管理员');
    }
    let newHash = null;
    if (body.password !== undefined && body.password !== '') {
      if (typeof body.password !== 'string' || body.password.length < 8) {
        return fail(res, 400, 'VALIDATION_FAILED', '密码至少 8 位');
      }
      newHash = hashPassword(body.password);
    }
    db.prepare('UPDATE users SET role = ?, active = ?, password_hash = COALESCE(?, password_hash) WHERE id = ?')
      .run(nextRole, nextActive, newHash, id);
    if (!nextActive) db.prepare('DELETE FROM sessions WHERE username = ?').run(target.username);
    return send(res, 200, { user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id)) });
  }

  // ---- iCal 只读订阅（管理员管理，凭令牌访问） ----
  if (path === '/api/ical') {
    if (!user) return needAuth(res);
    if (!isAdmin) return needAdmin(res);
    if (method === 'GET') {
      const token = getSetting('ical_token');
      return send(res, 200, { enabled: !!token, path: token ? '/ical/' + token + '.ics' : null });
    }
    if (method === 'POST') {
      const token = newSessionToken().slice(0, 32);
      setSetting('ical_token', token);
      return send(res, 201, { enabled: true, path: '/ical/' + token + '.ics' });
    }
    if (method === 'DELETE') {
      db.prepare('DELETE FROM settings WHERE key = ?').run('ical_token');
      return send(res, 200, { enabled: false, path: null });
    }
  }

  return fail(res, 404, 'NOT_FOUND', '接口不存在');
}

// ---------- 静态文件 ----------
async function serveStatic(req, res, url) {
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    return fail(res, 400, 'BAD_REQUEST', '路径不合法');
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = resolve(join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + sep)) return fail(res, 403, 'FORBIDDEN', '禁止访问');
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    res.end(data);
  } catch {
    fail(res, 404, 'NOT_FOUND', '页面不存在');
  }
}

function serveIcs(req, res, url) {
  const m = url.pathname.match(/^\/ical\/([0-9a-f]+)\.ics$/);
  const token = getSetting('ical_token');
  if (!m || !token || !sameToken(m[1], token)) return fail(res, 404, 'NOT_FOUND', '订阅链接无效或已撤销');
  res.writeHead(200, {
    'content-type': 'text/calendar; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(buildIcs());
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const handler = url.pathname.startsWith('/api/')
    ? api
    : (url.pathname.startsWith('/ical/') ? serveIcs : serveStatic);
  Promise.resolve(handler(req, res, url)).catch((e) => {
    console.error('[mrb] 未处理错误:', e);
    if (!res.headersSent) fail(res, e.status || 500, 'INTERNAL', e.status ? e.message : '服务器内部错误');
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log('会议室预订已启动');
  console.log('  本机:   http://127.0.0.1:' + PORT + '/');
  if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list || []) {
        if (ni.family === 'IPv4' && !ni.internal) console.log('  局域网: http://' + ni.address + ':' + PORT + '/');
      }
    }
  } else {
    console.log('  只监听本机。要让同事访问：HOST=0.0.0.0 npm start');
  }
  console.log('  数据库: ' + DB_FILE);
});

function shutdown() {
  server.close(() => {
    try { db.close(); } catch { /* 忽略 */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
