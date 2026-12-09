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
