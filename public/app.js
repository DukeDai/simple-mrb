// 前端：零框架，直接操作 DOM。所有时间都是本地时间字符串 YYYY-MM-DDTHH:MM。
const $ = (sel) => document.querySelector(sel);
const DAY_HOUR_PX = 52;
const WEEK_HOUR_PX = 30;
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
const pad2 = (n) => String(n).padStart(2, '0');

function fmtDate(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function todayStr() { return fmtDate(new Date()); }
function shiftDate(s, days) { const p = s.split('-').map(Number); return fmtDate(new Date(p[0], p[1] - 1, p[2] + days)); }
function toMin(t) { const p = t.slice(11, 16).split(':').map(Number); return p[0] * 60 + p[1]; }
function hhmm(t) { return t.slice(11, 16); }
function clockOf(mins) { return pad2(Math.floor(mins / 60)) + ':' + pad2(mins % 60); }
function weekday(s) { const p = s.split('-').map(Number); return '周' + '日一二三四五六'[new Date(p[0], p[1] - 1, p[2]).getDay()]; }
function textOn(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || '')) return '#ffffff';
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#111827' : '#ffffff';
}
function statusLabel(s) {
  if (s === 'approved') return '已排期';
  if (s === 'rejected') return '已拒绝';
  return '待处理';
}

// 周一为一周起点
function weekStart(s) {
  const p = s.split('-').map(Number);
  const dow = (new Date(p[0], p[1] - 1, p[2]).getDay() + 6) % 7;
  return shiftDate(s, -dow);
}

const state = {
  initialized: false,
  authenticated: false,
  user: null,
  rooms: [],
  bookings: [],
  requests: [],
  date: todayStr(),
  view: 'day',
};

function visibleRange() {
  if (state.view === 'week') {
    const from = weekStart(state.date);
    return { from: from, to: shiftDate(from, 6) };
  }
  return { from: state.date, to: state.date };
}

async function api(method, path, body) {
  const opts = { method: method, headers: {} };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || '请求失败（' + res.status + '）');
  return data;
}

let toastTimer = null;
function toast(msg, isError) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = isError ? 'show err' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, 2600);
}

// ---------- 通用弹窗 ----------
function renderField(f) {
  const id = 'f_' + f.name;
  const common = 'id="' + id + '" name="' + f.name + '"' + (f.required ? ' required' : '');
  let input;
  if (f.type === 'select') {
    input = '<select ' + common + '>' + f.options.map((o) =>
      '<option value="' + esc(o.value) + '"' + (String(o.value) === String(f.value) ? ' selected' : '') + '>' + esc(o.label) + '</option>'
    ).join('') + '</select>';
  } else {
    input = '<input type="' + (f.type || 'text') + '" ' + common +
      ' value="' + esc(f.value == null ? '' : f.value) + '"' +
      (f.max ? ' maxlength="' + f.max + '"' : '') + '>';
  }
  return '<label class="field" id="w_' + f.name + '"><span>' + esc(f.label) + '</span>' + input + '</label>';
}

function openDialog(cfg) {
  const dlg = $('#dlg');
  const form = $('#dlgForm');
  form.innerHTML = '<h3>' + esc(cfg.title) + '</h3>' +
    (cfg.fields || []).map(renderField).join('') +
    (cfg.extraHtml || '') +
    '<p class="dlg-error" id="dlgError"></p>' +
    '<div class="dlg-actions">' +
    (cfg.extraActions || '') +
    '<button type="button" id="dlgCancel">' + esc(cfg.cancelText || '取消') + '</button>' +
    (cfg.submitText ? '<button type="submit" class="primary">' + esc(cfg.submitText) + '</button>' : '') +
    '</div>';
  $('#dlgCancel').onclick = () => dlg.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!cfg.onSubmit) { dlg.close(); return; }
    const data = Object.fromEntries(new FormData(form).entries());
    try {
      await cfg.onSubmit(data);
      dlg.close();
    } catch (err) {
      $('#dlgError').textContent = err.message || '操作失败';
    }
  };
  if (cfg.onReady) cfg.onReady(form);
  if (!dlg.open) dlg.showModal();
}

