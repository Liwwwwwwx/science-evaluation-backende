# 发布与运维

两个仓库独立：`dev` 开发，PR 合入 `main`；PR/分支提交触发 CI，只有 `main` 的 CI 成功才部署。Actions 固定提交 SHA；PR 不获取部署密钥。分支保护要求 `CI` 成功、通过 PR 合并，不要求单人仓库自审。

部署目标为 36.103.177.195。前端 `http://36.103.177.195:1101`，后端 `127.0.0.1:7714`。独立账号 `science-eval`、目录 `/data/science-evaluation`、systemd 服务 `science-evaluation-{backend,frontend}`；不复用或重启 Science Admin。数据库使用现有 `science_evaluation`；发布脚本不自动执行迁移，新增结构按下文单独核对。

首次部署：管理员检查 `bootstrap.sh` 后执行。将私有配置分别放入 `shared/backend.env`、`shared/frontend.env`，属主 science-eval、权限 600。后端设置生产环境、数据库本机 5432、现有服务/模型/测试机器人配置；需要夜间自动化时在 `shared/backend.env` 设置 `EVALUATION_AUTOMATION_ENABLED=true`（本地 `.env.local` 设为 `false`）；前后端显式 `EVALUATION_ALLOW_HTTP=true`。前端 `PORT=1101`、`HOSTNAME=0.0.0.0`、`SCIENCE_EVALUATION_BACKEND_URL=http://127.0.0.1:7714`。后端 `PORT=7714`、`EVALUATION_HOST=127.0.0.1`、`EVALUATION_PUBLIC_ORIGIN=http://36.103.177.195:1101`。更换为 HTTPS 时更新 origin 并关闭 HTTP 开关。

各服务共用产物续签，配置 `EVALUATION_ARTIFACT_S3_ENDPOINT`、`EVALUATION_ARTIFACT_S3_ACCESS_KEY` 和 `EVALUATION_ARTIFACT_S3_SECRET_KEY`。地址填写后端可访问的 S3 API 根地址，可用 `EVALUATION_ARTIFACT_S3_REGION` 指定区域，默认 `us-east-1`。存储身份只需对允许的对象路径授予读取权限（如评测桶和文献桶的 `agent_outputs/*`、MoE 使用桶的 `moe/*`，读取历史版本时需要 `GetObjectVersion`）。

评测后端先核对运行权限和对象归属，再为过期链接签发五分钟的内部读取地址。答卷预览、下载和评分证据读取复用同一逻辑。QE 和文献库公共目录使用独立对象编号，只有已有文件元数据且服务地址在 `EVALUATION_ARTIFACT_TRUSTED_PRODUCERS`（逗号分隔的完整服务入口地址）中的记录才能续签。仅将可信的产物服务填入该列表。普通外链、服务直出文件和公开模型沿用原来的读取方式。未配置续签时有效链接仍可读取；存储找不到的对象无法靠续签恢复。

启用人工单题附件时，在 `/data/science-evaluation/shared/backend.env` 中设置以下两项。团队服务通过前端 1101 端口下载本轮选中的文件。原件保存在发布目录之外，更新版本后仍可按账号读取。

```dotenv
EVALUATION_INPUT_FILES_ORIGIN=http://36.103.177.195:1101
EVALUATION_INPUT_FILES_DIR=/data/science-evaluation/shared/input-files
```

附件使用数据盘上的独立专用目录，属主 `science-eval:science-eval`、权限 `0700`，原文件和元数据权限 `0600`。这不是新分区或磁盘硬配额；应用限制单文件 4 MB、每账号累计 100 MB。该目录不能放入 `releases`，也不能随代码清理。2026-12-04 已在 195 创建此目录并补齐以上配置，目录读写和权限检查通过；线上旧版尚不支持附件，待支持附件的前后端部署后再验收完整上传、下载链路。

每日测评日报同时发送正式与测试机器人时，在 `shared/backend.env` 配置 Science Admin 已有的 `FEISHU_WEBHOOK_URL` 和 `MATERIAL_EVAL_DIGEST_BRIEF_WEBHOOK_URL`，并启用 `EVALUATION_DAILY_REPORT_NOTIFY_ENABLED=true`。配置只在服务器安全传递，不输出地址、不放入仓库。更改生产配置和重启前先获用户确认并核对无活动测评；仅更新独立测评后端，不恢复 Science Admin 的自动测评，不清除旧日报通知状态或补发历史消息。无需数据库迁移。

