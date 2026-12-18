// 会议室预订管理 —— 零依赖：node:http + node:sqlite
import http from 'node:http';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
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

const needAuth = (res) => fail(res, 401, 'UNAUTHORIZED', '需要管理员登录');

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

// ---------- 会话 ----------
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
  return row.username;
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
  return !!db.prepare('SELECT 1 FROM admin WHERE id = 1').get();
}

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
  'SELECT b.id, b.room_id, b.title, b.start_at, b.end_at, ' +
  'r.code AS room_code, r.name AS room_name, r.color AS room_color ' +
  'FROM bookings b JOIN rooms r ON r.id = b.room_id ';

const getBooking = (id) => db.prepare(BOOKING_SELECT + 'WHERE b.id = ?').get(id);

function insertBooking(v) {
  const info = db.prepare('INSERT INTO bookings(room_id, title, start_at, end_at, created_at) VALUES (?,?,?,?,?)')
    .run(v.room_id, v.title, v.start_at, v.end_at, nowIso());
  return Number(info.lastInsertRowid);
}

function conflictError(roomId, start, end) {
  const conflict = db.prepare(BOOKING_SELECT + 'WHERE b.room_id = ? AND b.start_at < ? AND ? < b.end_at ORDER BY b.start_at LIMIT 1')
    .get(roomId, end, start);
  return {
    status: 409,
    body: {
      error: 'ROOM_TIME_CONFLICT',
      message: '这个会议室在这段时间已经被预订：' +
        (conflict ? conflict.start_at.slice(0, 10) + ' ' + conflict.start_at.slice(11, 16) + '–' + conflict.end_at.slice(11, 16) + ' ' + conflict.title : ''),
      conflict: conflict || null,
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
        ids.push(insertBooking({ room_id: v.room_id, title: v.title, start_at: start, end_at: end }));
      } catch (e) {
        if (String(e.message).indexOf('ROOM_TIME_CONFLICT') >= 0) {
          db.exec('ROLLBACK');
          return { error: conflictError(v.room_id, start, end) };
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

// ---------- API ----------
async function api(req, res, url) {
  const path = url.pathname;
  const method = req.method;
  const user = currentUser(req);

  if (path === '/api/bootstrap' && method === 'GET') {
    return send(res, 200, { initialized: isInitialized(), authenticated: !!user, user: user || null });
  }

  if (path === '/api/setup' && method === 'POST') {
    if (isInitialized()) return fail(res, 409, 'ALREADY_INITIALIZED', '管理员已经初始化过了，请直接登录');
    const body = await readJson(req);
    const username = cleanText(body.username, 40);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username) return fail(res, 400, 'VALIDATION_FAILED', '请输入管理员账号');
    if (password.length < 8) return fail(res, 400, 'VALIDATION_FAILED', '密码至少 8 位');
    db.prepare('INSERT INTO admin(id, username, password_hash, created_at) VALUES (1,?,?,?)')
      .run(username, hashPassword(password), nowIso());
    issueSession(res, username);
    return send(res, 201, { ok: true, user: username });
  }

  if (path === '/api/login' && method === 'POST') {
    const ip = req.socket.remoteAddress || 'unknown';
    if (loginBlocked(ip)) return fail(res, 429, 'TOO_MANY_ATTEMPTS', '登录失败次数过多，请 5 分钟后再试');
    const body = await readJson(req);
    const admin = db.prepare('SELECT username, password_hash FROM admin WHERE id = 1').get();
    const username = cleanText(body.username, 40);
    const password = typeof body.password === 'string' ? body.password : '';
    const okPassword = verifyPassword(password, admin ? admin.password_hash : '');
    if (!admin || !okPassword || admin.username !== username) {
      noteLoginFail(ip);
      return fail(res, 401, 'INVALID_CREDENTIALS', '账号或密码不对');
    }
    loginFails.delete(ip);
    issueSession(res, admin.username);
    return send(res, 200, { ok: true, user: admin.username });
  }

  if (path === '/api/logout' && method === 'POST') {
    const token = parseCookies(req)[COOKIE];
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
    res.setHeader('set-cookie', COOKIE + '=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return send(res, 200, { ok: true });
  }

  // ---- 会议室 ----
  if (path === '/api/rooms' && method === 'GET') {
    const rows = user
      ? db.prepare('SELECT id, code, name, color, active FROM rooms ORDER BY code').all()
      : db.prepare('SELECT id, code, name, color, active FROM rooms WHERE active = 1 ORDER BY code').all();
    return send(res, 200, { rooms: rows });
  }

  if (path === '/api/rooms' && method === 'POST') {
    if (!user) return needAuth(res);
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
    const r = createBookings(v);
    if (r.error) return send(res, r.error.status, r.error.body);
    const created = r.ids.map(getBooking);
    return send(res, 201, { booking: created[0], bookings: created });
  }

  const bookingMatch = path.match(/^\/api\/bookings\/(\d+)$/);
  if (bookingMatch && method === 'DELETE') {
    if (!user) return needAuth(res);
    const id = Number(bookingMatch[1]);
    const info = db.prepare('DELETE FROM bookings WHERE id = ?').run(id);
    if (!info.changes) return fail(res, 404, 'BOOKING_NOT_FOUND', '预订不存在');
    db.prepare('UPDATE requests SET booking_id = NULL WHERE booking_id = ?').run(id);
    return send(res, 200, { deleted: true });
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
    const rows = db.prepare(
      'SELECT q.id, q.requester, q.title, q.room_id, q.start_at, q.end_at, q.note, q.status, q.booking_id, q.created_at, ' +
      'r.code AS room_code, r.color AS room_color ' +
      'FROM requests q LEFT JOIN rooms r ON r.id = q.room_id ' +
      "ORDER BY CASE q.status WHEN 'pending' THEN 0 ELSE 1 END, q.created_at DESC LIMIT 200"
    ).all();
    return send(res, 200, { requests: rows });
  }

  const decideMatch = path.match(/^\/api\/requests\/(\d+)\/(approve|reject)$/);
  if (decideMatch && method === 'POST') {
    if (!user) return needAuth(res);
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

    db.exec('BEGIN IMMEDIATE');
    try {
      let bookingId;
      try {
        bookingId = insertBooking(v);
      } catch (e) {
        if (String(e.message).indexOf('ROOM_TIME_CONFLICT') >= 0) {
          db.exec('ROLLBACK');
          const err = conflictError(v.room_id, v.start_at, v.end_at);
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const handler = url.pathname.startsWith('/api/') ? api : serveStatic;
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
