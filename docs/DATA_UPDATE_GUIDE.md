# CineScope 数据更新指南

## 1. 统一入口

所有会改写页面数据的流程都从下面的 CLI 进入：

本地状态任务首次运行前安装 Python 依赖：

```bash
python3 -m pip install -r scripts/automation/requirements.txt
```

```bash
python3 scripts/automation/run_update.py \
  --task <full|tv-status|douban-cache|douban-match|trailers> \
  [--dry-run] [--publish] [--allow-large-drop]
```

行为约定：

- 默认：在仓库外的独立临时 staging 目录（默认系统临时目录下的 `cinescope-staging/`，支持 `CINESCOPE_STAGING_BASE_DIR` 覆盖）生成并验证，门禁通过后原子提升 `json/`、`posters/` 白名单变更并同步持久化本地 `.cache/douban/`（不进入 Git 提交）
- `--dry-run`：仅在临时 staging 验证并输出差异，绝不提升正式 JSON，也不覆盖项目本地 `.cache/douban/` 或 `.cache/bilibili/`
- `--publish`：`tv-status`、`douban-cache`、`douban-match`、`trailers` 只发布 `json/`、`posters/` 下的白名单变更，可保留非发布路径的工作区编辑；`full` 要求整仓工作区干净。发布前强制校验当前位于 `main` 分支、暂存区无预暂存无关改动、且不存在未预期的本地未推送提交（`local_ahead` / `diverged` 安全中止，不自动 merge 夹带无关提交，严禁 force push）；生成后、提升前会再次拉取 `origin/main`，若远端在生成期间改动了与本次重叠的输出文件则立即中止避免覆盖远端新数据，仅在无重叠时执行 `--ff-only` 快进
- `--allow-large-drop`：仅用于已经确认的超过 20% 数据缩减
- 同一时间只允许一个本地数据任务运行（`.cache/automation/update.lock`，异常退出时可靠释放）

### Runner 末行 JSON v1 契约

`run_update.py` 将过程诊断和子命令输出统一引流至 `stderr`，`stdout` 末行恒输出单行合法 JSON v1 对象供调度器与 `ci_summary.py` 消费：

```json
{
  "schema_version": 1,
  "task": "full",
  "status": "success",
  "dry_run": false,
  "changed_files": ["json/tv_cn_complete.json", "json/build_report.json"],
  "published": true,
  "metrics": {}
}
```

失败路径同样输出末行 JSON v1（`status: "failed"` 并附 `error` 字段）且返回非零退出码 `1`。
豆瓣周更另有 `partial`（退出码 `3`），表示进度已保存且未发布，详见下文。

### 环境变量

| 变量 | 必需性 | 用途 | 缺失时的行为 |
| --- | --- | --- | --- |
| `TMDB_API_KEY` | 必需 | TMDB 发现与详情、语言与地区参数 | 不生成 TMDB 驱动条目，数据质量下降 |

本地配置（`.env` 已被 `.gitignore` 忽略）：

```bash
export TMDB_API_KEY=...
```

CI 配置：在仓库 Secrets 中添加 `TMDB_API_KEY`，并在 `daily-update.yml` 的更新步骤传入同名 env。
未配置时每日更新照常运行，runner 会输出 `::warning::` 并跳过 TMDB 驱动条目。

### 可调参数