// ---------- 数据 ----------
async function refresh() {
  const boot = await api('GET', '/api/bootstrap');
  state.initialized = boot.initialized;
  state.authenticated = boot.authenticated;
  state.user = boot.user;
  const range = visibleRange();
  const results = await Promise.all([
    api('GET', '/api/rooms'),
    api('GET', '/api/bookings?from=' + range.from + '&to=' + range.to),
  ]);
  state.rooms = results[0].rooms;
  state.bookings = results[1].bookings;
  state.requests = [];
  if (state.authenticated) {
    try {
      state.requests = (await api('GET', '/api/requests')).requests;
    } catch {
      state.authenticated = false;
    }
  }
  render();
}

function activeRooms() { return state.rooms.filter((r) => r.active); }
function roomOption(r) { return { value: r.id, label: r.code + (r.name ? ' · ' + r.name : '') }; }

function calendarRooms() {
  const map = new Map();
  for (const r of state.rooms) map.set(r.id, r);
  for (const b of state.bookings) {
    if (!map.has(b.room_id)) {
      map.set(b.room_id, { id: b.room_id, code: b.room_code, name: b.room_name, color: b.room_color, active: 0 });
    }
  }
  return Array.from(map.values()).sort((a, b) => a.code.localeCompare(b.code, 'zh'));
}

// ---------- 日历骨架（日和周共用） ----------
function hourRange(bookings) {
  let startH = 8;
  let endH = 21;
  for (const b of bookings) {
    startH = Math.min(startH, Math.floor(toMin(b.start_at) / 60));
    endH = Math.max(endH, Math.ceil(toMin(b.end_at) / 60));
  }
  startH = Math.max(0, startH);
  endH = Math.min(24, Math.max(endH, startH + 1));
  return { startH: startH, hours: endH - startH };
}

function calHeadHTML(cols) {
  return '<div class="time-spacer"></div>' + cols.map((r) =>
    '<div class="room-head"><span class="dot" style="background:' + esc(r.color) + '"></span>' +
    '<b>' + esc(r.code) + '</b>' +
    (r.name ? '<small>' + esc(r.name) + '</small>' : '') +
    (r.active ? '' : '<em>停用</em>') + '</div>'
  ).join('');
}

function calBodyHTML(cols, bookings, startH, hours, hourPx, date) {
  let timeCol = '<div class="time-col">';
  for (let i = 0; i < hours; i++) {
    timeCol += '<div class="time-label" style="height:' + hourPx + 'px">' + pad2(startH + i) + ':00</div>';
  }
  timeCol += '</div>';

  const roomCols = cols.map((r) => {
    let html = '<div class="room-col" data-room="' + r.id + '" data-date="' + date + '" data-start-h="' + startH + '" data-hour-px="' + hourPx + '" style="height:' + (hours * hourPx) + 'px">';
    for (let i = 0; i < hours; i++) {
      html += '<div class="hour-line" style="top:' + (i * hourPx) + 'px"></div>';
    }
    for (const b of bookings) {
      if (b.room_id !== r.id) continue;
      const top = (toMin(b.start_at) - startH * 60) / 60 * hourPx;
      const height = Math.max(18, (toMin(b.end_at) - toMin(b.start_at)) / 60 * hourPx - 2);
      const tip = hhmm(b.start_at) + '–' + hhmm(b.end_at) + ' ' + b.title;
      html += '<div class="block" data-id="' + b.id + '" style="top:' + top + 'px;height:' + height + 'px;background:' + esc(r.color) + ';color:' + textOn(r.color) + '" title="' + esc(tip) + '">' +
        '<span class="t">' + hhmm(b.start_at) + '–' + hhmm(b.end_at) + '</span>' +
        '<span class="n">' + esc(b.title) + '</span></div>';
    }
    return html + '</div>';
  }).join('');

  return timeCol + roomCols;
}

function bindCalEvents(root) {
  root.querySelectorAll('.room-col').forEach((col) => {
    col.addEventListener('click', (e) => {
      if (e.target.closest('.block')) return;
      const rect = col.getBoundingClientRect();
      const hourPx = Number(col.dataset.hourPx);
      const startH = Number(col.dataset.startH);
      const mins = startH * 60 + Math.floor((e.clientY - rect.top) / hourPx) * 60;
      const roomAttr = col.dataset.room;
      openBookingDialog(roomAttr === '' ? null : Number(roomAttr), mins, col.dataset.date);
    });
  });
  root.querySelectorAll('.block').forEach((el) => {
    el.addEventListener('click', () => {
      const b = state.bookings.find((x) => x.id === Number(el.dataset.id));
      if (b) openBookingDetail(b);
    });
  });
}

function hintText() {
  if (state.authenticated) return '点空白格新增预订，点已有色块查看或取消。';
  return '点空白格可以提交预订申请，管理员确认后会出现在日历上。';
}

// ---------- 渲染 ----------
function render() {
  $('#datePicker').value = state.date;
  const range = visibleRange();
  $('#weekday').textContent = state.view === 'week'
    ? weekday(range.from) + ' – ' + weekday(range.to)
    : weekday(state.date);
  $('#viewDay').className = 'seg' + (state.view === 'day' ? ' on' : '');
  $('#viewWeek').className = 'seg' + (state.view === 'week' ? ' on' : '');
  $('#authBadge').textContent = state.authenticated
    ? '管理员：' + state.user
    : (state.initialized ? '访客模式（只能查看和提交申请）' : '尚未初始化管理员');
  $('#authBtn').textContent = state.authenticated ? '退出' : (state.initialized ? '管理员登录' : '初始化管理员');
  $('#bookBtn').textContent = state.authenticated ? '＋ 新增预订' : '申请预订（提交给管理员）';
  $('#reqCard').hidden = !state.authenticated;
  $('#roomCard').hidden = !state.authenticated;
  if (state.view === 'week') renderWeek();
  else renderCal();
  renderDayList();
  renderRequests();
  renderRooms();
}

function renderCal() {
  const head = $('#calHead');
  const body = $('#calBody');
  const cols = calendarRooms();
  if (!cols.length) {
    head.innerHTML = '';
    body.className = 'cal-body';
    body.innerHTML = '<p class="empty">还没有会议室。管理员登录后可在右侧「会议室」里新增。</p>';
    $('#calHint').textContent = '';
    return;
  }
  const hr = hourRange(state.bookings);
  head.className = 'cal-head';
  head.innerHTML = calHeadHTML(cols);
  body.className = 'cal-body';
  body.innerHTML = calBodyHTML(cols, state.bookings, hr.startH, hr.hours, DAY_HOUR_PX, state.date);
  bindCalEvents(body);
  $('#calHint').textContent = hintText();
}

function layoutDay(bookings) {
  const sorted = bookings.slice().sort((a, b) =>
    a.start_at.localeCompare(b.start_at) || a.end_at.localeCompare(b.end_at));
  const laneEnds = [];
  const items = [];
  for (const b of sorted) {
    let lane = -1;
    for (let i = 0; i < laneEnds.length; i++) {
      if (laneEnds[i] <= b.start_at) { lane = i; break; }
    }
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(b.end_at);
    } else {
      laneEnds[lane] = b.end_at;
    }
    items.push({ booking: b, lane: lane });
  }
  return { items: items, laneCount: Math.max(1, laneEnds.length) };
}

