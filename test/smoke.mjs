// 真实起服务 + 真实 HTTP 跑一遍，最后直接打开数据库文件断言不变量
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'mrb-test-'));
const dbFile = join(dir, 'test.sqlite');
const port = 3400 + Math.floor(Math.random() * 400);
const base = 'http://127.0.0.1:' + port;

const srv = spawn(process.execPath, ['src/server.js'], {
  cwd: ROOT,
  env: Object.assign({}, process.env, { PORT: String(port), HOST: '127.0.0.1', MRB_DB: dbFile }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = '';
srv.stdout.on('data', (d) => { srvLog += d; });
srv.stderr.on('data', (d) => { srvLog += d; });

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
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data: data };
}

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(base + '/api/bootstrap');
      if (r.ok) return;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('服务没有启动：' + srvLog);
}

let passed = 0;
function ok(name) {
  passed += 1;
  console.log('  [OK] ' + name);
}

async function main() {
  await waitReady();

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
  assert.ok(cookie.indexOf('mrb_session=') === 0);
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
  const firstBooking = r.data.booking.id;

  r = await req('POST', '/api/bookings', { room_id: roomA, title: '李四：面试', start_at: D + 'T10:30', end_at: D + 'T11:30' });
  assert.equal(r.status, 409);
  assert.equal(r.data.error, 'ROOM_TIME_CONFLICT');
  ok('部分重叠被拒绝');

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

  r = await req('GET', '/api/bookings?from=' + D + '&to=' + D);
  assert.equal(r.status, 200);
  assert.equal(r.data.bookings.length, 3);
  ok('按区间查询（周视角用）返回当天全部预订');

  r = await req('GET', '/api/bookings?from=2026-12-22&to=2026-12-23');
  assert.equal(r.status, 200);
  assert.equal(r.data.bookings.length, 0);
  ok('区间不覆盖当天时返回空');

  const adminCookie = cookie;
  cookie = '';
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
  r = await req('POST', '/api/requests', { requester: '吴十', title: '临时会', room_id: roomA, start_at: D + 'T10:30', end_at: D + 'T11:30' });
  assert.equal(r.status, 201);
  const reqConflict = r.data.id;
  ok('访客提交预订申请');

  cookie = adminCookie;
  r = await req('GET', '/api/requests');
  assert.equal(r.status, 200);
  assert.equal(r.data.requests.filter((q) => q.status === 'pending').length, 2);
  ok('管理员看到待处理申请');

  r = await req('POST', '/api/requests/' + reqConflict + '/approve', { room_id: roomA });
  assert.equal(r.status, 409);
  ok('批准到冲突时段被拒绝，申请保持待处理');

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

function checkInvariants() {
  const db = new DatabaseSync(dbFile);
  const overlap = db.prepare(
    'SELECT COUNT(*) AS n FROM bookings a JOIN bookings b ' +
    'ON a.room_id = b.room_id AND a.id < b.id AND a.start_at < b.end_at AND b.start_at < a.end_at'
  ).get().n;
  assert.equal(overlap, 0, '库里出现了重叠预订');
  const admins = db.prepare('SELECT username, password_hash FROM admin').all();
  assert.equal(admins.length, 1, '管理员数量必须正好一个');
  assert.ok(admins[0].password_hash.indexOf('scrypt$') === 0, '密码必须是散列');
  assert.ok(admins[0].password_hash.indexOf('mrb-admin-123') < 0, '库里不能出现明文密码');
  const tokens = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
  assert.ok(tokens >= 1, '会话应该落库');
  db.close();
  console.log('  [OK] 数据库不变量：无重叠预订、单一管理员、密码已散列');
}

main()
  .then(() => {
    srv.kill('SIGTERM');
    return new Promise((resolve) => srv.once('exit', resolve));
  })
  .then(() => {
    checkInvariants();
    console.log('');
    console.log('全部通过：' + (passed + 1) + ' 项');
  })
  .catch((e) => {
    console.error('测试失败：' + (e && e.stack ? e.stack : e));
    console.error('服务日志：' + srvLog);
    try { srv.kill('SIGKILL'); } catch { /* 忽略 */ }
    process.exitCode = 1;
  })
  .finally(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });
