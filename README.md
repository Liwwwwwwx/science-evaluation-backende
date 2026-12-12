# Science 测评后端

## 单题固定审查的附件依据

普通人工单题（不含批次、开放题和 MOE）同时按题目要求与固定审查读取附件。先读取题目明确要求的文件，再读取其他可解析附件，供一致性、交付真实性和文件可用性核对。文件名与限时地址仍保留；两个评委共享同一份提取文本和读取状态，普通文本中的 URL 不代表模型已读取文件。

沿用现有 JSON、CSV、源码、Markdown、PDF 等解析器；普通单题取消每份 16,000 字符、合计 96,000 字符及最多 6 份的截取限制，支持格式的附件全文进入两位评委输入，PDF 不再只读前 20 页。单题逐份读取以控制并发内存。保留本地资源保护：单文件下载 16 MiB、累计下载 32 MiB、提取文本合计 32 Mi 字符、单 PDF 解析 30 秒；大小保护触发时停止本次评分，明确提示，不裁剪后继续打分。解析失败、来源受限和格式不支持仍记录覆盖状态，不能冒充已读取。图片继续去重并使用专用图片输入。多轮及其他现有流程保留原有筛选与附件预算。

独立请求没有历史对话，但评分提示、正文、附件片段及元数据、图片和输出仍共用上下文。当前 DeepSeek Flash 上下文 1M token；千问 3.8 Flash 上下文 1,000,000 token、非思考最大输入 991,808 token；评委输出保留现有 6,000 token。字符数不作为精确 token 数，不按字符推测模型容量并截取；最终由供应商校验完整请求。单题收到上下文超限错误即停止该评委后续轮次，展示明确错误，不重复发送相同超限输入。其他评委仍独立执行。参考：[DeepSeek 模型规格](https://api-docs.deepseek.com/quick_start/pricing/) · [千问 3.8 Flash](https://help.aliyun.com/zh/model-studio/qwen3-8-flash)。

## 评分用量与预估费用

评分调用在发出请求前写入 `evaluation_scoring_calls`。供应商返回用量后，按调用时的模型、缓存命中和人民币参考单价保存费用。评分清单、评委、格式重试和人工重评分开记账。未返回用量、未知单价及中断的调用保留待确认状态。直接评分只保存用量元数据，多个评委共用同一次请求标识。定时任务与服务令牌调用分开归集，人工重评归发起人，仍计入原运行与批次。

`admin` 的账号菜单「评分用量」可按北京时间筛选，点击账号查看逐次明细。批次和运行沿用原有访问权限。批次金额汇总可见运行中已记录的评分调用，历史数据展示为未记录。费用不含被测服务、出题、日报或独立的标准助手。

启用前先在测评数据库手工执行 `migrations/017_scoring_usage.sql`，再部署前后端。启动过程不执行迁移。用量记录无法创建时，已启用采集的评委不会发出该次付费请求。生产执行需另行确认。仅使用服务令牌、未配置测评数据库的独立直接评分实例没有持久化统计。

内置单价以 2026-11-20 的公开参考价为基准。DeepSeek 按北京时间工作日高峰窗口和空闲时段估算，法定节假日、优惠及合同折扣可能影响账单。兼容名 `deepseek-chat` 收到调用结果时优先按返回的模型估算，若仍返回该兼容名则按 Flash 参考价。千问 3.8 Flash 使用北京实时推理的单档价与隐式缓存价；仍在调用的 3.7 兼容记录沿用原输入阶梯价。供应商未提供缓存细分时，按普通输入价估算。[DeepSeek 价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) · [千问模型价格](https://help.aliyun.com/zh/model-studio/model-pricing)

自定义模型或合同价可通过环境变量 `EVALUATION_SCORE_RATES_JSON` 设置，例如 `{"gateway.example/model-a":{"input":2,"cached":0.4,"output":8}}`，单位为元/百万 token。按请求主机和响应模型匹配，其次按请求模型匹配。省略 `cached` 时与普通输入同价。调整价格仅影响后续调用。

## 运行记录归属和访问

个人人工及旧记录按 `owner_user_id` 限制查看和操作，自动化运行、批次和日报按团队读取权限共享；详情、实时流、附件、题目评分及侧栏历史均执行相同边界。有运行读写权限的团队成员可重新评分共享自动化运行，结果会更新团队共享记录；自动化运行仍不开放个人重新测评、回复或结束。写操作继续校验同源和运行写入开关。

开放式测试的 `mode=single` 批次重跑仅允许创建人执行，因为它会以创建人的身份生成个人运行；`mode=batch` 仍按团队批量执行权限重跑。角色停用后，其权限在下一次登录或会话校验时失效，不需要等待会话过期。

启用前须审核并手工执行 `migrations/011_run_ownership.sql`：先停止旧版写入并核实备份；迁移时已有的人工及 legacy 记录全部归属用户名 `admin`，自动化记录仍共享。若账号缺失或迁移已执行则整笔回滚。迁移要求旧版写入停止，因为旧版不会写入归属字段；不要将旧版与迁移后数据库混用。上线和生产迁移另行确认。未迁移时权限相关接口不可用，不回退为公开读取。

## 团队内运行分享

已结束且保留输出的运行可生成有效期为 30 天的分享链接。个人运行由所有者管理，自动批次运行由有测评写权限的成员管理。生成或撤销沿用运行写入开关、评测会话与同源校验。活动链接重复生成时返回原链接和原到期时间，撤销匹配当前链接标识。生成和读取不触发测评或评分。

`GET /api/evaluation/unified/runs/:id/share` 读取当前链接，`POST` 接受 `{"action":"create"}` 或 `{"action":"revoke","shareId":"..."}`。接收方通过 `GET /api/evaluation/unified/shared-runs/:shareId` 读取，须登录且有 `team-services:read`。分享返回已保存的对话、团队输出、最终总结、已结束追问、生成文件、评分和到期时间。对于独立双评委评分，分享还返回当前评分的展示字段、本轮规则和已保存题目要求。

生成文件从 `/api/evaluation/unified/shared-runs/:shareId/artifacts/:index` 读取，追问文件使用 `/api/evaluation/unified/shared-runs/:shareId/turns/:turnId/artifacts/:index`。每次读取校验登录、测评读权限以及分享有效期，同时沿用原运行的文件归属和过期续签规则。响应仅返回允许读取的文件，分享无需提供原服务下载地址。个人上传的提问附件仍通过原权限入口访问。

启用前审核并执行 `migrations/018_run_shares.sql`。迁移只新建分享表，应用启动时不会自动执行。隔离测试使用 `EVALUATION_RUN_SHARE_TEST_PG_SOCKET=/tmp/evaluation-share-pg.XXXXXXXX node --test test/run-sharing-postgres.test.js`，端口 55494，数据库名 `science_evaluation`。

## 近期对话个人管理

侧栏通过 `GET /api/evaluation/unified/history` 读取当前账号最近 50 条可见的人工及旧运行及其服务标识；`POST /api/evaluation/unified/history/:runId` 接收 `{ "action": "rename", "title": "名称" }` 或 `{ "action": "remove" }`。名称限定 1–100 字符；移除只隐藏当前账号侧栏中的条目，不删除运行、题目、回答或统计，也不影响其他账号。写操作要求读写权限、同源和运行写开关；显示名称与题目原文分开存储。运行记录列表使用同一隐藏状态过滤；`POST /api/evaluation/unified/runs/hide` 接收 `{ "runIds": [...] }`（1–100 个），按当前账号隐藏运行记录，同样不删除数据或影响他人；执行中的运行不可隐藏。

使用前需审核并手工执行 `migrations/010_user_run_history.sql`；不会在启动时自动迁移。侧栏存储未迁移时仍按归属过滤显示历史，但不开放管理操作；归属存储未迁移时不会公开回退。对生产数据库执行迁移或部署前必须单独获得确认。

## 公共内容权限与生成额度

只有 admin 可以修改公共题库、题目标准和全局评分规则。具有单轮或多轮权限并获分配服务的账号可以生成候选题、临时标准和直接评分。指定服务或选择题库题目时，按对应服务授权校验。尚未配置账号级授权的老账号沿用原测评写权限。

出题和标准生成分开计数，每项每个账号 15 分钟最多 20 次。手动批次内的出题请求（含补题）与单题出题共用额度。条件建议及 MoE 文档识别与标准生成共用额度。内部服务令牌按独立身份计数。超额返回 429。当前限额为单实例内存计数，重启后重新计数。

## 评判标准助手

`POST /api/evaluation/standards` 接收 `{ "question": "问题原文" }`，生成题目明确要求、评判项及待补充信息。题目长度为 8–4000 个字符；每条要求和必需项都须引用输入中存在的原文。评判项分为 `required`（题目要求）、`recommended`（专业建议）和 `needs_verification`（待核验）。模型结果的格式或引用校验失败时最多重新生成一次，重试仍须通过同样的原文校验；模型请求失败和超时分别返回提示，不自动重试。每次生成最多调用两次模型，重试会增加等待时间和模型费用。接口不保存数据、不修改题库或评分规则，不自动联网查证，也不宣称模型输出经过专业验证。

选取题库题目后，可保存单题标准草稿并确认，按题目 ID 和版本隔离；确认新版本后旧确认版保留为历史。`GET /api/evaluation/question-standards?questionId=...&datasetVersion=...` 读取，`POST /api/evaluation/question-standards` 保存，`POST /api/evaluation/question-standards/:id/confirm` 确认。需要测评会话和题库读取权限，只有 admin 可以保存或确认，写入还需题库写入开关；生产启用前须审核并手工执行 `migrations/009_question_standards.sql`。该功能不自动用于实际评分。生成标准可在页面导出为 Markdown。

## 直接评分已有输出

`POST /api/evaluation/direct-score` 接收题目、已有输出和评分标准，仅调用配置的 DeepSeek 与千问评委，不调用被测服务，也不创建运行或保存结果。鉴权支持两种模式：受信服务端使用 `Authorization: Bearer <EVALUATION_SERVICE_TOKEN>` 直接调用（无需会话与同源校验，浏览器不得使用该令牌）；网页调用需要同源测评会话、测评写权限和账号的单轮测评授权，选用题库关联标准还需 `team-services:read`。标准可为 `{type:"text",text}`，也可通过 `{type:"saved",id,questionId,datasetVersion}` 指定题库关联标准；关联标准按题目 ID、版本及题面重新核对。题目最长 4000 字符，标准最长 20000 字符，输出最长 60000 字符；超限拒绝，不静默截断。回答评分支持随答案提交附件：`attachments` 为 `{filename, content}` 数组（content 为 base64，最多 6 个、单个不超过 4 MB、总计不超过 12 MB），与正文一起交给评委。图片附件只发送给支持视觉的评委，其余附件由服务端抽取正文，按带文件名标注的片段随答案发送，正文不再按字数或行数截断。CSV/TSV 附件会由服务端确定性计算行数、列、重复行、坐标对唯一性与网格覆盖、分类计数，以及力/载荷等数值列的合计与最大值，作为 CHECK 编号随答案发送，评委可用编号或统计原文作为依据。若题目、标准、答案和附件合计超出模型上下文，评委调用会明确返回上下文超限，本轮不评分，不会静默只评一部分。上传仍受最多 6 个、单个 4 MB、总计 12 MB 的请求体保护。评委引用附件片段时按文件名还原来源，引用图片时按附件编号还原。无法读取的附件明确标记为未纳入评分，不冒充已检查；附件只在本次请求内处理，不保存。每个评委独立返回分数、逐项评价、原文依据和建议；未配置、失败、超时分开标识，不取平均。模型引用输出片段编号，服务端还原原文；依据无法核对或关联标准有缺项时保留模型分数并明确标记为待复核的参考分，不展示未经核验的引用。模型未返回有效分数或请求失败时最多重试一次；两次都失败时显示失败，不虚构分数。输入中的常见凭据信息会在发送前脱敏，脱敏时提示；模型评分不等于独立事实核验。结果只在当前页面保留，刷新后不恢复。进程内最多四次直接评分并发；每个登录用户及所有服务令牌调用分别限每 15 分钟 20 次，进入评分环节的失败请求也计数。模型调用可能产生费用；各实例不共享限额，进程重启后重置。

服务端调用使用现有 `EVALUATION_SERVICE_TOKEN` 的 Bearer 认证；网页调用需要同源测评会话、测评写权限和账号的单轮测评授权。依赖已配置的出题模型。模型不可用或结果格式不符合约束时返回错误，不返回不完整结果；示例：`curl -X POST "$BASE_URL/api/evaluation/standards" -H "Authorization: Bearer $EVALUATION_SERVICE_TOKEN" -H 'Content-Type: application/json' -d '{"question":"比较两种铝合金用于支架的适用性，并说明选择依据。"}'`。测试：`node --test test/standards.test.js`。

## 自动化总开关

`EVALUATION_AUTOMATION_ENABLED` 统一控制多服务自动批次、Mission 每日计划和每日自动汇总：显式 `true` 开启，显式 `false` 关闭；未设置时仅 `NODE_ENV=development/test` 默认关闭，其他环境默认开启。各调度器仍要求自己的开关和运行写入条件同时满足。

连接共享数据库的本地后端可以设置 `EVALUATION_QUEUE_RECOVERY_ENABLED=false`，避免自动恢复其他进程留下的排队任务；未设置时保留原有恢复行为。

统一运行从实际派发起最多执行一小时，排队不计时；到时停止本进程的运行并记录超时，保留已输出内容，不能据此确认上游已停止。服务自身较短的超时仍然生效。写入开关开启时，后台每分钟检查当前进程不再持有且一小时未更新的运行快照并标记超时；该检查独立于队列恢复开关。连接共享库且需要手动测评的本地进程可设置 `EVALUATION_TIMEOUT_RECOVERY_ENABLED=false`，避免它自动修改其他进程的运行记录；未设置时保持原有检查行为。本进程的运行超时不受此开关影响。Mission 自动批次超时后仍暂停同批未派发的 Mission 任务。

本地 `.env.local` 显式设置 `EVALUATION_AUTOMATION_ENABLED=false`，即使 shell 里残留 `EVALUATION_TRIAL_DATE` 也不会启动调度器。生产 `shared/backend.env` 需要夜间自动化时设置 `EVALUATION_AUTOMATION_ENABLED=true`，并同步开启对应 `EVALUATION_MISSION_DAILY_ENABLED`、`EVALUATION_DAILY_REPORT_ENABLED` 等开关。该总开关不改变手工创建运行、手工生成报告或队列恢复的独立写开关。

## 多服务随机题自动测评

测评批次页支持个人具名配置：按服务独立分配题数，每服务 0–100 题，每批最多 400 次运行。合金材料、合成制备不再派发。新材料需要启用且在新方案明确分配题量；旧方案的遗留题数不会自动恢复，1109 题数不自动增加。原方案及历史快照不回写。有写权限的成员可管理自己的方案、发起手动批次。只有 `admin` 可指定夜间方案。

新材料 RSI 由管理员单独配置 WebSocket 地址及启用状态。方案给「新材料」和「新材料 RSI」都分配题量时，两路共用结构题，各自产生运行、评分和产物。共同题数取两路题量的较小值。旧方案中的新材料 RSI 题量按 0 读取。

手动组合批次归发起人，独立于夜间日期名额，不纳入夜间日报；各服务独立执行，两个材料 RSI 复用共同配比题。服务通过同一批次准入锁检查本平台已有自动或手动批次；旧 Science Admin 任务及其他进程不在这一锁内。手动请求以用户和幂等键去重；配置管理依赖 013/014 迁移，个人运行依赖 011 迁移。生产配置、迁移与部署须另行确认。

每日模式默认关闭。启用自动化总开关、每日模式、运行写入、方案所需的服务地址及出题模型后，每天北京时间 02:00–02:10 生成并提交一轮，归属于前一晚的测评日期。缺少所选服务地址或方案无可测服务时记录失败，不派发。服务启动不自动迁移数据库。

每日模式下，开放式测试从北京时间 04:00 起独立提交当前测试集的全部启用题目，与夜间方案及 Mission 共用测评队列和并发上限。默认批内并发 2，同一个北京时间日期只创建一批。默认创建窗口为 04:00–06:00，创建失败时在窗口内每 30 秒重试。测评队列已满时保留待派发题目，启用派发恢复时会继续提交。没有指定测试集时使用第一个测试集。可用 `EVALUATION_OPEN_TESTS_DAILY_ENABLED=false` 关闭，或用 `EVALUATION_OPEN_TESTS_SET_ID`、`EVALUATION_OPEN_TESTS_DAILY_TIME`、`EVALUATION_OPEN_TESTS_DAILY_CONCURRENCY` 覆盖。该批次记录在开放式测试和运行中，不并入夜间方案的日报计划。

原单日试运行仍兼容：仅设置 `EVALUATION_TRIAL_DATE=YYYY-MM-DD` 时，在该日 22:00–22:10 触发一次；同时启用每日模式时以每日模式为准。旧的 systemd 日期覆盖配置应在正式切换时清理，避免日后关闭每日模式时意外恢复旧配置。生产环境开关与覆盖配置修改需先说明影响并获得确认。

默认方案：Mission 20 道、文献检索 50 道、航空文献 50 道、材料配比 RSI（1110）50 道、配比+制备 RSI（1109）50 道，共 220 次独立运行。两个 RSI 共用场景式配比题（见「材料 RSI 与历史对比」），1109 默认不另出制备专项；方案未选 1110 时，1109 的题全部带制备要求。随机题不等于人工审核或科学验证。服务各最多 5 个并发，航空文献最多 1 个；生成不足时整轮不派发。

计划先持久化题目、服务地址和规则，再按每题幂等键派发。包含已停用服务或同题对比的旧待派发快照会暂停，不自动改写或重发；它可能阻塞后续夜间计划，需人工核对处理。已保存的运行、批次及对比记录仍可读取。中断的远端任务状态可能未知；旧 Science Admin 夜检不受本平台开关控制。

多服务批次日报等待全部已计划任务和评分结束，不受次日 06:00 截止限制；仍使用现有测试机器人通知和通知去重规则。仅依赖数据库原子抢占防止重复派发，并发上限是单进程限制，不能用于多个后端实例共享限流。

## 测评批次读取

新增四个只读接口，供前端“测评批次”页使用：`GET /api/evaluation/unified/batches` 列表、`/:id` 详情、`/:id/runs` 运行列表、`/:id/comparison` 环比。接口使用现有测评会话和 `team-services:read`，只读取 `evaluation_trial_batch_plans`、`evaluation_mission_daily_plans` 与 `unified_evaluation_runs`，不调用模型、不写库、不重新发起任务。

列表会把试跑和 Mission 每日计划统一成批次，按 `batch_id` 汇总运行、完成/失败/超时和两家模型均分；详情按服务展示低分题和失败题，运行列表支持服务、执行状态、排序和分页。试跑批次每次重新生成随机题，没有同题 ID，通常只能做服务汇总环比；Mission 每日计划可匹配 `question_id + dataset_version` 做逐题环比。两批次的规则哈希或评分模型不同时标记不可比，不直接相减。

批次表未迁移时列表返回 `storageReady=false`，详情返回 503；读取失败、参数错误和批次不存在分别返回明确状态。应用不自动执行迁移。测试：`node --test test/batches.test.js test/batches-http.test.js`。

## 材料 RSI 与历史对比

`alpha-rsi` 展示为材料配比 RSI，通过 `EVALUATION_ALPHA_RSI_WS_URL` 配置 1110；`alpha-combined-rsi` 展示为配比+制备 RSI，通过 `EVALUATION_ALPHA_COMBINED_RSI_WS_URL` 配置 1109。两者独立执行和评分，新批次复用共同配比题。1109 暂复用 1110 的 WebSocket 适配器；一次真实请求已收到回复，但服务返回 `task_parse_failed`，有效配比和制备结果尚未验证。

材料 RSI 与新材料 RSI 的随机题为场景式，由出题模型生成：配比题以真实用户口吻交代零件用途、使用工况和最关心的性能，晶体题交代应用场景、材料大类和最关心的性质；元素、配比或具体化学式交给被测系统选择，题面不再给出含量区间、余量或总和 100%。默认侧重民用航空航天、芯片封装与钙钛矿清洁能源，可结合星载封装、太阳翼光伏等交叉场景。每道题按「体系 + 典型用途」种子轮转分配体系与信息量：配比题默认写材料大类，直接指定候选数量（例如“给出 3 种候选配方”）。约六成只给场景，其余要求权衡两项性能或给出可核对的性能门槛；晶体题约四成只给场景，其余带性质门槛、排除条件或参考化学式。自定义主题时不分配体系，只安排信息量，牌号可直接作为主题。程序丢弃写回含量区间、元素集合、点名化学式、示例占位符或没有数值的门槛的候选，由批次重出；1109 制备专项题必须带制备要求，共同配比题不得带。共同配比题和制备专项都参考《材料研发测试案例集 (7)》同名工作表第 115 行起的问题列。共同题借鉴性能门槛和候选比较，制备专项重点参考第 141、151 行，将候选配方逐一对应到工艺路线、参数依据或待验证项。新材料和新材料 RSI 也参考该范围内的结构题，包括光伏吸收层、电池电解质和低温晶态基片。涉及复算时可要求按候选编号对应初筛与松弛后的结构。参考问法随代码提供，运行时无需读取 Excel。此类题依赖已配置的出题模型，不再提供不依赖模型的牌号模板，也不附题库里的旧案例。测试：`node --test test/scenario-questions.test.js`。

新建对比接口返回 `COMPARISON_DISABLED`；旧对比仍可通过原 GET 接口读取，旧对比队列不会自动恢复执行。保留历史读取所需的服务标识，不删除原始记录。1110 接口遇到开工确认时自动答复，补充条件由已配置的模型生成并标注假设；等待补充仅允许有限次自动恢复。模型评价和自动补充均需人工核对。

## 每日测评分析报告

新增 `/api/evaluation/unified/daily-reports` 列表、`/:date` 详情、`/:date/markdown` 下载和 `POST /:date/generate` 仅生成报告接口；使用现有会话与读写权限，POST 还校验同源、JSON、幂等键及报告写开关。GET 不调用模型。前端侧栏提供“每日总结”。

手工审核后执行 `migrations/007_daily_evaluation_reports.sql`：仅新增一张报告表，不更改题库或运行记录；应用不会自动执行迁移。当前生产数据库、进程和开关不会因代码修改自动更新。

报告覆盖已保存的 `origin=automation` 记录，包含上游和下游全部服务；夜间日期按北京时间当日22:00至次日22:00归属，已有计划以其日期为准。报告本身不启动出题或调度，未入库的并发脚本也不会自动进入报告。计划数仅在确有计划记录时使用。

设置 `EVALUATION_DAILY_REPORT_ENABLED=true` 且启用运行写入后启动自动汇总。已知计划派发完成、各任务与评分结束且源记录安静5分钟后生成；次日06:00仍未结束时先生成不完整快照，之后记录变化会自动更新。仅检查最近48小时的自动运行或计划。模型默认优先DeepSeek，`EVALUATION_DAILY_REPORT_MODEL=qwen` 可改为千问；优先模型未配置或失败时尝试另一家，两家都不可用则仍保存统计。复用现有模型凭据，不再配置新密钥。最多提供55000字符的跨服务案例摘要，报告明确模型阅读覆盖数量；数量和均分由程序计算，不由模型输出。规则/模型版本不同分别统计，缺失或截断参考分不当作零分。未做独立科学核验，不据跨服务均分排名。

`EVALUATION_DAILY_REPORT_WRITE_ENABLED=true` 开放手动生成或重试总结，不重新发题和评分。报告按日期、源摘要、数据库租约原子抢占，进程中断后租约到期可恢复，旧抢占者不能覆盖新结果。自动恢复同一摘要最多3次；模型汇总失败不会无限重试，可在页面手动重试。迟到数据更新报告时保留既有通知状态。

设置 `EVALUATION_DAILY_REPORT_NOTIFY_ENABLED=true` 后，在自动汇总完成时向 Science Admin 现有的正式机器人（`FEISHU_WEBHOOK_URL`）和测试机器人（`MATERIAL_EVAL_DIGEST_BRIEF_WEBHOOK_URL`）分别发送同一份简报及平台链接。两个地址须配置到独立测评后端，不需要恢复 Science Admin 的自动测评。两路独立发送，单路失败不阻断另一路；配置为相同地址时只发送一次。任一地址缺失或无效时仍发送另一通道，但总体通知记为失败；仅两路均成功才记为 `sent`。失败日志只包含通道和受控错误，不含机器人地址。

沿用现有按日报抢占去重，同一日期每个不同地址至多尝试发送一次；任一路网络结果未知时，总体记为 `unknown`，不自动重发，避免重复通知已收到消息的机器人。迟到结果和重启不清除已有通知状态；新增通道不会自动补发已通知过的历史日报。新自动汇总启用后，旧Mission简报调度停用，避免两套通知重复；旧Mission单服务通知仍仅使用测试机器人。单独手动生成报告不发送飞书。启用调度、执行生产迁移和真实通知均需用户授权。

邮件日报使用 `migrations/025_email_notification.sql`；发件人名称、发件邮箱和多个收件人在“测评日报 → 邮件日报设置”中配置，SMTP 主机、端口、账号和授权码只放在部署环境（`EVALUATION_SMTP_HOST`、`EVALUATION_SMTP_PORT`、`EVALUATION_SMTP_SECURE`、`EVALUATION_SMTP_USER`、`EVALUATION_SMTP_PASSWORD`），不写入页面或仓库。日报生成后按新邮件的独立通知状态发送一次；SMTP 未配置或邮件配置未启用时跳过，不阻断飞书通知。

日报可通过独立的 `EVALUATION_REPORT_SHARE_SECRET`（至少32字节，建议随机生成）开启免登录只读分享，无需数据库迁移；不复用服务令牌或会话密钥。已登录详情返回 `share: {url, expiresAt}`，未配置或报告未生成时为 `null`，前端显示「免登录分享」。自动日报优先使用 `/shared/daily-reports/:date?expires=...&signature=...`，默认自签发起30天有效；未配置时保留原登录链接。链接持有人可查看该日最新已生成正文，报告更新期间明确等待，不显示旧版为最新内容。

分享页服务端仅以签名调用 `GET /api/public/daily-reports/:date`，不携带会话或服务令牌；后端校验日期、到期秒数与HMAC后才读取该日报，仅返回 `date, markdown, updatedAt, expiresAt`。无效或过期为404、更新中409，其他方法405；不开放列表、运行详情、生成或其他写操作。正文里的案例仍按原权限登录。响应禁止缓存和索引，不向外链传递分享地址。关闭分享配置或更换密钥会统一撤销旧链接；没有单份链接的独立撤销存储。保留历史通知状态，不自动补发旧日报。生产启用分享需要单独确认并配置前后端同一版本，不输出分享密钥。

验证：`node --test test/daily-reports.test.js`。隔离PG使用独立新建实例及 `EVALUATION_DAILY_REPORT_TEST_PG_SOCKET=/tmp/evaluation-report-pg.XXXXXX`，端口55791、临时数据库`science_evaluation`，执行 `node --test test/daily-reports-postgres.test.js`；不得指向共享或远端生产库。

独立进程提供登录、题库及受开关控制的单题测评。新测评支持 Mission 主服务、文献检索、航空文献、材料配比 RSI、配比+制备 RSI 和新材料。新材料需在服务配置填写已确认的地址并启用；不会从旧环境变量自动恢复。1111、1112 不再注册执行适配器，历史记录仍可查看。

## 测评服务配置

仅 `admin` 可从账户菜单进入「测评服务」，启停服务和修改 WebSocket 地址。有写权限的成员可发起单题、重测本人已结束的人工单题，以及发起手动批次。没有页面覆盖时沿用已有环境变量。新地址必须为 `ws://` 或 `wss://` 的完整公网 IPv4 地址和接口路径，不接受凭据、内网地址或查询参数。

新增服务支持自填 `protocol` 接入规则：`requestJson` 为 JSON 对象模板，字符串中的 `{{question}}` 填入题目、`{{taskId}}` 填入每次新生成的任务 ID；整个字段值为 `{{history}}` 时填入历史数组。`textPath` 指定回答字符串的点分隔路径（数组索引用数字），`textMode` 为 `append` 或 `replace`；`donePath` 与 `doneValueJson` 严格按类型匹配结束值，`errorPath` 可选。连接成功后只发送一次 JSON，不自动重试。此模式暂不支持附件和旧服务专用追问；已有服务未填写 `protocol` 时保留原适配器。

`POST /api/evaluation/unified/service-settings/test` 接收 `{key?, address, protocol, question}`，仅同源 admin 可用。最长等待 15 秒，同一后端进程最多同时测试 2 个连接。结果包含 `status`、`error`、`connected`、`messageCount`、`elapsedMs`、`request`、`frames`、`answer` 和 `previewsTruncated`；连接或接到握手消息不代表通过，必须提取到非空回答并匹配结束标记。测试不保存配置、不创建运行或评分，但请求可能让上游实际执行任务；超时、取消和断连不保证上游停止。回包总量限制 1 MiB，预览最多 20 条、累计 32000 字符，常见密钥字段隐藏。WebSocket 不跟随重定向，不支持 HTTP 接入。

回包可以是 JSON、纯文本或两者混合。纯文本回答使用 `textPath: "$"`，混合流中的 JSON 事件不作为正文；JSON 字段模式会跳过纯文本帧并继续等待，测试结果通过 `ignoredTextFrames` 提示。独立文本结束帧使用 `donePath: "$"` 和字符串结束值，例如 `doneValueJson: '"[end]"'`，会忽略配对的独立 `[start]` 帧，结束帧不拼入正文。只有开始/结束而没有回答仍失败；其他文本结束值按整帧精确匹配。测试预览同时显示标注类型的文本和 JSON，保留原有限额与常见凭据脱敏。连通性通过（连接成功且收到消息）与完整问答通过分开展示。

接入规则保存在现有 `evaluation_service_settings.overrides` JSONB 中，本次不新增数据库迁移。验证：`node --test test/json-service.test.js test/service-settings.test.js test/research-turns.test.js`；新传输测试使用本地模拟 WebSocket，不连接真实业务服务。

测评服务页支持下载空白 Excel 模板和批量导入。三个数据页为「服务配置」「出题场景」「题目示例」，通过服务标识及场景标识关联；「协议参考」及「START.HERE」只供阅读。同标识更新、新标识新增，未出现的服务不变；每个导入服务的提示词、场景和示例按表内内容完整替换。老服务选「保留现有」且请求及回包规则六列留空；新服务选「自定义JSON」。只出题服务维持「仅出题」。不支持删除服务或导入公式。

新版模板去掉技术标识列，使用服务名称、场景名称关联。浏览器自动识别新旧表头；新版预览请求带 `referenceMode: "name"`，旧版省略或传 `"key"`。名称匹配唯一现有服务／场景时保留内部编号，新名称自动生成编号。重复服务名称、同一服务下重复场景名称或平台已有重名都会阻止整批保存，避免猜测更新。名称比较去掉首尾空格后严格相等，更新时保留原名称；服务或场景改名应先在平台编辑页完成，再同步表格。红色表头和按条件提示的空白必填单元格帮助填写，平台校验为最终依据；旧版有标识模板继续兼容。

浏览器解析最多 10 MB 的 XLSX，`POST /api/evaluation/unified/service-settings/import-preview` 接收 `{version,sheets:{services,scenarios,examples}}`，每行是 `{row,values:{中文列名:单元格值}}`。仅同源 admin 可预览，请求上限 512 KiB；最多 100 个服务、500 个场景、5000 个示例。返回逐表逐行错误、变更摘要及规范化配置，任何错误都会清空可保存项。预览不写库、不连接业务服务。确认复用原保存接口的版本校验、事务与待派发任务保护，版本冲突须重新预览。

`maxConcurrency` 控制同一服务在当前后端实例的任务并发，范围 1–5，航空文献固定最高 1，仅出题服务留空。运行队列和批次配比上限读取此设置，同时受后端总并发及单服务硬上限约束。降低上限不终止执行中任务。此字段继续使用现有 JSONB，无须新迁移。专项测试：`node --test test/service-settings-import.test.js test/concurrent-runs.test.js`；数据库集成测试仅对新建临时库设置 `EVALUATION_SETTINGS_TEST_PG_SOCKET=/tmp/science-settings-pg.XXXXXX`（端口 55418），禁止指向业务数据库。

审核后手工执行 `migrations/016_evaluation_service_settings.sql`。迁移仅新增配置表和默认空配置，不回写运行、附件、批次或夜间题量；应用不会在启动时自动迁移。服务配置保存后对新任务生效，无须重启；有排队任务或批次正在生成或派发时，等待后再保存。新建夜间批次会跳过已暂停的服务，原方案的题量配置保留。旧的 Science Admin 后端不受此配置控制。

## 接口文档预览

`GET /docs` 提供 Swagger UI 只读预览，`GET /openapi.yaml` 返回 OpenAPI 3.0 规范；两者是免登录的静态文件，不涉及数据与凭据，页面内仅开放 GET 试调。规范源文件为 `docs/openapi.yaml`，随代码一起维护并提交：部署包由 `git archive` 生成，未提交的规范不会随发布上服务器。Swagger 静态资源来自 `swagger-ui-dist` 依赖，按白名单只读提供，不接受其他路径。生产经反向代理访问时需把 `/docs` 与 `/openapi.yaml` 一并转发到本进程；规范与实现不一致时以代码为准。测试：`node --test test/api-docs.test.js`。

## 架构与当前状态

```text
评测前端 / 自动化任务
        ↓ 使用独立测评会话验证用户身份与权限
测评后端（独立进程）
  ├─ 题库：题目、版本、生成与审核入库
  ├─ 运行核心：人工 / 自动任务共用，SSE 输出
  ├─ 评分：记录独立的执行与评分状态
  ├─ 服务适配：各被测服务各自的请求和评分接口
  └─ 运行记录与题库仓储：通过显式数据库连接访问
```

这是目标边界。登录和题库使用测评平台会话，并通过显式配置连接共享数据库；保留内部令牌保护的题目生成预览接口。运行核心已接入受权限与写入开关保护的创建、SSE、历史和详情接口，两类文献服务不依赖旧管理端归档及 MinIO。三类材料适配器与独立评分已接入；原自动化调度仍待迁移。现有管理后台仍处理当前运行流量与定时任务。

需要 Node.js 22。通过部署环境提供至少 32 字节的 `EVALUATION_SERVICE_TOKEN`，以及模型的 `DEEPSEEK_API_KEY`（可选 `DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`）。默认监听 `127.0.0.1:7714`，可使用 `EVALUATION_HOST` 和 `PORT` 配置。不要把令牌或模型密钥提交到仓库。

启动：`npm start`；隔离测试：`npm test`。启动时可从 Git 忽略的 `.env.local` 读取本地环境变量，已有进程环境变量优先。Mission 每日计划和测试机器人通知默认关闭，需显式配置；本进程不自动运行数据库迁移。

本地开发可用 `npm run dev`：启动器保留现有 SSH 隧道，并使用 Node.js 22 的监听模式在已加载的后端源码变化时重启服务；不用安装 nodemon。自动重启会中断进行中的请求、测评或评分，远端任务不一定随之停止，请勿用于生产和正在运行的重要任务。修改 `.env.local` 或启动脚本后仍需手动重启开发进程，运行配置及写入开关由现有环境决定。

`GET /health` 返回存活状态。`POST /api/admin/team-services/evaluations/question-bank/generate` 需服务端 Bearer 令牌，接收 `{ "serviceKey": "alloy", "topic": "合金性能", "count": 2 }`，返回 `{ "items": [{ "serviceKey": "alloy", "question": "..." }], "model": "..." }`，错误格式为 `{ "error": { "code": "...", "message": "..." } }`。该接口只返回候选，不写数据库。浏览器不得直接使用该令牌：管理端代理必须先验证用户身份及 `team-services:write` 权限。当前代理尚未切换。

运行记录仓储已迁入，必须由调用方显式注入 PostgreSQL 连接池，并检查数据库名为 `science_admin` 或独立测评库 `science_evaluation`；运行核心可以接收该仓储。服务入口已为登录与题库创建连接池，运行记录仓储已接入单题运行接口，写入默认关闭。现有表依赖旧后端迁移 041、042，不能自动执行迁移或擅自迁移生产数据。

## 独立登录

配置 `EVALUATION_DATABASE_URL` 后启用，必须同时设置 `EVALUATION_PUBLIC_ORIGIN` 为浏览器实际访问的 HTTPS origin（非生产环境允许 localhost HTTP）。连接会先验证数据库名是 `science_admin` 或 `science_evaluation`。首次使用前需审核并手工执行 `migrations/001_evaluation_sessions.sql`；进程不会自动建表或迁移。生产数据库、连接配置和部署均须另行确认。

本机可选用 SSH 隧道连接远端独立库：设置 `EVALUATION_DB_TUNNEL_ENABLED=true`、`EVALUATION_DB_TUNNEL_HOST`、`EVALUATION_DB_TUNNEL_USER`，以及可选的 `EVALUATION_DB_TUNNEL_SSH_PORT`、`EVALUATION_DB_TUNNEL_LOCAL_PORT`、`EVALUATION_DB_TUNNEL_REMOTE_PORT`。启动器负责创建隧道并在退出时关闭，若本地端口已被占用则拒绝启动，不复用未知隧道；`EVALUATION_DATABASE_URL` 必须指向隧道本地端口和 `science_evaluation`。`.env.local` 包含凭据时须限制文件权限，不提交版本库。

认证读取 `auth_users` 和管理端权限表；需要 `team-services:read` 或 `team-services:write`。支持现有 scrypt、Argon2 哈希、TOTP 与一次性备用码；备用码消费会更新所连接数据库的用户表。连接独立 `science_evaluation` 时，账号和权限是迁入时的副本，不会自动与原 Science Admin 数据库同步。每次读取会话都校验密码哈希、token_version 和当前权限；旧数据库实现中的 `auth_users` 没有禁用状态字段，因此不能仅靠此表识别产品用户禁用状态，接入前需要核对账号禁用数据源。

- `POST /api/auth/login`：JSON `{username,password,rememberMe,totpCode}`；成功设置 HttpOnly、SameSite=Lax Cookie。未勾选记住时为浏览器会话 Cookie，服务端最长 12 小时；勾选后最长 30 天。需要二次验证时返回 `2FA_REQUIRED`。
- `GET /api/auth/me`：返回当前用户和权限；会话无效 401，权限不足 403。
- `GET /api/evaluation/accounts`、`POST /api/evaluation/accounts` 用于分页搜索和创建普通评测账号，仅独立 `science_evaluation` 中有读写权限的 `admin` 可调用。事务内核对 `evaluation-local` 的原有读写角色，账号、角色和仅查看设置一起保存。初始密码为 4–12 个字符，使用 Argon2id 哈希，接口不返回密码。
- `PATCH /api/evaluation/accounts/{id}/access` 供 `admin` 分配普通账号的测评权限，接受 `mode`（`read_only`、`single` 或 `multi`）、`serviceKeys` 和 `allowManualBatch`。仅查看账号的有效权限为读。单轮可发起获准服务的单题和首轮重跑，多轮额外开放追问、重试追问及多轮评分。手动组合批次和开放式测试整批单独授权。调用时仍用现有服务启用条件和运行归属规则。
- `PATCH /api/evaluation/accounts/{id}`、`POST /api/evaluation/accounts/{id}/reset-password`、`DELETE /api/evaluation/accounts/{id}`：仅 `admin` 可修改普通评测账号的显示名称、重置密码或删除。后端保护用户名 `admin`、`is_admin` 账号及具有其他角色或异常评测角色权限的账号；用户名不可修改。重置密码使现有会话失效。删除通过撤销评测角色和失效会话实现，保留账号标识和历史运行记录，用户名暂不可复用；正在运行的评测不自动停止。生产环境账号变更属于生产数据写入，需有明确授权。
- `POST /api/auth/logout`：退出当前会话；`POST /api/auth/logout-all`：退出测评平台所有会话。写请求必须携带与配置一致的 Origin。

启用账号测评权限前手动执行 `migrations/031_evaluation_account_access.sql`。迁移保留旧账号的原权限，新账号默认仅查看。权限调整从现有会话的下一次请求生效，历史继续按原归属读取，已提交的运行按原流程收尾。夜间自动任务使用平台配置。生产迁移须另行确认。

Cookie 在生产或 HTTPS 下启用 Secure；必须经 HTTPS 同源反向代理访问，禁止将内部数据库及服务令牌暴露到浏览器。限流目前为单进程内存计数，分别按连接 IP 和账号限制，重启会清空，代理后的 IP 可能都是代理地址；多实例或反向代理部署前应在可信网关配置统一限流。过期会话不会自动清理，需后续设计安全的清理任务。前端登录和题库已切换到新会话；新的统一运行代理也使用测评会话；保留的旧原生运行代理仍依赖旧会话。

## 题库

题库使用既有 `eval_questions` 和 `eval_fixed_case_overrides` 表，依赖管理端迁移 039、040 及其内置题基线；本进程不会自动创建或迁移这些表。`GET /api/question-bank/access` 返回当前权限；`GET /api/question-bank/questions` 支持服务、题目类型、测试集、状态、搜索与分页；`GET /api/question-bank/question?id=&datasetVersion=` 返回单个题目版本，供独立详情页读取；`POST /api/question-bank/generate` 生成候选；`POST /api/question-bank/random-save` 保存确认后的随机题；`POST /api/question-bank/import`、`PUT /api/question-bank/update`、`DELETE /api/question-bank/delete` 管理固定题和随机题；`PUT /api/question-bank/domain` 调整领域。随机题改题面以 `gen-edit-vN` 追加版本，旧版本退休且历史引用保留；删除普通导入题或随机题时移除指定的当前版本，已删除的版本不可恢复。内置固定题保留停用标记，防止重新出现。删除题目不会删除历史运行或评分记录。领域纠错不更换题目 ID，目标领域已有相同题目时拒绝操作。随机题使用既有 `rnd:服务:指纹` 身份与 `gen-v1` 版本，同服务同指纹优先复用已有活跃随机题；返回新增和复用数量。前端服务端代理将测评会话传给后端；列表要求 `team-services:read`，生成和修改要求 `team-services:write`。写请求校验来源。

新批次的 `alpha-rsi`（1110）与 `alpha-combined-rsi`（1109）复用同一组配比题，题量不同时共同题数取较小值，各次运行独立记录。可通过方案的 `rsiManufacturingCount` 另行设置 1109 制备专项题数，省略时为 0；两类题共用 1109 的并发上限，合计最多 100 次。方案未给 1110 分配题量时不存在共同配比题，1109 的题全部按制备专项生成和标记（题面带制备要求）。新计划以 `rsiQuestionLayout: "shared-v2"` 保存这一规则，`shared-v1` 及更早的快照仍按原题型出题和标记。已生成的历史批次及其题目快照不变。单题生成可对两个 RSI 指定 `questionKind: "composition"`，对 1109 指定 `"manufacturing"`。

迁移 `015_question_test_sets.sql` 为题目增加 `test_set` 和 `applicable_services`：固定题可按测试集筛选，一条测试集题可声明同时适用于多个服务；历史题目的适用关系保留。`GET /api/question-bank/test-sets` 返回测试集名称与数量。「材料研发测试案例集」现有 01–23 已回填；其余材料配比题可执行 `node --env-file-if-exists=.env.local scripts/import-material-case-set.js` 幂等补导。该测试集中的材料案例仅供合金材料服务按服务出题时参考；两个 RSI 与新材料 RSI 不使用题库案例，按场景式出题。

随机题保存、固定题导入、编辑和删除默认关闭，需明确设置 `EVALUATION_QUESTION_BANK_WRITE_ENABLED=true` 才能使用；生产环境开启前须先获得用户确认。出题只返回候选、不写入题库；除 1109 默认随机题外，模型出题会调用已配置的模型。用户在前端确认后才保存。编辑保留旧版本，删除只退休记录。题目数据、固定题覆盖及历史版本与旧管理端共用，不能擅自迁移或修改生产数据。内置题清单来自迁移时的旧后端版本；如旧管理端变更基线，需要同步核对清单和版本。

后续迁移顺序：接入真实数据库和服务适配、题库版本、用户权限与网关、前端与自动任务调用、影子验证和逐步切流；保留回滚通道。

### 领域分类

新题按领域创建，不绑定服务；九个领域供手动录入、Excel 导入和 AI 生成使用。历史题默认未分类，可在详情指定领域。原按服务生成和保存接口保留。领域作为独立分类信息，固定题和随机题均可纠错；新建领域题使用与领域及题面无关的稳定 ID，历史 ID 原样保留。领域题可从题库带入新建测评，运行时选择服务；带专属评分规则的旧题首版明确拒绝，不静默丢弃规则。

启用前须审核并手工执行 `migrations/002_question_domains.sql`，只新增 `eval_questions.domain_key` 可空列及索引，不自动改写旧题；迁移仅允许 `science_admin` 或 `science_evaluation`。应用不会自动执行迁移。对共享或生产数据库执行迁移须先获得用户确认。

## 文献单题测评

文献检索和航空文献共用问答协议，独立配置连接地址：

| serviceKey | 展示名称 | 环境变量 | 执行超时 |
| --- | --- | --- | --- |
| `literature` | 文献检索 | `EVALUATION_LITERATURE_WS_URL` | 360 秒 |
| `literature-aircraft` | 航空文献 | `EVALUATION_AIRCRAFT_LITERATURE_WS_URL` | 240 秒 |

分别配置对应服务的 `/start` WebSocket 地址，并设置 `EVALUATION_RUN_WRITE_ENABLED=true` 后才允许创建运行。只配置航空文献时可单独使用，不依赖 1106；未配置的服务在前端不可选，后端也拒绝其创建请求。全局写开关关闭或缺少写权限时，两者均不可执行。可用状态只代表已配置，不表示实时探活成功。

题目通过 `instruction` 字段提交，每次运行生成独立 taskid；正文逐帧转发，`[start]`/`[end]` 构成完整结束条件。连接中断或超时会保存失败状态及已有回答，不自动重试被测服务。不产生旧管理端报告/证据对象、不启动夜检；运行结束后接入下述独立评分。

审核并手工执行 `migrations/003_evaluation_runs.sql` 可建立与管理端 041/042 兼容的运行记录及幂等键存储。仅允许 `science_admin` 或 `science_evaluation`；现有运行表和记录保留，不自动执行生产迁移。启用共享库的写入或部署前另行确认。

- `GET /api/evaluation/unified/services`：返回主服务与五类下游服务及各自可用状态；只有对应适配器已配置、具备写权限且写入已启用时标为可用。
- `POST /api/evaluation/unified/runs`：要求 `team-services:write`、同源 Origin 及 1–128 字符 `Idempotency-Key`。请求 `{serviceKey,question,questionId?,datasetVersion?,sourceType?}`；题库来源字段须完整，后端核验有效版本与原题，服务型旧题仍约束服务，领域题可选择被测服务。来源统一为人工运行。成功返回 `{runId,serviceKey,reused}`。
- `GET /api/evaluation/unified/runs`：要求 `team-services:read`，支持 `origin/page/pageSize`，以及 `q/domain/questionId/datasetVersion/from/to` 筛选；沿用管理平台授权用户共享查看运行记录的范围。
- `GET /api/evaluation/unified/runs/:id`：回答及题目版本快照；服务重启后返回 `recoveryState=snapshot_only`，不自动重跑，也不更新其他进程的旧评分。
- `GET /api/evaluation/unified/runs/:id/events`：SSE，先给 `snapshot`，再给 `execution/text/state/run/score/done/error`。客户端断线不会取消执行，可重新订阅；无本进程执行状态时只返回快照并关闭连接。

多个运行可同时提交。每个服务最多同时执行 5 个，当前进程合计最多 25 个；超出执行容量的运行先保存为 `queued`，按服务有序等待，其他服务仍可使用空闲容量。最多等待 300 个，队列满时拒绝新请求。开始执行后会发送 `execution` 事件；切换页面或断开 SSE 不会取消任务。并发额度仅对当前进程生效，多实例不共享上限；五个并发对每个真实服务的容量影响尚未验证。批次配置可按服务另设批次并发上限（`config.concurrency`，1–5，缺省不单独限流），只收紧本批次内同时执行的运行数，全局每服务上限仍兜底；排队恢复沿用创建时保存的并发配置。方案清单接口以 `concurrencyCaps` 返回每服务可设置的上限。

启用运行写入后，后端启动时及运行期间定期恢复已保存完整派发快照的人工排队任务和 Mission 每日计划排队任务。保存的题面、题目版本、案例配置及已有规则快照不因重启而重新读取；服务地址发生变化时不会自动派发。派发前通过数据库原子地将 `queued` 改为 `running`，只有抢占成功的进程才调用服务；两个已升级进程争抢同一记录不会重复派发。已标记为 `running` 的任务即使进程中断或数据库响应不确定，也不会自动重发，需核对原运行。旧版未保存完整快照的排队记录及其他自动化/旧入口任务不会自动恢复。上线时必须先停掉旧版进程，旧版没有原子抢占保护，不能与本实现混合调度。执行队列恢复不涵盖进程中断时正在等待的评分。

测试：`EVALUATION_RUN_TEST_PG_SOCKET=/tmp/evaluation-auth-pg.XXXXXXXX npm test` 启用独立运行 PostgreSQL 测试，该变量必须指向专用临时实例。与 `EVALUATION_TEST_PG_SOCKET`（题库）分别使用独立实例，避免并行测试写同一张表。迁移及测试均不得指向共享库。

恢复专项：`EVALUATION_RECOVERY_TEST_PG_SOCKET=/tmp/evaluation-auth-pg.XXXXXXXX node --test test/queue-recovery-postgres.test.js`，必须使用新建的专用临时 PostgreSQL，不可连接共享数据库。

## 已停用材料服务的历史记录

1111 合金材料和 1112 合成制备只保留历史读取。新材料启用或换地址时已有记录、结构化结果与产物链接继续按原服务地址读取；历史资产由原服务保存，是否仍可访问取决于原服务状态。

`GET /api/evaluation/unified/runs/:runId/artifacts/:index` 使用现有会话和读取权限，按运行已保存的产物索引只读代理，不接受客户端URL。只允许该运行服务的任务资产/文件路径和已核对的公开材料产物源；禁止凭据、重编码路径、重定向及HTML/SVG等主动内容。15秒超时、32MiB上限，固定扩展名MIME及nosniff/sandbox响应头；403/404/413/415/502分别表达来源、缺失、大小、类型和上游错误。不会归档、生成或回写成果，文件过期时前端显示恢复入口。

材料适配器收尾保证completion正常结算：非法Unicode成果名会跳过对应预览并记录artifactError，保留正文、快照和其他可用文件；其他成果整理异常将当前运行标为失败并保留已有输出，避免未处理的异步异常影响进程和执行容量。

`requirement_review_request` 覆盖两类文献及三类材料服务：没有具体问题时自动继续，有问题时由模型按题目生成逐项答复并使用 `action=apply`。模型补充可能包含假设，不是用户授权；请求、答复、模型及发送结果随运行保存。相同请求只答复一次，单运行最多处理10个请求；模型不可用、格式错误、服务拒绝或发送失败时明确结束。未知追问协议会保留原请求并显示，未经核实不猜测答复格式。仅返回等待状态且原运行正常结束时，统一运行层最多自动补充后重新发起一次；如果服务明确返回 `input_error`（输入校验失败），或结论包含「当前任务无法回答」等失败信息而没有具体追问，则视为该服务不支持修改问题后继续回答：不生成补充、不重发，直接保留服务错误，避免用散文答复掩盖字段结构问题。

既有人工reply接口保留兼容：`POST /api/evaluation/unified/runs/:id/reply`，仍校验写权限、同源、写开关、当前进程发起人、请求身份和必填项，重复/过期答复拒绝。正常新运行不再进入人工等待；原人工记录和重启快照不自动续跑或回写。

专项验证：`node --test test/material-evaluator.test.js`；`EVALUATION_MATERIAL_TEST_PG_SOCKET=/tmp/evaluation-auth-pg.XXXXXXXX npm test`启用材料HTTP/持久化测试，该临时实例须与运行/题库测试分别隔离。前端`yarn test:services`覆盖结果、确认表单及安全展示。

## 独立评分（evaluation-v1）

当前主服务及五类下游服务运行结束后自动检查原始Markdown并分别调用DeepSeek、千问，不再依赖原服务评分接口。执行失败/没有输出的运行不生成完整模型评分；模型未配置、失败、超时不记零分，也不改变执行结果。读取历史不发起模型调用、不回写旧数据。

- 模型配置仅来自后端环境：DeepSeek优先`EVALUATION_DEEPSEEK_API_KEY/BASE_URL/MODEL`，兼容`DEEPSEEK_API_KEY/BASE_URL/MODEL`，默认deepseek-chat。千问优先`EVALUATION_QWEN_API_KEY/BASE_URL/MODEL`，兼容`QWEN_API_KEY/BASE_URL/MODEL`以及旧`NPC_API_KEY/NPC_API_BASE`和`DASHSCOPE_API_KEY`；默认qwen3.8-flash与北京兼容入口。各地区密钥与模型可用性由部署配置决定，不自动读取旧管理端.env。客户端使用JSON Object、temperature=0；千问关闭thinking。参考[DeepSeek JSON模式](https://api-docs.deepseek.com/guides/json_mode/)、[千问结构化输出](https://www.alibabacloud.com/help/en/model-studio/qwen-structured-output)。
- 只根据题面提取一份冻结要求清单（最多15项），DeepSeek不可用时可由千问提取；不把答案或另一模型评分放入清单生成。重评同题同规则版本复用清单。
- 维度0–100：默认可读性40%、专业性40%、图文辅助20%。图文不适用由冻结清单确定，其余维度各50%；总分由程序计算，两模型不取平均。图表按帮助程度评分，未打开图片/附件内容需显式说明。
- 各模型分别保存评语、亮点、不足、建议与逐要求证据。成果项met/partial引用必须是答案或结构化材料的连续原文；不能核对时降为unclear并触发一次修正。约束使用下述范围核验。关键要求未满足时不能合格，截断时不认定完整合格。总分不等同科学正确率，未做独立外部核验。
- Markdown机检使用CommonMark/GFM/remark-math及KaTeX，按展示规则排除已识别的控制标记和隐藏思考，再检查正文；问题行列与片段仍指向原文。HTML和HTML代码示例不因标签本身报警；非法公式及不安全链接仍提示。代码和货币不当公式；围栏开放为提示，非法KaTeX为错误；链接仅查格式/协议，不发出远程访问。最多检查120000字符、100项问题；不完整输入标partial/not_evaluable。
- 两位运行评委使用过滤协议后的正文片段；正文片段编号仍按对应原文还原证据。支持视觉的评委可同时接收运行中发现且安全读取成功的图片，按评委记录发现与发送数量；未发送的图片不会被视为已检查。运行中已保存且来源符合产物代理规则的 PDF、CSV/TSV、JSON/JSONL、Markdown 和常见文本可作为评分证据；独立的「回答直接评分」可随答案提交附件，图片交给支持视觉的评委，文字类由服务端抽取正文后按文本评分。视觉判断与模型评分均未做独立科学核验。历史结果不会自动重算。
- 单次评分的正文（含团队输出与最终总结）最多300000字符，正文与结构化材料合计最多600000字符，剩余预算可供结构化材料使用；过程消息另有独立上限。服务结构化快照超过约120000字符时，评分只保留状态、要求、结论等关键字段和有界摘要，明细字段标记为已摘要，避免整段 JSON 被截断；摘要不视为输入不完整。敏感字段和URL认证参数隐藏；超过输入或保存上限时显式保留截断提示。上限按JavaScript字符串长度计算，不等同模型token上限；实际模型上下文、超时及调用费用仍受部署配置和文本内容影响。每次模型请求90秒、JSON响应512KiB、最多6000输出token；JSON解析、结构或必要证据不合规共用一次修正额度，单评委最多两次；HTTP失败和超时不自动重发。全轮210秒，当前进程最多4轮评分并发；自动评分容量不足时等待，队列满才提示可稍后重评。手动重评容量不足时返回繁忙，未占用评分租约。执行并发容量与评分分开释放。
- run.scoring保存版本、评分输入版本、轮次ID、输入摘要、冻结清单和起止时间；run.markdownSyntax及scores保存机检和独立评分。全程沿用既有JSON列，无新增迁移。评分在初始状态、逐模型返回及结束时保存并通过run/score事件更新。

运行评分从已保存产物、可见正文及团队输出中发现图片，远程图片沿用产物代理的运行来源、任务路径和禁止重定向规则读取，内嵌图片直接校验；只接受实际内容为 PNG、JPEG、GIF 或 WebP 的图片。只有运行产物及产物代理允许读取的图片计入输入完整性；正文引用的外部图片不联网读取，只记录为未纳入的外部图片，不再因此把整轮评分标为参考分。每轮最多发送6张、单张最多4MiB、总计最多12MiB；来源不符合产物代理规则的图片单独计数。题面明确依赖图片时，未发送的运行图片令该评委的输入不完整；其他图片只记录覆盖缺口。旧冻结清单以图文评分适用性判断是否沿用整轮标记。图片内容以数据发送给评委，不保存图片数据到评分结果；`quality.source.imageCoverage` 记录发现、发送和未纳入的外部图片数量。模型支持视觉但不保证识别正确；GIF 动画的理解范围取决于模型。默认仅对已识别的官方模型和服务地址启用视觉，可通过 `EVALUATION_DEEPSEEK_VISION_ENABLED` / `EVALUATION_QWEN_VISION_ENABLED` 显式设置 `true` 或 `false` 覆盖，使用自定义模型前应核实其图片输入能力。长文本及图片会增加调用耗时与费用，仍受模型上下文和请求超时约束。

附件读取沿用产物代理的来源、任务路径、超时和禁止重定向。每轮最多下载 6 份，单份最多 3 MiB，最多提供 16000 字符，整轮附件文本最多 48000 字符且占用当前评分输入的剩余预算。PDF 在独立线程提取最多前 20 页文字，不做 OCR，单份提取上限 5 秒。评委可引用 `attachment:N:偏移` 片段，平台核验本轮确实提供了该片段。评分结果保存附件覆盖、已核验引用和来源摘要，完整附件内容仍由原服务提供。重评按保存的产物地址重新读取；文件过期、来源不可读、超限或部分纳入时分别记录覆盖。需要未读内容的要求可以待确认，其余要求照常评分。

材料配比 RSI 的单次优化如能从最终交付的同任务 JSON 核验候选清单，且题面只给出候选组数上限，则以最终候选数量与服务记录的可行性、物理校验状态判断对应数量项。搜索历史不计入候选组数。有至少一组可行候选且未超限时，数量项通过；其他要求继续按冻结清单评估。多组独立任务和复合数量条件由评委核验。

### 调用接口

继续使用测评会话鉴权。所有读取要求`team-services:read`；写入要求`team-services:write`、同源Origin、非cross-site及`EVALUATION_RUN_WRITE_ENABLED=true`。通过 HTTP 调用的外部自动化须带已授权会话及配置的公开 Origin；内部每日调度使用独立的服务端身份与幂等范围，不新增免登录公开接口。

- `POST /api/evaluation/unified/runs`沿用原请求与幂等契约，创建执行后自动评分；GET详情或SSE获取结果。
- `POST /api/evaluation/unified/runs/:id/score`，请求`{}`与1–128字符`Idempotency-Key`：对本人运行或共享自动化运行的已保存输出重评，202返回`{runId,attemptId,reused}`，不调用被测服务。已取消或失败的运行有可用输出时允许显式重评，按不完整输入标记参考分，不能认定完整合格；没有可评分输出时返回明确错误，不创建新评分轮次。执行中或同轮评分中返回409；并发实例通过数据库轮次条件抢占，按用户和键去重。最多保留20轮（包含失败轮次）的评分历史，超过后拒绝继续，旧分保留。不同运行各自隔离。
- `GET /api/evaluation/unified/runs/:id`含`canRescore`，只表示当前权限/开关/快照允许，最终POST仍校验。重启后未过期评分只返回快照；过期pending在响应中标失败供显式重评，不回写原记录、不偷偷续跑。
- `POST /api/evaluation/unified/runs/:id/rerun` 以空对象和 `Idempotency-Key` 重新测评本人已结束的人工记录，需要读写权限、同源和运行写入开关。事务内创建同题、同服务及原规则快照的新运行，保留原运行及其回答、成果和评分。同键恢复同一新运行；自动批次、执行/评分中和原服务地址变化时拒绝。详情通过 `canRerun` 和 `rerunPreservesOutput` 表示能力，最终 POST 仍须校验。隔离数据库测试：`EVALUATION_RERUN_TEST_PG_SOCKET=/tmp/evaluation-rerun-pg.XXXXXX node --test test/rerun-postgres.test.js`，仅专用临时实例端口 55484。
- `GET /api/evaluation/unified/runs`含两模型轻量分数/状态摘要，不返回完整评语。
- `GET /api/evaluation/unified/question-scores?items=<JSON>`，最多50个`{id,datasetVersion}`，返回同题同版本、各服务最近一次运行的`runId/serviceKey/scores`摘要。题库修改版本后不沿用旧分。

测试：`node --test test/scoring.test.js`；`EVALUATION_SCORING_TEST_PG_SOCKET=/tmp/evaluation-auth-pg.XXXXXXXX node --test test/scoring-postgres.test.js`仅接受专用临时PostgreSQL。测试独立于其他三个数据库测试实例，不允许连接共享数据库。真实模型联调使用公开虚构样本，不发送历史业务答案。多人评分、榜单、周报发布和数学建模参考尚未实现。

## 可维护评分规则与执行交付评价

沿用 `evaluation-v1` 结果结构，以 `ruleSnapshot.id/version/hash` 独立记录规则版本。默认内容权重仍为40/40/20，新运行使用生效规则中的权重，图文不适用时其他维度按比例归一化。

`migrations/004_evaluation_scoring_rules.sql` 新建规则、当前生效指针和操作记录三张表，只允许 `science_admin` 或 `science_evaluation`，必须审核并在授权数据库手工执行。应用不自动建表或迁移。未迁移时只读返回内置规则，写入不可用。

设置 `EVALUATION_RULES_WRITE_ENABLED=true` 才能维护，默认关闭。读取使用测评会话和 `team-services:read`，维护还需 `team-services:write`、同源 Origin 和非 cross-site。所有维护POST均要求JSON及UUID格式的 `Idempotency-Key`，最大96KiB。

| 接口 | 请求与行为 |
| --- | --- |
| GET `/api/evaluation/rules` | 返回 `{items,active,template,stateRevision,storageReady,canWrite,events,document}`，最近50版及生效版 |
| POST `/api/evaluation/rules` | `{name,changeNote,config}` 创建草稿；同创建键同请求恢复原记录，冲突409 |
| POST `/api/evaluation/rules/:id/save` | `{revision,name,changeNote,config}`，仅草稿可编辑，冲突409并保留客户端输入 |
| POST `/api/evaluation/rules/:id/publish` | `{revision}`，需已保存变更说明；发布后固定 |
| POST `/api/evaluation/rules/:id/activate` | `{revision,stateRevision}`，仅已发布版可生效，并发切换检查生效指针版本 |
| POST `/api/evaluation/rules/:id/archive` | `{revision}`，生效版禁止归档，历史保留 |

`config` 包含 `weights:{readability,professionalism,visualAids}`（整数合计100，前两项合计大于0）、`passScore`、`markdownGate`、`contentInstructions`、`completionInstructions`、`experienceInstructions` 及 `efficiencyRules:[{serviceKey,phaseKey,label,warningSeconds,criticalSeconds}]`。三项说明各最多6000字符；最多20项阶段阈值，提醒大于0、严重大于提醒且不超过86400秒。`serviceKey=*` 表示通用，同阶段具体服务配置优先。

新运行在创建时即持久化完整 `run.ruleSnapshot`，之后规则切换不影响该运行。重新评分沿用原快照及同规则下的冻结要求；无快照的旧记录保留旧评分方式，不自动回填。规则读取失败时不会先发起远端执行，客户端不能从运行请求覆盖服务端规则。

两家评委新增 `deliveryReview` 和 `experienceReview`，检查实际交付、无关实现细节、准备替代交付、缺乏依据的完成声明和重复准备。问题须引用保存原文；明确开发或排障任务允许相关技术说明，不能按关键词硬扣分。`quality.qualification` 合并内容合格线、关键要求及可选Markdown门槛；效率独立展示，不因耗时修改专业性。缺少证据或截断不能认定完整合格。

文献和材料适配器按接收时刻记录明确 `phase_start/phase_end/stage_start/stage_end`，或带阶段标识及 `started/running/completed` 状态的事件，不从自然语言或上游自报秒数推断。最多200个事件及50条过程文字，每条1000字符。明确起止用于时长；开始加明确运行中事件只证明已持续时间；孤立开始、重叠开始或缺失事件无法评估，不能用总耗时替代阶段耗时。`run.scoring.efficiency` 保存结论和计时证据，模型输入补充总耗时及最多12000字符脱敏过程文字，缺少过程时明确仅覆盖回答。

内置团队查询阈值为60秒提醒、180秒严重，仅用于明确的 `team-discovery` 阶段，须按真实样本校准。配置 `mission-material` 等名称不会注册服务或接入协议；Mission阶段以实际适配器上报为准，本任务未重评截图中的历史任务。

专项：`node --test test/scoring-rules.test.js`；`EVALUATION_RULES_TEST_PG_SOCKET=/tmp/evaluation-auth-pg.XXXXXXXX node --test test/scoring-rules-postgres.test.js`。端口55481，只能指向新建专用临时实例，不与其他测试共用数据库。规则模块本身不发送外部通知。

### 评委证据与约束核验（source-v2）

评分JSON只输出一个对象，包含内容、要求、交付与体验全部字段。待评文字按原始顺序提供带来源的 `passages`，相邻短行合并为不超过300字符的连续原文片段，片段编号仍按原文偏移生成。文字证据引用真实片段编号，如 `["answer:0","P1:0"]`，由程序取回逐字原文；同时兼容 `[{source:"answer"|"structured"|"P1",quote:"连续原文"}]` 并逐段核对指定来源。图片证据使用 `image:1` 等本次实际发送的编号，程序仅校验该编号确实发送给对应评委，不验证视觉判断是否正确。返回结果保留字符串 `evidence` 并附 `evidenceRefs`。旧格式的单个 `answer: '原文'` 等包装只有在内部引用仍逐字匹配时才可兼容；不补齐省略号、不拼接为伪原文、不接纳改写。成果证据不接受过程消息。

新冻结清单区分 `kind=deliverable|constraint`，约束核验范围为 `scope=output|all`。约束通过可以使用 `verification={method:"scope_review"}`（核验范围由冻结清单唯一决定，返回结果补全该范围），表示检查完整的保存来源而未发现违规，不要求引用不存在的文字；输入截断、附件正文未全部纳入或所需过程未记录时不能使用完整范围核验，仍可引用已读证据证明具体要求，违反约束仍须引用真实违规内容。非关键约束保留逐项判断，不否认已交付的成果；关键约束不满足仍阻止合格。旧冻结清单不重写，没有类型时按成果项处理。

评委证据不合规保留 `evaluationIssues`，无法确认的要求/交付显示 `unclear`，不据此把完整答案算为内容缺失。JSON解析、结构或必要证据共用一次修正额度，返回 `attempts` 和 `repairStatus`；若修正仍失败但首轮已有可审阅评分，保留其不确定结果和复核提示，不编造零分。两轮都没有可用评分则显示模型失败。读取历史不触发重评或数据回填。

回归：`node --test test/scoring.test.js test/scoring-rules.test.js test/scoring-regressions.test.js`。真实模型样本与输出只保存到本地临时文件，不连接共享数据库或触发真实Mission任务。

## 本地同题回答对比

本地单实例设置 `EVALUATION_ANSWER_COMPARISON_DIR=.local/answer-comparisons` 并配置两家模型后，已结束的运行可手动发起同题对比。两家模型只收到原题。对比使用保存的产品回答文本和两个模型各自的回答，分别按同一评分规则和要求清单进行双评委三轮评分。每位评委保留中位数评语、三轮分数和复核标记。对比仅评文本，独立保存于指定的私有目录。刷新页面读取已有进度，失败后可以继续。此本地对比的模型调用未接入统一评分用量报表。

审核并执行 `migrations/026_research_turns.sql` 后，追问自动使用与首轮相同的测评数据库，不再读取 `EVALUATION_RESEARCH_TURNS_DIR` 或写入 JSON 文件。运行发起人可在已完成的高级研究、Mission 主服务、Physics MoE、材料配比 RSI、配比＋制备 RSI、新材料 RSI、文献检索、航空文献以及符合条件的普通新材料人工单题下继续追问。新建单题的结果页和运行详情都用同一个对话输入框。高级研究沿用原网关，其他服务也须与原运行保存的入口一致。普通文献使用同一服务的检索问答接口并列出本轮来源。材料配比 RSI 对相对温度改动可能采用默认工况，使用时应核对报告的实际计算条件。普通新材料的固定化学式单题支持直接打字（如“把锆换成铪，只要两个候选”），可替换一种元素及修改候选数（1–10）。接口仍支持提交结构化条件。测评端完整解析这两类条件后才发起生成，保留用户原话；含有未识别要求时提示修改。服务从独立字段接收目标化学式和数量，发送后界面在对应轮次显示这两项。测评端核对实际生成的每个候选组成及总数后才接续本轮。新材料 RSI 已验证在原化学式下调整候选数量；元素替换仍须核对实际生成的组成。追问仅发送题面、已发送的补充条件及逐轮可见回答；每轮的正文、状态、附件及成果引用保存在数据库，刷新和更换后端进程后可恢复，原有首轮评分和自动测评保持单轮语义。运行中的轮次可由发起人停止，已生成的部分正文会保留并记为失败；失败或已停止的轮次可原地重新生成，同一对话没有生成中的轮次时可删除已结束轮次，删除后不再进入后续追问的上下文。数据库事务统一控制重复派发和并发；执行进程每秒保存可见进度并续租，60 秒未续租后读取时标记为中断并保留已存正文，不自动重发。停止操作经数据库传给执行进程；停止本端等待不代表远端已确认终止。旧文件导入见 `ops/README.md`。

高级研究与 Mission 主服务的人工单题可以上传和复用个人附件。开发环境默认使用 `.local/input-files`，正式环境用 `EVALUATION_INPUT_FILES_DIR` 指定账号可写的持久目录，例如发布目录之外的 `shared/input-files`。文件按登录账号隔离，运行及追问只保存附件引用。本地上传最多 4 MiB/份，每次选择最多 6 份且合计 12 MiB，个人空间上限为 200 份和 100 MiB。
服务通过 `file_metadata` 读取两小时有效的下载地址。由 `EVALUATION_INPUT_FILES_ORIGIN` 指定团队服务可访问的前端源地址，HTTPS 的 `EVALUATION_PUBLIC_ORIGIN` 可直接作为默认值。部署时保证 `/api/evaluation/input-file-delivery/` 能路由至测评前端并转发给同一文件存储实例。没有可用源地址时，文件仍可上传和复用，带附件的请求在派发前提示配置缺失。

## Mission_ScienceMaterial 主服务与每日测评

`advanced_research` 支持单题、手动批次及夜间方案。批次按指定题量独立生成物理泛化题，接受独立的并发设置；旧方案中缺少该项时按 0 题处理。与 Alpha 使用同一入口时，设置 `EVALUATION_ADVANCED_RESEARCH_WS_URL=ws://xa1.puhuacloud.com:23513/start`，并检查服务配置中的地址覆盖。连接这个共享网关时，首包带 `type=advanced_research`，`idea` 为包含 `current_query` 和空 `history` 数组的 JSON 字符串。每道题使用独立任务 ID，用户名为 `science-evaluation`。独立部署的直连地址沿用原有纯文本题面协议。

通过 `EVALUATION_MISSION_MATERIAL_WS_URL` 显式配置 WebSocket 入口，启用运行写入后可手动测评。每次使用独立 `taskid`、当前题面 `idea` 和 `has_context=false`，不发送上游路由 `type` 或历史消息。正文立即转发；JSON 按返回的 `type` 分流。Mission 必须等连接正常关闭（1000/1001）并排空已收到的消息后才完成，子步骤、总结结束帧或正文中的 `[end]` 不单独结束整轮。需求确认无问题时自动继续，有问题时逐项生成答复；普通补充输入和新版 `display.followup_request` 按题目自动生成补充。审批请求不自动批准，满意度反馈卡收到后，若仍无可见作答则请求继续原题，每次测评最多一次；已作答或用过这次机会时结束追加。确认过程随运行保存，同一追问不重复答复；只有服务正常返回等待补充状态并结束时，才最多补充后重新发起一次。进度只记录服务实际发出的消息和明确阶段事件。

Mission 和实时探针使用同一 `ws` 客户端，继续协商消息压缩，并限制单条消息解压后最多 8 MiB，避免快速收尾时原生客户端漏处理末尾消息或误报异常关闭。真实断连仍记录失败；自动批次中上游状态未确认时仍暂停尚未派发的 Mission 任务。

执行超时默认 60 分钟，可用 `EVALUATION_MISSION_TIMEOUT_MS` 调整（整数毫秒，允许 1 分钟至 24 小时，启动时校验，非法值拒绝启动）。超时保存失败状态与已有输出并停止等待；超时不中断也不代表远端任务已停止。文献等下游服务的执行超时仍为各服务固定值，不受此开关影响。

方案确认沿用 XIMUALPHA-NEXT 的协议：`stack_planner_prompt_request` 的回复以 `request_id` 为 `taskid`，线性模式只回传 `confirm`（及显式键合方式），周期模式选择服务推荐方案和合法周期层数；非法默认值明确失败。`equations_request` 按自动确认回传 `formulaKey` 与空的人工选择集合，不编造公式；`temporarily_suspend_request` 回传继续动作。未知交互请求保存后立即报告缺项，不静默等待整轮超时。自动决定可在页面查看。

兼容旧服务的 `stacking.stack_mode=null`：仅采用推荐配置或服务默认中明确提供的模式，不能把空值误判为周期模式；缺少明确默认时报告错误。`display.process.step.source=mission_list_teams` 对应团队查询阶段，可用于默认团队查询耗时规则，不从标题文字猜测阶段。

`details.transport` 记录关闭码、是否正常关闭、收帧数量及最后事件；异常关闭和已开始但缺少结束帧的最终总结保留失败状态，不以已有正文冒充完成，不自动重新调用服务。评分输入保留实际交付和自动决定，排除交互候选、进度及与规范结果完全相同的重复帧；完整原始协议仍保留在运行记录中，真正超限时仍标记截断。

团队输出、工具步骤、最终总结、追问和文件事件保存在 `details.displayEvents` / `protocolFrames` / `artifacts`，实时与历史共用展示；团队增量按事件编号和序号归并去重。普通文献、材料服务也保留 display 事件，继续遵循各自原有完成协议。未知业务 JSON 保留为可展开详情，心跳和明确忽略帧不进入正文。

完整输出保存成功后才自动进行原文 Markdown 机检和 DeepSeek、千问评分；评分输入包含正文、团队输出、最终总结和成果元数据，机检保留各来源与原文行号。保存失败不提前调用评委，保留原运行供恢复与重评。正常查看、刷新和重连始终使用原运行 ID，不重新发题。

每日计划默认关闭；配置地址、启用运行写入、审核并手工执行 `migrations/005_mission_daily_plans.sql` 后，显式设置 `EVALUATION_MISSION_DAILY_ENABLED=true` 才启动。计划在北京时间每天 22:00 从已入库、启用、无专属旧规则且适用于主服务的固定题、随机题和 Mission 题中确定性选取最多 10 道；不足 10 道时如实展示。题面、版本、目标地址和已生效规则在派发前固定；切换地址后尚未创建的任务暂停等待核对。

每天仅有一份持久化计划，每道题使用独立幂等键及运行记录；中断后继续创建原清单中尚未创建的运行，不重新发起已创建或已派发的运行。上一轮仍有排队、运行或评分时，本轮跳过；错过 22:00 后的 10 分钟触发窗口记为跳过，不自动堆积补跑。页面「运行记录」展示计划状态、每题执行状态和两模型评分，并链接运行详情。`GET /api/evaluation/unified/mission-daily` 需要现有会话及 `team-services:read`。计划状态不等于健康探活，评分结果不等于科学验证。

启用或生产切流前须先核对并停用旧后台对应 Mission 夜检，避免两套调度器同时发送；生产数据库迁移、配置及启动须另获确认。未知状态的旧运行可能使后续计划持续跳过，需核对上游；本版不自动判定远程取消。五并发尚未在真实 Mission 服务验证。

每日结束汇总可单独接入测试机器人：手工审核并执行 `migrations/006_mission_daily_notifications.sql`，配置 `MATERIAL_EVAL_DIGEST_BRIEF_WEBHOOK_URL` 和 `EVALUATION_MISSION_DAILY_NOTIFY_ENABLED=true`；不回退到正式机器人。仅当每日计划、运行写入、主服务和通知开关均就绪时启用。整批执行和评分结束后发送一条包含数量和两模型均分的汇总；跳过或无题的计划发送原因。每轮先在数据库原子抢占，再调用飞书，结果记录为 `sent`、`failed` 或 `unknown`；发送不确定或进程中断时不会自动重发，须人工核对。仅处理创建于最近 48 小时的计划，避免启用时批量补发旧通知；状态接口返回配置和最近一次通知状态。模拟测试不会发送真实飞书消息。

专项：`node --test test/mission-evaluator.test.js test/mission-daily.test.js`；`EVALUATION_MISSION_DAILY_TEST_PG_SOCKET=/tmp/evaluation-auth-pg.XXXXXXXX node --test test/mission-daily-postgres.test.js` 必须使用新建的专用临时 PostgreSQL。

## MOE 专项测评

专项题面保存在题库的 `MOE 专项` 固定题测试集。题目关联一个已确认的测评标准后才进入候选。每轮保存题面版本、标准、合格规则和单题结果。相同版本、标准和合格规则下，已达标的题退出后续选题。其余已确认的题按原题重新生成回答。结果可从专项批次钻取到统一运行详情。

专项通过 `EVALUATION_PHYSICS_MOE_WS_URL` 配置 Physics MoE 问答服务的 `/start` WebSocket 地址。每道题用原始题面开启独立会话。使用 `qwen3.8-flash` 评分，沿用千问的服务地址与凭据配置。启用前审核并手工执行 `migrations/019_moe_evaluation.sql`，目标库是 `science_evaluation`。上传沿用题库写入权限，配置和手动启动需要 `admin` 和运行写入权限。夜间任务要求开启全局自动化和专项开关，队列恢复用于后台进程重启后续跑。新配置的合格线为空，调度默认关闭，启用后按北京时间在设置时刻起每天运行一批。

专项管理员从「提案审批」进入原生工作区。评测后端通过 `EVALUATION_PHYSICS_MOE_EVOLUTION_URL` 与 `EVALUATION_MOE_EVOLUTION_ADMIN_KEY` 读取对方的提案列表、详情和审计阶段。「待我审批」包含待审提案与待审报告。批准或拒绝对应阶段时，服务端先核对最新状态，再将平台审批人和意见写入对方的审计原因。有自动配方的任务在批准后可能自动训练、验收和上线。

审批接口位于 `/api/evaluation/unified/moe/approvals`，沿用专项管理员和运行写权限，写操作校验同源。专项不再提供本地发起训练提案的入口。原有训练提交记录仍支持查看和刷新，并可跳转至对应提案；新审批功能不依赖历史提案表或训练通知 Key。

## CI/CD 与 HTTP 独立部署

发布配置见 [ops/README.md](ops/README.md)。用户明确使用 HTTP 时，设置 `EVALUATION_ALLOW_HTTP=true` 并配置实际 `EVALUATION_PUBLIC_ORIGIN`，生产环境才允许 HTTP origin 和非 Secure 会话 Cookie；HTTPS 始终使用 Secure。默认行为仍要求 HTTPS。

### 本地物理泛化整改回放

本地后端配置 `EVALUATION_LOCAL_REMEDIATION_DIR` 为记录目录后，`advanced_research` 完成两位评委各三轮评分时，会从逐项缺口、评语与状态矛盾、缺依据的定量归因中提取能定位到答卷的证据。生成的单号在 `run.scoring.localRemediation.id`，记录目录中每个单号有独立子目录。没配置目录时沿用原评分流程。

`node scripts/local-remediation.js <目录> show <单号>` 查看当前状态和版本历史。`from-run <运行JSON>` 可导入含原答卷与完整三评的既有运行。平台以 `plan <计划JSON>` 冻结原题、迁移题和对应整改目标的预期字段，再用 `run-version <版本回执JSON> <模拟服务回答JSON>` 按题目调用该版的本地模拟回答并自动验收。已有两份回答时也可用 `receive <完整回执JSON>` 回放。数值可指定绝对容差，其他字段按 JSON 值比较。一个单号内的计划与各版结果独立保留；两题都通过才模拟关单。

Excel 导入变化比较使用对象字段内容，忽略 JSONB 回读后的对象键顺序；数组顺序与字段值变化仍判为更新。CI 使用隔离 PostgreSQL 验证保存后重复导入为无变化。

### ALPHA 产品网页登录态多轮评测

在评测后端设置产品地址后，人工「新建测评」可选择 ALPHA 产品的科学材料、IC 总体设计和高级研究。服务键分别为 `alpha-web-material`、`alpha-web-ic`、`alpha-web-research`，产品协议值分别为 `material`、`IC`、`advanced_research`。

| 环境变量 | 值 |
| --- | --- |
| `EVALUATION_ALPHA_WEB_ORIGIN` | 产品后端 HTTPS origin，或本机 HTTP 代理的 origin。不带 `/api/v1` |
| `EVALUATION_ALPHA_WEB_ACCOUNT` | 可选的平台默认账号，需与默认密码同时设置 |
| `EVALUATION_ALPHA_WEB_PASSWORD` | 平台默认账号的密码 |

登录用户在账户菜单的「ALPHA 产品账号」中绑定自己的账号。绑定前验证产品登录，新建测评和重跑整题优先使用当前绑定，未绑定时沿用平台默认账号。历史追问、单轮重试和过期文件续签使用原产品身份；换绑或解绑后，要继续原个人会话需重新绑定同一产品账号。

个人凭据使用 AES-256-GCM 加密保存在后端。生产部署将 `EVALUATION_ALPHA_ACCOUNTS_DIR` 指向持久化私有目录，多实例共用该目录。若省略目录，默认与 `EVALUATION_INPUT_FILES_DIR` 同级，或使用后端的 `.local/alpha-product-accounts`。使用至少 32 字节的稳定 `EVALUATION_ALPHA_ACCOUNTS_SECRET`；未设置时从 `EVALUATION_SERVICE_TOKEN` 派生。迁移需保留目录、密钥和产品地址，密钥或地址更换后用户需重新绑定。

每次新建或重跑整题会新开产品会话，每轮有独立任务 ID。追问在同一个产品会话中发送当前问题，断流按原任务续接。产品确认通过当前任务回复。评测库使用既有运行记录和追问表保存问答，回看无需登录产品。人工追问沿用现有的首轮评分口径。首轮和追问都在各自的 `productSession.messageId` 保存 ALPHA 用户消息的外部 ID。回答下方的「重新生成」使用原会话、原消息及该轮上一次的任务 ID，仅在成功时替换该轮回答。旧记录重试时按已存的任务 ID 核对并查回消息 ID，无法确认归属时提示原因。部署时先升级提供 `POST /api/v1/chat/messages/replace` 的 ALPHA 后端，再升级测评端。

### 多轮阶段验收（conversation-stages-v1，本地实现）

- 多轮评分基于完整用户消息生成统一的业务阶段清单，两位评委共享；不复用首轮题目标准。单轮和批次评分保持原路径。
- “继续”等重试归回原阶段，保留空回答和中断事实；阶段成果结合后续修订验收。独立问题另列阶段，整体分按现有质量维度计算，不平均聊天轮次。
- 要求保存用户原文、来源轮次和明确替换时点。程序核验引用是否真实存在；要求含义及阶段划分仍为模型判断，支持人工复核。AI 自提指标不自动升级为用户硬约束；方案与实际执行分开核验。
- 各轮保留完整可见回答、所属任务文件身份；文件续签、文本提取、图片去重沿用单题读取能力。资源保护或模型上下文超限明确失败；不可读文件保留覆盖状态。固定审查与 Mission 采用/补救判断独立展示。
- 结果仅写入 `run.conversation`，首轮分数保持不变；旧多轮结果不会自动重算。生成中的追问禁止发起评分。新版页面展示阶段摘要和标准来源。
- 验证：`node --test test/scoring-conversation.test.js test/research-turns.test.js test/scoring-single-run.test.js test/fixed-review.test.js`。2026-12-10 经用户授权，通过本地正常接口完成真实头盔 9 轮重评：DeepSeek 三评均为 75，千问三评为 82.5 / 87.5 / 82.5；千问仍有证据引用未通过校验，保留待复核状态。首轮分数、原回答和原产物记录保持不变，详见 `outputs/头盔多轮-图片缩放重测-20261210.md`。

### 评分图片预览与错误提示

- 模型读取图片前检查真实像素尺寸。任一边超过 4096 像素时，用 Sharp 等比缩小到 4096 以内，不裁剪、不放大小图；动画保留多帧。原文件、文件记录和原图 URL 保持不变。
- 普通图片继续发送产物地址；超大图使用请求内的临时图片数据副本，避免依赖本地预览地址或覆盖远端文件。两位评委收到同一份预览。按原图哈希去重，评分结果只保存原尺寸、发送尺寸和哈希，不保存图片数据。
- `quality.source.imageCoverage.resized` 记录缩放情况；评委提示明确细节不清时应标无法核验，不将评分预览的缩放损失视为原图缺陷。图片解码受 64 Mi 像素保护，缩放设 15 秒处理超时；处理失败明确停止评分。
- 图片尺寸/格式/读取失败、上下文超限、输出截断、鉴权、限流、服务不可用、网络错误和超时分别给出受控中文提示，不回显上游签名链接或凭据。确定性的请求拒绝不重复发送三次；三评未齐时也保留具体失败原因。
- 验证命令：`node --test test/scoring-image-preview.test.js test/scoring-images.test.js test/scoring-single-run.test.js test/scoring-conversation.test.js test/scoring-usage.test.js`。

### 评分证据诊断

- `quality.evaluationIssues` 保留具体失败原因与脱敏后的提交引用：片段编号不存在、图片未发送、来源不符、原文不匹配、整体核验材料不完整等。只保存引用字段，限制长度，不保存任意模型对象、签名链接或凭据。
- 每个评分轮次的 `validationHistory` 保存修正前后各次校验记录；修正成功后旧问题仍可追溯，但不继续影响本次合格判断。固定审查及维度中的无效引用也在对应项和校验记录中保存。
- `output` 范围的要求已有有效直接证据时，不因无关附件未读而否决；若评委同时误用整体核验，则记录回退为 `direct_evidence` 的原因。全程约束、范围写错和无引用的“全部检查通过”仍不可放行。引用真实存在不等于其结论已获得独立科学验证。
- 纠错提示包含具体项目和原因，并按本次材料完整性明确是否允许 `scope_review`；不要求模型重试一个程序必然拒绝的核验方式。
- 验证：`node --test test/scoring-evidence-diagnostics.test.js test/scoring-regressions.test.js test/fixed-review.test.js`。

### 三维附件基础检查

- GLB 从实际 BIN 顶点和索引计算数量及局部/场景包围盒，应用节点变换；不采信文件自报的 min/max。未支持的压缩、稀疏数据、蒙皮和形变明确标为未核验，不跟随外部缓冲区地址。
- STL 支持二进制及严格结构的 ASCII，检查坐标、退化三角面、边闭合与方向一致性；单位未声明，不执行自交检查、不报告未经验证的实体体积。
- STEP/STP 使用锁定的 `occt-import-js@0.0.23`（OpenCascade WASM）进行三角化，输出网格数、顶点数、三角面数和近似包围盒；请求输出单位为毫米，报告不代表精确 BRep 检查或设计合规。
- 各报告标明程序生成、原文件字节数/SHA-256、检查范围和限制。完整的基础报告作为附件证据发送，文件状态仍为 `partial`；发现无效几何或解析失败时为 `geometry_unverified`，不伪称已完整核验。
- 解析在独立 worker 中执行：单文件最多 32 MiB、最多 100 万顶点/30 万三角面、20 秒超时、V8 堆 256 MiB。V8 堆限制不等于 WASM 总内存硬上限。逐份处理，取消会中止评分；超出下载资源限制时保留文件未核验状态。
- 验证：`node --test test/geometry-inspection.test.js test/scoring-attachments.test.js test/scoring-conversation.test.js`。真实头盔两版 GLB/STEP 已读取基础几何，两份 STL 各检测到 4 个退化三角面，保留未充分核验状态。

## 冗余代码检查

后端运行 `npm run check:unused`。Knip 从 `src/server.js` 和独立脚本追踪依赖，检查未被引用的源文件、依赖声明和无法解析的导入。Swagger UI 的资源由 `src/app.js` 按文件名动态加载，因此 `knip.json` 只对 `swagger-ui-dist` 忽略未使用依赖提示。

CI 会执行上述检查。出现报告时，先核对真实入口、动态引用和历史兼容路径。已废弃的实现连同专属测试和依赖一起处理。静态分析无法识别的真实入口应在 `knip.json` 中精确声明，并在这里说明来源。