// 周视角：七天为列、小时为行，一屏看完；会议室只用颜色区分，色块点开看详情
function renderWeek() {
  const head = $('#calHead');
  const body = $('#calBody');
  const cols = calendarRooms();
  if (!cols.length) {
    head.innerHTML = '';
    body.className = 'cal-body';
    body.innerHTML = '<p class="empty">还没有会议室。管理员登录后可在右侧「会议室」里新增。</p>';
    $('#calHint').textContent = '';
    return;
  }

  const range = visibleRange();
  const hr = hourRange(state.bookings);
  const today = todayStr();
  const days = [];
  for (let i = 0; i < 7; i++) days.push(shiftDate(range.from, i));

  const legend = '<div class="week-legend">' + cols.map((r) =>
    '<span class="item"><span class="dot" style="background:' + esc(r.color) + '"></span>' +
    esc(r.code) + (r.name ? ' ' + esc(r.name) : '') + (r.active ? '' : '（停用）') + '</span>'
  ).join('') + '</div>';

  const dayHeads = days.map((d) => {
    const n = state.bookings.filter((b) => b.start_at.slice(0, 10) === d).length;
    return '<div class="wg-day-head' + (d === today ? ' today' : '') + '">' +
      d.slice(5) + ' ' + weekday(d) +
      '<span class="count">' + (n ? n + ' 场' : '空闲') + '</span></div>';
  }).join('');

  head.className = 'week-head';
  head.innerHTML = legend + '<div class="wg-head"><div class="time-spacer"></div>' + dayHeads + '</div>';

  let timeCol = '<div class="time-col">';
  for (let i = 0; i < hr.hours; i++) {
    timeCol += '<div class="time-label" style="height:' + WEEK_HOUR_PX + 'px">' + pad2(hr.startH + i) + ':00</div>';
  }
  timeCol += '</div>';

  const dayCols = days.map((d) => {
    const dayBookings = state.bookings.filter((b) => b.start_at.slice(0, 10) === d);
    const lay = layoutDay(dayBookings);
    const laneW = 100 / lay.laneCount;
    let html = '<div class="room-col wg-col" data-room="" data-date="' + d + '" data-start-h="' + hr.startH + '" data-hour-px="' + WEEK_HOUR_PX + '" style="height:' + (hr.hours * WEEK_HOUR_PX) + 'px">';
    for (let i = 0; i < hr.hours; i++) {
      html += '<div class="hour-line" style="top:' + (i * WEEK_HOUR_PX) + 'px"></div>';
    }
    for (const it of lay.items) {
      const b = it.booking;
      const top = (toMin(b.start_at) - hr.startH * 60) / 60 * WEEK_HOUR_PX;
      const height = Math.max(16, (toMin(b.end_at) - toMin(b.start_at)) / 60 * WEEK_HOUR_PX - 1);
      const tip = b.room_code + ' ' + hhmm(b.start_at) + '–' + hhmm(b.end_at) + ' ' + b.title;
      html += '<div class="block chip" data-id="' + b.id + '" title="' + esc(tip) + '" style="top:' + top + 'px;height:' + height + 'px;' +
        'left:calc(' + (it.lane * laneW) + '% + 1px);width:calc(' + laneW + '% - 2px);' +
        'background:' + esc(b.room_color) + ';color:' + textOn(b.room_color) + '">' + esc(b.title) + '</div>';
    }
    return html + '</div>';
  }).join('');

  body.className = 'wg-body';
  body.innerHTML = timeCol + dayCols;
  bindCalEvents(body);
  $('#calHint').textContent = hintText() + ' 颜色 = 会议室，色块点开看详情。';
}

function renderDayList() {
  const ul = $('#dayList');
  const isWeek = state.view === 'week';
  $('#dayListTitle').textContent = isWeek ? '本周预订' : '当日预订';
  if (!state.bookings.length) {
    ul.innerHTML = '<li class="empty">' + (isWeek ? '这一周没有预订' : '当天没有预订') + '</li>';
    return;
  }
  let html = '';
  let lastDate = '';
  for (const b of state.bookings) {
    const d = b.start_at.slice(0, 10);
    if (isWeek && d !== lastDate) {
      html += '<li class="day-sep">' + d + ' ' + weekday(d) + '</li>';
      lastDate = d;
    }
    html += '<li><span class="dot" style="background:' + esc(b.room_color) + '"></span>' +
      '<span class="time">' + hhmm(b.start_at) + '–' + hhmm(b.end_at) + '</span>' +
      '<span class="room">' + esc(b.room_code) + '</span>' +
      '<span class="title">' + esc(b.title) + '</span></li>';
  }
  ul.innerHTML = html;
}

