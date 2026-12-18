# 会议室预订系统（simple-mrb）规格

本文件是合同：改行为先改这里，规格里写了"必须"的事，改代码时不能弄丢。

## 1. 目标与范围

小公司几个会议室的预订协调。数据全部留在本机 sqlite，不依赖任何外部服务。

做：会议室管理（编号 + 颜色）、日历查看、管理员预订、访客只读查看 + 提交申请、管理员处理申请。

不做：多用户账号体系、邮件或日历同步、无限期周期会议（重复上限 5 次，见 F10）、跨天预订、多级审批。

## 2. 运行

- 要求 Node >= 24（用内置 node:http、node:sqlite、node:crypto），零 npm 依赖。
- 启动：npm start（等价于 node src/server.js）。
- 环境变量：
  - PORT，默认 3210
  - HOST，默认 127.0.0.1（只监听本机）
  - MRB_DB，默认 ./data/mrb.sqlite
- 让同事在局域网访问：HOST=0.0.0.0 npm start（启动时会打印局域网地址）。
- 测试：npm test（真实起服务 + 真实 HTTP + 直接打开数据库断言不变量）。

## 3. 角色

- 管理员：全系统只有一个，第一次启动时由使用者初始化。
- 访客：不需要登录。

## 4. 功能规格

F1 初始化
- 库里没有管理员时，页面入口显示"初始化管理员"，填账号 + 密码（至少 8 位）后创建并自动登录。
- 已有管理员后，初始化接口必须拒绝（409），页面不再出现该入口。

F2 登录与登出
- 密码用 scrypt 加盐散列，库里不得出现明文。
- 会话用 HttpOnly + SameSite=Strict 的 cookie，12 小时有效；库里只存令牌的 sha256。
- 同一 IP 5 分钟内失败 5 次后拒绝登录（429）。

F3 会议室
- 管理员可新增、编辑：编号（1–16 字符，全局唯一）、颜色（#RRGGBB）、名称（可选）。
- 管理员可停用或启用。停用后不能再被预订，历史预订仍然可见。
- 有预订记录的会议室不能删除，只能停用。

F4 预订
- 管理员在日历上选日期和时间窗，填写标题（谁、干什么），指定会议室，保存。
- 时间选择方式见 F8：点日历定日期，开始和结束时间用 15 分钟档下拉选。
- 取消预订只有管理员能做。

F5 不重叠（硬约束）
- 同一会议室任意两条预订的时间不得重叠：start_a < end_b 且 start_b < end_a 视为重叠。
- 首尾相接（end_a == start_b）不算重叠。
- 必须双保险：应用层先查并给出可读报错，数据库触发器兜底拒绝写入。

F6 访客
- 不登录即可查看日历和所有预订（会议室、时间、标题）。
- 可提交申请：名字、会议主题、时间、可选会议室、备注。提交后状态为 pending。

F7 处理申请
- 管理员看到待处理申请，可"批准并排期"（选定会议室）或拒绝。
- 批准时若目标会议室时段冲突，必须拒绝且申请保持 pending，不得产生半成品。

F8 时间规则
- 一律本地时间字符串 YYYY-MM-DDTHH:MM（定宽，字典序等于时间序）。
- 一次预订不跨天；结束时间必须晚于开始时间。
- 分钟粒度固定 15 分钟（00/15/30/45）：开始时间最晚 23:45，结束时间最晚 23:59，且只能在开始时间之后选。
- 点日历空白处默认落在整点、时长 1 小时；改开始时间时结束时间自动顺延 1 小时，界面显示时长。

F9 视角
- 日视角：按天，会议室为列、小时为行。
- 周视角：七天为列、小时为行，一屏看完（周一到周日）；会议室只用颜色区分，顶部给图例；同一时段多个会议室的预订并排显示。
- 周视角色块只显示标题，放不下就截断；完整信息在悬停提示和点击后的详情弹窗里。
- 两种视角下点空白格都能新增预订或提交申请，时间按所点的那一天预填；周视角不预选会议室。
- 前后翻页：日视角按 1 天，周视角按 7 天；周视角的侧栏列出整周预订并按日期分组。

F10 重复预订
- 只对管理员预订开放，访客申请不支持重复。
- 方式：每天、每个工作日（跳过周六周日）、每周同一天。
- 总次数（含第一次）上限 5，超过 5 次必须拒绝。
- 界面在保存前预览将要创建的全部日期。
- 所有日期在一次事务里写入：任何一天冲突就整批回滚，不留半成品，报错要指出冲突的那天和时段。

## 5. 数据模型

- admin(id 固定为 1, username, password_hash, created_at)
- sessions(token_hash 主键, username, created_at, expires_at)
- rooms(id, code 唯一, name, color, active, created_at)
- bookings(id, room_id, title, start_at, end_at, created_at) + 两个防重叠触发器
- requests(id, requester, title, room_id, start_at, end_at, note, status, booking_id, created_at, decided_at)

## 6. 接口

- GET /api/bootstrap：初始化状态与当前身份
- POST /api/setup：创建唯一管理员（仅未初始化时）
- POST /api/login、POST /api/logout
- GET /api/rooms（访客只看到启用中的）；POST /api/rooms、PATCH /api/rooms/:id、DELETE /api/rooms/:id（管理员）
- GET /api/bookings?date=YYYY-MM-DD 或 ?from=&to=（公开）
- POST /api/bookings（管理员；可选 repeat_mode=none|daily|weekdays|weekly 与 repeat_count=1..5；返回 booking 与 bookings 数组）、DELETE /api/bookings/:id（管理员）
- POST /api/requests（公开）；GET /api/requests（管理员）
- POST /api/requests/:id/approve、POST /api/requests/:id/reject（管理员）

错误码约定：400 VALIDATION_FAILED、401 UNAUTHORIZED、404 NOT_FOUND、409 业务冲突（ROOM_TIME_CONFLICT / ROOM_CODE_TAKEN / ROOM_INACTIVE / ALREADY_INITIALIZED / REQUEST_ALREADY_DECIDED）、429 TOO_MANY_ATTEMPTS。

## 7. 验收

- npm test 全绿（34 项）。
- 浏览器实测：初始化管理员 -> 建会议室 -> 预订 -> 访客只读 -> 访客申请 -> 管理员批准。

## 8. 变更纪律

改行为必须同步改本文件；新增规则写进第 4 节，测试补进 test/smoke.mjs。