免登录日报分享需先部署包含 `/shared/daily-reports/:date` 的前端，再在后端配置独立随机密钥 `EVALUATION_REPORT_SHARE_SECRET`（至少32字节）并发布后端，避免飞书先发出前端不支持的链接。分享链接有效30天，仅开放单份日报正文；密钥不输出、不进Git，移除或更换后旧链接失效。回退到旧前端前应先关闭分享配置并重启独立后端。无需数据库迁移，不清除既有通知状态；生产配置和部署须先获用户确认。

两个仓库的 `production` 环境配置 secrets `DEPLOY_SSH_KEY`、`DEPLOY_KNOWN_HOSTS`，variables `DEPLOY_HOST`、`DEPLOY_USER`。部署 SSH 密钥使用独立非 root 用户；sudo 仅允许重启/停止这两个新服务。SSH 严格验证预存主机密钥。应用凭据只在服务器，不放入 GitHub 构建配置或产物。

部署脚本由管理员安装到 `/usr/local/bin/science-evaluation-deploy`。CI 经 SSH 将构建包送到脚本 stdin；后端安装生产依赖，前端在 CI 校验 standalone 后传输小型源码包，在服务器用 Node 22、Yarn 1.22.22 和锁定依赖重新构建，以 standalone 运行。发布目录按提交号及随机后缀隔离，软链接切换；健康检查失败恢复上一版。目录保留供人工回滚，不自动清除。后端发现排队/运行/评分或报告生成时拒绝重启，任务结束后在 Actions 重跑。部署共用文件锁，避免前后端同时切换。

启用人工追问后，后端发布还会通过仅接受服务令牌的内部接口检查当前进程：有追问生成时拒绝发布；无追问时暂停新建和重新生成，再执行数据库检查及切换。失败退出会解除暂停；发布进程意外丢失后暂停最多保留 5 分钟。读取历史不受影响。已确认停止且没有主进程的服务允许首次安装或故障恢复；运行状态变化、接口认证失败、连接失败都不自动放行。

**更新仓库中的 `ops/deploy.sh` 不会自动替换服务器的部署命令。** 此次发布保护生效前，需要在获准后由管理员安装审核过的脚本：`install -o root -g root -m 755 <已审核的新版部署脚本> /usr/local/bin/science-evaluation-deploy`，不必重跑整个 bootstrap。旧后端没有内部发布接口时，仅在私有配置中未启用追问目录的情况下允许自动升级。若旧版已经启用追问，先停止接收新操作、核对所有追问结束，再安排维护窗口停止独立后端后升级；不能只删除环境变量绕过运行中的追问检查。上述维护操作须先获用户确认。

查询：`systemctl status science-evaluation-backend science-evaluation-frontend`。回滚时先确认无运行任务，将 `current-组件` 切回 `previous-组件`，仅重启对应新服务。环境配置不随代码回滚，不自动执行数据库 DDL。

切流时先停本机新测评后端，确认同一数据库只有服务器上的新调度器。旧 Science Admin 夜检按用户决定继续保留。

## 代码推送之外的配置与数据

Git 同步的是已提交的代码、SQL 脚本和文档。以下内容分别管理，不能把本机 `.env.local` 或整个数据库直接覆盖到服务器。

| 内容 | 当前存放位置 | 发布时如何处理 |
| --- | --- | --- |
| 环境变量、模型与外部服务密钥、SMTP 授权码 | 本机 `.env.local`；服务器 `shared/backend.env` / `shared/frontend.env` | 在服务器私有文件中逐项补齐缺项，保留服务器端口、数据库地址、origin、自动化开关；文件属主 science-eval，权限 600。不要复制本机 SSH 隧道配置或开发开关。 |
| 数据库迁移 | Git 内 `migrations/*.sql` | 脚本会随代码到达，**数据库结构不会自动改变**。先只读检查目标库已有表和列，缺少时备份并在获准后执行对应迁移；不要重跑整套迁移。邮件功能需要 `025_email_notification.sql` 的表和列。 |
| 邮件页面配置 | 数据库 `evaluation_email_settings` | 发件人、收件人、启用状态在数据库，SMTP 密钥仍在环境文件。同库直接共享；不同库优先通过目标环境页面填写，不能覆盖整库。邮件真正发送还取决于服务器日报自动化和 SMTP 是否启用。 |
| 服务页面配置 | 数据库 `evaluation_service_settings` | 服务名称、地址覆盖、启停和出题场景在数据库；同库直接共享。外部调用的密钥不在这张配置表里。 |
| 题库、首轮运行、评分、日报等业务数据 | `EVALUATION_DATABASE_URL` 指向的数据库 | 先核对两端实际是否同库。同库无需搬迁；不同库需另做按关联关系的数据迁移方案，不用本机测试数据覆盖线上。 |
| 人工追问记录 | 数据库 `evaluation_research_turns`；发布协调表 `evaluation_research_turn_control` | 先审核执行 `026_research_turns.sql`，再按下文一次性导入旧 JSON。之后与首轮同库共享，无需同步追问文件目录。 |
| 上传附件 | `EVALUATION_INPUT_FILES_DIR`；开发默认 `.local/input-files` | 按原账号目录完整迁移文件和元数据，不能只复制文件正文；目标库账号 ID 必须一致。生产需要明确的持久目录和服务可访问的下载 origin。 |
| 同题回答对比 | `EVALUATION_ANSWER_COMPARISON_DIR` | 若需保留已有对比记录，单独迁移到发布目录外的持久目录。 |
| Git tag | 各仓库的 Git 引用 | 普通分支 push 默认不推 tag。核对 tag 指向和远端是否已有，再按版本单独推送；不使用 `--tags` 批量发布未审核版本，不覆盖已有远端 tag。 |

