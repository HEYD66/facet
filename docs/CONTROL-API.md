# 本地控制 API 与 CDP

应用设置中的「外部控制（本机 API + CDP）」默认关闭。开启后，千面只在 `127.0.0.1` 监听，不接受局域网或公网连接。

更新：2026-10-22；以 v0.2.18 基线及当前源码（含尚未发布的节点端口服务）的 `control-api.cjs` 和 `ipc.cjs` 为准。[项目手册](PROJECT.md) 说明架构、数据和恢复。端口/路径从当前界面获取，不写死。订阅指定代理字段尚未接入，见 [专项状态](SUBSCRIPTION-NETWORK-DIAGNOSTICS.md)。

## 端口和隔离

- API 端口用于启停实例、跳转页面和查询状态。
- CDP 端口是应用级端口，所有运行中的实例页面会作为独立 target 出现在该端口下。
- 当前源码提供互斥的实例独立代理与节点端口共享模式。独立模式下每个代理实例一个核心和临时端口；共享模式的 Mihomo 代理端口按完整节点配置和网络策略分配：多个实例使用同配置节点时可共用端口，不同配置节点分开。它和 API/CDP 端口无关；Cookie 与网站存储仍按实例分区隔离。
- API 令牌只保存在本机 `control-api.json`，界面可重新生成。

v0.2.18 候选包包含的修复：外部 CDP 在原配置端口经过本机协调网关，内部仍使用私有命名管道；网页 / Worker 环境初始化完成后才转发相应附着事件和恢复命令，防止 Playwright 抢先恢复首段。`chromium.connectOverCDP` 的连接方式不变，支持 Browser 与 page WebSocket，多个客户端使用独立 CDP 会话。此通道目前支持 Windows x64。HTTP 发现入口支持 `/json/version`、`/json/list` 和 `/json`；未实现原生 `/json/protocol` 或托管 DevTools 前端，不能据此宣称所有第三方 CDP 工具兼容。

Electron 的持久会话具有各自的 Chromium `browserContextId`；Playwright 对 Electron 不认识的上下文可能都归入同一个默认 `BrowserContext` 包装对象，因此不要用 `page.context()` 是否相同判断实例存储是否隔离。继续按 API 的 instanceId 与 CDP targetId 选页；本次真实测试另核对 Cookie / localStorage 和重启持久化。

## 连接步骤

1. 打开「应用设置」，打开「允许本机外部工具控制实例」开关。
2. 复制界面显示的 API 地址、CDP 端口和令牌。
3. 重启千面，让 CDP 端口生效。
4. 请求 `GET /v1/targets`，按 `instanceId`、`tabId` 和 `active` 找到对应页面的 `targetId`。
5. Playwright 使用 `chromium.connectOverCDP('http://127.0.0.1:<CDP端口>')`，再根据 URL/title 或 `targetId` 选择页面。

## API

所有请求都要带 `Authorization: Bearer <令牌>`。

- `GET /v1/status`
- `GET /v1/instances`
- `GET /v1/targets`
- `POST /v1/actions`，调用与界面相同的本地操作通道，JSON 至少包含 `{"action":"start","id":"实例ID"}`；其余字段沿用界面请求参数
- `POST /v1/instances`，JSON body 至少包含 `{"name":"新实例"}`；默认直连且不自动启动，可用 `start:true` 明确启动
- `DELETE /v1/instances/<实例ID>`
- `POST /v1/instances/<实例ID>/start`
- `POST /v1/instances/<实例ID>/stop`
- `POST /v1/instances/<实例ID>/reload`
- `POST /v1/instances/<实例ID>/focus`（让千面界面跟随到该实例的浏览页面）
- `POST /v1/instances/<实例ID>/navigate`，JSON body：`{"url":"https://example.com"}`

`/v1/actions` 还支持 `{"action":"toggle-devtools","id":"实例ID"}`，切换当前实例右侧停靠的开发者工具；在实例浏览页面中按 F12 也可切换。开发者工具右侧面板与网页之间提供可拖动分隔条，可调整两侧宽度。开发者工具随实例停止而关闭，不会改变 CDP 端口或其他实例。

`/v1/actions` 复用界面已有的操作分发器，因此实例、节点源、订阅、检测、扩展、环境、布局、日志诊断、更新和快捷链接等操作使用同一套校验与持久化逻辑；需要选择本地文件或原生确认框的操作仍会由应用窗口显示对应对话框。

启动、刷新和跳转接口也会自动发送跟随通知；如果千面当前停留在设置或全局页面，会切换到目标实例的浏览页面。

API 和 CDP 只用于本机脚本自动化；不要把端口映射到公网，也不要把令牌提交到日志、工单或版本库。

## 实例分组与管理顺序

用 `{"action":"snapshot"}` 查询 `instanceManagement.groups`（有序的 `{id,name}` 列表）、`instanceManagement.order`（实例管理表格使用的全局 ID 顺序）和 `instances[].groupId`（缺省或 `null` 表示未分组）。分组和顺序保存在 `instances.json`，`GET /v1/instances` 继续使用原有实例列表顺序。

| action | 参数 | 结果 |
| --- | --- | --- |
| `instance-group-create` | `name`（1–40 个字符，去掉首尾空白后唯一） | 新分组 `{id,name}` |
| `instance-group-delete` | `id`（自建分组 ID）、`confirmed:true`、`ids`（确认时组内全部实例 ID，空组传 `[]`） | `{deleted,moved}`，返回被删除的分组 ID 和移至未分组的实例数。成员变化时拒绝操作，保留实例顺序和运行状态 |
| `instance-group-move` | `ids`（实例 ID 数组）、`groupId`（分组 ID 或 `null`） | `{moved}`，迁移的实例按原相对顺序追加到目标分组末尾 |
| `instance-group-reorder` | `id`、`targetId`（两个分组 ID）、`position`（`before` / `after`） | `{saved:true}` |
| `instance-row-reorder` | `id`、`targetId`（两个实例 ID）、`position`、`groupId`（分组 ID、`null` 或 `"all"`）、`ids`（调整前可见实例的有序 ID 数组） | `{saved:true}`，验证实例归属和当前顺序，其他行保留原位置 |

通过 `/v1/actions` 调用 `start`、`stop` 时可传 `expectedGroupId`（分组 ID 或 `null`），实例执行前须仍在该组。使用 `snapshot` 核对归属、顺序和运行状态。

## 批量创建节点分配（当前源码）

普通新建的 `instance-new-plan` 返回自动选择的未分配可用节点及 `sourceVersion`。确认自动方案时传 `requireUnusedNode:true` 和该版本；写入前再次验证连通记录、分配与源版本。界面手动修改节点后解除自动方案限制，仍允许显式复用。AI 的 `create random:true` 同样排除已分配配置并实测连通与出口地区；环境重置按原约定保留代理，导入与手动指定节点不强制独占。

通过 `/v1/actions` 调用 `instance-batch-options` 获取节点的 `available`（最近有效连通检测）、`usage`（已保存分配数，包含停止实例）和出口信息，不包含节点凭据。

`instance-batch-plan` 的代理模式使用 `mode:"mihomo"`：

- `allocation:"unique"`：界面默认值。仅从 `usage:0` 且最近连通检测成功的节点中随机分配，不要求延迟数值、不按延迟排序。同配置节点跨订阅或改名后仍去重；数量不足报错，不自动复用。`nodes:[]` 使用全部符合条件的节点；指定 `nodes:[{sourceId,name}]` 时仅在该范围内选择。
- `allocation:"cycle"`：显式允许按所选顺序循环复用，必须提供非空 `nodes`。`random:true` 仍为每个实例生成独立随机环境。

取得草稿 `token` 后，用 `instance-batch-create` 确认创建。独占模式在首次写入前和逐项创建时重新检查节点，防止预览后被其他实例分配；地区同步仍通过所选代理查询，失败项不创建。查询 snapshot 的 `batchCreation` 和最终逐项结果确认实际创建数量；`instance-batch-cancel` 停止后续创建，保留已创建实例。

停止操作会中断当前尚未写入的出口地区查询；取消项不计作失败，已保存实例保留。应用退出时，尚未写入的创建请求不能继续保存。普通创建也会在写入前核对节点源版本及完整配置，不依赖调用者提供 `sourceVersion`；查询期间源已更新、节点被删除或排除时，拒绝保存旧节点。

## 获取免费节点（v0.2.24 起）

通过 `POST /v1/actions` 调用：

| action | 参数 | 结果 |
| --- | --- | --- |
| `library-free-start` | `mode?`（`fast` / `balanced` / `stable`，默认 `balanced`）、`kinds?`（`["plain","encrypted"]` 的非空子集，默认两者）、`target?`（1–500，默认 30）、`limit?`（1–2000 且不小于 `target`，默认 `max(400,target)`）、`replace?`（布尔，默认 false）、`filter?`（见下文） | 立即返回 `{started:true,id}`，任务在后台运行 |
| `library-free-cancel` | 无 | `{cancelled:true}`；没有任务时 `{cancelled:false}` |

当前源码按最近七个自然日的初测通过率、复测通过率、下载成功率、新增比例和下载耗时选择来源。首轮最多 15 个，第二轮最多 20 个，第三轮使用剩余符合类型的来源，前两轮各保留 2 个和 4 个随机名额。最多同时下载 8 份列表，下载期间即可验证。前两轮累计最多使用候选上限的 40% 和 75%（向上取整），后续轮次优先验证新来源，不足时补用之前的候选。达到目标或候选上限即可提前结束。来源统计保存在本地 `free-node-stats.json`，只记录来源 ID、日期和汇总数值。

极速、均衡、稳定模式分别需要 1、2、3 次成功的 HTTPS 出口检测，相邻检测间隔 2 秒，每次重新连接。延迟取最慢一次，出口信息以最后一次检测及后续查询为准。复测失败的候选不导入。短期通过不保证长期可用或出口 IP 固定。

`filter`（v0.2.26 起，可省略；各项都不填即不筛选）：`countries?`（两位国家或地区代码数组，或逗号分隔的字符串，如 `"US,JP"`，按查询到的出口国家判断，查不到时用 Cloudflare 返回的国家）、`maxLatencyMs?`（1–8000，验证时的 HTTPS 首响应延迟）、`maxScore?`（0–100，IPPure 分数，越低越干净）、`residential?`（布尔，只要住宅 IP）、`native?`（布尔，只要原生 IP、不要广播 IP）。验证通过但不符合的节点不导入、不计入 `target`；后三项需要 IPPure 的结果，没有结果的节点视为不符合。

`plain` 是公开 HTTP / SOCKS5 代理，`encrypted` 是其他协议节点。同一时间只有一个任务，重复启动返回错误。参数无效、正在切换代理模式、节点网络设置异常、内置 Mihomo 缺失、节点源已达 30 个且还没有免费节点源、或免费节点源已满 3000 个时拒绝启动。

`ok:true` 只表示任务已启动。用 `{"action":"snapshot"}` 轮询 `freeNodes`：

- `id`、`running`、`cancelling`、`stage`（`fetch` / `verify` / `save` / `done`）、`kinds`、`target`、`limit`、`replace`、`startedAt`、`endedAt`。
- `sources[]`：`name`、`state`（`loading` / `ok` / `failed` / `cancelled`）、`candidates`。
- `round`（当前轮次）、`mode`、`firstPassed`（已得出最终结论且初测通过）、`retested`（已完成复测的候选数）、`stable`（全部复测通过，筛选前）、`scoreSaveFailed`（仅在统计保存失败时为 true）。极速模式不复测，后两项计数为 0。
- `total`（累计送验候选数，随下载增加）、`checked`（已得出结论的候选数）、`usable`、`plain`、`encrypted`、`filter`（规范化后的筛选条件）、`filtered`（验证通过但不符合筛选的个数）、`filteredBy`（`{region,latency,purity}`，按第一个不符合的条件计数）。
- `result`：运行中为 `null`；结束后为 `{imported,sourceId,cancelled,error}`。`error` 非空表示未正常完成，此时 `imported` 仍可能大于 0（已验证的节点会保存）。

`running:false` 且 `id` 与启动时返回的一致才算结束，再核对 `result.imported` 以及 `library[]` 中 `free:true` 的源（`fetchedAt` 为最近一次获取时间；它固定排在 `library[]` 第一个，按 `id` 或 `free` 查找，不要按序号）。候选节点通过内置 Mihomo 的临时内核访问 `https://www.cloudflare.com/cdn-cgi/trace`，返回出口 IP 才算可用；随后经同一节点依次询问出口 IP 查询服务（IP.SB、GeoJS、ipapi.co、ipwho.is，单个 4 秒、合计 9 秒以内），取得国家、地区、城市、时区和运营商。验证结果同时写入该节点的连通性和出口 IP 记录，字段与 `diagnostic-start` 的 `ip` 检测相同；查询服务都没有返回有效国家和 IANA 时区时，节点仍然导入，出口 IP 记录只有 IP 和国家（`timezone` 为空，`provider` 为 `Cloudflare trace`），此时按该节点新建实例会返回 `regionNotice`。通过验证的节点还会经同一节点向 IPPure 问一次纯净度（4 秒以内），结果写入该节点的 `purity` 记录，字段见下一节；问不到不影响导入，只是没有这条记录。默认追加：免费节点源的 `updatedAt` 不变，原有节点和检测记录保留，节点库任何源里已有的地址不再验证；`replace:true` 在找到新节点后清空原有免费节点及其检测记录。停止或出错时保留已验证的节点；应用退出时任务中止，不再写入。snapshot 不含节点密码。公开列表下载走系统网络，与订阅下载的限制相同（仅公网地址、2 MB 上限）。

## 节点纯净度（v0.2.26 起）

`diagnostic-start` 的 `kind` 可取 `latency`、`ip`、`speed`、`purity`。`purity` 通过所选节点访问 IPPure（`https://my.ippure.com/v1/info`），IPPure 回答的是发起请求的地址，所以它看到的是节点的出口 IP。千面只转述它的结论，不自己计算。IPPure 没给出结论时（限流、超时或回答无效），经同一节点改问一次 ip-api.com（`http://ip-api.com/json/`，免费版只有 HTTP，每个出口 IP 每分钟 45 次）：它只判断机房（`hosting`）、代理（`proxy`）和手机网络（`mobile`），这时 `score`、`broadcast` 为 `null`，`residential` 表示「既不是机房也不是代理」，`provider` 为 `ip-api.com`。两家都没查到才算失败。获取免费节点时为了快，两家同时问，仍优先用 IPPure 的结论；这时筛选里的系数上限和「只要原生」只有 IPPure 的结论能满足。

成功结果的字段：`ip`、`score`（IPPure 系数，0–100 的整数，越低越纯净）、`residential`（`true` 住宅、`false` 机房、`null` 未说明）、`broadcast`（`true` 广播、`false` 原生、`null` 未说明）、`provider`（`IPPure` 或 `ip-api.com`；后者另带 `hosting`、`proxy`、`mobile`）、`queriedAt`。失败时 `ok:false` 并带 `error`；HTTP 429 表示 IPPure 限流，不等于节点不可用。结果和其他检测一样出现在 snapshot 的 `diagnostics.results[]`，并计入 `diagnostic-history` 中该节点的 `purity`（`ok`、`total`、`last`、`lastOk`、`recent[]`，`recent[]` 的成功项带 `score`）。这是第三方的免费接口，没有用量承诺。

## 新建实例的默认扩展（2026-10-23，当前源码未发布）

通过 `POST /v1/actions` 调用：

```json
{"action":"extension-default-set","extensionId":"<已导入扩展ID>","enabled":true}
```

`enabled` 必须是布尔值。返回 `value` 为 `{extensionId,enabled,changed}`；相同设置返回 `changed:false`，不重复写入。设置不存在的扩展或保存失败会返回错误。该操作只设置之后新建实例的默认扩展，不改变、停止或重启已有实例，不需要实例 `id`。

普通创建、批量创建、`POST /v1/instances` 与 AI 创建均继承当前已开启的默认扩展，持久化到新实例启用列表。关闭默认不会移除旧绑定；重置和导入不套用新默认。创建时默认扩展配置保存失败会返回 `configurationError`，实例已创建但保持停止，调用方必须检查该字段，不能只依据 HTTP 成功状态。

## 实例内网页标签（当前源码）

顶部横向实例切换栏选择环境，宫格等全局页面也保持显示；地址栏上方管理该实例的网页标签。标签共享所属实例的 Session、代理与环境，不额外启动代理核心。不同实例仍使用独立存储分区。每个实例最多 32 页。

通过 `POST /v1/actions` 调用：

| action | 参数 | 结果 |
| --- | --- | --- |
| `tab-list` | `id` | `activeTabId` 与全部 `tabs`（含未加载的恢复页） |
| `tab-new` | `id,url?`、`active?`（默认 true） | `tabId,webContentsId`，未给 `url` 时打开必应 `https://www.bing.com/`（经实例自己的代理）；需要空白页时显式传 `about:blank` |
| `tab-activate` | `id,tabId` | 切换到指定页。启动实例时已加载全部保存的标签，切换时不会重新加载已有页 |
| `tab-close` | `id,tabId` | 关闭指定页；最后一页关闭时补开一个必应新标签页，实例保持运行 |

`tabId` 是持久化 UUID，不能跨实例使用；它与 Chromium 的数字 `webContentsId`、CDP `targetId` 及扩展 `chrome.tabs` 数字 ID 不同。`GET /v1/targets` 只枚举实际加载的网页，含 `instanceId,tabId,active,webContentsId,targetId`。先激活未加载的恢复页，再重新查询 target。现有 navigate/reload/F12 等操作作用于当前活跃网页。

URL 列表、顺序和活跃页写入实例配置；完整退出后只恢复活跃网页，其他网页选中后加载。未提交输入和网页内存仅在运行中切换时保留，不能跨进程恢复。普通 target=_blank 链接打开为网页标签，带独立窗口要求的登录弹窗维持原流程。

## 请求和结果

### 节点端口服务（当前源码）

通过 `POST /v1/actions` 调用，仍要求本机控制 API 的 Bearer 令牌：

| action | 参数 | 结果 |
| --- | --- | --- |
| `proxy-mode-set` | `mode: "instance"/"node"`、`confirmed:true`（有运行实例、检测或外部端口时必须） | 切换互斥模式，返回 `mode`、`changed`、`restarted`、`restartFailed` 和节点 `failed` 明细 |
| `node-ports-set` | `enabled: true/false`、`confirmed:true` | 兼容入口：true 切到共享模式，false 切回独立模式；不是单独关闭外部常驻引用 |
| `node-ports-sync` | 无 | 同步当前节点库并重试失败节点；服务需先开启 |
| `node-port-copy` | `sourceId`、`name`、`protocol: "http"/"socks5"` | 仅对真实运行的端口复制地址，返回 `copied` 与 `port` |
| `node-ports-copy` | 无 | 复制全部已运行节点地址，返回数量 |

控制界面 `snapshot` 的 `nodePorts` 包含 `mode`（instance/node）、`switching`、开关、共享进程数、监听端口数、同步状态及最近逐节点失败明细；`library[].nodes[].localProxy` 提供 `port`、`running`、`external`，不含节点配置或密码。`instances[].proxyPort` 可相同，不能把端口当作实例唯一身份。仍以实例 ID 和 CDP target 区分网页。

两种模式全局互斥；切换会取消检测、停止代理实例并回收旧模式代理后再启动新模式和恢复实例，直连实例保持运行。切回独立模式关闭全部共享节点端口，端口映射保留。未保存的网页输入可能丢失；失败会尝试恢复原模式。`restarted` 为已恢复的实例 ID，`restartFailed` 非空表示部分实例未恢复，应检查实例状态和网页 target。配置导出或其他配置任务期间拒绝切换；切换中拒绝新的实例和检测变更。订阅变更产生新端口时，运行实例仍沿用保存的旧配置与端口。端口只监听回环，不能作为公网代理；HTTP API 令牌不用于 mixed 代理端口。关闭千面后代理端口也关闭。

请求使用 `Authorization: Bearer <当前令牌>`，JSON 操作使用 `Content-Type: application/json`，请求体最多 128 KB。

| 情况 | 状态与结果 |
| --- | --- |
| 普通接口完成 | 200，`{"ok":true,"value":...}` |
| 创建接口完成 | 201，继续检查 value 的 `created`、`started` 和错误字段 |
| 缺少/错误令牌 | 401，`ok:false` |
| 参数或操作失败 | 400，`ok:false` 与 error |
| 未知接口 | 404，`ok:false` |

OPTIONS 预检不表示业务授权，CORS 不能代替令牌。`ok:true` 也不表示长任务全部完成：批量创建、检测、导出等需继续查询 snapshot、任务进度、targets、磁盘及最终文件。

## 通用动作分类

