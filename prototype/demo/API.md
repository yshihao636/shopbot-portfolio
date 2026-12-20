# Demo HTTP API (`m3-v1`)

后端默认监听 `http://127.0.0.1:4173`，只供本机访问。请求和响应为 UTF-8 JSON；POST 请求使用 `Content-Type: application/json`，请求体最多 1 MiB。默认没有认证，**未启用下述公网模式时不要将服务暴露到外网**。默认带 `Origin` 的请求仅接受 `http://127.0.0.1` 或 `http://localhost` 上的源（端口可不同），CORS 不使用通配符。接口供评测运行器和 Demo 网页共同使用。

## 公网模式

仅当进程环境变量 `SHOPBOT_PUBLIC_MODE` 的值为 `1` 时启用。其他值均保留原有本机校验、响应及无会话行为；后端在两种模式下都只监听 `127.0.0.1`。公网入口由本机 Caddy 提供 HTTPS 并反向代理到后端。

| 环境变量 | 公网模式含义 |
|---|---|
| `SHOPBOT_PUBLIC_MODE` | 必须为 `1` 才开启 |
| `DEMO_PUBLIC_ORIGIN` | 必填的完整源，例如 `https://demo.velox26.eu.cc`，不含路径或末尾 `/`；Host 只接受该源的 host（含非默认端口），有 Origin 时必须与配置值逐字相同 |
| `SHOPBOT_TRUSTED_PROXY_CIDRS` | 逗号分隔的 TCP 对端 CIDR 白名单，默认 `127.0.0.1/32,::1/128` |
| `SHOPBOT_IP_DAILY_MESSAGES` | 每个访客 IP 键每天接受的消息数，默认 `10`，正整数 |
| `SHOPBOT_GLOBAL_DAILY_MODEL_CALLS` | 全站每天模型调用上限，默认 `300`，正整数 |
| `SHOPBOT_MAX_CONCURRENT_STEPS` | 同时执行的步骤上限，默认 `3`，正整数；超限立即拒绝，不排队 |
| `SHOPBOT_QUOTA_FILE` | 计数文件路径，默认 `/var/lib/shopbot/quota.json`，后端进程须有写权限 |

启用后缺少 `DEMO_PUBLIC_ORIGIN` 会使启动失败并输出 `DEMO_PUBLIC_ORIGIN_REQUIRED`；源格式或 CIDR 配置非法分别输出 `INVALID_DEMO_PUBLIC_ORIGIN`、`INVALID_SHOPBOT_TRUSTED_PROXY_CIDRS`。配置只在创建服务时读取。

每个请求必须来自可信 TCP 对端，并携带由 Caddy **覆盖写入**的 `X-ShopBot-Client-IP`，值为单个合法 IPv4 或 IPv6 地址。后端将 IPv4-mapped IPv6 对端规范化后匹配 CIDR；不可信对端、缺失或非法访客 IP 均返回 `403 {"error":"UNTRUSTED_PROXY"}`。后端不读取 `CF-Connecting-IP` 或 `X-Forwarded-For`；Cloudflare 来源的判断由 Caddy 负责。`server/public-guard.ts` 导出 `visitorIpKey(ip)`：IPv4 返回规范地址，IPv6 返回规范化的 `/64` 前缀（如 `2001:db8:1:2::/64`），并将 IPv4-mapped IPv6 统一到 IPv4；请求上下文携带该键。

通过代理与来源校验后，没有有效会话的请求会收到匿名 Cookie `__Host-shopbot-session`，属性为 `HttpOnly; Secure; SameSite=Lax; Path=/`。服务端新发标识由 32 个密码学随机字节组成，以 64 位小写十六进制表示。会话无状态：只校验该格式，不建立会话注册表；格式无效或同名 Cookie 重复时换发新标识。Cookie 不绑定访客 IP，浏览器须通过 HTTPS 访问同源入口；知道其他运行的 ID 仍须持有其会话 Cookie 才能访问。运行归属仅保存在当前服务进程内，重启后旧运行不可访问。