function renderRequests() {
  if (!state.authenticated) return;
  const pending = state.requests.filter((q) => q.status === 'pending');
  $('#reqCount').textContent = pending.length ? '(' + pending.length + ')' : '';
  const ul = $('#reqList');
  const list = state.requests.slice(0, 20);
  if (!list.length) {
    ul.innerHTML = '<li class="empty">还没有申请</li>';
    return;
  }
  ul.innerHTML = list.map((q) => {
    const when = q.start_at.slice(0, 10) + ' ' + hhmm(q.start_at) + '–' + hhmm(q.end_at);
    const want = q.room_code ? '希望 ' + q.room_code : '任意会议室';
    let html = '<li class="req ' + q.status + '">' +
      '<div class="req-main">' + esc(q.requester) + ' · ' + esc(q.title) + '</div>' +
      '<div class="req-sub">' + when + ' · ' + esc(want) + '</div>';
    if (q.note) html += '<div class="req-note">' + esc(q.note) + '</div>';
    if (q.status === 'pending') {
      html += '<div class="req-actions">' +
        '<button data-act="approve" data-id="' + q.id + '" class="primary">批准并排期</button>' +
        '<button data-act="reject" data-id="' + q.id + '">拒绝</button></div>';
    } else {
      html += '<div class="req-sub">状态：' + statusLabel(q.status) + '</div>';
    }
    return html + '</li>';
  }).join('');
  ul.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => decideRequest(Number(btn.dataset.id), btn.dataset.act));
  });
}

function renderRooms() {
  if (!state.authenticated) return;
  const ul = $('#roomList');
  if (!state.rooms.length) {
    ul.innerHTML = '<li class="empty">还没有会议室</li>';
    return;
  }
  ul.innerHTML = state.rooms.map((r) =>
    '<li class="room-item' + (r.active ? '' : ' off') + '">' +
    '<span class="dot" style="background:' + esc(r.color) + '"></span>' +
    '<span class="code">' + esc(r.code) + '</span>' +
    '<span class="name">' + esc(r.name) + (r.active ? '' : '（已停用）') + '</span>' +
    '<button data-act="edit" data-id="' + r.id + '" class="ghost">编辑</button>' +
    '<button data-act="toggle" data-id="' + r.id + '" class="ghost">' + (r.active ? '停用' : '启用') + '</button>' +
    '</li>'
  ).join('');
  ul.querySelectorAll('button[data-act]').forEach((btn) => {
    const room = state.rooms.find((x) => x.id === Number(btn.dataset.id));
    if (!room) return;
    btn.addEventListener('click', () => {
      if (btn.dataset.act === 'edit') openRoomDialog(room);
      else toggleRoom(room);
    });
  });
}

// ---------- 弹窗：预订 / 申请 / 详情 ----------
const TIME_STEP = 15;
const LAST_GRID_MIN = 23 * 60 + 45;
const LAST_MIN = 23 * 60 + 59;

function minOfTime(t) { const p = String(t).split(':').map(Number); return p[0] * 60 + p[1]; }

function timeOptionList(fromMin, toMin) {
  const list = [];
  for (let m = fromMin; m <= toMin; m += TIME_STEP) list.push({ value: clockOf(m), label: clockOf(m) });
  return list;
}

function endOptionList(startMin) {
  const list = timeOptionList(startMin + TIME_STEP, LAST_GRID_MIN);
  if (startMin < LAST_MIN && (!list.length || list[list.length - 1].value !== '23:59')) {
    list.push({ value: '23:59', label: '23:59' });
  }
  return list;
}

function durationText(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h && m) return h + ' 小时 ' + m + ' 分钟';
  if (h) return h + ' 小时';
  return m + ' 分钟';
}