完整字段以 `ipc.cjs` 和对应 renderer 请求为准；下表不代替每个动作的确认和数据校验。

| 领域 | 已有动作举例 | 完成依据 |
| --- | --- | --- |
| 实例 | `create`、`rename`、`start`、`stop`、`remove`、`instance-notes`、`instance-autostart` | ID、实际状态、持久数据 |
| 环境 | `settings`、`fingerprint-preset`、`reset-environment`、`instance-reset-many` | 草稿/保存区别；重置后网站数据和新环境 |
| 代理 | `library-save`、`library-rename`、`library-remove`、`library-assign`、`library-assign-many`、`library-free-start`、`library-free-cancel` | 全局源与独立实例副本；免费节点任务看 snapshot 的 `freeNodes` |
| 检测 | `diagnostic-start`、`diagnostic-cancel`、`diagnostic-history`、`node-network-save` | 任务结果和网络设置作用范围 |
| 扩展 | `extension-import`、`extension-configure`、`extension-remove`、`extension-open`、`extension-refresh` | 确认范围和真实扩展功能 |
| 迁移 | `instance-export`、`instance-import-inspect`、`instance-import-commit` | 文件选择、归档复读校验与下游状态 |
| 日志/更新 | `runtime-output`、`export-logs`、`export-diagnostics`、`update-check`、`update-download`、`update-install` | 当前日志覆盖、校验与确认退出 |
| 浏览工具 | `toggle-devtools`、`navigate`、`audio-volume`、`audio-mute`、`quick-link-open` | 目标实例页面与 UI 跟随 |

扩展移除需 `confirmed:true` 和本次确认的 `instanceIds`；启用范围发生变化则拒绝，需重新盘点。专用 DELETE 不替用户弹出确认，调用者先获得明确删除授权。导入/导出/目录选择仍可能要求原生交互，API 不伪造已选文件。安装要求 `confirmed:true`。

`extension-configure` 仍需 `confirmed:true`。更改后自动恢复原先运行的目标实例，停止的实例保持停止；重复提交相同启用状态不重启。返回的 `value` 含 `id`、`extensionId`、`enabled`、`changed`、`stopped`、`restarted` 和 `restartFailed`；后两项分别是已恢复的实例名称列表与 `{id,name,error}` 失败列表。`ok:true` 可能表示配置已保存但恢复运行失败，必须继续检查 `restartFailed`、实例状态和网页 target。保存失败返回 `ok:false`，并尝试按原配置恢复；退出过程中不重新启动实例。网页会重建，未保存输入可能丢失。

## 精确选择网页 target

targets 返回 instanceId、instanceName、webContentsId、targetId、URL 和 title。多个实例可访问同一 URL，名称可变，停止/重建页面后 targetId 变化；按 URL 或序号不能可靠定位。

```js
// targets.value 来自已认证 GET /v1/targets；instanceId、cdpAddress 从当前连接状态取得。
const target = targets.value.find(x => x.instanceId === instanceId);
if (!target?.targetId) throw new Error('目标实例没有可用网页');
const browser = await chromium.connectOverCDP(cdpAddress);
let page;
for (const candidate of browser.contexts().flatMap(x => x.pages())) {
  const session = await candidate.context().newCDPSession(candidate);
  try {
    const info = await session.send('Target.getTargetInfo');
    if (info.targetInfo.targetId === target.targetId) page = candidate;
  } finally {
    await session.detach();
  }
  if (page) break;
}
if (!page) throw new Error('页面已变化，请重新查询 targets');
```

管理界面跟随通过实例 focus；网页 bringToFront 不等同于千面管理路由切换。HTTP API 令牌不同时保护原生 CDP；本机可访问调试端口的工具拥有较强页面控制能力。按需关闭外部控制并重启，以关闭 CDP。

## 诊断导出（v0.2.13 待发布构建）

`export-logs` 保持操作记录数组格式，界面名称为“导出操作记录”。`export-diagnostics` 通过原生保存框导出 `facet-diagnostics` v2 JSON；含跨重启输出、网络任务、检测历史和采集范围。返回条目计数和采集 warning。`runtime-output` 返回最新最多 1000 行，详细包最多 5000 行。API 不接受任意保存路径，返回取消不等于已生成文件。字段与限制见 [详细诊断](DIAGNOSTICS.md)。