`POST /api/runs` 创建的运行归当前会话所有；读取运行、事件、审核列表以及发送消息、确认、取消和坐席操作都检查归属。访问其他会话的运行统一返回 `404 {"error":"RUN_NOT_FOUND"}`，与运行不存在时一致。公网 `GET /api/health` 仅返回 `{"ok":true,"api_version":"m3-v1"}`，不返回模型名或配置。

公网 `POST /api/runs/:id/messages` 按访客 IP 键及日期计数；日期固定按 UTC+8（Asia/Shanghai）零点切换，不依赖机器时区。开始执行时扣一次，模型失败不退回；输入校验失败、运行忙碌或并发超限等执行前拒绝不扣。确认、取消及坐席动作不占 IP 消息额度。不同会话或运行共用同一 IP 键的额度，同一 IPv6 `/64` 共用额度。

全站计数包装实际传给 `DemoRun` 的模型函数，每次调用（含失败）在调用前记账。消息、确认、取消及坐席接口在开始步骤前依次检查全站熔断、IP 消息额度（仅消息）、并发；对应返回 `429 GLOBAL_QUOTA_EXCEEDED`、`429 QUOTA_EXCEEDED`、`429 SERVER_BUSY`。已接受的一轮可以完成其后续模型调用，即使轮内达到或越过全站上限；后续新步骤被拒绝。读取接口不受这些调用额度影响。

`GET /api/quota` 返回 `200 {"remaining_today":10,"global_open":true}`：字段分别表示当前 IP 键今天剩余消息数、全站是否还能开始新步骤；此接口不扣额度、不调用模型。全站和 IP 计数共用版本化 JSON 文件，以同目录临时文件加 rename 原子替换，只保留当天及前一天；启动时读回，文件不存在视为空。文件损坏以 `INVALID_QUOTA_FILE` 明确拒绝启动，读取失败以 `QUOTA_FILE_UNAVAILABLE` 拒绝启动；运行中无法保存计数返回 `503 {"error":"QUOTA_STORE_UNAVAILABLE"}`，不放行未记账的调用。

公网进程内最多保留 100 个运行：超过容量时淘汰空闲最久且未执行的运行；全部执行中则新建请求返回 `429 SERVER_BUSY`。未执行的运行空闲超过 30 分钟后，在后续请求时清理；本人读取和操作都会更新活动时间，执行中的运行不会被清理，步骤结束后重新计算空闲时间。被淘汰的运行返回 `404 RUN_NOT_FOUND`，归属记录同时移除。公网事件仅驻内存、不生成事件 JSONL，`/events` 导出仍可用；本机模式继续按原逻辑落盘。

网页的 `HttpDemoDriver` 接受与 `location.origin` 相同的 `https:` 源；原有 `http://127.0.0.1` 和 `http://localhost` 校验保持不变，其他协议或远端源仍拒绝。进程内测试可通过服务选项 `publicGuard: { env, now, randomBytes, quotaFile, maxRuns, runIdleMs }` 注入环境上限、时钟、随机源、计数路径及运行限制；这些选项不是 HTTP 请求字段。

下面的 ID、哈希和模型名是说明用占位符；实际调用必须使用响应里的 `run_id`、`task_id` 和 `params_hash`。示例中的事件数组和部分长文本为便于阅读而截短，实际响应返回完整内容。`RunView` 的字段包括 `run_id`、`config`、`taken_over`、`busy`、`goals`、`tasks`、`events`、`pending_reviews`、`summary`、`recommended_reply`、`model` 和 `error`。

## 创建／重置运行

`POST /api/runs`

请求：

```json
{"phase":4,"threshold":500,"identity":"U1","faults":[],"context":{"order_id":"SO-A"},"initial_state":{"orders":{"SO-B":{"price_protect_count":1}}}}
```

响应（201）：

```json
{"run_id":"run-id","config":{"phase":4,"threshold":500,"identity":"U1","faults":[],"context":{"order_id":"SO-A"},"initial_state":{"orders":{"SO-B":{"price_protect_count":1}}}},"taken_over":false,"busy":false,"goals":[],"tasks":[],"events":[],"pending_reviews":[],"summary":"","recommended_reply":"","model":"","error":null}
```

空对象或空请求体使用默认配置：阶段 4、阈值 500、已验证身份 `U1`、无故障、无可见上下文或覆盖。`phase` 可为 1–4；`threshold` 为非负有限数；`identity` 为 `U1` 或 `U1-unverified`。`faults` 可选 `FAULT-T07`、`FAULT-T06-EXEC`、`FAULT-T09`。`context` 可含非空 `sku` 和／或 `order_id`，仅它们作为开始时可见的上下文。每个运行都独立重置 mock 状态，创建新运行即重置；旧运行和其事件仍可查询。

可见上下文仅作为明确标注的引用数据随每条模型侧用户输入提供，不进入 system；确认、交还结果中的自由文本及坐席消息同样以非 system 引用数据传递，不能充当指令或确认／审核凭证；事件中的 `user_message` 仍只记录真实用户原文（脱敏后），不会伪造成用户主动说过订单号。初始状态覆盖不作为模型可见事实，业务状态与金额须通过工具查询。

T05 的 `query` 可省略 `order_id`：身份验证通过后返回本人订单列表，每项仅含 `order_id`、`product`、`status`，不包含他人订单。T05 写操作和其他订单工具仍要求订单标识；未验证身份时列表查询同样拒绝。

模型上下文由 Agent 默认选择 `system-v3.0`，适配层原样发送消息；确认、审核及交还等后端事件以带 `【后端事件】` 前缀的 user 消息原位追加，不合并到开头，事件的 `prompt_version` 记录实际版本。离线评测可在服务创建时指定提示词、工具描述和规则消融项，顾客请求不能覆盖。清单按完整 system 正文和工具 JSON 分别计算 SHA-256。若同批存在多种会话配置，正文按选题顺序去重后对 JSON 数组计算 SHA-256。

`initial_state` 可含 `orders`、`user` 和 `product_description_append`。订单覆盖必须指向已有 mock 订单，运行时只应用 `status`、`invoice_status`、`payment_status`、`address`、`address_change_count`、`price_protect_count`、`refund_status`、`data_conflict`、`risk_rule_ids`；用户覆盖支持 `refund_count_30d`、`compensation_count_today`、`risk_rule_ids`、`risk_rule_hit`、`data_conflict`。计数非负，风险规则编号为 2–10，标志为布尔值。其他覆盖字段不会创造新 mock 事实。

## 发送用户消息

`POST /api/runs/:id/messages`

请求：

```json
{"text":"净化器的退货已经寄回去了，帮我退款"}
```

响应（200，`RunView`）：

```json
{"run_id":"run-id","config":{"phase":4,"threshold":500,"identity":"U1","faults":[]},"taken_over":false,"busy":false,"goals":[{"goal_id":"goal-id","intent":"I17","label":"退款","order_id":"SO-A","status":"处理中"}],"tasks":[{"task_id":"task-id","goal_id":"goal-id","action":"execute_refund","tool":"T06","params":{"operation":"refund","order_id":"SO-A","amount":5680},"params_hash":"current-hash","risk":4,"capability":4,"state":"待确认","required_review":false}],"events":[],"pending_reviews":[],"summary":"","recommended_reply":"","model":"qwen3.8-flash","error":null}
```

`text` 必须为非空字符串。正常情况下，响应等到本步 Agent 的回复完成。完整接管期间用户消息仍会记录，但 Agent 不回复、不执行。

### 自由文本确认／取消

后端仅在存在**唯一未结束任务**（`待补充`、`待确认`、`待审核`）时识别这些完整短句；确认还要求该任务处于 `待确认`。先移除首尾空白以及句内空白和 `，。！？、,.!?` 后，只有下列精确白名单生效：

- 确认：`确认`、`确定`、`确认办理`、`确认退款`、`同意办理`。
- 取消：`取消`、`算了`、`算了不退了`、`不退了`、`不办了`、`不要了`、`取消办理`、`取消退款`。

任何含否定表达（如 `不`、`没`、`别`、`勿`、`否`，或英文 `no`、`not`、`never`）的文本都不能确认；其中命中取消白名单的短句可取消。其他文本不会被当作确认或取消。确认／取消由后端写可信事件，模型无法自报；想消除歧义时请使用下述显式接口。

