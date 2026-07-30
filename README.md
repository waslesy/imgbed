# ImgBed

一个面向个人使用的本地磁盘图床。图片直接保存在自己的服务器上，同时提供响应式管理页面、REST API 和远程 MCP。

## 项目结构

```text
public/       管理页面的 HTML、CSS 和 JavaScript
src/          TypeScript 服务端、REST API 与 MCP
tests/        REST、公开图片和 MCP 集成测试
skills/       ImgBed MCP 配套技能
data/         SQLite 数据（本地运行时生成，不提交）
uploads/      图片文件（本地运行时生成，不提交）
legacy-v1/    旧版 Express + JSON 实现，仅作迁移参考
```

当前开发和部署入口均位于项目根目录。`legacy-v1/` 不参与新版构建和运行。

## 功能

- 本地磁盘存储，SQLite 元数据
- 网页批量、拖拽、剪贴板和 URL 上传，支持真实上传进度与结果面板
- 高级搜索语法、格式/日期/大小/标签/相册筛选与多种排序
- Shift 连选、快捷键全选、批量复制、批量归档和批量删除
- 图片内容哈希去重
- 图片尺寸、长宽比、SHA-256 与 EXIF/GPS 隐私提示
- 列表使用独立 WebP 缩略图；预览、公开链接和下载始终保留原图
- 私有标签、相册，以及可设置密码和有效期的分享页面
- 存储一致性检查、磁盘状态和 SQLite 在线备份
- 归档图片可恢复，归档期间公开链接显示状态占位图
- 永久删除后保留轻量墓碑记录，原链接显示删除状态
- REST API 与 Streamable HTTP MCP
- 标准或自定义请求头 Token 认证
- RikkaHub、Kelivo、Cherry Studio 等远程 MCP 客户端可连接
- 启动时自动扫描并迁移旧版 `uploads/` 和 `data.json`

## 访问模型与受保护分享

ImgBed 是面向个人使用的**链接式图床**。管理页面和 `/api/v1/*` 需要 `IMGBED_TOKEN`，未登录者不能通过 API 浏览或列出你的图片；但正常图片的 `/i/*` 原图地址和 `/t/*` 缩略图地址本身不要求认证。

这意味着：**拿到普通图片链接的人即可访问图片。** 图片不会因为创建了分享而自动变成“仅登录后可见”。如果你没有把普通链接发给其他人，它适合个人保存和按需分享；请把普通链接视为访问凭证，不要发布到不可信页面、公开日志或第三方分析服务。

界面中的“私密分享”是一个额外的**受保护分享入口**：它可以设置密码和有效期，并可撤销；分享页返回的是专用媒体地址，访问该地址需要对应分享的 Cookie。它不会公开普通 `/i/*` 或 `/t/*` 地址，也不会改变此前已经发出的普通链接。因此：

- 密码、有效期和撤销保护的是该分享页及其专用媒体地址；
- 已知普通图片链接仍可直接访问，直到图片被归档或永久删除；
- 如果你的需求是“即使普通链接泄露也必须认证”，当前版本不提供这种严格私密图片模式。

无密码分享同样是链接式分享：其安全性依赖高强度随机分享 token。无论是否设置分享密码，生产环境都应使用 HTTPS。

## 本地运行

要求 Node.js 20 或更高版本。

```bash
npm install
copy .env.example .env
npm run build
npm start
```

Linux/macOS 使用 `cp .env.example .env`。至少修改：

```dotenv
IMGBED_TOKEN=一个足够长的随机Token
IMGBED_PUBLIC_BASE_URL=https://img.example.com
IMGBED_MAX_PIXELS=80000000
IMGBED_THUMBNAIL_WIDTH=720
IMGBED_THUMBNAIL_QUALITY=84
```

打开 `http://localhost:3210`，使用相同 Token 登录。

当前旧版 `.env` 中只有 `IMGBED_PASS` 时也能兼容启动，但建议迁移为 `IMGBED_TOKEN`。

## Docker

在 `.env` 中配置：

```dotenv
IMGBED_TOKEN=一个足够长的随机Token
IMGBED_PUBLIC_BASE_URL=https://img.example.com
```

然后运行：

```bash
docker compose up -d --build
```

必须持久化 `/app/data` 和 `/app/uploads`。SQLite 数据库位于 `data/imgbed.db`，图片位于 `uploads/YYYY/MM/`。

## 反向代理

生产环境应通过 HTTPS 暴露服务。使用 Nginx、Caddy 等反向代理时：

- 将整个域名代理到 `127.0.0.1:3210`
- 传递正确的 `Host` 和 `X-Forwarded-Proto`
- 设置 `IMGBED_PUBLIC_BASE_URL`
- 仅在代理可信时设置 `IMGBED_TRUST_PROXY=true`
- 允许请求体大于配置的单文件上限

## MCP

端点：

```text
https://img.example.com/mcp
```

请求头：

```text
Authorization: Bearer <IMGBED_TOKEN>
```

MCP 工具：

- `upload_image_from_url`
- `query_images`
- `maintain_image_index`
- `manage_albums`（`action=list|create|update|delete`）
- `delete_images`