以下均为可选，默认值已适合常规运行；仅在排查限流、缓存或超时问题时才需要调整。
生成参数见 `scripts/generate_douban_catalog.mjs` 与 `scripts/generate_maoyan_cache.mjs`。周更限额见 `scripts/automation/douban_weekly.py`。

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `DOUBAN_SUBJECT_CACHE_TTL_DAYS` | 14 | 豆瓣条目缓存有效期 |
| `HTTP_REQUEST_TIMEOUT_MS` | 15000 | 通用 HTTP 超时 |
| `SKIP_POSTER_DOWNLOADS` | false | 跳过海报下载 |
| `BILIBILI_TRAILER_FORCE_BOOTSTRAP` | false | 强制全量抓取预告片 |
| `BILIBILI_TRAILER_BOOTSTRAP_PAGE_LIMIT` | 8 | 全量抓取页数上限 |
| `BILIBILI_TRAILER_INCREMENTAL_PAGE_LIMIT` | 4 | 增量抓取页数上限 |
| `BILIBILI_TRAILER_REQUEST_DELAY_MS` | 1200 | 请求最小间隔 |
| `BILIBILI_TRAILER_REQUEST_JITTER_MS` | 400 | 请求间隔抖动 |
| `TV_ARCHIVE_MIN_DATE` | 2020-01-01 | 剧集分类（中日韩美）回捞起始日期；电影/综艺不受影响 |
| `TASK_TIMEOUT_SECONDS` | （按任务默认） | 覆盖单任务超时，回捞或排查限流时用 |
| `DOUBAN_CACHE_LIMIT` | 100 | 每次周更最多处理的去重 ID 数，包括失败和明确 404 |
| `DOUBAN_CACHE_CHUNK_SIZE` | 10 | 每段探测和抓取的 ID 数，段末保存结果 |
| `DOUBAN_CACHE_BUDGET_SECONDS` | 1500 | 周更探测和抓取共用的时间预算（秒） |
| `DOUBAN_MATCH_BUDGET` | 150 | `douban-match`／`douban-cache` 单分类单轮最多补链条数（周更设 0 可跳过补链） |
| `DOUBAN_MATCH_UNTIL_EMPTY` | 未设置 | 设为 1 时反复小批次推进直到没有待补条目（无进展自动停止） |
| `DOUBAN_MATCH_CATEGORIES` | movie_cn,tv_cn,tv_jp,tv_kr,tv_us | 补链任务覆盖的分类 |
| `TRAILER_CATEGORIES` | movie_cn,tv_cn | `trailers` 轻量化任务刷新的分类（逗号分隔） |
| `BILIBILI_TRAILER_MAX_RETRIES` | 3 | 失败重试次数 |
| `BILIBILI_TRAILER_RETRY_BASE_DELAY_MS` | 3000 | 重试退避基数 |
| `BILIBILI_TRAILER_ENABLE_SEARCH_FALLBACK` | false | 启用搜索兜底 |
| `BILIBILI_TRAILER_REQUEST_TIMEOUT_MS` | 15000 | B 站请求超时 |
| `MAOYAN_BOX_OFFICE_API_URL` | 60s 公共实例 | 猫眼实时票房接口 |
| `MAOYAN_TV_HEAT_API_URL` | 60s 公共实例 | 猫眼剧集热度接口 |
| `CINESCOPE_STAGING_BASE_DIR` | `<tmpdir>/cinescope-staging` | 仓库外独立 staging 根目录（禁止指向仓库内路径） |
| `CINESCOPE_OUTPUT_ROOT` | 仓库根目录 | 数据输出根目录，由 runner 注入独立 staging 路径 |
| `CINESCOPE_PROJECT_ROOT` | 仓库根目录 | 项目根目录，由 runner 注入 |
| `CATEGORY_IDS` | 空（全部） | 限定分类，逗号分隔 |
| `UPDATE_TASK` | 由 task 推导 | 当前任务名，由 runner 注入 |

运行统计见 `json/build_report.json` 的 `douban_subject_cache` 字段（已退役的 `douban_search_cache` 保留 `null` 兼容）。

## 2. 任务职责

### full

```bash
TMDB_API_KEY=... python3 scripts/automation/run_update.py --task full
```

顺序：

1. 更新猫眼票房与热度缓存
2. 生成全部 catalog
3. 更新豆瓣收藏状态和 Top250
4. 生成 build report v2
5. 执行数据门禁

猫眼接口失败时，有有效缓存就保留原快照和更新时间，并标记 `stale_upstream`，继续生成其他分类；没有有效缓存时仍报错停止。每日工作流启用 `pipefail`，生成或数据门禁失败不会被日志管道掩盖为成功。

GitHub Actions 每日 22:00 运行并使用 `--publish`。

