<p align="center">
  <img src="assets/icons/icon-any-192.png" width="72" alt="CineScope：黄色播放按钮与 C 形电影环">
</p>

<h1 align="center">CineScope</h1>

<p align="center">从近期新作到豆瓣 Top250，在一张片单里找下一部想看的影视。</p>

<p align="center">
  <a href="https://movie.lrwei91.cn/">在线浏览</a> ·
  <a href="#本地启动">本地启动</a> ·
  <a href="https://github.com/lrwei91/CineScope/issues">反馈建议</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="代码许可：MIT"></a>
</p>

CineScope（站内名称「鲤鱼环球片单」）是面向中文用户的影视片单站点，覆盖国产剧、院线电影、综艺、韩剧、日剧、美剧和豆瓣 Top250。页面直接读取预先生成的 JSON，由火山云提供静态服务。

桌面版用白底和朱红点色衬出海报，分类标题旁是一叠立体电影票。点击题头下方的横向胶囊切换片单，再按评分或作品类型缩小范围。

![桌面 Web 版：国产剧题头右侧的立体电影票，下方依次是分类、筛选和按月排列的海报](docs/screenshots/journal-desktop.webp)

## 找片、了解、留存

- **找片**：选择分类后，按名称、评分、类型、年份或形式筛选；可用的条件随分类变化。
- **了解作品**：按时间浏览片单，打开详情看简介、评分、连载状态和可用的预告片；票房和剧集热度来自猫眼。
- **查看收藏**：关联已同步的豆瓣想看、在看、看过状态，手机「我的」页提供收藏列表和统计。
- **分享与安装**：生成作品分享图，也可以添加到主屏，或在支持的浏览器里安装成独立窗口应用。

手机 Web 版在「发现」页按月份排列海报，每组标出作品数。点右上角「分类」可切换片单；点海报打开全屏详情，读完点「返回」就能回到片单继续浏览。

<p align="center">
  <img src="docs/screenshots/journal-mobile.webp" width="300" alt="手机 Web 版：国产剧分类入口、月份标题和双列影视海报，底部是发现、搜索、我的和关于">
</p>

## 本地启动

只浏览现有片单的话，用 Python 起一个静态 HTTP 服务就够了，不需要 API Key、不需要 npm 安装，也不用更新数据：

```bash
git clone https://github.com/lrwei91/CineScope.git
cd CineScope
python3 -m http.server 8000
```

