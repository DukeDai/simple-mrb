// 真实起服务 + 真实 HTTP 跑一遍，最后直接打开数据库断言不变量
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { hashPassword } from '../src/auth.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'mrb-test-'));

function spawnServer(dbFile, port, extraEnv) {
  const srv = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port),
      HOST: '127.0.0.1',
      MRB_DB: dbFile,
      MRB_REQUEST_SLA_HOURS: '0',
    }, extraEnv || {}),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  srv.stdout.on('data', (d) => { log += d; });
  srv.stderr.on('data', (d) => { log += d; });
  return { srv: srv, getLog: () => log };
}

function makeClient(base) {
  let cookie = '';
  async function req(method, path, body) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, {
      method: method,
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data: data, headers: res.headers };
  }
  return {
    req: req,
    snapshot: () => cookie,
    restore: (v) => { cookie = v || ''; },
  };
}

async function waitReady(base, getLog) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(base + '/api/bootstrap');
      if (r.ok) return;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('服务没有启动：' + getLog());
}

let passed = 0;
function ok(name) {
  passed += 1;
  console.log('  [OK] ' + name);
}

const port = 3400 + Math.floor(Math.random() * 400);
const base = 'http://127.0.0.1:' + port;
const dbFile = join(dir, 'test.sqlite');
const main = spawnServer(dbFile, port);
const c = makeClient(base);
const req = c.req;

