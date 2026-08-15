# 笔记本黑屏排查维修 SOP 与 QA

> 适用对象：Windows 笔记本出现“屏幕黑屏，但机器仍运行/可联网/可进入 BIOS”的通用场景。
>
> 核心判断：本 SOP 优先验证显示输出、显卡驱动、双显卡切换和 Windows 更新；如果外接显示器也无画面、无法进入 BIOS，或存在进液/摔落/异响，应转硬件维修流程。

## 1. 目的与安全边界

### 1.1 目标

- 在不立即重装系统的前提下，定位黑屏属于显示输出、显卡驱动、双显卡冲突、系统补丁还是硬件故障。
- 用“采集信息 → 临时禁用验证 → 卸载/回滚 → 按机型重装 → 验收”的顺序，减少误操作和返修。
- 保留关键命令输出、驱动版本、BIOS 设置和处理前后现象，便于复盘。

### 1.2 必须遵守

- 涉及驱动删除、BIOS 修改、补丁卸载前，先备份用户数据并接通电源。
- 远程操作必须获得用户授权；不得在未确认目标设备和 IP 的情况下执行命令。
- 不使用来源不明的第三方驱动工具；优先使用笔记本厂商官网驱动。
- 不在 BIOS 中随意修改 Secure Boot、启动模式、磁盘模式或密码设置。
- `Disable-PnpDevice`、`pnputil /delete-driver`、补丁卸载和 `Restart-Computer -Force` 均可能导致中断，执行前需再次确认。
- 如果出现焦糊味、异常发热、电池鼓包、液体痕迹、反复自动断电，立即停止软件排查并转硬件维修。

## 2. 适用场景与分流

| 现象 | 分流结论 |
|---|---|
| 内屏黑、外接屏正常 | 优先检查内屏排线、面板、背光和显示模式；软件排查不能替代硬件检测 |
| 内屏和外接屏均黑，但可进 BIOS | 优先查 BIOS 显示设置、显卡初始化和硬件 |
| BIOS 有画面，进入 Windows 后黑屏 | 优先查显卡驱动、双显卡切换、Windows 更新 |
| 无法进入 BIOS，且无键盘/风扇/指示灯 | 转电源、主板、内存、固件硬件维修 |
| 黑屏前有进液、摔落、烧焦味或异常发热 | 停止通电测试，转硬件维修 |

## 3. 30 秒初检

按顺序记录结果，不要先删除驱动：

1. 确认电源适配器已接通，观察充电灯和电源灯。
2. 按 `Caps Lock` 或 `Num Lock`，确认指示灯是否随按键变化。
3. 按 `Win + Ctrl + Shift + B` 重置 Windows 显示驱动，等待 10 秒。
4. 尝试 `Win + P`，用方向键切换“仅电脑屏幕/复制/扩展/仅第二屏幕”。
5. 检查外接显示器、亮度快捷键和屏幕物理遮挡。
6. 记录黑屏发生阶段：开机 Logo、登录界面、登录后、睡眠唤醒、驱动安装后或系统更新后。
7. 记录“能否进入 BIOS、能否联网、是否能 Ping 通、外接屏是否正常”。

如果快捷键能恢复，优先按“显卡驱动/双显卡冲突”处理；如果只是亮度或投屏模式异常，先恢复显示模式，不要卸载驱动。

## 4. 远程排查（仅在已授权且目标明确时）

在目标机器上打开管理员 PowerShell；若只能远程进入，先让用户确认设备名称、资产编号或 IP。

```powershell
hostname
whoami
ipconfig
Test-Connection -ComputerName 192.168.1.20 -Count 2
```

从管理机测试 WinRM（地址替换为已确认目标）：

```powershell
Test-WSMan -ComputerName 192.168.1.20
Enter-PSSession -ComputerName 192.168.1.20
```

WinRM 不可用时，改用企业批准的远程协助工具；不要为临时排查擅自开放端口或启用远程服务。记录操作人、时间、目标设备、授权人和连接方式。

## 5. 信息采集

先导出信息，再进行禁用或卸载；将输出保存到受控工单目录。