打开 [localhost:8000](http://localhost:8000)。仓库里已经包含页面需要的 JSON 和海报。

开发和数据维护另外需要 **Node.js 18+、Python 3.11+**（CI 使用 Node.js 22、Python 3.11），并安装 Python 依赖：

```bash
python3 -m pip install -r scripts/automation/requirements.txt
```

完整更新需要 `TMDB_API_KEY`，模板见 `.env.example`。统一入口 `run_update.py` 会自动读取仓库 `.env` 中尚未导出的变量，也可在外部先导出环境变量（`.env` 已被 `.gitignore` 忽略，严禁提交真实密钥）。豆瓣缓存的补充依赖真实浏览器登录态，部分任务还依赖本地网络环境，详见 [数据更新指南](docs/DATA_UPDATE_GUIDE.md)。

## 数据如何到达页面

项目用原生 ES Modules，没有后端，也没有运行时 npm 依赖。数据先生成、验证，再由静态页面读取：

```mermaid
flowchart TB
  SRC["TMDB / 豆瓣 / 猫眼 / Bilibili"]
  RUN["scripts/automation/run_update.py"]
  PIPE["临时目录生成 → 数据门禁 → 原子提升"]
  DATA["json/ + posters/"]
  PAGE["静态页面 / 火山云 Nginx"]
  SRC --> RUN --> PIPE --> DATA --> PAGE
```

首屏先加载当前分类的 `latest.json`，后台再用 `complete.json` 补全；切换分类时按需加载并缓存。豆瓣收藏状态并行请求，失败不会阻塞片单。院线电影优先使用完整数据。

数据依赖上游可用性和更新任务，评分、预告片或状态都可能缺失。猫眼接口失败时，有效缓存会保留原来的更新时间并标记 `stale_upstream`；缓存不等于实时结果。

## 更新片单

所有数据更新都走统一入口：先试运行，确认后再决定是否写入本地：

```bash
# 临时生成与验证，不提升到正式 JSON
python3 scripts/automation/run_update.py --task tv-status --dry-run

# 验证成功后更新本地 JSON，不提交、不推送
python3 scripts/automation/run_update.py --task tv-status
```

| 任务 | 更新内容 |
| --- | --- |
| `full` | 全分类、猫眼、豆瓣状态与 Top250 |
| `tv-status` | 国产剧集数与连载状态 |
| `douban-cache` | 通过浏览器登录态补充豆瓣详情缓存，并顺带补链补封面 |
| `douban-match` | 用豆瓣搜索给 TMDB 来源条目补豆瓣链接与封面 |
| `trailers` | 经 `scripts/refresh_trailers.mjs` 轻量化增量刷新国产影视 Bilibili 预告片（不重跑全量目录抓取） |

GitHub Actions 里的 `full` 配置为北京时间每天 22:00，完成后由 `scripts/automation/ci_summary.py` 汇总运行摘要。需要本地登录态或特定网络环境的任务由本机定时调度器运行；职责划分、调度约定和环境配置见 [数据更新指南](docs/DATA_UPDATE_GUIDE.md#2-任务职责)，本仓库负责业务逻辑和验证协议。

`--publish` 会提交并推送生成的数据，用之前要确认确实要发布。`full` 发布要求工作区干净；`tv-status`、`douban-cache`、`douban-match`、`trailers` 可以保留非发布路径上的编辑，但 `json/`、`posters/` 必须干净。发布前会校验当前位于 `main` 分支、暂存区无无关改动且不存在未预期本地提交；若远端在生成期间修改了重叠输出文件会中止发布，避免覆盖远端新数据。

任务默认在仓库外的独立临时 staging 目录中运行，用进程锁防止本地并发，并校验结构、重复 ID、latest/complete 一致性、数量回退和海报路径。门禁通过后仅提升发生变化的 `json/`、`posters/` 白名单文件，并原子持久化本地 `.cache/douban/`（不进入 Git 提交）。数据缩减超过 20% 时，要先确认上游和业务意图，才使用 `--allow-large-drop`。运行结果记录在 [`json/build_report.json`](json/build_report.json)；v2 报告保留分任务状态和最近一次完整构建结果，局部任务不会清空其他分类的报告。

## 开发与部署

```bash
npm test              # Node + Python 单测（需要上面的 Python 依赖）
npm run check:syntax  # JS/MJS 语法与 ?v= 资源版本一致性检查
npm run check:data    # JSON 数据门禁
npm run check         # 全部检查
npm run build:site    # 生成 .site/ 静态部署产物
node scripts/refresh_trailers.mjs --categories movie_cn,tv_cn --dry-run  # 轻量化试跑预告片刷新
```

PR 检查会执行代码、数据、静态构建与 `.site/` 关键辅助产物非空校验；每日更新验证后推送 `main`，火山云服务器每 5 分钟检查新提交，验证、构建后原子切换 `.site/`。新版通过 HTTP 内容校验后清理旧发布目录，只保留当前版本；失败时保留原版。Vercel 自动部署已在配置中关闭。部署只包含标准 JSON、实际引用的海报和页面资源，不发布脚本、测试、文档或本地历史副本；不要直接编辑 `.site/`。安装、HTTPS 与运维命令见 [火山云部署说明](docs/VOLCENGINE_DEPLOYMENT.md)。

- `index.html`、`app.js`、`js/modules/`：页面入口、交互与数据渲染。
- `share.js`、`share.css`：作品分享图。
- `json/`、`posters/`：生成数据与本地海报。
- `assets/`、`manifest.webmanifest`：插画、安装图标与安装清单。
- `ios/`：原生 iOS 客户端（SwiftUI + 预告片 WebView）。
- `scripts/automation/`：统一更新入口（`run_update.py`）、豆瓣/剧集同步工具与 CI 摘要（`ci_summary.py`）。
- `scripts/refresh_trailers.mjs`：轻量化预告片刷新 CLI。
- `scripts/catalog/`、`scripts/lib/`：分类配置、数据源、去重与转换逻辑。
- `tests/`、`.github/workflows/`：回归测试与 CI。

海报目前以普通 Git 二进制文件跟踪，没有启用 Git LFS。安装图标和标签页 favicon 分开维护；换过图标后可能需要移除旧安装再重新添加，详见 [项目设计说明](docs/DESIGN_BRIEF.md#平台图标与安装元数据)。

## iOS 客户端

`ios/` 是原生 SwiftUI 客户端，发现、筛选、详情、我的和搜索全部原生实现，只有 Bilibili 预告片交给 WKWebView。数据直接读线上的 `json/`，断网时回退到最近一次成功副本。

```sh
open ios/CineScope.xcodeproj   # 选择签名团队后 ⌘R
```

首次真机安装需要开启开发者模式并信任证书；免费签名 7 天有效。构建命令、深链和验证状态见 [iOS 说明](ios/README.md)。

## 维护文档

- [数据更新指南](docs/DATA_UPDATE_GUIDE.md)：环境变量、任务职责、发布与故障处理。
- [设计与验收说明](docs/DESIGN_BRIEF.md)：视觉、手机交互、图标与验收边界。
- [iOS 客户端](ios/README.md)：构建、签名、架构与验证状态。
- [项目上下文](CONTEXT.md)：架构速记与维护入口。

## 数据来源与许可

- [TMDB](https://www.themoviedb.org/)：影视基础信息与海报。
- [豆瓣](https://movie.douban.com/)：评分、Top250 与收藏状态。
- 猫眼 60s：票房与剧集热度。
- [Bilibili](https://www.bilibili.com/)：预告片。

[MIT](LICENSE) © 2026 lrwei91。许可覆盖仓库代码与配置；`json/`、`posters/` 及界面截图中的第三方影视元数据和素材，其版权与使用条件归各自权利人所有。