async function runMain() {
  await waitReady(base, main.getLog);

  let r = await req('GET', '/api/bootstrap');
  assert.equal(r.status, 200);
  assert.equal(r.data.initialized, false);
  assert.equal(r.data.authenticated, false);
  ok('首次启动处于未初始化状态');

  r = await req('POST', '/api/rooms', { code: 'A1', color: '#ff0000' });
  assert.equal(r.status, 401);
  ok('未登录不能新增会议室');

  r = await req('POST', '/api/setup', { username: 'admin', password: 'short' });
  assert.equal(r.status, 400);
  ok('密码太短被拒绝');

  r = await req('POST', '/api/setup', { username: 'admin', password: 'mrb-admin-123' });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.role, 'admin');
  assert.ok(c.snapshot().indexOf('mrb_session=') === 0);
  ok('初始化管理员并自动登录');

  r = await req('POST', '/api/setup', { username: 'admin2', password: 'mrb-admin-123' });
  assert.equal(r.status, 409);
  ok('重复初始化被拒绝');

  r = await req('POST', '/api/rooms', { code: 'A1', name: '三楼小会议室', color: '#3B82F6' });
  assert.equal(r.status, 201);
  const roomA = r.data.room.id;
  r = await req('POST', '/api/rooms', { code: 'A2', name: '', color: '#10b981' });
  assert.equal(r.status, 201);
  const roomB = r.data.room.id;
  r = await req('POST', '/api/rooms', { code: 'A1', color: '#000000' });
  assert.equal(r.status, 409);
  ok('新增会议室，编号唯一');

  const D = '2026-12-21';
  r = await req('POST', '/api/bookings', { room_id: roomA, title: '张三：周会', start_at: D + 'T10:00', end_at: D + 'T11:00' });
  assert.equal(r.status, 201);
  assert.equal(r.data.booking.owner, 'admin');
  const firstBooking = r.data.booking.id;
  ok('预订记录预订人');

  r = await req('POST', '/api/bookings', { room_id: roomA, title: '李四：面试', start_at: D + 'T10:30', end_at: D + 'T11:30' });
  assert.equal(r.status, 409);
  assert.equal(r.data.error, 'ROOM_TIME_CONFLICT');
  assert.ok(r.data.alternatives.some((a) => a.id === roomB), '应推荐空闲的 A2');
  assert.ok(!r.data.alternatives.some((a) => a.id === roomA), '不应推荐冲突的 A1');
  ok('部分重叠被拒绝，并给出空闲会议室作为替代');

  r = await req('POST', '/api/bookings', { room_id: roomA, title: '王五：评审', start_at: D + 'T10:00', end_at: D + 'T11:00' });
  assert.equal(r.status, 409);
  ok('完全相同的时间被拒绝');

  r = await req('POST', '/api/bookings', { room_id: roomA, title: '赵六：培训', start_at: D + 'T09:00', end_at: D + 'T12:00' });
  assert.equal(r.status, 409);
  ok('把已有预订包住的时间段被拒绝');

  r = await req('POST', '/api/bookings', { room_id: roomA, title: '钱七：1对1', start_at: D + 'T11:00', end_at: D + 'T11:30' });
  assert.equal(r.status, 201);
  ok('首尾相接不算冲突');

  r = await req('POST', '/api/bookings', { room_id: roomB, title: '孙八：周会', start_at: D + 'T10:00', end_at: D + 'T11:00' });
  assert.equal(r.status, 201);
  ok('不同会议室同一时间可以预订');

  r = await req('POST', '/api/bookings', { room_id: roomA, title: '跨天', start_at: D + 'T23:00', end_at: '2026-12-22T01:00' });
  assert.equal(r.status, 400);
  ok('跨天预订被拒绝');

  // ---- 编辑预订 ----
  r = await req('PATCH', '/api/bookings/' + firstBooking, { title: '张三：周会（改）' });
  assert.equal(r.status, 200);
  assert.equal(r.data.booking.title, '张三：周会（改）');
  ok('编辑预订：改标题');

  r = await req('PATCH', '/api/bookings/' + firstBooking, { start_at: D + 'T11:00', end_at: D + 'T12:00' });
  assert.equal(r.status, 409);
  assert.ok(r.data.alternatives.some((a) => a.id === roomB));
  ok('编辑预订：改到冲突时段被拒绝并给替代');

  r = await req('PATCH', '/api/bookings/' + firstBooking, { room_id: roomB, start_at: D + 'T13:00', end_at: D + 'T14:00' });
  assert.equal(r.status, 200);
  assert.equal(r.data.booking.room_id, roomB);
  assert.equal(r.data.booking.start_at, D + 'T13:00');
  r = await req('PATCH', '/api/bookings/' + firstBooking, { room_id: roomA, start_at: D + 'T10:00', end_at: D + 'T11:00' });
  assert.equal(r.status, 200);
  ok('编辑预订：换会议室并改时间');

  // ---- 现在状态条 ----
  r = await req('GET', '/api/now');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data.current) && Array.isArray(r.data.next));
  assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(r.data.now));
  ok('状态条接口返回进行中与下一场');

  const nowDate = new Date();
  const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  if (nowMin >= 60 && nowMin <= 22 * 60) {
    const today = r.data.now.slice(0, 10);
    const p = (n) => String(n).padStart(2, '0');
    const s = today + 'T' + p(nowDate.getHours()) + ':' + p(Math.max(0, nowDate.getMinutes() - 1));
    const e = today + 'T' + p(nowDate.getHours()) + ':' + p(Math.min(59, nowDate.getMinutes() + 1));
    r = await req('POST', '/api/bookings', { room_id: roomB, title: '正在进行', start_at: s, end_at: e });
    assert.equal(r.status, 201);
    r = await req('GET', '/api/now');
    assert.ok(r.data.current.some((b) => b.title === '正在进行'));
    ok('正在进行的会议出现在状态条的进行中列表');
  } else {
    ok('当前时间接近午夜，跳过进行中列表的实测');
  }

  r = await req('GET', '/api/bookings?from=' + D + '&to=' + D);
  assert.equal(r.status, 200);
  assert.equal(r.data.bookings.length, 3);
  ok('按区间查询（周视角用）返回当天全部预订');

  r = await req('GET', '/api/bookings?from=2026-12-22&to=2026-12-23');
  assert.equal(r.status, 200);
  assert.equal(r.data.bookings.length, 0);
  ok('区间不覆盖当天时返回空');

  const adminCookie = c.snapshot();
  c.restore('');
  r = await req('GET', '/api/bookings?date=' + D);
  assert.equal(r.status, 200);
  assert.equal(r.data.bookings.length, 3);
  ok('不登录也能查看预订情况');

  r = await req('POST', '/api/bookings', { room_id: roomA, title: '访客硬闯', start_at: D + 'T14:00', end_at: D + 'T15:00' });
  assert.equal(r.status, 401);
  r = await req('GET', '/api/requests');
  assert.equal(r.status, 401);
  ok('不登录不能写预订、看不到申请列表');

  r = await req('POST', '/api/requests', { requester: '周九', title: '客户演示', room_id: roomA, start_at: D + 'T14:00', end_at: D + 'T15:00', note: '需要投屏' });
  assert.equal(r.status, 201);
  const reqOk = r.data.id;
  r = await req('POST', '/api/requests', { requester: '吴十', title: '临时会', room_id: roomA, start_at: D + 'T11:00', end_at: D + 'T11:30' });
  assert.equal(r.status, 201);
  const reqConflict = r.data.id;
  r = await req('POST', '/api/requests', { requester: '郑十一', title: '全员会', room_id: roomA, start_at: D + 'T10:30', end_at: D + 'T11:30' });
  assert.equal(r.status, 201);
  const reqBusy = r.data.id;
  ok('访客提交预订申请');

  c.restore(adminCookie);
  r = await req('GET', '/api/requests');
  assert.equal(r.status, 200);
  assert.equal(r.data.requests.filter((q) => q.status === 'pending').length, 3);
  assert.equal(r.data.sla_hours, 0);
  assert.ok(r.data.requests.filter((q) => q.status === 'pending').every((q) => q.overdue === true));
  ok('管理员看到待处理申请，超时的被标记');

  r = await req('POST', '/api/requests/' + reqConflict + '/approve', { room_id: roomA });
  assert.equal(r.status, 409);
  assert.ok(r.data.alternatives.some((a) => a.id === roomB), '应推荐此时空闲的 A2');
  assert.ok(!r.data.alternatives.some((a) => a.id === roomA), '不应推荐冲突的 A1');
  ok('批准到冲突时段被拒绝并给替代，申请保持待处理');

  r = await req('POST', '/api/requests/' + reqBusy + '/approve', { room_id: roomA });
  assert.equal(r.status, 409);
  assert.ok(Array.isArray(r.data.alternatives));
  assert.equal(r.data.alternatives.length, 0, '两个会议室都被占用时不推荐任何替代');
  ok('所有会议室都被占用时不推荐替代');

  r = await req('GET', '/api/requests');
  assert.equal(r.data.requests.find((q) => q.id === reqConflict).status, 'pending');
  ok('冲突的申请没有被误改状态');

  r = await req('POST', '/api/requests/' + reqOk + '/approve', { room_id: roomA, title: '周九：客户演示' });
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'approved');
  ok('批准申请并生成预订');

  r = await req('POST', '/api/requests/' + reqOk + '/approve', { room_id: roomA });
  assert.equal(r.status, 409);
  ok('重复批准被拒绝');

  r = await req('PATCH', '/api/rooms/' + roomB, { color: '#f59e0b', name: '三楼大会议室' });
  assert.equal(r.status, 200);
  assert.equal(r.data.room.color, '#f59e0b');
  ok('管理员修改会议室编号与颜色');

  r = await req('DELETE', '/api/bookings/' + firstBooking);
  assert.equal(r.status, 200);
  r = await req('GET', '/api/bookings?date=' + D);
  assert.equal(r.data.bookings.length, 3);
  ok('取消预订');

  // ---- 成员账号 ----
  r = await req('POST', '/api/users', { username: 'member1', password: 'member-pass-123', role: 'member' });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.role, 'member');
  ok('管理员新增成员账号');

  r = await req('POST', '/api/users', { username: 'member1', password: 'member-pass-123' });
  assert.equal(r.status, 409);
  ok('账号名重复被拒绝');

  r = await req('GET', '/api/users');
  assert.equal(r.status, 200);
  const me = r.data.users.find((u) => u.username === 'admin');
  r = await req('PATCH', '/api/users/' + me.id, { active: false });
  assert.equal(r.status, 409);
  ok('不能停用或降级自己');

  c.restore('');
  r = await req('POST', '/api/login', { username: 'member1', password: 'member-pass-123' });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.role, 'member');
  const memberCookie = c.snapshot();
  ok('成员登录');

  r = await req('POST', '/api/rooms', { code: 'A9', color: '#123456' });
  assert.equal(r.status, 403);
  r = await req('GET', '/api/requests');
  assert.equal(r.status, 403);
  r = await req('GET', '/api/ical');
  assert.equal(r.status, 403);
  ok('成员不能管会议室、看不到申请和订阅设置');

  const M = '2027-02-01';
  r = await req('POST', '/api/bookings', { room_id: roomA, title: '成员：自查', start_at: M + 'T09:00', end_at: M + 'T10:00' });
  assert.equal(r.status, 201);
  assert.equal(r.data.booking.owner, 'member1');
  const memberBooking = r.data.booking.id;
  ok('成员可以自助预订，预订人记为自己');

  r = await req('PATCH', '/api/bookings/' + memberBooking, { title: '成员：改标题' });
  assert.equal(r.status, 200);
  assert.equal(r.data.booking.title, '成员：改标题');
  ok('成员可以改自己的预订');

  c.restore(adminCookie);
  r = await req('POST', '/api/bookings', { room_id: roomA, title: '管理员的会', start_at: M + 'T14:00', end_at: M + 'T15:00' });
  assert.equal(r.status, 201);
  const adminBooking = r.data.booking.id;

  c.restore(memberCookie);
  r = await req('PATCH', '/api/bookings/' + adminBooking, { title: '越权修改' });
  assert.equal(r.status, 403);
  r = await req('DELETE', '/api/bookings/' + adminBooking);
  assert.equal(r.status, 403);
  ok('成员不能改、不能取消别人的预订');

  c.restore(adminCookie);

  // ---- iCal 只读订阅 ----
  r = await req('GET', '/api/ical');
  assert.equal(r.status, 200);
  assert.equal(r.data.enabled, false);
  ok('默认没有订阅链接');

  r = await req('POST', '/api/ical', {});
  assert.equal(r.status, 201);
  const icsPath = r.data.path;
  assert.ok(/^\/ical\/[0-9a-f]+\.ics$/.test(icsPath));
  ok('生成订阅链接');

  const feed = await fetch(base + icsPath);
  assert.equal(feed.status, 200);
  assert.ok(String(feed.headers.get('content-type')).indexOf('text/calendar') === 0);
  const ics = await feed.text();
  assert.ok(ics.indexOf('BEGIN:VCALENDAR') === 0);
  assert.ok(ics.indexOf('BEGIN:VEVENT') > 0);
  assert.ok(ics.indexOf('SUMMARY:') > 0);
  ok('凭链接可以拿到日历订阅内容');

  const bad = await fetch(base + '/ical/' + 'f'.repeat(32) + '.ics');
  assert.equal(bad.status, 404);
  ok('错误令牌拿不到订阅');

  r = await req('DELETE', '/api/ical', {});
  assert.equal(r.status, 200);
  const afterRevoke = await fetch(base + icsPath);
  assert.equal(afterRevoke.status, 404);
  ok('撤销后旧链接立即失效');

  // ---- 重复预订 ----
  const R = '2027-01-04';
  r = await req('POST', '/api/bookings', {
    room_id: roomA, title: '重复：每日站会', start_at: R + 'T09:00', end_at: R + 'T09:30',
    repeat_mode: 'daily', repeat_count: 3,
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.bookings.length, 3);
  assert.deepEqual(r.data.bookings.map((b) => b.start_at.slice(0, 10)), [R, '2027-01-05', '2027-01-06']);
  ok('按天重复 3 次生成 3 条预订');

  r = await req('POST', '/api/bookings', {
    room_id: roomA, title: '超限', start_at: R + 'T14:00', end_at: R + 'T15:00',
    repeat_mode: 'daily', repeat_count: 6,
  });
  assert.equal(r.status, 400);
  ok('重复超过 5 次被拒绝');

  r = await req('POST', '/api/bookings', {
    room_id: roomA, title: '冲突回滚', start_at: '2027-01-05T09:00', end_at: '2027-01-05T09:30',
    repeat_mode: 'daily', repeat_count: 3,
  });
  assert.equal(r.status, 409);
  assert.ok(r.data.message.indexOf('2027-01-05') >= 0);
  r = await req('GET', '/api/bookings?from=' + R + '&to=2027-01-08');
  assert.equal(r.data.bookings.length, 3);
  ok('重复中有一天冲突则整批不写入，报错指出冲突日期');

  r = await req('POST', '/api/bookings', {
    room_id: roomB, title: '工作日', start_at: '2027-01-08T10:00', end_at: '2027-01-08T11:00',
    repeat_mode: 'weekdays', repeat_count: 2,
  });
  assert.equal(r.status, 201);
  assert.deepEqual(r.data.bookings.map((b) => b.start_at.slice(0, 10)), ['2027-01-08', '2027-01-11']);
  ok('工作日重复跳过周末');

  r = await req('POST', '/api/bookings', {
    room_id: roomB, title: '每周', start_at: '2027-01-12T10:00', end_at: '2027-01-12T11:00',
    repeat_mode: 'weekly', repeat_count: 5,
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.bookings.length, 5);
  ok('按周重复 5 次');

  r = await req('POST', '/api/logout', {});
  assert.equal(r.status, 200);
  r = await req('GET', '/api/bootstrap');
  assert.equal(r.data.authenticated, false);
  ok('登出后回到访客模式');

  r = await req('POST', '/api/login', { username: 'admin', password: 'wrong-password' });
  assert.equal(r.status, 401);
  r = await req('POST', '/api/login', { username: 'admin', password: 'mrb-admin-123' });
  assert.equal(r.status, 200);
  ok('密码错误被拒绝、正确密码可登录');

  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  const text = await home.text();
  assert.ok(text.indexOf('会议室预订') >= 0);
  ok('首页可访问');

  const nope = await fetch(base + '/api/nope');
  assert.equal(nope.status, 404);
  ok('未知接口返回 404');
}

// 老库升级：单管理员 admin 表、没有 owner 列的 bookings
async function runLegacyMigration() {
  const legacyFile = join(dir, 'legacy.sqlite');
  const legacyPort = port + 500;
  const db = new DatabaseSync(legacyFile);
  db.exec([
    'CREATE TABLE admin (id INTEGER PRIMARY KEY CHECK (id = 1), username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);',
    'CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, username TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);',
    'CREATE TABLE rooms (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT \'\', color TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);',
    'CREATE TABLE bookings (id INTEGER PRIMARY KEY AUTOINCREMENT, room_id INTEGER NOT NULL REFERENCES rooms(id), title TEXT NOT NULL, start_at TEXT NOT NULL, end_at TEXT NOT NULL, created_at TEXT NOT NULL, CHECK (start_at < end_at));',
    'CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, requester TEXT NOT NULL, title TEXT NOT NULL, room_id INTEGER REFERENCES rooms(id), start_at TEXT NOT NULL, end_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT \'\', status TEXT NOT NULL DEFAULT \'pending\', booking_id INTEGER REFERENCES bookings(id), created_at TEXT NOT NULL, decided_at TEXT);',
  ].join('\n'));
  db.prepare('INSERT INTO admin(id, username, password_hash, created_at) VALUES (1, ?, ?, ?)')
    .run('oldadmin', hashPassword('legacy-pass-123'), new Date().toISOString());
  db.prepare('INSERT INTO rooms(code, name, color, active, created_at) VALUES (?,?,?,1,?)')
    .run('B1', '老会议室', '#888888', new Date().toISOString());
  db.prepare('INSERT INTO bookings(room_id, title, start_at, end_at, created_at) VALUES (1, ?, ?, ?, ?)')
    .run('老预订', '2026-12-30T10:00', '2026-12-30T11:00', new Date().toISOString());
  db.close();

  const legacy = spawnServer(legacyFile, legacyPort);
  const legacyBase = 'http://127.0.0.1:' + legacyPort;
  const lc = makeClient(legacyBase);
  try {
    await waitReady(legacyBase, legacy.getLog);
    let r = await lc.req('GET', '/api/bootstrap');
    assert.equal(r.data.initialized, true);
    ok('老库升级后仍是已初始化状态');

    r = await lc.req('POST', '/api/login', { username: 'oldadmin', password: 'legacy-pass-123' });
    assert.equal(r.status, 200);
    assert.equal(r.data.user.role, 'admin');
    ok('老管理员用原密码可以登录');

    r = await lc.req('GET', '/api/users');
    assert.equal(r.data.users.length, 1);
    assert.equal(r.data.users[0].username, 'oldadmin');
    ok('老管理员已迁进 users 表');

    r = await lc.req('GET', '/api/bookings?date=2026-12-30');
    assert.equal(r.data.bookings.length, 1);
    assert.equal(r.data.bookings[0].title, '老预订');
    assert.equal(r.data.bookings[0].owner, null);
    ok('老预订完整保留，owner 为空');

    r = await lc.req('PATCH', '/api/bookings/' + r.data.bookings[0].id, { title: '老预订（改）' });
    assert.equal(r.status, 200);
    ok('老预订可以编辑');
  } finally {
    legacy.srv.kill('SIGTERM');
    await new Promise((resolve) => legacy.srv.once('exit', resolve));
  }
}

function checkInvariants() {
  const db = new DatabaseSync(dbFile);
  const overlap = db.prepare(
    'SELECT COUNT(*) AS n FROM bookings a JOIN bookings b ' +
    'ON a.room_id = b.room_id AND a.id < b.id AND a.start_at < b.end_at AND b.start_at < a.end_at'
  ).get().n;
  assert.equal(overlap, 0, '库里出现了重叠预订');
  const admins = db.prepare("SELECT username, password_hash FROM users WHERE role = 'admin'").all();
  assert.ok(admins.length >= 1, '至少要有一个管理员');
  for (const a of admins) {
    assert.ok(a.password_hash.indexOf('scrypt$') === 0, '密码必须是散列');
    assert.ok(a.password_hash.indexOf('mrb-admin-123') < 0, '库里不能出现明文密码');
  }
  const legacyTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admin'").get();
  assert.equal(legacyTable, undefined, '老 admin 表应当已经迁走');
  db.close();
  console.log('  [OK] 数据库不变量：无重叠预订、有管理员、密码已散列、老表已迁走');
}

runMain()
  .then(() => runLegacyMigration())
  .then(() => {
    main.srv.kill('SIGTERM');
    return new Promise((resolve) => main.srv.once('exit', resolve));
  })
  .then(() => {
    checkInvariants();
    console.log('');
    console.log('全部通过：' + (passed + 1) + ' 项');
  })
  .catch((e) => {
    console.error('测试失败：' + (e && e.stack ? e.stack : e));
    console.error('服务日志：' + main.getLog());
    try { main.srv.kill('SIGKILL'); } catch { /* 忽略 */ }
    process.exitCode = 1;
  })
  .finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });
