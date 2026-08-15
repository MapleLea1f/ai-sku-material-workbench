# 真实图像 API 接入指南

当前安装包默认使用本地模拟器，并提供两种真实图像调用方式：

- **API Key 直连**：调用任意 OpenAI 兼容服务（例如 OpenAI 官方 `https://api.openai.com/v1` 或第三方兼容网关）。在设置中手工填写完整接口地址并选择该地址的调用方式（`edits` multipart 或 `responses` JSON），还可填写一个可选的降级接口地址；主接口失败时自动改用降级接口。
- **ChatGPT 账号**：应用内置 openai-oauth 本地代理（默认 `http://127.0.0.1:10531/v1`）。首次用 ChatGPT 账号在浏览器完成 OAuth 登录一次，之后自动复用并刷新令牌；应用不接触账号密码。

两种真实模式统一按 OpenAI 接口文档调用：`/responses` 使用 Responses 图像生成工具（`tools:[{type:"image_generation"}]`，输入为 `role:"user"` 消息与 `input_image`），`/images/edits` 使用 multipart 编辑接口。接口地址与其调用方式（`edits` / `responses`）均由用户在设置中显式指定；主接口失败后按顺序尝试手工配置的降级接口。未配置或切回模拟器时，不会调用外部服务。

## 现有代码位置

| 目的 | 位置 | 说明 |
| --- | --- | --- |
| 提供方统一契约 | `src/main/provider.ts` 的 `ImageGenerationProvider` | 必须实现 `submit`、`getStatus`、`cancel`。 |
| Images 编辑适配器 | `src/main/images-edits-provider.ts` | API Key 与 ChatGPT 两种模式共用；按配置的协议选择 `/responses`（JSON）或 `/images/edits`（multipart），主接口失败后尝试降级接口，读取 Base64 或下载 URL 结果。 |
| 本机加密配置 | `src/main/provider-config.ts` | API Key 使用 Electron `safeStorage` 加密；ChatGPT 模式不保存账密，OAuth 令牌文件路径由 `chatgptAuthFilePath()` 提供。 |
| ChatGPT 代理管理器 | `src/main/chatgpt-proxy.ts` | 在主进程内启动/复用 openai-oauth 服务器，提供登录、退出、状态查询。 |
| 任务调用提供方 | `src/main/workbench-service.ts` 的 `refreshImageProvider` | 按 `simulated` / `apikey` / `chatgpt` 三种模式选择提供方；ChatGPT 模式在代理就绪时才切到真实提供方。 |
| 固定输入数据 | `src/main/workbench-service.ts` 的 `processRender` | 将基准图、目标膜色参考图、冻结提示词、关联 ID 和本地输出路径传给提供方。 |
| 主进程 IPC 白名单 | `src/main/index.ts` | 保存配置、读取状态、登录/登出与连通性测试的受控 IPC。 |
| 设置页面 | `src/renderer/main.tsx` 的 `Settings` | 模式切换、字段与登录状态；绝不把原始 Key 返回渲染进程。 |

## 使用 API Key 直连

1. 在“设置 → 图像生成服务”选择“API Key 直连”。
2. 填写主接口地址（完整的 `/responses` 或 `/images/edits` 地址均可，接口地址不固定、网关常变更时可直接填最新地址），并选择主接口参数类型（`edits`：multipart 图片编辑；`responses`：JSON 图像工具）；如需容错可再填一个降级接口地址并选择其参数类型（可留空）。填写模型（默认 `gpt-image-2`）与 API Key，点击“保存并启用”。
3. 点击“测试真实生成”，使用临时素材提交一次真实编辑，成功后立即删除测试素材与结果；失败时显示脱敏后的 HTTP、模型或服务错误。
4. 测试成功后，新创建或重跑的渲染项会把输入图片（场景图或标准产品图、膜色参考图，必要时附加一张产品细节图）与冻结提示词一起提交；按设置的协议走 `/responses` JSON 或 `/images/edits` multipart，主接口失败时自动改用降级接口。

## 使用 ChatGPT 账号

1. 在“设置 → 图像生成服务”选择“ChatGPT 账号”，模型默认 `gpt-image-2`，点击“保存并启用”。
2. 点击“登录 ChatGPT 账号”，应用会打开系统浏览器完成 OAuth 授权，用你的 ChatGPT 账号登录一次。令牌写入应用用户数据目录下的 `chatgpt-auth.json`，不依赖 `~/.codex` 是否存在。
3. 登录成功后，本地代理自动在 `127.0.0.1:10531` 就绪；点击“测试真实生成”验证图片编辑链路。
4. 之后每次调用无需再次登录；令牌过期时 openai-oauth 会自动刷新。可在设置中随时“退出登录”并清除本地令牌。

