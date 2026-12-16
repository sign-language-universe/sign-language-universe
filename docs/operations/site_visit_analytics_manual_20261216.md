# 手语小宇宙主站匿名访问统计运维手册

最后更新：2026-12-16

本文说明手语小宇宙（GitHub Pages 主站）当前使用的匿名访问统计方案、数据结构、查询方式、部署步骤以及后续可视化建议。

> 评分功能仍然完全在前端本地完成，访问统计是独立于打分链路之外的轻量上报，不参与、也不改变任何手语评分逻辑。

## 1. 当前方案总览

```text
GitHub Pages 静态前端 (apps/web)
  │
  │ 页面加载后：apps/web/js/analytics.js
  │ fetch POST JSON (keepalive，不阻塞页面)
  ▼
ModelScope lite 现有后端 (services/scoring-api)
  │
  │ FastAPI: POST /api/analytics/visit
  ▼
SQLite 匿名访问记录
  SLU_VISIT_DB_PATH（部署默认 /app/data/visits.sqlite3）
```

相关代码位置：

```text
apps/web/js/analytics.js                         前端匿名上报脚本
apps/web/index.html                              引入 analytics.js 的页面入口
services/scoring-api/app/visits.py               访问记录存储（SQLite）
services/scoring-api/app/main.py                 FastAPI 统计接口
services/scoring-api/tests/test_visits.py        后端存储单元测试
tests/visit-analytics-v1_20261216.test.cjs       前端埋点静态回归测试
deploy/modelscope-space-lite/Dockerfile          绑定 /app/data/visits.sqlite3
deploy/modelscope-space-lite/README.md           部署包说明
```

## 2. 采集内容与隐私边界

### 2.1 记录字段

每次主站页面加载会记录一条匿名访问事件：

- `ts_utc` / `ts_cst`：访问时间（UTC 与北京时间）
- `path`：访问路径（剥离 query 与 hash）
- `title`：页面标题
- `referrer`：来源页（只保留 origin + path，剥离 query）
- `visitor_id`：浏览器 `localStorage` 生成的随机匿名 UUID
- `session_id`：标签页 `sessionStorage` 生成的随机匿名 UUID
- `language` / `timezone`：浏览器语言与时区
- `viewport` / `screen`：视口和屏幕尺寸
- `browser` / `os` / `device`：由 User-Agent 解析的浏览器、系统、设备类别
- `country`：如平台透传国家代码则记录，否则为空
- `ip`：访问来源完整 IP（从 `cf-connecting-ip` / `x-real-ip` / `x-forwarded-for` / 连接地址提取；仅在带管理口令的查询接口返回）

### 2.2 隐私边界

- **保存完整访问 IP**：用于管理端排查来源与异常访问；IP 属于个人信息，仅在私有管理界面/导出中可见，不通过公开前端展示。
- 不保存姓名、邮箱、账号、登录状态等身份信息
- 不保存摄像头画面、视频、关键点或任何评分数据
- 不写入 Cookie，不使用地理位置 API，不读取剪贴板等隐私接口

因此当前能回答“哪些匿名访客、来源 IP、什么时间、访问了哪些页面、从哪里来、设备类型是什么”，但不能仅凭匿名 ID 识别具体自然人。若要识别“具体是谁”，需要另行设计登录或主动填写身份信息，并明确告知访客。若面向公众发布正式隐私说明，建议在页面中说明会记录匿名访问信息与来源 IP。

### 2.3 本地预览保护

`analytics.js` 在 `localhost / 127.0.0.1 / ::1` 默认跳过上报，避免本地验收污染正式访问统计。如需本地调试，可在控制台/测试脚本中显式设置：

```js
window.SLU_ANALYTICS_TRACK_LOCAL = true;
window.SLU_ANALYTICS_ENDPOINT = 'http://127.0.0.1:5080/api/analytics/visit';
```

## 3. 后端接口

部署后的 ModelScope lite 后端地址：

```text
https://scottwyc-sign-language-universe-lite.ms.show
```

### 3.1 写入接口（公开，无需管理口令）

