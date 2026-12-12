# 来源与许可说明

Team Media Desk 基于 [dsh-media-desk](https://github.com/woniuniuniu/dsh-media-desk) 发展。对照版本为 2.7.2，提交 [d514643](https://github.com/woniuniuniu/dsh-media-desk/tree/d51464345705489b942bdcec242375ee3930c2b6)。

原上游版权所有 © 2026 woniuniuniu（蜗牛的科技笔记）。原 MIT 许可全文保留在 [LICENSE](LICENSE)，适用于相应上游内容。源码目录 `assets` 的 25 份素材与上述上游一致，上游提供了程序化生成脚本。试用截图展示隔离环境中的自制演示内容。

本项目从 Team Media Desk 0.3.5 继续开发。Team Media Desk 贡献者的新增代码与随附文档同样采用 [MIT 许可证](LICENSE)。分发副本或实质性部分时请保留版权和许可声明。`package.json` 中的 `private` 用来防止误发 npm。宿主、模型服务、平台及商标归各自权利人所有。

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

## 随包组件的补充声明

插件保留依赖自带的许可文件及 README。以下内容补充没有单独许可文件的组件。版本以本次发布包为准。

- `@aws-sdk/credential-provider-http` 3.972.88、`@aws-sdk/credential-provider-login` 3.972.94 和 `@aws-sdk/nested-clients` 3.998.5 来自 [AWS SDK for JavaScript v3](https://github.com/aws/aws-sdk-js-v3)，适用 Apache License 2.0。完整条款随插件保存在 `node_modules/@aws-sdk/client-s3/LICENSE`。
- `agent-base` 6.0.2、`https-proxy-agent` 5.0.1、`imurmurhash` 0.1.4、`pg-types` 2.2.0 和 `pgpass` 1.0.5 的 MIT 版权和许可原文均保存在各自的 README 中。

以下组件适用 MIT 条款。单独列出的归属仅对应相应的组件。

- [@cifrante/win32-x64 0.8.1](https://github.com/sanyok12345/cifrante/blob/bab33d7469f2ee18030b21ea13515b4db5ff2aa0/LICENSE) — Copyright (c) 2026 sanyok12345
- [abstract-logging 2.0.1](https://jsumners.mit-license.org/) — Copyright © 2026 James Sumners
- [@wecom/aibot-node-sdk 1.0.7](https://www.npmjs.com/package/@wecom/aibot-node-sdk/v/1.0.7) — [WecomTeam](https://github.com/WecomTeam/aibot-node-sdk)。该版本的 package.json 和 README 声明 MIT，未另列版权行。

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## PostgreSQL

PGlite 的 Apache License 2.0 文本保存在 `node_modules/@electric-sql/pglite/LICENSE`。其中的 PostgreSQL 部分随附 [PGlite 0.3.16 上游声明](https://github.com/electric-sql/pglite/blob/@electric-sql/pglite@0.3.16/POSTGRES-LICENSE)。

```text
PostgreSQL Database Management System
(formerly known as Postgres, then as Postgres95)

Portions Copyright (c) 1996-2021, PostgreSQL Global Development Group

Portions Copyright (c) 1994, The Regents of the University of California

Permission to use, copy, modify, and distribute this software and its
documentation for any purpose, without fee, and without a written agreement
is hereby granted, provided that the above copyright notice and this
paragraph and the following two paragraphs appear in all copies.

IN NO EVENT SHALL THE UNIVERSITY OF CALIFORNIA BE LIABLE TO ANY PARTY FOR
DIRECT, INDIRECT, SPECIAL, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, INCLUDING
LOST PROFITS, ARISING OUT OF THE USE OF THIS SOFTWARE AND ITS
DOCUMENTATION, EVEN IF THE UNIVERSITY OF CALIFORNIA HAS BEEN ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.

THE UNIVERSITY OF CALIFORNIA SPECIFICALLY DISCLAIMS ANY WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS FOR A PARTICULAR PURPOSE.  THE SOFTWARE PROVIDED HEREUNDER IS
ON AN "AS IS" BASIS, AND THE UNIVERSITY OF CALIFORNIA HAS NO OBLIGATIONS TO
PROVIDE MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR MODIFICATIONS.
```