// 与后端同一套规则：按天 / 只工作日 / 按周展开，最多 5 次
function expandDates(baseDate, mode, count) {
  if (mode === 'none' || count <= 1) return [baseDate];
  const p = baseDate.split('-').map(Number);
  let cur = new Date(p[0], p[1] - 1, p[2]);
  const out = [];
  let guard = 0;
  while (out.length < count && guard < 60) {
    const dow = cur.getDay();
    if (mode !== 'weekdays' || (dow !== 0 && dow !== 6)) out.push(fmtDate(cur));
    cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + (mode === 'weekly' ? 7 : 1));
    guard += 1;
  }
  return out;
}

// 点日历默认落在整点，时长 1 小时
function slotRange(mins) {
  const start = Math.max(0, Math.min(Math.floor(mins / 60) * 60, 23 * 60));
  const end = Math.min(start + 60, LAST_MIN);
  return { start: clockOf(start), end: clockOf(end) };
}

// 选开始时间后，结束时间自动顺延 1 小时；结束时间只能在开始之后选
function wireTime(form) {
  const startSel = form.querySelector('#f_start_time');
  const endSel = form.querySelector('#f_end_time');
  const note = form.querySelector('#durationNote');
  if (!startSel || !endSel) return;

  function showDuration() {
    if (note) note.textContent = '时长：' + durationText(minOfTime(endSel.value) - minOfTime(startSel.value));
  }

  function rebuildEnd(keepEnd) {
    const s = minOfTime(startSel.value);
    const prev = endSel.value ? minOfTime(endSel.value) : s + 60;
    endSel.innerHTML = endOptionList(s).map((o) => '<option value="' + o.value + '">' + o.label + '</option>').join('');
    let target = keepEnd ? Math.max(prev, s + TIME_STEP) : s + 60;
    if (target > LAST_MIN) target = LAST_MIN;
    endSel.value = clockOf(target);
    showDuration();
  }

  startSel.addEventListener('change', () => rebuildEnd(false));
  endSel.addEventListener('change', showDuration);
  rebuildEnd(true);
}

function wireRepeat(form, day) {
  const modeSel = form.querySelector('#f_repeat_mode');
  const countSel = form.querySelector('#f_repeat_count');
  const countWrap = form.querySelector('#w_repeat_count');
  const dateInput = form.querySelector('#f_date');
  const preview = form.querySelector('#repeatPreview');
  if (!modeSel) return;

  function refresh() {
    const mode = modeSel.value;
    if (countWrap) countWrap.hidden = mode === 'none';
    const n = mode === 'none' ? 1 : Number(countSel.value);
    const dates = expandDates(dateInput.value || day, mode, n);
    if (preview) preview.textContent = mode === 'none' ? '' : '将创建 ' + dates.length + ' 条预订：' + dates.join('、');
  }

  modeSel.addEventListener('change', refresh);
  countSel.addEventListener('change', refresh);
  dateInput.addEventListener('change', refresh);
  refresh();
}