```text
POST /api/analytics/visit
Content-Type: application/json
```

请求体示例：

```json
{
  "path": "/sign-language-universe/index.html",
  "title": "手语小宇宙 — Sign Language Universe",
  "referrer": "https://example.com/article",
  "visitor_id": "anonymous-uuid",
  "session_id": "session-uuid",
  "language": "zh-CN",
  "timezone": "Asia/Shanghai",
  "viewport": "1440x900",
  "screen": "1920x1080"
}
```

响应：

```json
{"status": "ok", "id": 1}
```

### 3.2 查询接口（需要管理口令）

管理口令只允许通过请求头传递（不接受 `?token=` 等 URL 参数，避免泄漏到日志或浏览器历史）：

```text
X-Admin-Token: <管理口令>
```

后端优先读取环境变量 `SLU_VISIT_ADMIN_TOKEN`；未配置时校验部署时私有生成的随机口令 SHA256。管理口令不写入公开仓库，由运维方在私有位置保存。

#### 访问总览

```text
GET /api/analytics/summary
```

返回字段包括：

- `total_views` / `unique_visitors` / `unique_sessions` / `unique_ips`
- `today_cst` / `today_views` / `last_7d_views`
- `latest_at_cst` / `generated_at_cst`
- `daily`：最近 30 天每日访问与访客数
- `top_paths`：页面访问排行
- `top_referrers`：来源页排行
- `devices`：设备分布

#### 最近访问记录

```text
GET /api/analytics/records?limit=100&offset=0
```

`limit` 范围 1–1000，按访问 ID 倒序返回，包含第 2 节列出的匿名字段（含 `ip`，需管理口令）。

### 3.3 手工查询示例

```bash
export SLU_VISIT_ADMIN_TOKEN='<管理口令>'
export SLU_API='https://scottwyc-sign-language-universe-lite.ms.show'

curl -sS \
  -H "X-Admin-Token: ${SLU_VISIT_ADMIN_TOKEN}" \
  -H 'User-Agent: Mozilla/5.0' \
  "${SLU_API}/api/analytics/summary" | python3 -m json.tool

curl -sS \
  -H "X-Admin-Token: ${SLU_VISIT_ADMIN_TOKEN}" \
  -H 'User-Agent: Mozilla/5.0' \
  "${SLU_API}/api/analytics/records?limit=100" | python3 -m json.tool
```

说明：部分 ModelScope 网关会拒绝不带浏览器样式 User-Agent 的请求，命令行请求建议带 `User-Agent: Mozilla/5.0`。

## 4. 团队本机查询脚本

团队私有运维仓库中提供便捷脚本：

```text
/data/WYC/signLanguage/work/scripts/site_visit_report_v1.py
```

常用命令：

```bash
# 查看总览 + 最近 50 条访问记录
python3 /data/WYC/signLanguage/work/scripts/site_visit_report_v1.py --limit 50

# 导出 CSV（中文表头）
python3 /data/WYC/signLanguage/work/scripts/site_visit_report_v1.py \
  --limit 500 \
  --csv-out /data/WYC/signLanguage/work/reports/手语小宇宙_访问记录_20261216.csv

# 输出 JSON，供其他脚本/可视化读取（包含 `ip` 字段）
python3 /data/WYC/signLanguage/work/scripts/site_visit_report_v1.py --json --limit 100
```

脚本默认读取私有管理口令文件；口令文件只存在于团队私有目录，不纳入公开仓库。

## 5. 后续可视化路线

### 阶段一：当前可用（JSON / CSV）

- 通过 `site_visit_report_v1.py` 查看终端摘要和最近记录。
- 用 `--csv-out` 导出 Excel 可读的 CSV，按时间、路径、来源或设备筛选。
- 当前可回答：总访问数、独立匿名访客数、每日趋势、页面排行、来源排行、设备分布和逐条访问记录。

### 阶段二：接入现有本地看板（推荐）

现有团队本机看板体系（8466 / 8467 / 7789）只在 `127.0.0.1` 私有访问，适合承接访问统计可视化：

