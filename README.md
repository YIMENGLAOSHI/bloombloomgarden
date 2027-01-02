# 千界花园 · Kimi 专用无界面研究工程


> [!NOTE]
> **📌 仓库状态** · 🟢 活跃 · `TypeScript` · 最近推送 2026-12-25 · 提交历史见 [commits](https://github.com/YIMENGLAOSHI/bloombloomgarden/commits/main) · **工程枢纽与生态**
> 🏠 [账户主页](https://github.com/YIMENGLAOSHI) ｜ 🗂 [全目录 garden-index](https://github.com/YIMENGLAOSHI/garden-index) ｜ 📜 [运营登记 garden-registry](https://github.com/YIMENGLAOSHI/garden-registry)

千界花园是一套由 Kimi 驱动的研究与工程控制系统：Next 研究 API + Express 编排后端 + 同一 Kimi 集群执行层。页面、Vite 前端和 Electron 已移除，研究对象、群组、任务、工作流、知识库、验证与审计能力保留。

**完整手册：[Kimi 专用无界面研究使用手册](docs/KIMI_HEADLESS_RESEARCH_GUIDE.md)**

## 核心边界

- 花园负责研究任务、角色、数据、工作流、证据和审计；
- Kimi 集群只负责同 Provider 下的节点、并发、负载、熔断、退避和流式执行；
- `KIMI_API_KEY` 只用于模型调用，`GARDEN_AGENT_TOKEN` 只用于授权调用花园；
- 文本解析不是 Lean 编译，零 sorry 不是完整证明，LLM 评议不是独立证明；
- 操作数量、论文数量和生成速度不作为科研真实性指标。
- 证据记录格式见 [YIMENGLAOSHI/evidence-schema](https://github.com/YIMENGLAOSHI/evidence-schema)。

## 安装与启动

```powershell
npx --yes bun install --frozen-lockfile
npm --prefix backend ci
```

复制 `.env.example` 为 `.env`，填写 `KIMI_API_KEY` 和独立生成的 `GARDEN_AGENT_TOKEN`。需要同步 Lean 文件时另设 `TOE_SYLVA_PATH`。

同时启动两个无界面服务：

```powershell
npm run dev -- --port 7100
```

- Next 研究 API：`http://localhost:7100`
- Express 编排后端：`http://127.0.0.1:3001`

生产启动分别使用 `npm start`（Next standalone）和 `npm --prefix backend run start`。生产环境必须另行配置 `GARDEN_BACKEND_URL`、数据库和 Agent 凭据。

## Kimi 控制入口

`GET /api/kimi-control` 返回由真实源码生成的操作目录；同一目录也生成到 `openapi.yaml` 的 `x-kimi-operation-catalog` 扩展。执行门按服务端风险级别区分普通读取、敏感读取、写入和危险操作；写入需要 `confirm: true`，敏感读取与危险操作还需要绑定一次性审批。审计记录审批主体、风险级别、授权消费状态和请求 ID，不记录签名或请求正文。

```powershell
$headers = @{ Authorization = "Bearer $env:GARDEN_AGENT_TOKEN" }
Invoke-RestMethod -Uri "http://localhost:7100/api/kimi-control" -Headers $headers
```

`POST /api/kimi-agent` 允许 Kimi 通过 `garden_catalog` 和 `garden_invoke` 两个元工具发现并调用功能。默认 `allowWrites=false`，模型不能自行提升写权限。高风险审批使用 `GARDEN_APPROVAL_SECRET` 签名，密钥只应配置在服务端和可信审批签发方。

## Kimi 集群

`KIMI_CLUSTER_NODES` 支持同 Provider 的多密钥、多端点和不同并发上限；每项使用 `apiKeyEnv` 引用环境变量，不在 JSON 中内嵌密钥。相同账户的多个密钥不意味着配额必然增加。

- 429 指数退避并允许节点故障切换；
- 400 不重试，全部熔断时不强行请求；
- 配置存在不等于健康，主动健康检查才调用真实模型；
- 正文与 `reasoning_content` 分离；
- 其他供应商不再作为隐式 fallback。

详见手册的集群配置与协作纪律。

## 验证

```powershell
npm test
npm run lint
node node_modules/typescript/bin/tsc --noEmit
npm run build
npm --prefix backend run test:unit
npm --prefix backend run build
```

本次实测：根平台 113 项单元测试、后端集群 12 项单元测试通过；根平台与后端 lint 均为 0 错误、0 警告，TypeScript 检查、Next standalone 构建和 Express 构建均通过。实时 API 集成脚本及其他端到端场景不据此视为已验证。

操作目录由 `node scripts/generate-kimi-operations.mjs` 生成，当前为 457 个操作。该数字只表示已登记路由，不表示全部已端到端验证。

## 安全与数据

- `dev.db`、`.env*` 和审计输出不进入 Git 或 Docker 构建上下文；
- `db:push` 不再默认接受数据丢失；只有明确选择 `db:push:unsafe` 才允许；
- 生产数据库迁移必须单独审查，历史 Agent 的其他供应商密钥由专门迁移清理；
- 高风险写入、发布、部署和模型训练需要独立验收，不由单元测试代替。

## 任务感知组织内核

- [任务—组织方式使用手册](docs/ORGANIZATION_PLAYBOOK.md)：九类任务、七种蜂群、七类架构补丁及其验收边界。
- [组织方案界面接入契约](docs/ORGANIZATION_UI_CONTRACT.md)：无模型预览、群聊事件、运行记录与高风险批准。
- [设计说明](docs/superpowers/specs/2026-11-24-task-aware-organization-design.md) 与 [实施计划](docs/superpowers/plans/2026-11-24-task-aware-organization.md)。

预览接口不调用模型；投票不代替证明；失败、缺证据和不收敛均不作为成功。当前分支交付 API 与界面契约，不宣称已实现新的前端页面。

## License

MIT，见 [LICENSE](LICENSE)。

## 🔗 关联项目（千界花园）

| 项目 | 关系 |
|---|---|
| [garden-index](https://github.com/YIMENGLAOSHI/garden-index) | 总目录 |
| [garden-registry](https://github.com/YIMENGLAOSHI/garden-registry) | 运营登记 |

**完整目录**：[garden-index](https://github.com/YIMENGLAOSHI/garden-index)

---

**跨线连接层**：[映射表](https://github.com/YIMENGLAOSHI/garden-crosswalk) · [领域模板](https://github.com/YIMENGLAOSHI/garden-templates) · [端到端演示](https://github.com/YIMENGLAOSHI/garden-demo) · [总索引](https://github.com/YIMENGLAOSHI/garden-index)

| [bloom-scores](https://github.com/YIMENGLAOSHI/bloom-scores) | 十四套件乐谱发布仓（与 score-universal-ir 来源闭环） |
