# AI SKU 材质替换工作台

面向 Windows 单机试点的桌面工作台：将基准标准图与目标膜色参考图组织为可追溯的批量任务，完成模拟生成、人工确认、版本化重跑与 ZIP 导出。

## 本地启动

```powershell
pnpm.cmd install
pnpm.cmd dev
```

首次打开后选择一个工作区目录。应用会在目录中建立：

- `assets/`：导入后保留的原始素材副本
- `thumbnails/`：预留的缩略图目录
- `tasks/`：任务生成结果与版本
- `exports/`：按目标颜色导出的 ZIP
- `workbench.sqlite`：本机任务、素材组与审核记录

## 验证与打包

```powershell
pnpm.cmd test
pnpm.cmd build
pnpm.cmd package:win
```

当前默认启用本地模拟生成器。它会为结果增加“模拟生成”标识，明确表示尚未执行真实材质替换。真实 AI 服务提供两种调用方式：**API Key 直连**（任意 OpenAI 兼容服务的 `/v1/images/edits`）与 **ChatGPT 账号**（应用内置 openai-oauth 本地代理，浏览器 OAuth 登录一次）。界面、任务快照、审核与导出流程无需改动。完整的密钥安全要求、代码位置和接入步骤见 [真实图像 API 接入指南](docs/真实图像API接入指南.md)。

## 首版边界

- 不提供云端账号、多人协作、跨设备同步或角色权限。
- 不实现自动分割、材质蒙版、OCR 或视觉语义质检。
- 基础预检检查图片可读性、尺寸/画幅一致性及空白/黑图风险；最终质量由人工确认。