```powershell
$out = "$env:USERPROFILE\Desktop\black-screen-check.txt"
"=== $(Get-Date -Format s) ===" | Set-Content $out
"[Computer]" | Add-Content $out
Get-ComputerInfo | Select-Object CsManufacturer,CsModel,OsName,OsVersion,OsBuildNumber | Out-File $out -Append
"[Display]" | Add-Content $out
Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,DriverDate,PNPDeviceID,Status,VideoModeDescription | Format-List | Out-File $out -Append
"[PnP display devices]" | Add-Content $out
Get-PnpDevice -Class Display | Format-List | Out-File $out -Append
"[Recent updates]" | Add-Content $out
Get-HotFix | Sort-Object InstalledOn -Descending | Select-Object -First 15 | Format-Table -AutoSize | Out-File $out -Append
```

重点查看：是否同时存在 Intel/AMD 集成显卡与 NVIDIA/AMD 独立显卡、驱动版本是否刚更新、设备状态是否为 `Error`/`Unknown`、是否出现 Microsoft 基本显示适配器。

## 6. 临时禁用显卡验证

先记录实例 ID：

```powershell
Get-PnpDevice -Class Display | Select-Object Status,Class,FriendlyName,InstanceId | Format-List
```

使用完整 `InstanceId`，一次只禁用一个设备：

```powershell
Disable-PnpDevice -InstanceId 'PCI\...完整实例ID...' -Confirm:$false
Restart-Computer -Force
```

- 重启后恢复且显示为 Microsoft 基本显示适配器：高度怀疑该设备驱动或双显卡切换冲突，进入第 7 节。
- 禁用后仍黑屏，或外接屏也无画面：恢复设备并转 BIOS/硬件分流。
- 禁用独显后恢复：优先卸载/回滚独显驱动，再按机型顺序重装。

恢复设备：

```powershell
Enable-PnpDevice -InstanceId 'PCI\...完整实例ID...' -Confirm:$false
```

## 7. 卸载/回滚显卡驱动

优先级：

1. 设备管理器 → 显示适配器 → 属性 → 驱动程序 → **回滚驱动程序**（可用时优先）。
2. 回滚不可用或故障持续时，使用厂商官方安装包执行清洁安装。
3. 只有明确知道对应 `oemXX.inf` 且确认无其他设备依赖时，才使用 `pnputil` 删除驱动包。

查询驱动包：

```powershell
pnputil /enum-drivers | Select-String -Pattern 'Intel|NVIDIA|AMD|Display' -Context 2,3
```

删除指定驱动包（高风险）：

```powershell
pnputil /delete-driver oemXX.inf /uninstall
```

不要默认使用 `/force`；删除前必须核对 `Published Name`、Provider、Class Name、版本和日期，并保留输出。

## 8. 按机型重装驱动

从 HP、Dell、Lenovo 或设备厂商官网，按准确机型和 Windows 版本下载驱动。通常顺序为：

1. 芯片组驱动；2. Intel/AMD 集成显卡；3. NVIDIA/AMD 独立显卡；4. 厂商控制中心、热键或电源管理组件（如需要）。

安装期间保持电源接通，不要让 Windows Update 同时自动替换驱动。每安装一层重启并验证画面；不要一次性混装多个来源的驱动。

## 9. BIOS/UEFI 核验

仅在能稳定进入 BIOS 且已记录原值时操作。不同品牌名称可能不同：

| 项目 | 核验原则 |
|---|---|
| Graphics / Primary Display | 保持厂商默认或与屏幕拓扑匹配，常见为 Hybrid/Switchable |
| CSM/Legacy | 不要为排查黑屏随意切换，与现有系统启动模式一致 |
| Secure Boot | 记录原值，通常保持 Enabled；变更前确认 BitLocker 恢复密钥可用 |
| Advanced Optimus / MUX | 优先 Auto/Hybrid；独显直连仅按机型要求测试 |
| Panel Self Refresh | 机型提供时，可按厂商建议临时关闭验证 |

保存前拍照或记录原始值。修改后若无法启动，恢复原值，不要连续尝试多个未记录的设置组合。

