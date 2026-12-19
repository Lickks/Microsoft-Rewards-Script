# Microsoft Rewards 积分面板

面板通过脚本的控制 API 管理账号、查看积分和日志、执行任务及配置定时运行。

## Docker Compose

在仓库根目录的 `.env` 设置 `API_MODE=true` 和 `API_TOKEN`，然后启动脚本和面板。

```sh
docker compose --profile dashboard up -d --build
```

打开 `http://localhost:8890`。首次启动时，面板会导入 Compose 配置中的控制 API 地址和令牌。部署后可在「连接管理」中修改连接。

面板默认将连接、运行历史和定时任务保存在 `rewards-dashboard/data/`。升级已有面板时，先备份并停止旧面板，再设置 `DASHBOARD_DATA_DIR` 指向旧面板挂载到 `/data` 的目录，保留原有记录。已有数据库中的连接配置会继续使用。

脚本服务使用独立的控制 API 权限。需要从面板修改配置、查看敏感信息或修改容器定时任务时，分别开启 `API_ALLOW_CONFIG_WRITE`、`API_ALLOW_CONFIG_REVEAL` 或 `API_ALLOW_SCHEDULE_WRITE`。

## 直接运行

需要 Node.js 22.13 或更新版本。进入 `rewards-dashboard/`，参照 `env.example` 设置 `CONTROL_API_URL` 和 `CONTROL_API_TOKEN`，然后运行 `npm start`。默认端口为 `8890`。

## 源码来源

基于 [mgrimace/rewards-dashboard](https://github.com/mgrimace/rewards-dashboard/tree/d1d8295066712e78b5175fced9eed8f3561f1a7f) 的 `d1d8295` 提交，遵循随附的 [MIT 许可证](LICENSE)。

## Docker 登录准备

Docker 的 API 模式启动后自动核验已有会话，同时检查最多三个账号。保存会改变核验结果的运行配置（如浏览器引擎）后，会自动按新配置重新核验。有效会话显示「已登录」，需要重新登录的账号进入 AI 队列，其余账号继续核验。所选账号全部显示「已登录」后即可运行。网络异常时可在「账号」页选中受影响账号并点「重新核验」。在「定时任务」选择 Docker cron 可查看最近一次触发时间和结果，包括启动前的会话核验失败。

账号卡片提供「桌面端登录」和「移动端登录」。手动登录窗口使用临时 Chromium，按钮操作和键盘输入实时传给微软官方页面。登录完成、取消或超时后关闭 Chromium。配置为 Obscura 时，积分任务只使用 Obscura。选中对应入口后，可直接点击微软页面上的输入框并键入内容，按回车或点击页面里的下一步。登录完成后点击「验证登录」。只有确认账号身份后才保存该端的会话。移动端还会显示应用授权结果。登录窗口需要启用面板认证。

已配置账号代理时，登录浏览器和任务通过该代理访问 Microsoft，任务中的独立 HTTP 客户端也使用该代理。面板会提示浏览器或 HTTP 连接失败。若现有 AI 在容器外运行，可在原 Compose 配置中将执行服务的控制 API 映射到本机回环地址，例如 `127.0.0.1:3010:3010`。验证页面和输入接口由执行服务提供。可配置 `API_LOGIN_AGENT_TOKEN` 为 AI 单独授权。