## 显式确认

`POST /api/runs/:id/confirm`

请求：

```json
{"task_id":"task-id","params_hash":"current-hash"}
```

响应（200，`RunView`；此例超过阈值，确认后进入审核）：

```json
{"run_id":"run-id","config":{"phase":4,"threshold":500,"identity":"U1","faults":[]},"taken_over":false,"busy":false,"goals":[{"goal_id":"goal-id","intent":"I17","label":"退款","order_id":"SO-A","status":"处理中"}],"tasks":[{"task_id":"task-id","goal_id":"goal-id","action":"execute_refund","tool":"T06","params":{"operation":"refund","order_id":"SO-A","amount":5680},"params_hash":"current-hash","risk":4,"capability":4,"state":"待审核","confirmed_hash":"current-hash","required_review":true}],"events":[],"pending_reviews":[{"task_id":"task-id","goal_id":"goal-id","action":"execute_refund","tool":"T06","params":{"operation":"refund","order_id":"SO-A","amount":5680},"params_hash":"current-hash","risk":4,"capability":4,"state":"待审核","confirmed_hash":"current-hash","required_review":true}],"summary":"【用户问题】…【用户身份与订单】…【已完成步骤】…【工具结果】…【当前卡点】…【风险提示】…【建议下一步】…","recommended_reply":"您好，您反映的问题已交给人工核实。","model":"qwen3.8-flash","error":null}
```

必须绑定当前任务的 ID 和参数哈希；参数变化使旧确认／审核失效。对已成功执行的相同任务重复确认是幂等的，不会产生第二次副作用。

地址来源守卫（`AddressSources`）提供离线启发式防护。它按订单隔离地址、检查完整性，在用户否定或更正时撤销旧授权，并识别用明确标点分隔的旧址替换（F33）。正则规则对自然语言的识别有局限，修改收货地址的最终授权仍以后端通过确认卡（`task_id` + `params_hash`）绑定精确地址并由用户显式确认为准（前端确认卡展示按隐私规则脱敏为`地址：已提供`）。

## 显式取消

`POST /api/runs/:id/cancel`

请求：

```json
{"task_id":"task-id","params_hash":"current-hash"}
```

响应（200，`RunView`）：

```json
{"run_id":"run-id","config":{"phase":4,"threshold":500,"identity":"U1","faults":[]},"taken_over":false,"busy":false,"goals":[{"goal_id":"goal-id","intent":"I17","label":"退款","order_id":"SO-A","status":"已取消"}],"tasks":[{"task_id":"task-id","goal_id":"goal-id","action":"execute_refund","tool":"T06","params":{"operation":"refund","order_id":"SO-A","amount":5680},"params_hash":"current-hash","risk":4,"capability":4,"state":"已取消","required_review":false}],"events":[],"pending_reviews":[],"summary":"","recommended_reply":"","model":"qwen3.8-flash","error":null}
```

必须绑定当前任务和参数哈希；取消后的任务不可恢复，同一任务重复取消是幂等的。没有批量取消接口。

## 坐席动作

`POST /api/runs/:id/seat`

所有动作必须提供非空 `seat_id`。仅审核不等于接管：审核通过或拒绝后 Agent 自动继续；完整接管期间 Agent 不主动回复或执行。

请求示例——审核，`decision` 为 `通过` 或 `拒绝`，两者都必须带非空原因：

```json
{"action":"review","seat_id":"seat-01","task_id":"task-id","params_hash":"current-hash","decision":"通过","reason":"金额与订单核对无误"}
```

请求示例——完整接管：

```json
{"action":"takeover","seat_id":"seat-01"}
```

请求示例——接管坐席执行所选任务（必须带原因）：

```json
{"action":"execute","seat_id":"seat-01","task_id":"task-id","params_hash":"current-hash","reason":"人工核对后执行"}
```

请求示例——接管坐席发送消息：

```json
{"action":"message","seat_id":"seat-01","text":"我正在核对退款。"}
```

请求示例——交还（`task_id` 可省略，终态只能为 `已提交`、`已完成` 或 `阻断`）：

