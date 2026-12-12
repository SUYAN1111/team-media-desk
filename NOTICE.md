# 来源与许可说明

Team Media Desk 基于 [dsh-media-desk](https://github.com/woniuniuniu/dsh-media-desk) 发展。对照版本为 2.7.2，提交 [d514643](https://github.com/woniuniuniu/dsh-media-desk/tree/d51464345705489b942bdcec242375ee3930c2b6)。

原上游版权所有 © 2026 woniuniuniu（蜗牛的科技笔记）。原 MIT 许可全文保留在 [LICENSE](LICENSE)，适用于相应上游内容。源码目录 `assets` 的 25 份素材与上述上游一致，上游提供了程序化生成脚本。试用截图展示隔离环境中的自制演示内容。

本候选版由 Team Media Desk 0.3.5 导入并继续开发。团队协作模块、后续改动和新增资料的对外授权待确认。包已标为 `private` 和 `UNLICENSED`，本说明不为新增部分授予分发许可。宿主、模型服务、平台和第三方商标仍归各自权利人所有。

## 依赖

锁定版本及其元数据见 `package-lock.json`。安装包随附运行依赖，保留依赖包自带的许可证和声明。下表按锁文件列出直接运行依赖，不能替代对应许可原文或完整的传递依赖审查。

| 依赖 | 锁定版本 | 声明许可 |
| --- | --- | --- |
| @aws-sdk/client-s3、@aws-sdk/lib-storage、@aws-sdk/s3-request-presigner | 3.1178.0 | Apache-2.0 |
| @electric-sql/pglite | 0.3.16 | Apache-2.0 |
| @wecom/aibot-node-sdk | 1.0.7 | MIT |
| big-integer | 1.6.52 | Unlicense |
| fastify | 5.12.8 | MIT |
| pg | 8.23.1 | MIT |
| teleproto | 1.234.0 | MIT |

部分依赖的发行包只带许可标识或在其他文件内附有声明。正式再分发前需核齐相关版权文本和二进制组件声明，并确认新增工作的分发范围。