MCP 只接受公开图片 URL，不接收 Base64。`query_images` 未传 `id` 时返回轻量分页索引（ID、名称和标签），传入 `id` 时返回精确图片及原图 URL。`maintain_image_index` 用于维护规范标签与同义别名，查询时会自动展开这些语义关系。`manage_albums` 使用单一 `action` 词条查询、创建、编辑或删除相册；编辑和删除需要先通过 `list` 取得相册 ID，删除前应获得用户明确确认。Markdown、HTML 等表现形式由调用端根据原图 URL 按需生成。项目附带的技能位于 `skills/imgbed/`。

## REST API

所有 `/api/v1/*` 接口均需认证；`/i/*` 图片地址公开。

| 方法 | 地址 | 说明 |
|---|---|---|
| GET | `/api/v1/status` | 服务配置、限制和统计 |
| GET | `/api/v1/images` | 分页、搜索、归档筛选 |
| POST | `/api/v1/images` | `multipart/form-data` 批量上传，字段名 `files` |
| POST | `/api/v1/images/from-url` | 从公开 URL 保存 |
| GET | `/api/v1/images/:id` | 获取图片元数据 |
| PATCH | `/api/v1/images/:id` | 修改 `name` 或 `archived`；归档会暂时下架公开原图 |
| DELETE | `/api/v1/images/:id` | 永久删除 |
| POST | `/api/v1/images/batch-delete` | 批量永久删除 |
| POST | `/api/v1/images/batch-update` | 批量归档或恢复 |
| PUT | `/api/v1/images/:id/organization` | 设置图片标签与相册 |
| GET/POST | `/api/v1/albums` | 查询或创建相册 |
| PATCH/DELETE | `/api/v1/albums/:id` | 修改或删除相册 |
| GET | `/api/v1/tags` | 查询标签 |
| GET/POST | `/api/v1/shares` | 查询或创建受保护分享（界面称“私密分享”） |
| DELETE | `/api/v1/shares/:id` | 撤销分享 |
| GET | `/api/v1/maintenance/storage-check` | 核对数据库和磁盘文件 |
| GET | `/api/v1/maintenance/database-backup` | 导出一致性 SQLite 备份 |

## 搜索语法

页面顶部的“搜索图片”支持按文件名搜索，也支持以下高级语法。输入 `/` 会显示可选择的语法词条；语法可带或不带前导 `/`。多个条件用空格分隔，可与文件名组合使用。

| 语法 | 作用 | 示例 |
| --- | --- | --- |
| `/type:格式` | 按图片格式筛选；`jpeg` 与 `jpg` 等价 | `/type:png` |
| `/tag:标签` | 按图片标签筛选；可组合多个标签 | `/tag:封面` |
| `/date:年-月` | 筛选指定月份上传的图片 | `/date:2026-07` |
| `/date:年-月-日` | 筛选指定日期上传的图片 | `/date:2026-07-28` |
| `/size:>大小` | 筛选不小于指定体积的图片 | `/size:>5mb` |
| `/size:<大小` | 筛选不大于指定体积的图片 | `/size:<800kb` |

组合搜索示例：

```text
封面 /type:png /tag:博客 /date:2026-07 /size:>5mb
```

## 数据与备份

定期同时备份以下两个目录：

```text
data/
uploads/
```

不要只备份 SQLite，也不要只备份图片。恢复时保持两者来自同一次备份。
设置页可以导出一致性的 SQLite 快照，但仍需另外备份 `uploads/` 才算完整备份。

缩略图默认保存在 `data/thumbnails/`。新图片上传时会预生成，旧图片首次出现在列表时会自动补生成；缩略图可以删除并重新生成，因此不属于必须备份的数据。缩略图不会覆盖、压缩或修改 `uploads/` 中的原图。

## 公网安全

- 默认发送 CSP、点击劫持防护、MIME 嗅探防护等安全响应头。
- API 按来源 IP 限速，连续认证失败会进入短暂冷却。
- 上传除了文件体积限制，还会检查图片像素总数；可通过 `IMGBED_MAX_PIXELS` 调整。
- 建议使用至少 24 位随机 Token，并始终通过 HTTPS 暴露服务。
- 公网 HTTP 会暴露管理 Token、分享密码、分享 Cookie 和图片内容；仅应在 HTTPS 或可信 VPN/局域网中使用受保护分享。反向代理必须可信后才能设置 `IMGBED_TRUST_PROXY=true`。
- 分享 token 位于 URL 中，可能进入浏览器历史和反向代理访问日志；请限制日志访问并避免将分享链接交给第三方分析服务。
- 使用远程对象存储时，若希望受保护分享不被对象直链绕过，存储桶、CDN 或文件 Web 根目录不能对外公开读取。不要配置长期有效、可公开传播的对象签名 URL。

## 公开链接状态

- 正常图片返回原图。
- 归档图片保留原文件，公开链接临时显示“图片已归档”，恢复后同一链接重新显示原图。
- 永久删除会移除原文件并保留轻量墓碑记录，原链接显示“图片已删除”。
- 从未存在的图片地址仍返回 `404`。

公开图片使用 ETag 重新验证缓存，以确保归档和恢复状态能够及时生效。

## 开发

```bash
npm run dev
npm run typecheck
npm test
npm run build
```
