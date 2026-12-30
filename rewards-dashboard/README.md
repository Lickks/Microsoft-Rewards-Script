# Microsoft Rewards 积分面板

面板通过脚本的控制 API 管理账号、查看积分和日志、执行任务及配置定时运行。

## Docker Compose

在仓库根目录的 `.env` 中设置 `ACCOUNT_1_EMAIL`、`API_MODE=true` 和 `API_TOKEN`。通过面板手动登录时，还要设置面板自己的 `DASHBOARD_USERNAME` 和 `DASHBOARD_PASSWORD`。保留 `RUN_ON_START=false` 可在首次启动后直接登录。

```sh
docker compose --profile dashboard up -d --build
```

打开 `http://localhost:8890`。首次启动时，面板会导入 Compose 配置中的控制 API 地址和令牌。部署后可在「连接管理」中修改连接。

在「总览」或「账号」找到标为「首次登录」的账号，点「手动登录」。在弹窗中完成微软验证，面板核对邮箱和 Bing 会员身份后保存网页会话，再按任务配置继续 App 授权和桌面端登录。添加新账号后，重新执行上面的 Compose 命令使配置生效。

面板默认将连接、运行历史和定时任务保存在 `rewards-dashboard/data/`。升级已有面板时，先备份并停止旧面板，再设置 `DASHBOARD_DATA_DIR` 指向旧面板挂载到 `/data` 的目录，保留原有记录。已有数据库中的连接配置会继续使用。

脚本服务使用独立的控制 API 权限。需要从面板修改配置、查看敏感信息或修改容器定时任务时，分别开启 `API_ALLOW_CONFIG_WRITE`、`API_ALLOW_CONFIG_REVEAL` 或 `API_ALLOW_SCHEDULE_WRITE`。

## 直接运行

需要 Node.js 22.13 或更新版本。进入 `rewards-dashboard/`，参照 `env.example` 设置 `CONTROL_API_URL` 和 `CONTROL_API_TOKEN`，然后运行 `npm start`。默认端口为 `8890`。

## 源码来源

基于 [mgrimace/rewards-dashboard](https://github.com/mgrimace/rewards-dashboard/tree/d1d8295066712e78b5175fced9eed8f3561f1a7f) 的 `d1d8295` 提交，遵循随附的 [MIT 许可证](LICENSE)。

## Docker 登录准备

单独运行、批量运行和定时任务都会在运行时自动登录。脚本复用保存的会话，依次登录 Rewards、验证 Bing，并在需要时请求 App 授权。App 授权未完成时跳过相关活动，账号卡片显示授权状态。在「账号」点击「App 授权」时，面板先核验 Rewards 和 Bing，再尝试自动授权。若网页登录过期或微软要求确认，在同一弹窗继续操作。正在面板中手动登录或核验的账号会暂时跳过。

「会话已保存」表示容器启动后检测到本地会话，「已登录」表示本次服务运行期间已通过登录核验。会话失效时可点「重新登录」。面板收到微软回调后自动继续，必要时可点「验证登录」或「验证授权」重试。App 会话在独立浏览器中通过复用和会员身份检查后保存。刷新页面后点「继续登录」可回到等待确认的窗口。

已配置账号代理时，登录浏览器通过该代理访问 Microsoft，运行中的独立 HTTP 请求按账号的 `proxyHttp` 配置执行。面板会提示浏览器或 HTTP 连接失败。若现有 AI 在容器外运行，可在原 Compose 配置中将执行服务的控制 API 映射到本机回环地址，例如 `127.0.0.1:3010:3010`。验证页面和输入接口由执行服务提供。可配置 `API_LOGIN_AGENT_TOKEN` 为 AI 单独授权。
