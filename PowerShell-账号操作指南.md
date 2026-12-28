# Rewards 与 Outlook 的 PowerShell 操作指南

**新开 PowerShell，找到要做的事，整行复制并按回车。** 每条命令都包含切换目录的步骤，任选一条就能运行。无需按顺序执行整份文档。

本机项目目录为 `E:\code\rewards\Microsoft-Rewards-Script`。示例使用 `npm.cmd`，不需要修改 PowerShell 执行策略。

- **只补登 Outlook** 看第 4 节。**补登桌面端 Rewards** 看第 1 节。已有会话时看第 2 节。
- **切换账号** 时，把命令中 `--` 后面的 `8` 换成目标编号。例如 `ACCOUNT_3_EMAIL` 对应 `3`。
- **添加新账号** 看第 3 节，示例使用 9 号。第 4 节用于检查或重新登录，第 5 节可选择运行单个或全部账号。

## 1. 补登桌面端

如果移动端 Rewards 已经保存，只需完成这一步。已有桌面端会话可直接用下一节。

### 登录桌面端并保存邮箱

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run manual-login -- 8 --platform desktop
```

1. 在新开的浏览器中登录 Rewards。停留在 Rewards 页面约 5 秒，脚本会先保存 Rewards。
2. 开启 `ACCOUNT_8_OUTLOOK=true` 后，同一窗口会打开 Outlook。已看到正确的收件箱就不用退出重登。
3. 回到 PowerShell，按一次 **Enter**。看到“Outlook 会话已保存”后，窗口会自动关闭。直接关窗会跳过保存邮箱。

## 2. 日常打开

打开已保存的会话时无需按回车保存。用完后关闭窗口，或在原终端按 `Ctrl+C`。

### 同一个窗口打开 Rewards 和 Outlook

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run open-session -- 8
```

优先使用桌面端。已开启 Outlook 的账号会在两个标签页分别打开 Rewards 和邮箱。若缺少桌面端 Rewards 会话，会退回移动端，只打开 Rewards。此时先补登桌面端。

### 只打开移动端 Rewards

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run open-session -- 8 --platform mobile
```

移动端只打开 Rewards。即使以前保存过移动端 Outlook，新版也会忽略那条记录。

### 只打开个人 Outlook（按编号）

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run outlook -- 8
```

使用 `ACCOUNT_8_EMAIL` 对应的桌面端邮箱会话。已进入正确的收件箱时无需登出。如果首次登录或微软要求验证，完成后回到 PowerShell 按 **Enter** 保存。反复跳回登录页时，用第 4 节的补登命令。

### 按邮箱地址打开 Outlook（无需配置编号）

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run outlook -- (Read-Host '请输入完整的 Outlook 邮箱地址')
```

按提示输入完整邮箱地址并回车。要跳过旧会话，可在命令末尾加一个空格和 `--fresh`。登录后核对邮箱，再回到 PowerShell 按 **Enter** 保存。

## 3. 添加新账号

以下用 9 号举例。先确认编号未被占用。换编号时，配置键和登录命令里的数字要一起改。

### 查看已配置的账号编号

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; Select-String -LiteralPath '.\.env' -Pattern '^\s*ACCOUNT_\d+_EMAIL\s*=' | ForEach-Object { $_.Line }
```

例如 `ACCOUNT_8_EMAIL` 对应 8 号。输出含完整邮箱，请勿公开截图。

### 用记事本打开配置文件

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; notepad.exe '.\.env'
```

在记事本中追加下面的配置，把示例邮箱换成自己的地址，按 `Ctrl+S` 保存。已有同名配置时直接改原行。

**以下内容只粘贴到 `.env` 文件中，请勿粘贴到 PowerShell。**

```ini
ACCOUNT_9_EMAIL=yourname@outlook.com
ACCOUNT_9_OUTLOOK=true
ACCOUNT_9_GEO_LOCALE=CN
ACCOUNT_9_LANG_CODE=zh-CN
ACCOUNT_9_SAVE_FINGERPRINT_MOBILE=true
ACCOUNT_9_SAVE_FINGERPRINT_DESKTOP=true
```

不需要联动邮箱时，把 `ACCOUNT_9_OUTLOOK` 改为 `false`。本机 Wi-Fi 第 2 组覆盖 7–12 号，9 号已在范围内。新增其他编号时，请确认每个账号只属于一个分组。

### 首次登录 9 号的移动端和桌面端

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run manual-login -- 9 --platform both
```

先登录移动端 Rewards。脚本自动保存后会切换到桌面端。登录桌面端 Rewards 后，若开启了 Outlook，在收件箱核对邮箱，再回终端按一次回车。

### 以后直接打开 9 号

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run open-session -- 9
```

## 4. 查看和更新会话

只有需要重新验证时才使用登录命令。密码和验证码只在微软登录页面输入。

### 仅补登 Outlook（桌面端）

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run outlook -- 8 --fresh
```

`--fresh` 会跳过该邮箱的旧登录状态。此命令只打开桌面端 Outlook，不会改动移动端或桌面端的 Rewards 会话。

1. 在新窗口登录 `ACCOUNT_8_EMAIL` 对应的邮箱，完成微软要求的验证。
2. 确认收件箱地址正确，回到 PowerShell 按 **Enter**。看到“Outlook 会话已保存”后可以继续使用或关窗。

按回车前直接关窗会保留旧记录。若只想检查当前登录状态，用第 2 节不带 `--fresh` 的命令。

### 查看已保存的 Rewards 会话

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run clear-sessions -- list
```

保留末尾的 `list`，这条命令只查看记录。`desktop` 是桌面端，`mobile` 是移动端。列表不含单独保存的 Outlook 会话。

### 仅补登移动端 Rewards

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run manual-login -- 8 --platform mobile
```