服务器文件目录示例（只列非敏感项，须在实际发布时核对和授权）：

```dotenv
EVALUATION_INPUT_FILES_DIR=/data/science-evaluation/shared/input-files
EVALUATION_ANSWER_COMPARISON_DIR=/data/science-evaluation/shared/answer-comparisons
EVALUATION_INPUT_FILES_ORIGIN=http://36.103.177.195:1101
```

需要迁移电脑上的附件和回答对比历史文件时，先确认两边无相关生成任务，再把需要的目录安全传到服务器的临时目录。先做文件名、大小和 SHA-256 清单比对：只补不存在的文件；同路径同内容跳过；同路径不同内容停止并人工核对，不能直接覆盖服务器较新的记录。目标目录权限 700、文件 600、属主 science-eval。复制完成后再设置持久目录并重启独立后端，验证对比记录可读、附件能下载；保留来源和备份供回退。追问记录按下文导入数据库。不要把这些数据或环境文件提交进 Git。

追问正文、轮次状态、附件引用和生成文件引用已改为数据库存储；`EVALUATION_RESEARCH_TURNS_DIR` 不再控制新后端功能。附件原文件和同题回答对比仍使用各自的存储，不属于此次追问迁移。没有执行 026 时，普通测评仍可用，运行详情不开放追问入口，直接请求追问返回 503 `RESEARCH_TURNS_MIGRATION_REQUIRED`，不退回文件存储。


## 追问从旧 JSON 迁入数据库

`026_research_turns.sql` 新增两张表和一个索引，不改首轮、账号、评分或其他业务数据；追问记录通过外键关联首轮运行。生产建表、导入、停机与重启须先获得用户确认。本机通过 SSH 隧道连接服务器数据库时，运行本机导入脚本同样是在修改服务器数据。

先停止接收旧后端的追问操作，确认没有生成中任务并备份数据库与旧 JSON，再执行 026。旧文件应从各台曾运行旧后端的机器收集，不能只检查服务器。

在后端目录进行只读预览（默认也是 dry-run）：

```bash
node --env-file=.env.local scripts/import-research-turns.js .local/research-turns --dry-run
```

预览只输出数据库名、文件数、轮次数、待导入数和迁移状态，不输出题面、回答或凭据。它会核对原人工运行与账号归属，报告仍标为 running 的旧记录。目标库没有原运行、字段无效或存在不同内容时拒绝导入。

完成预览并获得授权后，针对已结束记录执行：

```bash
node --env-file=.env.local scripts/import-research-turns.js .local/research-turns --apply
```

仍标为 running 的旧记录默认拒绝写入。确认原执行进程已停止且接受按“迁移时状态未确认”处理后，可先用 `--dry-run --mark-interrupted` 核对，再用 `--apply --mark-interrupted` 导入为失败状态，保留已有正文，不自动重新调用上游。

导入是一整个事务：相同记录跳过，不同记录拒绝覆盖并整批回滚；不会删除或改写旧 JSON。导入结束后部署/启动新版后端，检查原运行能恢复追问及文件引用，再将旧文件作为只读备份保留。不要在导入前让新版对同一运行新增追问，也不要恢复旧后端继续写 JSON。回滚代码前要注意旧版看不到数据库中的新追问，不应直接切回文件版。

数据库中运行令牌与 60 秒租约用于跨进程互斥，流式正文约每秒保存一次；异常退出最多损失尚未入库的这一小段。租约过期仅标记本端中断，不证明远端已停止，不自动补发。发布暂停也保存在数据库，所有使用同库的新后端都会遵守，发布失败解除，异常遗留最多 5 分钟。部署脚本仍须按上文单独更新。
