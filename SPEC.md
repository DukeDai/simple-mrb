# 会议室预订系统（simple-mrb）规格

本文件是合同：改行为先改这里，规格里写了"必须"的事，改代码时不能弄丢。

## 1. 目标与范围

小公司几个会议室的预订协调。数据全部留在本机 sqlite，不依赖任何外部服务。

做：会议室管理（编号 + 颜色）、日历查看、管理员与成员预订、访客只读查看 + 提交申请、管理员处理申请、冲突时推荐替代会议室、预订编辑、只读日历订阅、待处理申请超时提醒。

不做：邮件通知、双向日历同步（只给只读订阅，见 F15）、无限期周期会议（重复上限 5 次，见 F10）、跨天预订、多级审批、完整账号体系（只有管理员/成员两种角色，见 F14）。

## 2. 运行

- 要求 Node >= 24（用内置 node:http、node:sqlite、node:crypto），零 npm 依赖。
- 启动：npm start（等价于 node src/server.js）。
- 环境变量：
  - PORT，默认 3210
  - HOST，默认 127.0.0.1（只监听本机）
  - MRB_DB，默认 ./data/mrb.sqlite
  - MRB_REQUEST_SLA_HOURS，待处理申请等多久算超时，默认 4（小时）
- 让同事在局域网访问：HOST=0.0.0.0 npm start（启动时会打印局域网地址）。
- 测试：npm test（真实起服务 + 真实 HTTP + 直接打开数据库断言不变量）。
- 老库升级：启动时自动迁移（F17），不需要手动操作。

## 3. 角色

- 管理员（admin）：第一次启动时由使用者初始化第一个，之后可由其他管理员新增。管会议室、账号、申请、订阅设置；可预订，可改、可取消任何人的预订。
- 成员（member）：由管理员创建。可自助预订，可改、可取消自己的预订；不能管会议室、账号、申请、订阅设置，不能碰别人的预订。
- 访客：不需要登录，只能查看和提交申请。

## 4. 功能规格

F1 初始化
- 库里没有账号时，页面入口显示"初始化管理员"，填账号 + 密码（至少 8 位）后创建并自动登录。
- 已有账号后，初始化接口必须拒绝（409），页面不再出现该入口。

F2 登录与登出
- 密码用 scrypt 加盐散列，库里不得出现明文。
- 会话用 HttpOnly + SameSite=Strict 的 cookie，12 小时有效；库里只存令牌的 sha256。
- 同一 IP 5 分钟内失败 5 次后拒绝登录（429）。
- 账号被停用后登录必须拒绝（403），已发出的会话立即失效。

F3 会议室
- 管理员可新增、编辑：编号（1–16 字符，全局唯一）、颜色（#RRGGBB）、名称（可选）。
- 管理员可停用或启用。停用后不能再被预订，历史预订仍然可见。
- 有预订记录的会议室不能删除，只能停用。

F4 预订
- 管理员和成员在日历上选日期和时间窗，填写标题（谁、干什么），指定会议室，保存；预订人记为当前账号。
- 时间选择方式见 F8：点日历定日期，开始和结束时间用 15 分钟档下拉选。
- 取消预订：管理员可取消任何人的，成员只能取消自己的。

F5 不重叠（硬约束）
- 同一会议室任意两条预订的时间不得重叠：start_a < end_b 且 start_b < end_a 视为重叠。
- 首尾相接（end_a == start_b）不算重叠。
- 必须双保险：应用层先查并给出可读报错，数据库触发器兜底拒绝写入。

F6 访客
- 不登录即可查看日历和所有预订（会议室、时间、标题）。
- 可提交申请：名字、会议主题、时间、可选会议室、备注。提交后状态为 pending。

F7 处理申请
- 管理员看到待处理申请，可"批准并排期"（选定会议室）或拒绝。
- 批准时若目标会议室时段冲突，必须拒绝且申请保持 pending，不得产生半成品；同时按 F12 给出替代会议室。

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
- 周视角每一列右侧必须留一条可点的细条：这一格已经被色块占满时，点细条仍能在该时段新增预订或提交申请。

F10 重复预订
- 只对登录用户（管理员、成员）开放，访客申请不支持重复。
- 方式：每天、每个工作日（跳过周六周日）、每周同一天。
- 总次数（含第一次）上限 5，超过 5 次必须拒绝。
- 界面在保存前预览将要创建的全部日期。
- 重复方式选"不重复"时，界面不显示重复次数；只有选了具体重复方式才出现。
- 所有日期在一次事务里写入：任何一天冲突就整批回滚，不留半成品，报错要指出冲突的那天和时段。

F11 现在状态条
- 页面顶部常驻一条"现在"状态条：当前时间、正在进行的会议（会议室、标题、结束时间）、今天接下来的会议（按开始时间，最多 3 场）。
- 数据来自 GET /api/now，页面每分钟自动刷新；没有会议时明确显示"现在没有会议"。
- 状态条对所有人可见（含访客），只读。

F12 冲突时的替代会议室
- 新增、编辑预订或批准申请时若时段冲突，409 响应里必须带 conflict（撞上的那条预订）和 alternatives：该时段还空着的、启用中的会议室（不含冲突的那间）。
- 界面把 alternatives 渲染成"改到 XX"按钮，点一下就换会议室重新提交；一个空闲的都没有时明确提示"这个时段没有其他空闲会议室"。
- 换会议室重新提交成功后弹窗必须关闭；再次冲突时重新显示原因和新的替代列表。

F13 预订编辑
- 详情弹窗里提供"编辑"：可改标题、改日期时间、换会议室，保存时同样走不重叠校验（应用层 + 触发器）。
- 冲突时与新增一样按 F12 给出替代会议室。
- 编辑只影响这一条，不带重复字段；不能通过编辑改成跨天或结束早于开始。
- 权限：管理员可编辑任何预订，成员只能编辑自己的（owner 相同），否则 403。