function openBookingDialog(roomId, mins, date) {
  const day = date || state.date;
  const range = slotRange(mins);
  const rooms = activeRooms();

  const timeFields = [
    { name: 'date', label: '日期', type: 'date', value: day, required: true },
    { name: 'start_time', label: '开始时间', type: 'select', value: range.start, options: timeOptionList(0, LAST_GRID_MIN) },
    { name: 'end_time', label: '结束时间', type: 'select', value: range.end, options: endOptionList(minOfTime(range.start)) },
  ];

  if (!state.authenticated) {
    openDialog({
      title: '申请预订（提交给管理员）',
      submitText: '提交申请',
      fields: [
        { name: 'requester', label: '你的名字', required: true, max: 40 },
        { name: 'title', label: '会议主题（干什么）', required: true, max: 120 },
        { name: 'room_id', label: '希望的会议室', type: 'select', value: roomId == null ? '' : roomId,
          options: [{ value: '', label: '任意，请管理员安排' }].concat(rooms.map(roomOption)) },
      ].concat(timeFields, [{ name: 'note', label: '备注（可不填）', max: 300 }]),
      extraHtml: '<p class="dlg-note" id="durationNote"></p>',
      onReady: (form) => wireTime(form),
      onSubmit: async (data) => {
        await api('POST', '/api/requests', {
          requester: data.requester,
          title: data.title,
          room_id: data.room_id,
          start_at: data.date + 'T' + data.start_time,
          end_at: data.date + 'T' + data.end_time,
          note: data.note,
        });
        toast('已提交给管理员');
        await refresh();
      },
    });
    return;
  }

  if (!rooms.length) {
    toast('先新增一个会议室', true);
    return;
  }

  openDialog({
    title: '新增预订',
    submitText: '保存',
    fields: [
      { name: 'room_id', label: '会议室', type: 'select', value: roomId == null ? rooms[0].id : roomId, options: rooms.map(roomOption) },
      { name: 'title', label: '标题（谁、干什么）', required: true, max: 120 },
    ].concat(timeFields, [
      { name: 'repeat_mode', label: '重复', type: 'select', value: 'none', options: [
        { value: 'none', label: '不重复' },
        { value: 'daily', label: '每天' },
        { value: 'weekdays', label: '每个工作日' },
        { value: 'weekly', label: '每周同一天' },
      ] },
      { name: 'repeat_count', label: '重复次数（最多 5 次）', type: 'select', value: '2', options: [
        { value: '2', label: '2 次' },
        { value: '3', label: '3 次' },
        { value: '4', label: '4 次' },
        { value: '5', label: '5 次' },
      ] },
    ]),
    extraHtml: '<p class="dlg-note" id="durationNote"></p><p class="dlg-note" id="repeatPreview"></p>',
    onReady: (form) => { wireTime(form); wireRepeat(form, day); },
    onSubmit: async (data) => {
      await api('POST', '/api/bookings', {
        room_id: Number(data.room_id),
        title: data.title,
        start_at: data.date + 'T' + data.start_time,
        end_at: data.date + 'T' + data.end_time,
        repeat_mode: data.repeat_mode,
        repeat_count: data.repeat_mode === 'none' ? 1 : Number(data.repeat_count),
      });
      toast(data.repeat_mode === 'none' ? '已保存' : '已保存多条预订');
      await refresh();
    },
  });
}

function openBookingDetail(b) {
  const info = '<p class="dlg-info"><span class="dot" style="background:' + esc(b.room_color) + '"></span> <b>' +
    esc(b.room_code) + '</b> · ' + b.start_at.slice(0, 10) + ' ' + hhmm(b.start_at) + '–' + hhmm(b.end_at) +
    '<br>' + esc(b.title) + '</p>';
  openDialog({
    title: '预订详情',
    fields: [],
    extraHtml: info,
    cancelText: '关闭',
    extraActions: state.authenticated ? '<button type="button" id="dlgDelete" class="danger">取消这条预订</button>' : '',
    onReady: (form) => {
      const del = form.querySelector('#dlgDelete');
      if (!del) return;
      del.onclick = async () => {
        try {
          await api('DELETE', '/api/bookings/' + b.id);
          $('#dlg').close();
          toast('已取消');
          await refresh();
        } catch (err) {
          $('#dlgError').textContent = err.message;
        }
      };
    },
  });
}

function decideRequest(id, act) {
  const q = state.requests.find((x) => x.id === id);
  if (!q) return;
  if (act === 'reject') {
    api('POST', '/api/requests/' + id + '/reject', {}).then(() => { toast('已拒绝'); return refresh(); }).catch((e) => toast(e.message, true));
    return;
  }
  const rooms = activeRooms();
  if (!rooms.length) {
    toast('先新增一个会议室', true);
    return;
  }
  openDialog({
    title: '批准并排期',
    submitText: '确认排期',
    extraHtml: '<p class="dlg-info">' + q.start_at.slice(0, 10) + ' ' + hhmm(q.start_at) + '–' + hhmm(q.end_at) +
      '<br>' + esc(q.requester) + ' · ' + esc(q.title) + '</p>',
    fields: [
      { name: 'room_id', label: '会议室', type: 'select', value: q.room_id || rooms[0].id, options: rooms.map(roomOption) },
      { name: 'title', label: '标题（谁、干什么）', value: (q.requester + '：' + q.title).slice(0, 120), required: true, max: 120 },
    ],
    onSubmit: async (data) => {
      await api('POST', '/api/requests/' + id + '/approve', { room_id: Number(data.room_id), title: data.title });
      toast('已排期');
      await refresh();
    },
  });
}