仅重建国产剧目录时使用 `CATEGORY_IDS=tv_cn python3 scripts/automation/run_update.py --task full --dry-run`。
确认试运行通过后去掉 `--dry-run`，将验证后的数据提升到工作区。指定分类不含 `movie_cn` 时跳过猫眼缓存刷新；不指定分类时保留完整更新流程。

### tv-status

```bash
python3 scripts/automation/run_update.py --task tv-status --dry-run
```

使用豆瓣 Rexxar API 更新国产剧集数和连载状态。业务脚本只改 staging 中的 `tv_cn_complete.json`；Git 操作由统一入口处理。

`episodes_info`（如「更新至6集」）是**进度**，`episodes_count`（Rexxar API）与 `number_of_episodes` 才是**总集数**；两者不要互相推导，否则详情页的「共 N 集」会等于已更新集数。同步时总集数一律以 API 为准，同时写回 `number_of_episodes` 与 `seasons[0].episode_count`。

本地每日 06:00 运行。

### douban-cache

```bash
python3 scripts/automation/run_update.py --task douban-cache --dry-run
```

周更演练只统计缺失或失效的缓存并运行数据校验，跳过浏览器、补链、编目和进度写入。实际刷新依赖 BrowserSkill 和 Chrome 豆瓣登录态。单独运行 `douban_cache_refresh.py` 默认只读，`--limit` 可覆盖本次上限，`--apply` 仅允许写入仓库外独立 staging。跨临时目录续跑请使用统一入口。

三个 `DOUBAN_CACHE_*` 限额均为正整数，可通过环境变量或项目 `.env` 设置。按单条探测约 4–5 秒估算，默认 100 条的探测约需 400–500 秒，剩余时间用于抓取。统一入口从启动计时，刷新、补链和编目共用 2700 秒生成窗口，给 3300 秒的本机代理留出约 600 秒用于校验和发布。网络慢时单轮可能少于 100 条。

1. runner 在更新锁内从当前 `movie_cn_complete.json` 提取已核验的合法豆瓣 ID。去重后沿用待办顺序，跳过已有有效缓存和失去关联的 ID，追加新缺口。每个 ID 每次最多试一次。
2. 私有进度保存在 `.cache/automation/douban-weekly.json`，不进入 Git 或正式缓存。每段开始前原子保存轮转后的队列，结束后逐条核对 ID、时间和内容，保存有效结果与明确 404。未知响应会交给抓取器重试，缺失或无效的结果回到队尾。强制中断最多重做在途段，下次运行原命令即可恢复。
3. 待办清空后，将已核验结果回放到本次 staging。跨周结果保留原始 `fetched_at`，编目按原有效期判断新旧。明确 404 先清退 `suggest_matches.json` 映射，再清理 `latest` 和 `complete` 中的链接、核验、评分及计数，保留 TMDB 作品。
4. 按 `DOUBAN_MATCH_BUDGET` 补链补封面（设为 `0` 跳过），用 `CATEGORY_IDS=movie_cn` 重建片单，运行数据门禁。通过后提升白名单 JSON 和海报、持久化正式缓存，按原 `--publish` 开关决定是否发布。全流程成功才清除进度。

查看 runner 末行 JSON 的 `status` 和 `metrics`。其中 `attempted` 是本次交给分段处理的数量，`resolved` 是本次已解决数，`resumed` 是复用数，`remaining` 是剩余数。

- `success`（0）表示演练通过或正式流程完成。是否实际发布看 `published`。
- `partial`（3）表示本轮达到限额后仍有待办、耗尽刷新预算或已有进度但本段中断。未提升或发布。只识别成功和失败的外部包装器会将其转为告警，原因中包含部分进度和剩余数量。
- `failed`（1）表示抓取没有有效进展，或参数、进度、编目、校验等环节出错。排查后重跑，已保存的有效结果仍可复用。持续失败的 ID 会继续重试，未解决前不能发布本次周更。

本地每周日 08:00 运行。

### douban-match