## 10. 系统补丁回滚（最后手段）

仅当黑屏明确发生在 Windows 更新后，且驱动/BIOS 排查无效时执行。先记录最近补丁：

```powershell
Get-HotFix | Sort-Object InstalledOn -Descending | Format-Table -AutoSize
```

通过“设置 → Windows 更新 → 更新历史记录 → 卸载更新”回滚指定 KB。命令行方式需使用已确认的 KB 编号：

```powershell
wusa.exe /uninstall /kb:1234567
```

完成后重启，验证显示、睡眠唤醒和外接显示器；待厂商驱动准备好后再恢复更新。不得随意删除未知系统包。

## 11. 验收与关闭工单

修复后至少完成一次冷启动和一次重启，并验证登录画面、桌面、亮度、睡眠唤醒、外接显示器、视频播放和设备管理器。双显卡设备还需验证集显/独显切换和高负载应用。

关闭工单前附上：故障现象、前后驱动版本、BIOS 原值/新值、执行命令、补丁变化、重启结果、用户确认和回退方案。

## 12. QA 检查表

### A. 接单与安全

- [ ] 已确认资产编号、品牌、准确机型、Windows 版本和用户联系方式。
- [ ] 已确认用户保存工作并完成必要的数据备份。
- [ ] 已接通电源，排除低电量、亮度过低和投屏模式误切换。
- [ ] 已检查进液、摔落、鼓包、异味、异常发热等硬件红旗。
- [ ] 远程操作已授权，目标主机/IP 已二次核对。

### B. 故障定位

- [ ] 已记录黑屏发生阶段和复现条件。
- [ ] 已测试 `Win + Ctrl + Shift + B`、`Win + P`、外接显示器和 BIOS。
- [ ] 已记录内屏、外接屏、键盘灯、风扇、网络和 Ping 状态。
- [ ] 已采集显卡名称、驱动版本、设备状态、实例 ID 和最近补丁。
- [ ] 已判断是否为集显 + 独显及双显卡切换问题。

### C. 变更控制

- [ ] 禁用操作一次只处理一个显示设备，并保存原始实例 ID。
- [ ] 任何重启前已提醒用户，且确认没有未保存工作。
- [ ] 驱动包删除前已核对 `oemXX.inf`、厂商、版本和日期。
- [ ] BIOS 修改前已记录原值；未擅自修改启动模式、Secure Boot 或磁盘模式。
- [ ] 补丁回滚仅针对已确认 KB，并已记录回滚原因。

### D. 修复与验收

- [ ] 已使用机型厂商官网驱动，未使用第三方驱动工具。
- [ ] 已按“芯片组 → 集显 → 独显 → 厂商组件”顺序安装并重启。
- [ ] 开机 Logo、登录界面和桌面均有画面，亮度调节正常。
- [ ] 睡眠/唤醒、冷启动、重启和外接显示器均通过。
- [ ] 设备管理器显示适配器无黄色感叹号；事件查看器无新增显示驱动错误。
- [ ] 已完成 15 分钟视频/图形负载观察，无黑屏、闪屏、花屏或自动重启。
- [ ] 用户已确认问题解决，工单已附完整操作记录和回退信息。

## 13. QA 判定标准

- **通过：** A、B、C 项完成；D 项全部完成且用户确认，设备可稳定使用。
- **有条件通过：** 画面恢复但外接屏、睡眠唤醒或高负载仍异常；升级二线/硬件维修，不得直接关闭工单。
- **不通过：** 无法进入 BIOS、双屏均无画面、出现硬件红旗，或未保留变更记录；停止软件修复并升级处理。

## 14. 工单记录模板

```text
设备/资产编号：
品牌/机型：
用户/部门：
故障首次时间与触发条件：
内屏：正常 / 黑屏
外接屏：正常 / 黑屏 / 未测试
BIOS：可进入 / 不可进入
网络与远程：可用 / 不可用，方式：
显卡及驱动版本：
最近 Windows 更新：
执行步骤与命令：
禁用/卸载/BIOS 变更前后：
修复结果：
验收结果：
用户确认：
后续观察与回退方案：
工程师/时间：
```