// ---------- 弹窗：会议室 ----------
function openRoomDialog(room) {
  const isEdit = !!room;
  openDialog({
    title: isEdit ? '编辑会议室' : '新增会议室',
    submitText: '保存',
    fields: [
      { name: 'code', label: '编号（如 A1、3F-小）', value: isEdit ? room.code : '', required: true, max: 16 },
      { name: 'name', label: '名称或说明（可不填）', value: isEdit ? room.name : '', max: 40 },
      { name: 'color', label: '颜色', type: 'color', value: isEdit ? room.color : '#3b82f6' },
    ],
    onSubmit: async (data) => {
      const body = { code: data.code, name: data.name, color: data.color };
      if (isEdit) await api('PATCH', '/api/rooms/' + room.id, body);
      else await api('POST', '/api/rooms', body);
      toast('已保存');
      await refresh();
    },
  });
}

function toggleRoom(room) {
  api('PATCH', '/api/rooms/' + room.id, { active: !room.active })
    .then(() => { toast(room.active ? '已停用' : '已启用'); return refresh(); })
    .catch((e) => toast(e.message, true));
}

// ---------- 弹窗：登录 / 初始化 ----------
function openSetup() {
  openDialog({
    title: '初始化管理员',
    submitText: '创建并登录',
    fields: [
      { name: 'username', label: '管理员账号', required: true, max: 40 },
      { name: 'password', label: '密码（至少 8 位）', type: 'password', required: true },
      { name: 'password2', label: '再输一次密码', type: 'password', required: true },
    ],
    onSubmit: async (data) => {
      if (data.password !== data.password2) throw new Error('两次输入的密码不一致');
      await api('POST', '/api/setup', { username: data.username, password: data.password });
      toast('管理员已创建');
      await refresh();
    },
  });
}

function openLogin() {
  openDialog({
    title: '管理员登录',
    submitText: '登录',
    fields: [
      { name: 'username', label: '账号', required: true, max: 40 },
      { name: 'password', label: '密码', type: 'password', required: true },
    ],
    onSubmit: async (data) => {
      await api('POST', '/api/login', { username: data.username, password: data.password });
      toast('已登录');
      await refresh();
    },
  });
}

function logout() {
  api('POST', '/api/logout', {}).then(() => { toast('已退出'); return refresh(); }).catch((e) => toast(e.message, true));
}

// ---------- 事件 ----------
function goDate(d) {
  state.date = d;
  refresh().catch((e) => toast(e.message, true));
}

function step() { return state.view === 'week' ? 7 : 1; }

$('#prevDay').addEventListener('click', () => goDate(shiftDate(state.date, -step())));
$('#nextDay').addEventListener('click', () => goDate(shiftDate(state.date, step())));
$('#today').addEventListener('click', () => goDate(todayStr()));
$('#datePicker').addEventListener('change', (e) => { if (e.target.value) goDate(e.target.value); });
$('#viewDay').addEventListener('click', () => { if (state.view !== 'day') { state.view = 'day'; refresh().catch((e) => toast(e.message, true)); } });
$('#viewWeek').addEventListener('click', () => { if (state.view !== 'week') { state.view = 'week'; refresh().catch((e) => toast(e.message, true)); } });
$('#authBtn').addEventListener('click', () => {
  if (state.authenticated) logout();
  else if (state.initialized) openLogin();
  else openSetup();
});
$('#bookBtn').addEventListener('click', () => openBookingDialog(null, 9 * 60, state.date));
$('#addRoomBtn').addEventListener('click', () => openRoomDialog(null));

refresh().catch((e) => toast(e.message, true));
