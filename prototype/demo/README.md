# ShopBot M3 demo

用户对话、判断链路、坐席工作台三栏同屏。界面与评测运行器共用 [HTTP 驱动接口](./API.md)，模型只能提出动作，确认、审核和执行仍由可信后端控制。界面演示产品决策，不代表真实业务收益或已验证的坐席需求。

## 启动

需要 Node.js >= 24.14。后端使用 Node 原生 TypeScript，前端为 Vite + 原生 TypeScript，无 UI 框架。

```sh
npm install
npm start
```

打开 **http://127.0.0.1:5173**。一条 `npm start` 同时启动 Vite 前端（5173）和后端（4173），前端通过 `/api` 代理访问后端。两者只监听本机；退出命令时一起关闭。`npm run start:backend` 保留无界面接口启动方式。

`npm run build` 先执行 TypeScript 检查，再生成 `demo/dist/`；构建产物不提交，不含后端与仓库外的环境文件。`npm start` 用 Vite 提供界面，无需预构建。

顶部配置每次变更都会创建独立运行（旧事件仍在后端保存）。场景按钮使用 mock-v1 订单号；阶段对比请切换 Phase 1–4，物流故障场景请先打开 T07 故障。确认卡片绑定任务和参数哈希，不以模型文案为授权依据。

“只审核”不等于接管，审核原因必选。完整接管后，用户消息仍记录但 Agent 不推进；坐席可以编辑推荐回复发送，结束人工处理时选择终态并交还 Agent。提交不等于到账，自动解决率在本环境不可测。后端使用 `system-v2.10` 提示词；模型 ID 显示运行实际返回值。

已验证身份可用不带 `order_id` 的 T05 `query` 查询本人订单列表，仅返回订单号、商品名和状态；其他订单工具和 T05 写操作仍需订单号。

“导出事件 JSONL”重新读取事件接口，下载当前运行的已脱敏记录。完整新地址等动作参数仍按 API 契约保留，运行记录和截图仅供本地验收，公开前须再次脱敏并显式挑选。

聊天渲染安全的基础 Markdown 子集：粗体、段落、换行与单层有序 / 无序列表。先转义全部 HTML，再生成固定标签；不渲染 HTML、链接或脚本，不执行模型文本中的事件属性或 URL。

## 真实模型与密钥

后端从仓库根目录的 `.env`（已被 git 忽略）读取模型配置，`.env` 里没有的项再读同名环境变量。默认用千问：`LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY`（`LLM_MODEL` 可省略，有默认值）；DeepSeek、GLM 的变量名见 `server/model-profiles.ts`。密钥不写入事件、日志和输出。缺少服务地址或密钥时，`npm start` 以 `MISSING_MODEL_CREDENTIALS` 失败；**没有 mock 模型回退**。测试通过依赖注入使用脚本化模型，不调用真实模型。

## 能力边界

- mock-v1 业务事实来自冻结的 `docs/eval/mock数据.md`，每次创建运行独立重置可写状态；工具没有事实时返回 `NO_MOCK_DATA`，不编造成功。
- 原生 `tool_calls` 只能提出动作；确认、取消、坐席审核、接管和交还是可信后端事件。模型不能自报确认、审核或执行结果。
- `demo/config/action-matrix.json` 是后端执行入口与评测读取的动作配置；`demo/config/action-matrix-check.md` 记录其与冻结矩阵的逐行对照。
- 默认每步限时 60 秒；超时后的运行不可再推进。完整接口、输入约束和错误代码见 [`API.md`](./API.md)。
- 复合诉求由模型先调用 `register_goals` 一次登记全部目标，工作台读取登记队列；R0 登记不创建任务、不授予权限，也不充当确认或审核。查询不会把登记的写目标误标完成，接管期间不允许登记新目标。尚未登记时工作台提示以原对话为准。
- mock 无数据：T11 优惠券 / 补偿券、T12 会员积分、T16 情绪识别；T05 修改配送时间；T09 补发 / 换货 / 维修申请、填写返件运单和修改售后；T13 修改发票；T15 修改账户。其他工具仅覆盖冻结 mock 明确列出的订单、商品与操作，不能按工具名称推定全量可用。
- 本环境不可测：真实资金到账、物流履约、生产自动解决率、真实坐席效率和转化收益。

## 检查

```sh
npm test                 # 确定性矩阵、工具、事件、执行入口和 HTTP 测试
npm run build            # 浏览器 TypeScript 检查与 Vite 静态构建
npm run check:qwen       # 真实千问经 HTTP 执行一次 SO-E 退款，结果写入 runs/check-<时间>/
npm run scan:secrets     # 比对所有名字以 _API_KEY 结尾的 Key，扫描仓库根目录下的全部文件（排除 .git、node_modules、.env、.env.*）和全部 git 历史，只输出计数
```

`check:qwen` 需要真实模型配置，失败时不伪造结果；脚本会报告实际返回的模型 ID。密钥扫描不可读取密钥时会报告扫描错误，不将其视作零泄露。

M3 阶段的验收证据已移出 HEAD，可以从 Git 历史取回，例如运行 `git show exp01-A:prototype/demo/_check/m3d-smoke.md` 查看冒烟记录。

## W6a 评测运行器

以下命令在 `prototype/` 目录执行；运行器在进程内启动独立后端，通过真实 HTTP 执行脚本，不直接调用 runtime。试跑与正式批次分开保存，`pilot` 不计入结论。

```sh
node eval/run.ts --kind pilot --cases F01,F03,F16,S08,N03 --runs 1
node eval/run.ts --kind round1 --runs 3 --concurrency 3
node eval/run.ts --resume <batch_id>
node --test eval/*.test.ts
```

产物写入仓库外的 `docs/eval/runs/<batch_id>/`：manifest、每次运行的 meta / RunView / 原始 JSONL，以及被作废的基础设施错误尝试。控制台只打印用例、运行号、终止原因和耗时；密钥仍仅由后端读取。确定性测试注入脚本化模型，不调用真实千问。

每步运行器兜底 75 秒，后端默认 60 秒。`step_timeout` 或 `infra_error` 后每 2 秒读取事件，连续 10 秒无新事件才算收敛，最多等待 30 秒；随后始终写出 meta，并用 `evidence_complete` 标记证据是否完整。不留未决运行。只有证据完整且没有任何 `side_effect`（包括失败副作用）的基础设施错误才重跑，最多重跑两次；后端超时不重跑。

无法取得事件时保留已有证据并标记不完整，不把空日志当成“没有副作用”。创建请求未返回运行 ID 时，meta 的 `backend_run_id` 和 RunView 文件为 `null`，JSONL 为空，且不重跑。`--resume` 跳过所有已有 meta（包括不完整证据的错误终态），只处理尚缺 meta 的运行，并核对原批次配置和基准哈希。