```bash
python3 scripts/automation/run_update.py --task douban-match --dry-run
```

给「TMDB 来源、没有豆瓣 subject」的条目补 `douban_link_google`、`douban_rating` 与封面。
中日韩美剧 2020 年起历史回捞后这类条目占比很高（当时 tv_jp/tv_kr/tv_us 缺链率 90%+），
表现为卡片无封面、详情页没有豆瓣入口。

- 通道：`movie.douban.com/j/subject_suggest` 会被软限流（前端返回空数组），整类 `/j/` 接口
  还可能被「检测到有异常请求从您的IP发出」拒绝；改用
  `m.douban.com/rexxar/api/v2/search/subjects`，一次请求即带标题、年份、影视类型、评分与封面，
  经 BrowserSkill 登录态 Chrome 同源 `fetch` 调用
- 封面：豆瓣图床对 python-requests 只回 989 字节拦截页（curl 正常），因此封面统一用 curl 取，
  并按封面 p-id 换成 `m_ratio_poster` 规格（540x675，与库内海报量级一致）
- 匹配口径：规范化标题（去标点空格、剥「第 N 季」）全等 + 年份 ±1 + 影视类型一致，
  任一不符即视为未命中，宁可空着也不写错链
- 限流保护：每批先用金丝雀查询探活，整批大面积空结果判定为限流并中止本轮，
  此时**不写未命中缓存**，也不把任务判成失败（静默跳过），避免把假阴性固化 30 天
- 未命中但有 TMDB 海报的条目，`poster_path` 仍是 `/xxx.jpg`；iOS 端已按 TMDB 图床解析
  （与网页端口径一致），不再往仓库里灌几千张大图
- 结果写 `.cache/douban/suggest_matches.json`（命中永久复用，未命中 30 天后重试），可断点续跑
- `DOUBAN_MATCH_BUDGET` 是「每分类每轮上限」；全量回补时调大，日常交给周更任务消化

### trailers

```bash
python3 scripts/automation/run_update.py --task trailers --dry-run
# 也可直接试跑轻量化 CLI（默认 movie_cn,tv_cn）：
node scripts/refresh_trailers.mjs --categories movie_cn,tv_cn --dry-run
```

直接读取现有 `movie_cn,tv_cn` 的 `complete` 与 `latest` 双层 JSON，复用 `scripts/catalog/trailers.mjs` 刷新 Bilibili 预告片并更新 `json/build_report.json`，**无需重跑全量豆瓣/TMDB 目录抓取**，完整保留既有历史回捞剧集、豆瓣链接与双层独立预告。B 站接口异常、返回风控页或异常 200 时自动拦截并降级保留健康本地缓存与既有双层预告，绝不覆盖写空。

```bash
python3 scripts/automation/run_update.py --task trailers
```

本地每日 20:10 运行。

## 3. Staging 与发布

运行开始时：

1. 获取 `.cache/automation/update.lock`
2. 在仓库外的独立 staging 根目录创建临时 run 目录，仅复制 Git 跟踪的 `json/` 基线
3. 将 `CINESCOPE_OUTPUT_ROOT` 指向该外置 staging 目录
4. 执行对应任务生成数据和新增海报
5. 执行完整数据门禁（`scripts/validate-data.mjs`）
6. 若 `--publish`，再次同步并校验远端无重叠文件推进及无未预期本地提交
7. 原子提升发生变化的 `json/`、`posters/` 白名单文件，并同步原子持久化 staging `.cache/douban/`（及 `.cache/bilibili/`）到本地（绝不入 Git 提交）

失败、超时和 `--dry-run` 都不会提升 staging，也不会覆盖正式本地缓存。缓存目录属于可恢复输入，不进入 Git 提交。

允许发布的路径只有 `json/` 和 `posters/`。

## 4. 数据门禁

实现见 `scripts/validate-data.mjs`，以下为完整清单。

硬失败（阻止提升）：