1. 新增一个本机聚合接口/只读刷新脚本，用私有管理口令读取 `/summary` 和 `/records`。
2. 在看板增加「手语小宇宙主站访问统计」区块，展示：
   - 顶部卡片：总访问、独立访客、今日访问、近 7 天访问
   - 折线图：按天/按小时访问趋势
   - 条形图：页面排行、来源排行、设备分布
   - 最近访问表：时间、路径、来源、浏览器/系统/设备、匿名访客 ID
3. 管理口令只保存在本机私有配置或环境变量中，绝不写入前端静态页面或公开仓库。

### 阶段三：按需升级持久化/可视化平台

如果后续访问量增加、需要长期保存或团队多人查看，可考虑：

- 将 SQLite 换成持久化数据库（如 Supabase / Turso / Cloudflare D1 / 自托管 PostgreSQL）
- 接入隐私友好的分析平台（如 Umami、Plausible、GoatCounter），或自建只读后台
- 增加访问趋势、留存/回访、来源渠道和页面转化等图表
- 增加写接口限流/防刷与部署前自动导出备份

任选方案都应保持当前隐私口径：不保存原始 IP、账号或摄像头数据；管理查询接口必须鉴权。

## 6. 持久化与已知限制

1. **容器重建风险**：当前访问记录保存在 ModelScope lite 容器内的 SQLite 文件 `/app/data/visits.sqlite3`。容器普通重启通常保留可写层，但**空间重建、镜像更新或重新部署可能清空记录**。每次重新部署前建议先用脚本导出 CSV/JSON 备份。
2. **数据仅限私人分析**：`/summary`、`/records` 必须携带管理口令请求头，禁止在前端、URL 参数、公开仓库或公开页面中暴露口令；完整 IP 导出 CSV 仅保存在私有目录。
3. **管理查询接口不公开展示**：`/summary` 和 `/records` 必须携带管理口令；公开前端只调用写入接口。
4. **匿名统计口径**：同一浏览器清理 `localStorage` 后会生成新的 `visitor_id`；同一页面刷新会新增一条页面访问记录；站内 SPA 切换面板不会自动新增记录（当前统计的是页面加载访问）。
5. **公开写入接口可能收到噪声请求**：当前未做限流；观察统计时需注意非真实访问/自动扫描流量。

## 7. 部署与更新流程

### 7.1 后端（ModelScope lite）

1. 修改 `services/scoring-api/app/main.py` / `visits.py`，保留评分接口与模板不变。
2. 基于最新 ModelScope lite 空间代码更新部署包（保留 `templates/`、`packages/scoring-core/` 等生产依赖）。
3. 将更新提交推送到：

```text
https://www.modelscope.cn/studios/scottwyc/sign-language-universe-lite.git
```

4. `git push` 后需要调用 ModelScope OpenAPI 触发部署：

```text
POST https://www.modelscope.cn/openapi/v1/studios/scottwyc/sign-language-universe-lite/deploy
Authorization: Bearer <ModelScope access token>
```

5. 等待构建完成，验证：

```text
GET  /api/scoring/health             # 评分服务仍正常
GET  /api/analytics/summary          # 无口令应返回 403
POST /api/analytics/visit            # 页面上报返回 200
GET  /api/analytics/summary + token  # 返回统计
```

### 7.2 前端（GitHub Pages）

1. 更新 `apps/web/js/analytics.js` 与 `apps/web/index.html`。
2. 本地预览验证上报不影响页面，默认 localhost 跳过写入。
3. 按正常 PR 流程合并并等待 GitHub Pages 部署。
4. 打开主站检查徽标与网络请求 `POST /api/analytics/visit` 返回 200，再用查询脚本确认记录已入库。

## 8. 运维检查清单

- [ ] 主站徽标为最新正式版本
- [ ] 主站页面发出 `POST /api/analytics/visit` 且返回 200
- [ ] `/api/scoring/health` 仍返回 `status: ok`
- [ ] `/api/analytics/summary` 无口令返回 403、带口令返回 200
- [ ] 部署前已导出旧 SQLite 访问记录备份
- [ ] 未将管理口令或私有路径写入公开仓库