> 风险提示：openai-oauth 属于对网页版服务的逆向使用，非 OpenAI 官方支持，存在违反服务条款导致账号封禁的风险。请使用自己的账号并自行评估。

## 任务并发与失败恢复

- 本机队列最多同时执行 2 张渲染图。无论它们来自同一个任务还是多个任务，其他图片会保持“排队中”，并在任一工作者完成后自动接续。
- 每张图独立调用服务、写入独立版本目录并独立失败；单张失败、限流或超时不会阻塞后续图片。服务返回 408、429、502、503、504 时会在总超时内进行有限重试。
- 一次调用最多等待 2 分钟；超过时该版本会明确标记为失败并显示原因，可用“重跑为新版本”重新提交。
- “全部完成”表示队列已处理完；是否每张都成功仍取决于模型的图像编辑能力、图片限制、账户额度和服务端速率限制。应先通过“测试真实生成”确认当前模型支持图片编辑。

## 继续接入其他真实服务的实现步骤

1. 确认供应商资料：模型名称、请求格式、图片上传方式、异步任务查询、取消、速率限制、费用和数据保留策略。
2. 在 `src/main/<供应商名>-provider.ts` 新建适配器并实现 `ImageGenerationProvider`：`submit` 上传基准图、膜色参考图和提示词；`getStatus` 映射供应商状态；完成时把远端图片下载到 `request.outputPath`（先写临时文件，校验后原子重命名）；`cancel` 调用供应商取消接口，不支持时明确记录。
3. 扩展仅运行在 Electron 主进程的密钥存储模块 `src/main/provider-config.ts`：Windows 使用 `safeStorage` 加密保存 API Key；非敏感字段存到 `app.getPath('userData')` 下的配置文件；Key 不写入工作区 SQLite、素材、结果、日志、快照或安装包。
4. 在 `src/main/workbench-service.ts` 的 `refreshImageProvider` 中按配置创建提供方：无有效配置时继续使用 `SimulatedMaterialProvider`；不要改变 `processRender` 传入的 `MaterialReplacementRequest`。
5. 在 `src/main/index.ts` 增加最小权限 IPC；输出只可包含 `configured`、模式、模型与错误摘要，禁止返回完整 Key。
6. 扩展 `Settings` 页面；密码框只允许写入，重新打开时仅显示“已配置”或“未配置”。
7. 为适配器补测试：使用本地模拟 HTTP 服务测试请求映射、状态映射、错误重试、超时、取消、下载与敏感信息脱敏。

## 必须注意的安全与运行事项

- API Key 只能由主进程使用，不能经 `preload` 暴露给 React 页面，不能放入 `src/shared/`。
- 请求与错误日志必须脱敏：不记录 `Authorization`、完整 URL 查询参数、原始 Key 或完整响应中的凭据。
- 真实 API 通常有图片大小、格式、并发和速率限制；适配器应在提交前校验，并仅重试可安全重试的网络或 5xx 错误。
- ChatGPT 模式的 OAuth 令牌等同于登录态，应视为敏感数据；仅保存在本机用户目录（默认 `app.getPath('userData')/chatgpt-auth.json`），不随工作区、安装包或 Git 分发。
- 任务一旦提交，使用的是冻结的素材版本和提示词。更改服务配置只应影响后续提交或重跑，不能改写历史快照。
- 如图片会上传到外部服务，需先确认供应商的数据保留、地域、商业使用和保密条款。

## 生成结果的受管目录

新版任务输出使用以下结构：

```text
<工作区>/
  tasks/
    <任务名称>__<任务短ID>/
      outputs/
        <目标膜色编码或名称>/
          <替换新膜色编码后的基准图名>.png
      versions/
        <目标膜色编码或名称>/
          v1/
            <生成版本原图>.png
          v2/
            <生成版本原图>.png
  exports/
    <任务名称>__<任务短ID>/
      <目标膜色编码或名称>-approved.zip
```

最终输出位于 `outputs/`，不带 `v1`、`v2`；版本原图留在 `versions/` 供审核和追溯。最终文件名会把基准图文件名中出现的基准图组编码替换为目标膜色参考图编码。例如基准 `SJF001-HFK-FZ72_截面图.png` 与目标编码 `SJF001-HFK-FZ75` 会生成 `SJF001-HFK-FZ75_截面图.png`。因此，应将目标膜色参考图的“编码”确认为完整的最终产品编码。

界面中的“打开输出文件夹”会打开该任务的目录。系统通过 SQLite 的渲染版本记录管理这些文件、审核状态和导出记录；请不要在资源管理器中随意改名、移动或删除受管结果，否则预览、审核和导出记录可能失去关联。