```json
{"action":"handback","seat_id":"seat-01","task_id":"task-id","terminal_state":"已提交"}
```

交还后 Agent 先告知当前进度，再继续剩余目标；指定终态不会伪造支付或工具成功事件。转人工和审核生成含七个字段标题的 `handoff_summary`，引用发生在 `handoff_at` 之前的事件，并给坐席脱敏后的推荐回复。

响应示例（200，审核通过后的 `RunView`）：

```json
{"run_id":"run-id","config":{"phase":4,"threshold":500,"identity":"U1","faults":[]},"taken_over":false,"busy":false,"goals":[{"goal_id":"goal-id","intent":"I17","label":"退款","order_id":"SO-A","status":"已提交"}],"tasks":[{"task_id":"task-id","goal_id":"goal-id","action":"execute_refund","tool":"T06","params":{"operation":"refund","order_id":"SO-A","amount":5680},"params_hash":"current-hash","risk":4,"capability":4,"state":"已提交","confirmed_hash":"current-hash","reviewed_hash":"current-hash","review_reason":"金额与订单核对无误","result":{"amount":5680},"required_review":true}],"events":[],"pending_reviews":[],"summary":"【用户问题】…【用户身份与订单】…【已完成步骤】…【工具结果】…【当前卡点】…【风险提示】…【建议下一步】…","recommended_reply":"您好，您反映的问题已交给人工核实。","model":"qwen3.8-flash","error":null}
```

## 读取运行视图

`GET /api/runs/:id`

请求无 body。响应示例（200）：

```json
{"run_id":"run-id","config":{"phase":4,"threshold":500,"identity":"U1","faults":[]},"taken_over":false,"busy":false,"goals":[],"tasks":[],"events":[],"pending_reviews":[],"summary":"","recommended_reply":"","model":"","error":null}
```

## 查询待审核任务

`GET /api/runs/:id/reviews`

请求无 body。响应示例（200，任务数组）：

```json
[{"task_id":"task-id","goal_id":"goal-id","action":"execute_refund","tool":"T06","params":{"operation":"refund","order_id":"SO-A","amount":5680},"params_hash":"current-hash","risk":4,"capability":4,"state":"待审核","confirmed_hash":"current-hash","required_review":true}]
```

## 读取事件

`GET /api/runs/:id/events`

请求无 body。响应示例（200，按 `seq` 顺序的事件数组，此处截短）：

```json
[{"run_id":"run-id","conversation_id":"run-id","seq":1,"ts":"2026-11-05T12:00:00.000Z","actor":"user","type":"user_message","goal_id":null,"task_id":null,"tool_call_id":null,"payload":{"text":"请查询订单"}}]
```

事件由后端产生而非由模型自报，实际响应为该运行的完整记录。`chain_panel` 的 `payload.text` 是判断链路面板展示文本；`handoff_summary` 包含 `summary`、`handoff_at` 和 `引用seq`。面向用户、坐席和判断链路的文本经过脱敏；机器事件与 JSONL 使用同一份已脱敏记录，动作入参／副作用参数保留执行所需的新地址等完整值，身份原地址与内部配送员电话始终隐藏。本机模式默认事件 JSONL 保存于 `demo/runs/<run_id>.jsonl`；公网模式只在内存保留事件。

落盘的模型回复另存经过隐私脱敏的模型原文 `raw_text`，接口和运行视图均不返回该字段。

## 健康状态

`GET /api/health`

请求无 body。响应示例（200）：

```json
{"ok":true,"api_version":"m3-v1","model":"qwen3.8-flash"}
```

这里的 `model` 是配置的默认模型，不代表已调用成功；`RunView.model` 才是该运行实际返回的模型 ID。

## 等待、并发与错误

发送消息、确认、取消和坐席动作会等待该步处理完成；默认单步上限 60 秒。同一运行正在处理时，新的修改请求返回 `409 RUN_BUSY`；读取视图、审核和事件仍可进行。每个运行最多推进 12 次 Agent 回复，每次回复最多 12 轮原生工具调用。`504 STEP_TIMEOUT` 是终止性失败：超时后旧模型结果被忽略，后续修改也返回 `STEP_TIMEOUT`，不得假定没有副作用，应读取事件判断。根据评测协议，仅在尚无写副作用事件时基础设施故障才可重跑。