适用于移动端会话缺失或过期。保存后自动关窗，不会提示登录 Outlook。

### 重新登录两端 Rewards

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run manual-login -- 8 --platform both
```

按移动端、桌面端的顺序登录。Outlook 只在桌面端出现一次，并且需要账号开关已开启。

### 桌面端反复跳回登录页时，跳过旧会话重登

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run manual-login -- 8 --platform desktop --fresh
```

`--fresh` 在本次登录时跳过旧会话，保留已启用的设备指纹。保存后更新桌面端记录，移动端不受影响。

## 5. 运行单个或全部账号的日常任务

运行任务时，脚本可能按账号分组切换电脑的 Wi-Fi。只想看邮箱或积分时，请使用第 2 节的“日常打开”。

### 只运行一个账号的任务

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd run start:one -- 8
```

已在项目目录时，可直接运行 `npm run start:one -- 8`。把 `8` 换成目标账号在 `.env` 中的编号，例如 `ACCOUNT_3_EMAIL` 对应 `3`。

仅运行指定账号一轮。已开启 Outlook 的账号会检查邮箱。单账号命令忽略 `RUN_EXTRA_ROUNDS` 和当天完成标记，也不会更新全部账号的完成标记。

### 全部账号跑完后再执行几轮

用第 3 节的记事本命令打开 `.env`，修改文件顶部的 `RUN_EXTRA_ROUNDS=0`，按 **Ctrl+S** 保存。下次启动时生效，之后每次启动都会沿用这个值。

| 写入 `.env` 的配置 | 每个账号共执行 | 8 个账号共执行 |
| --- | --- | --- |
| `RUN_EXTRA_ROUNDS=0` | 1 次 | 8 次 |
| `RUN_EXTRA_ROUNDS=1` | 2 次 | 16 次 |
| `RUN_EXTRA_ROUNDS=2` | 3 次 | 24 次 |

每轮先跑 1～6 号，再跑 7～8 号。等两组都结束，再从第一组开始下一轮。开启 Outlook 的账号每轮检查一次邮箱。单个账号失败不会取消后续轮次，最后统一汇总。

### 启动所有账号的任务

```powershell
Set-Location 'E:\code\rewards\Microsoft-Rewards-Script' -ErrorAction Stop; npm.cmd start
```

修改过 `.env` 需先保存。对开启 `ACCOUNT_8_OUTLOOK=true` 的账号，脚本会在每轮任务前登录桌面端 Rewards，并在同一窗口打开一次 Outlook。确认收件箱和邮箱地址后，**自动更新会话并关闭邮箱标签页，无需按回车**。未开启的账号照常运行。

即使本轮没有桌面任务，开启开关的账号也会启动桌面端检查邮箱。若需要验证、账号不符或邮箱验证超时，脚本会保留原邮箱记录并继续 Rewards。需要手动补登时用第 4 节的命令。

## 常见提示

### 多久不打开 Outlook 网页版会失效？

**微软没有给出个人 Outlook.com 网页会话闲置多少天就会失效的固定期限。** 根据[微软的个人账户登录说明](https://support.microsoft.com/zh-cn/accounts-billing/manage/how-to-sign-in-to-hotmail)，普通浏览器默认保持登录，主动退出或使用隐私浏览除外。换设备或地点时，微软可能要求再次验证。

**本机保存的会话**不会按闲置天数自动删除，但 Cookie 可能过期。第 5 节的日常任务会在确认邮箱登录成功后自动更新 `sessions\outlook.db`。`open-session` 只打开已保存的会话。单独用 `outlook` 命令登录时，仍需回到 PowerShell 按 **Enter** 保存。

根据 [Microsoft 服务协议第 4.a.ii 节](https://www.microsoft.com/zh-cn/servicesagreement)，**一年内至少要登录一次 Outlook.com 收件箱**。只使用 Rewards 不能代替登录邮箱。若连续一年未登录，[微软会关闭邮箱并删除邮件](https://support.microsoft.com/zh-cn/outlook/email-is-missing-from-your-outlook-com-inbox)。这条规则针对邮箱活跃度，网页登录仍可能提前失效。

| 看到的提示 | 如何处理 |
| --- | --- |
| `Existing cookies: 0` | 本次没有加载 Cookie。首次登录或使用 `--fresh` 时都可能看到这条提示，旧记录仍会保留到新会话保存成功。 |
| `Complete the Microsoft sign-in manually` | 切到脚本打开的浏览器完成微软登录。 |
| `Outlook 会话已保存` | 邮箱状态已写入本机。`manual-login` 会自动关窗，单独运行 `outlook` 时可继续使用或自行关窗。 |
| `桌面端 Outlook 会话已更新` | 第 5 节的日常任务已自动保存邮箱，接下来会关闭邮箱标签页并继续运行。 |
| `内置 Chromium 无法启动，改用系统 Chrome` | 开启 Outlook 的账号在 Windows 上启用了备用浏览器。仍使用独立的临时环境，不会读取日常 Chrome 的登录状态。 |
| 只显示 Rewards | 确认 `ACCOUNT_8_OUTLOOK=true`，再用第 1 节的命令补登桌面端。 |
| 网络中断 | 登录窗口仍在时按 `F5` 刷新。若已关闭，重新运行对应平台的登录命令。 |

**请妥善保管本机文件。** `.env` 包含账号配置，`sessions\sessions.db` 和 `sessions\outlook.db` 可能含有效登录信息。请勿分享这些文件。