- 分类 JSON 缺少 `shows` / `movies` 数组、`metadata.total_items` 缺失或与条目数不符，或 latest / complete 集合为空
- 条目缺少 ID，或同一层级存在重复 ID
- latest 中的 ID 不在 complete 中
- 海报路径越出 `posters/`、指向目录/逃逸符号链接，或本地海报文件不存在
- 条目标记为「已验证」的豆瓣链接不符合标准 HTTPS subject URL 格式，或存在非法日历日期/占位未来日期
- complete 数量相对 `HEAD` 下降超过 20%（`--allow-large-drop` 可放行）
- 辅助文件缺失或不是对象：`douban_top250.json`、`douban_statuses.json`、`maoyan_box_office.json`、`maoyan_tv_heat.json`、`build_report.json`
- `douban_top250.movies` 数量不为 250、排名不连续或豆瓣链接/ID 不匹配；`douban_statuses.statuses` 不是对象
- 猫眼 `stale_upstream` 缺少有效 ISO 时间戳或列表为空
- `build_report` 的 `schema_version` 不是 2、`categories` 不是数组、缺 `latest_run` 或 `task_statuses`
- `build_report` 缺少任一分类条目，或其 `counts.latest` / `counts.complete` / `quality.total_items` 与实际 JSON 不一致

警告（不阻止提升，但需在摘要中核对）：

- 评分缺失率相对 `HEAD` 恶化超过 10 个百分点
- 豆瓣链接缺失率相对 `HEAD` 恶化超过 10 个百分点
- 上映日期超出当前日期 550 天以上

```bash
npm run check:data
```

## 5. Build Report v2

局部任务会读取旧报告并按分类合并，保留未参与本轮任务的数据：

```json
{
  "schema_version": 2,
  "metadata": { "mode": "partial" },
  "latest_run": { "task": "trailers", "status": "success" },
  "last_full_build": {},
  "task_statuses": {},
  "categories": [],
  "douban_statuses": {},
  "douban_top250": {}
}
```

前端继续读取兼容的 `douban_statuses` 字段。

## 6. CI 与部署

- `ci.yml`：最小只读权限（`contents: read`），Pull Request 和手动触发执行 `npm run check`、`npm run build:site` 及 `.site/` 关键辅助文件（`maoyan_box_office.json`、`maoyan_tv_heat.json`、`douban_top250.json`、`build_report.json`）非空校验
- `daily-update.yml`：定时（北京时间 22:00）或手动触发，显式并发组与超时控制，调用 `run_update.py --task full --publish` 完成更新和白名单发布，并由 `scripts/automation/ci_summary.py` 消费末行 JSON v1 与 `build_report.json` 输出更新摘要（含降级与猫眼 `stale_upstream` 告警）
- `deploy/linux/`：火山云 Nginx 配置、发布脚本和 systemd timer；每 5 分钟检查 GitHub `main`，执行验证与静态构建后发布
- `vercel.json`：关闭 Vercel Git 自动部署，旧配置只保留作迁移回退参考
- `.site/`：只包含 HTML、CSS、JS、JSON、海报和 favicon

部署由火山云 `cinescope-update.timer` 单独完成，不增加 GitHub 部署工作流，也不监听每日工作流的 `workflow_run`。验证成功后原子切换当前目录，HTTP 内容校验失败自动回退；成功后只保留当前版本。服务器不运行数据生成、不写 GitHub，也不需要保存 GitHub 凭据。详见 [火山云部署说明](VOLCENGINE_DEPLOYMENT.md)。

## 7. 故障处理

- 锁存在：先确认是否有任务仍在运行；仅失效 PID 会自动清锁
- 数据下降门禁：先核对上游和 diff，不要直接使用 override
- 豆瓣浏览器失败：检查 BrowserSkill daemon、扩展连接和登录态
- B 站 412/429：保留旧缓存，不要删除正式 JSON；本机 7890 代理已于 2026-10-15 退役，无需检查代理（直连取数失败时 fetch 层回退缓存）
- 推送失败先核对远端是否已接收、本地工作区与差异。仅在已授权范围内处理明确可恢复的生成数据，结果不明时停止重试。