F14 成员账号
- 管理员可新增账号：账号名（唯一）、密码（至少 8 位）、角色（member 或 admin）。
- 管理员可编辑账号：改角色、停用/启用、重设密码；可删除账号。
- 硬约束：不能停用或降级自己；不能删除自己；至少保留一个启用中的管理员（违反一律 409）。
- 停用或删除账号时，该账号的会话立即失效。
- 预订记录预订人（owner）；成员只能改、取消自己的预订，别人的一律 403。

F15 iCal 只读订阅
- 管理员可生成订阅链接 /ical/<令牌>.ics，可重新生成、可撤销；重新生成或撤销后旧链接立即 404。
- 链接凭令牌访问，不需要登录，只读：返回 text/calendar，包含过去 30 天到未来 365 天内的预订，每条含标题、会议室、预订人。
- 只有管理员能查看、生成、撤销订阅设置。
- 令牌明文存在 settings 表：泄露只能看到会议信息，不能改任何数据。

F16 待处理申请超时提醒
- GET /api/requests 对每条申请返回已等待小时数（age_hours，保留一位小数）和是否超时（overdue：仅 pending 且等待时间达到阈值），并返回当前阈值 sla_hours。
- 界面：待处理申请卡片顶部显示超时横幅，超时的申请标红并注明"（超时）"。
- 阈值由环境变量 MRB_REQUEST_SLA_HOURS 决定，默认 4 小时；测试用 0 表示所有待处理申请都算超时。

F17 老库升级
- 启动时自动迁移：老的单管理员表 admin 迁进 users（角色 admin，密码散列原样保留）并删除 admin 表；bookings 没有 owner 列时补上。
- 迁移不得丢数据：会议室、预订、申请原样保留；老管理员用原密码可登录；owner 为空的老预订管理员仍可编辑。

F18 同一时间再订一间
- 预订详情弹窗必须提供"同一时间再订一间"：按这条预订的日期和时段打开新增对话框（访客则是申请对话框）。
- 预选该时段还空着的第一间会议室；一间空闲的都没有时不预选，由使用者自己选，冲突时按 F12 给替代。
- 同一会议室同一时段仍然不许重叠，这条不放松 F5。

## 5. 数据模型

- users(id, username 唯一, password_hash, role admin|member, active, created_at)
- sessions(token_hash 主键, username, created_at, expires_at)
- rooms(id, code 唯一, name, color, active, created_at)
- bookings(id, room_id, title, start_at, end_at, owner, created_at) + 两个防重叠触发器
- requests(id, requester, title, room_id, start_at, end_at, note, status, booking_id, created_at, decided_at)
- settings(key 主键, value)

## 6. 接口

- GET /api/bootstrap：初始化状态、当前身份、request_sla_hours
- POST /api/setup：创建第一个管理员（仅未初始化时）
- POST /api/login、POST /api/logout
- GET /api/now（公开）：now、current（进行中）、next（今天接下来最多 3 场）
- GET /api/rooms（访客只看到启用中的）；POST /api/rooms、PATCH /api/rooms/:id、DELETE /api/rooms/:id（管理员）
- GET /api/bookings?date=YYYY-MM-DD 或 ?from=&to=（公开）
- POST /api/bookings（登录用户；owner 记为当前账号；可选 repeat_mode=none|daily|weekdays|weekly 与 repeat_count=1..5；返回 booking 与 bookings 数组）
- PATCH /api/bookings/:id、DELETE /api/bookings/:id（管理员或预订人）
- POST /api/requests（公开）；GET /api/requests（管理员，带 age_hours、overdue、sla_hours）
- POST /api/requests/:id/approve、POST /api/requests/:id/reject（管理员）
- GET /api/users、POST /api/users、PATCH /api/users/:id、DELETE /api/users/:id（管理员）
- GET /api/ical、POST /api/ical、DELETE /api/ical（管理员）
- GET /ical/<令牌>.ics（公开，只读）

错误码约定：400 VALIDATION_FAILED、401 UNAUTHORIZED / INVALID_CREDENTIALS、403 FORBIDDEN / ACCOUNT_DISABLED、404 NOT_FOUND、409 业务冲突（ROOM_TIME_CONFLICT / ROOM_CODE_TAKEN / ROOM_INACTIVE / ROOM_NOT_FOUND / BOOKING_NOT_FOUND / REQUEST_NOT_FOUND / USER_NOT_FOUND / ALREADY_INITIALIZED / REQUEST_ALREADY_DECIDED / USERNAME_TAKEN / CANNOT_LOCK_SELF / CANNOT_DELETE_SELF / LAST_ADMIN）、429 TOO_MANY_ATTEMPTS。ROOM_TIME_CONFLICT 必须带 conflict 与 alternatives。

## 7. 验收

- npm test 全绿（59 项）。
- 浏览器实测：初始化管理员 -> 建会议室 -> 预订 -> 状态条显示进行中与下一场 -> 冲突时给替代并一键改订 -> 编辑预订 -> 访客只读 -> 访客申请 -> 超时提醒 -> 管理员批准 -> 成员账号（登录、自助预订、改自己的、碰别人的被拒）-> iCal 订阅链接可取到日历内容 -> 同一时段再订一间（详情按钮与周视角右侧细条）。
- 老库升级：在老结构（admin 表、bookings 无 owner 列）的库上启动，管理员可登录、数据不丢。

## 8. 变更纪律

改行为必须同步改本文件；新增规则写进第 4 节，测试补进 test/smoke.mjs。