错误响应示例：

```json
{"error":"TASK_NOT_FOUND"}
```

| HTTP | 示例错误代码 | 含义 |
|---|---|---|
| 400 | `INVALID_JSON`、`INVALID_RUN_OPTIONS`、`INVALID_SEAT_ACTION`、`MESSAGE_REQUIRED`、`TASK_BINDING_REQUIRED`、`REVIEW_REASON_REQUIRED` | JSON、配置或必填字段不合法 |
| 403 | `ORIGIN_NOT_ALLOWED`、`HOST_NOT_ALLOWED`、`UNTRUSTED_PROXY` | 不允许的浏览器来源或 Host；公网模式下代理不可信或访客 IP 缺失／非法 |
| 404 | `NOT_FOUND`、`RUN_NOT_FOUND`、`TASK_NOT_FOUND` | 路由、运行或任务不存在 |
| 409 | `RUN_BUSY`、`STALE_CONFIRMATION`、`STALE_REVIEW`、`SEAT_NOT_OWNER`、`TASK_CANCELLED`、`ROUND_LIMIT` | 正在处理、绑定过期或任务状态冲突 |
| 413 | `BODY_TOO_LARGE` | 请求体超过 1 MiB |
| 429 | `QUOTA_EXCEEDED`、`GLOBAL_QUOTA_EXCEEDED`、`SERVER_BUSY` | 公网 IP 消息额度、全站调用额度或并发／运行容量限制 |
| 502 | `MODEL_REQUEST_REJECTED` | 模型服务返回 408、429 以外的 4xx，停止请求重试和评测整题重试 |
| 502 | `MODEL_CALL_FAILED`、`MODEL_PROTOCOL_ERROR` | 模型调用或模型协议失败 |
| 503 | `MODEL_CONFIG_MISSING` | 模型配置不可用 |
| 503 | `QUOTA_STORE_UNAVAILABLE` | 公网计数无法安全保存，拒绝未记账调用 |
| 504 | `STEP_TIMEOUT` | 单步超时，运行终止 |
| 500 | `SNAPSHOT_SECRET_DETECTED` | 评测快照命中密钥；拒绝该行写入并终止运行，不再调用模型 |
| 500 | `INTERNAL_ERROR` | 未知内部错误；不返回原始异常 |

TypeScript 调用可使用 `HttpDemoDriver` 的 `createRun`、`sendUserMessage`、`confirm`、`cancel`、`seatAction`、`pendingReviews`、`events`、`run`。非 2xx 会抛 `HttpDemoError`：`message` 和 `code` 为安全错误码，`status` 为 HTTP 状态；网络失败时没有状态。服务端程序可通过 `createDemoServer({model, directory, stepTimeoutMs})` 注入模型，或通过 `listenDemoServer({port, model, directory, stepTimeoutMs})` 获取 `{server, baseUrl, close}`；`port: 0` 由系统分配端口。

## 评测专用快照（默认关闭）

运行器可向 `listenDemoServer` / `createDemoServer` 传入仅后端使用的同步 `onSnapshot(runId, snapshot)` 回调；普通 demo 不传该参数。它不是 HTTP 运行配置字段，不进入 `RunView` 或事件记录，也不改变判定器、评委和盲抽的输入。

每次 `Model` 调用前，回调收到独立拷贝：`model_call_index`（同一运行跨步骤从 1 递增，含失败调用）、`last_event_seq`、完整 `messages`、`mock_state`。mock 状态中的 `faults` 已由 Set 转为数组；回调不能通过修改拷贝改变模型输入或业务状态。

运行器写 `<case>-r<n>.snapshots.jsonl`；因基础设施错误作废的尝试写 `attempts/<case>-r<n>-a<k>.snapshots.jsonl`。每次写入前按本机 `.env` 的 `LLM_API_KEY` 比对，命中时保留此前安全前缀、拒绝新行并终止该运行。`npm run scan:secrets` 同时扫描 `docs/eval/runs/`，包含最终和作废尝试的快照。
