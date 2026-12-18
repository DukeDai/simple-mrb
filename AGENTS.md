# AGENTS.md

- 规格是合同：SPEC.md 里"必须"的事，改代码时不能弄丢；改行为先改 SPEC.md。
- 零依赖：只用 Node 内置模块（node:http、node:sqlite、node:crypto）。不要引入 npm 依赖。
- 命令：npm start 起服务；npm test 跑真实 HTTP 冒烟测试 + 数据库不变量断言。改完必须跑 npm test。
- 时间格式：本地时间字符串 YYYY-MM-DDTHH:MM（定宽，字典序 = 时间序），不要改成时间戳。
- 默认只监听 127.0.0.1；局域网访问要显式 HOST=0.0.0.0。
- 重叠规则是硬约束：应用层查重 + 数据库触发器，两者都要保留。
