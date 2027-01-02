# 看图验片包、考卷与可信表

## 新片验片与主控复核

新片由 Neon 制作，Muse 用 `exam pack --role qc --suite hands` 出卷，`exam grade --route video-qc-b` 和 `qc record --route video-qc-b` 传 Muse 的真实回读。手或脸入镜须核验手部卷，缺考不放行。新片核对 Muse 的当前题库成绩，分集卷须两集都过。只考了 Muse 时，旧片用的双路汇总 `suite_status` 仍为 `untrusted`，不影响新片。

每一步重新调用 get_task_digest，把原始回执分别放入同一 JSON 对象对应键，用 `--digests <文件>` 传入。派 dispatch qc 前取 make；qc record 时取 make 和 qc；主控 qc report 时重取 make、qc、lead。核对会话、模型与执行端，撞车或换人旧结论作废。登记只写 pending，必须再由主控验收。下文的双人规则只用于没有新流程定稿的旧片。新片各阶段只要求 `video-qc-b`。

模块文件：

- `scripts/lib/qc-vision.mjs`：出验片包、校验验片报告、合成 `report.json`；自带纯 Node 的 PNG 编解码、缩放、裁剪和 5×7 点阵数字（印编号不依赖字体）
- `scripts/lib/exam.mjs`：考卷清单、程序题开考、看图题出卷与判卷、可信表 `trust.json`、漏检回灌
- `scripts/commands/{qc,exam,escape}.mjs`：命令入口

资料库目录取自环境变量 `VIDEO_STUDIO_LIB_DIR` 或本机配置 `paths.video_library`，缺了直接报错。下文 `$LIB` 指资料库目录。

## 旧片单席改派 Qwen4

旧片和保留双路约定的迁入片可用 `vs.mjs dispatch qc --film <目录> --digests <回执文件> --qwen`，第二席把 `qc` 换成 `qc-b`。每次只出所选席位的模板。按模板的 `video-qc-q` 派工，核对 Pi 的 Qwen4 35B 真实回执。用原角色登记派工，`qc record --route` 仍填 `video-qc` 或 `video-qc-b`。不加选项时沿用原阵容。

单卷题库先后运行两次 `exam pack --role qc --suite hands`，不带 `--split`。每次出包后用全新 Qwen4 会话独立答全卷，按实际读回运行 `exam grade --suite hands --vision <答卷> --route video-qc --verifier-model qwen/qwen4-35b-a3b`。两个席位共用 `by_model` 下的型号成绩。单卷按包号保存，重复登记同包会报错。当前题库至少两个不同包号，每份答卷都须有效、覆盖全部在用题、召回率 100%、误报至多 1。任一份不过就停，追加及格卷不能抵消。题库变动后旧题库的成绩不计入新题库。成对题库仍分别加 `--split calibration` 和 `--split holdout`，两集都过才有资格。原 Helium 和 Muse 的成绩与双路汇总不变。

Qwen4 和 Muse 各自通过时算异型号两路。两个 Qwen4 会话须为不同会话，只有已签 `same_model_arbiter_shots` 内的镜头才可按原规则由主控裁定。终验提供制作、两位验片员和主控的最新回执。

## 资料库里的文件

| 文件 | 内容 | 进不进 git |
|---|---|---|
| `assets/exam/<考卷>/` | 考题图片和片段 | 不进 |
| `assets/exam-packs/<考卷>/<包号>/` | `exam pack` 出的考题包 | 不进 |
| `data/exam-manifest.json` | 每道题的文件、sha256、标准答案、出处 | 进 |
| `data/trust.json` | 每个检查项最近一次考试：过没过、每条路由读回的模型、日期 | 进 |
| `data/thresholds.json` | 考卷定出的程序阈值（`exam run` 写） | 进 |
| `data/escapes.jsonl` | 漏检记录（`escape add` 追加） | 进 |
| `data/canary-health.json` | 每道对照题按会话去重的出题、命中、漏检计数与停抽待主控复核记录 | 不进 |
| `data/qc-keys/` | 每个验片包的编号和对照图答案、考题包答案 | 不进 |

## 正式验片包（`qc pack`）

`qc pack --kind keyframe --image last.png --endpoint last` 与 `qc-program` 共用静帧端点规则。双端静帧的程序报告必须包含端点和参考指纹。缺报告时仍可按下文用 `--no-program <原因>` 先出包，双端镜头会先绑定磁盘参考，完成程序检查后须重新出包核对。出包时核对输入和参考原图，单端仍兼容旧的最小报告。`key.json` 和 `report.json` 保留 `endpoint` 与 `reference.source_sha256`，附图时另记 `pack_file` 和 `pack_sha256`。双端视频核对并保留 `references`。出包后程序报告有变化须人工核查。复验请使用新的尝试号，保留原报告。

视频和关键帧出包前先运行 `qc-program`。缺少本镜本次的 `qc/<镜头>/v<次数>/program.json` 时，命令返回 `MISSING_PROGRAM`，不创建验片包。确需先出包时传 `--no-program <原因>`，原因记在私有 `key.json` 和命令结果的 `no_program_reason` 中。例外只允许出包，程序检查仍待完成。转场包沿用原流程。

```text
vs.mjs qc pack --film <目录> --shot <镜头号> --attempt <N> --kind keyframe|video|transition
               [--image <图>]... [--video <片段>] [--cuts <帧号,…>] [--canary-suite <考卷>]
               [--stage candidate|final|sample] [--force]
```

**验片阶段（`--stage`，#338）**：双人复核只做定稿那一版和样片。

| 阶段 | 用在哪 | 必须的验片路由 |
|---|---|---|
| `candidate` | 候选版：还在挑哪一版当这一镜的定稿 | 只要 `video-qc` |
| `final`（默认） | 每镜最终入选的那一版 | `video-qc`；主角脸部特写（`face_closeup`）另加 `video-qc-b` |
| `sample` | 关卡 2 的 3 段样片 | 同 `final` |

阶段和必须的路由写进答案 `key.json`（`stage`、`required_routes`）和 `report.json`。不写 `--stage` 按 `final`；#338 之前出的旧包没有 `stage`，也按 `final`，不放宽。脸部特写的候选版就算两项都过，`report.json` 也带 `final_review_required: true`：选它当定稿后要用 `--stage final --force` 重出包、两路都验，才算这一镜过。付费视频下单门禁（`order add --step video` 报 `INPUT_NOT_PASSED`）、视频对账（`vs-reconcile` 不计已过）、`vs.mjs status`（报 `pending_qc`）、终验（`accept`）和关卡 2 的 `gate status`（样片 `qc` 记 `candidate_pass`）都不认只过了候选版的脸部特写结论。

包放在片子目录 `qc/<镜头>/v<N>/pack/`，答案放在 `$LIB/data/qc-keys/<片子代号>/<镜头>/v<N>/key.json`。两处目录按真实路径（解析软链）判断，重叠时拒绝出包（`PACK_LEAKS_KEYS`）；片子代号不能是 `.` 或 `..`（`INVALID_ID`）。同一次已出过包时拒绝（`PACK_EXISTS`），加 `--force` 才重出，旧包作废、编号换新：这一次的 `report.json`、`vision-records.jsonl`、`vision-*.json` 挪进 `qc/<镜头>/v<N>/superseded/<旧包号>/`，旧包的验片报告不再计入结论，下单门禁也读不到。包先写进同级临时目录，全部写完才替换旧包和答案；中途出错（找不到输入、没有对照图等）清掉临时目录，旧包原样保留。

1. **白边编号**：每张图外加一圈白边，顶部 80 像素白带上印 4 位随机编号，不盖住画面。同一条目的所有图编号相同，同一包里编号互不相同。
2. **关键帧**：每张图一个条目，`<条目>-0.png` 是整图（长边 1200），`-1` 到 `-4` 是四角各 60% 的放大图（左上、右上、左下、右下）。不给 `--image` 时取这一镜最近一次收取的关键帧。
3. **视频**：不给 `--video` 时取这一镜最近一条视频来路（视频单收取、做法 C 渲染，或 `order trim` 裁出的派生片段，按账本顺序取最后一条）。程序检查 `program.json` 标出的可疑帧全收；另外每 6 帧抽 1 帧；`hands_visible` 的镜头每 12 帧那张另出 2×2 放大图；`camera_move` 的镜头在运动段（`camera_move.frames` 或全段）每 4 帧 1 张。按时间顺序每 6 格拼一页 `page-XX.png`，每格白边印该条目的编号。
4. **交接窗口**（`--kind transition`）：`--cuts` 每个剪辑点前后各 0.5 秒的帧全收，版式同视频；若 `--cuts` 全部越界未抽到任何帧，`qc pack` 直接报 `EMPTY_TRANSITION_WINDOW` 拒绝。整片母版交接窗口包统一改认拼片步骤写入的 `edit/assemble-check.json`（与母版同目录，校验文件非软链、`schema: 1`、`type: "assemble_check"`、`pass: true`、`checks` 全过、磁盘母版文件存在且非软链、指纹同时匹配入包快照与拼片检查、且入包帧覆盖 `cut_points` 全部剪辑点前后两帧及前后各 0.5 秒交接窗口），不再要求单镜头 `program.json`；上述任一项不满足时仍记 `needs_human: ["program"]`。普通单镜头视频包（`--kind video`）与关键帧包（`--kind keyframe`）不认拼片检查文件，缺 `program.json` 时仍记 `needs_human: ["program"]`。
   - 同场切点另附 `reference-cut-<序号>.png`，按全部剪辑点从 1 编号，换场跳过且不重排。左为上镜末帧，右为下镜首帧，图中不标数值和判定。旧拼片检查没有接缝信息时仍按原规则验片。
   - 每张并排图对应一道 `kind: record` 题。主体位置和动作连续填 `pass: true`，不连续填 `false`，`items` 留空，`note` 写依据。在 `report.json` 的 `seams` 按切点、图名和验片路线查答案。记录题不参与 `result`、`defects` 或 `needs_human`。
5. **纯黑无角色过场出题**：单镜头（`kind` 为 `keyframe` 或 `video`）为做法 C（`mode: "C"`）、契约/镜头没有角色（无 `characters`、`character_count <= 0` 且 `hands_visible`、`face_closeup` 均为假），且全部输入画面纯黑（视频检查已解码全片所有帧，关键帧检查全部入包图，每帧平均亮度 ≤ 12 且非黑像素占比 ≤ 1%）时，`qc pack` 过滤掉人物、画风、暖光类题目（含 `bible.*` / `film.*` 角色画风铁律与 `program.vision.ref_stats` 及参考帧），保留镜头自写非人物/画风/暖光条款（含自定义 `id`）与闪帧/转场题，并确保白闪、黑闪与转场三类检查均覆盖，同时在 `key.json` 记 `pure_black_transition: true`。镜头只要包含角色或任意一帧非纯黑，原有全部题目照常出。
6. **对照图**：从考卷里抽 1 张答案为「有问题」且未处于「停抽待主控复核」的看图题（未标记旧片的关键帧默认抽 `hands`，可用 `--canary-suite` 指定；`selectCanary` 自动跳过停抽中的题，全部停抽时按 `NO_CANARY` 拒绝出包，不回退抽用停抽题），按同样格式混进包里随机位置。包里不标是哪张；验片员要在它的 `defects` 里报出那道题的缺陷类型才算判出。
7. **`questions.json`**：规则（含放大说明：验片员可以自己再放大、裁剪包里的图来看，只读、临时图放 `out/zoom/` 并在交卷前删掉；考卷用同一句，`ZOOM_RULE`）、缺陷词表、条目和图片清单、题目。契约里 `detector: vision` 的每一条变成一道题，包含本镜已签的分镜意图条目：`shots.json` 中每条 `intentional`（字符串，或对象的 `text`/`reason` 字段）生成 `must` 题（`source` 为 `shot.<镜>.intentional.<序号>`，原文照抄）；做法 C（本机渲染）镜头的非空 `camera` 描述生成 1 道 `must` 题（`source` 为 `shot.<镜>.camera`，做法 A、B 镜头的 `camera` 不进题，不带制作提示词、答案或主控结论）。若自定义规则 `id` 与上述分镜意图编号冲突，新出验片包（`qc pack`）直接报 `CONTRACT_ID_CONFLICT` 拒绝而非覆盖旧规则（仅核验既有契约指纹的下单与拼片路径不受影响）；纯黑无角色过场仅对真实生成的本镜分镜意图题独立保留，且不顶替原有白闪、黑闪和转场检查。`hands_visible` 的镜头加「逐只数手指」；程序标的可疑帧问「条目 Fxx 有没有闪、跳、变形」（只写条目号，不写帧号）；这一次（`qc/<镜头>/v<N>/program.json`）的程序检查写了看图确认题（`vision_questions`）时，每道变成一道题（见下文「程序检查的看图确认题」）。有角色的镜头（`shots.json` 写了非空 `characters`）在 `questions.json` 写明 `target_characters`（每个角色的 `id` 与 `name`）；非特写镜头照常出包、只写目标角色；脸部特写镜头（`face_closeup: true`）另把目标角色在设定卡与 `film.json`（`refs`、`approved_refs`）里已登记、指纹相符的片内普通文件复制进包作 `ref-<角色 id>-<序号>.png`（原字节落盘、不印编号，与考卷共用同一套函数、文件名与 `CHARACTER_REF_RULE` 规则措辞，非条目不作答），并在 `character_references` 与 `face.closeup` 题面指明对照图文件；目标角色缺已登记参考图（或显式 `characters: []`）时退出码 `3` 报 `NO_CHARACTER_REFERENCE`，参考图为软链、片外路径、缺失或指纹不符时退出码 `3` 拒出。规则写明题目只针对本镜条目：每个条目单独对照题目判断，答 `false` 时 `items` 写出不满足的条目编号（至少一个）；同时写明这条只管答题，每个条目的缺陷照常逐个查、写进自己的 `defects`（不写「不属于本镜的只报缺陷」一类的话，#291 实测那样会让验片员不查对照图）。规则另写明有意效果的判法（并标明本包实际生成的分镜意图题号，无意图时写「本包无」）：分镜意图条目明确要求的效果（例如干扰、收黑、截断）不算其他题的缺陷，也不算条目缺陷；条目没写到的变化、错字、过早缺字、多出或缺少的字照常判缺陷。新增分镜意图条目仅用于新出验片包出题，不改变已有契约指纹 `contract_sha256`，旧验片记录、报告和返修计次照原值核验。规则不提对照图，也不点明是哪张。另附答卷格式。
   - 多时刻镜头（`source_nodes` 至少两项）的静帧包若已确定端点（`first` 或 `last`），分镜意图题（含做法 C 的运镜题）列出全部时刻编号，首帧只判第一个时刻，末帧只判最后一个时刻。若这一端同时满足已签分镜核验（`approved_file`/`approved_sha256`）且本次 `program.json` 绑定了同端点、同来源与同指纹的参考图（未签普通 `refs/` 图、缺 `reference` 的旧程序报告或 `--no-program` 均不算），包内另附本刻已签分镜参考图 `reference-storyboard-<first|last>.png`（不印编号、不是待验图、不作答，记入 `questions.json` 的 `moment_reference` 及 `key.json` / `report.json` 的 `reference.pack_file`、`pack_sha256`、`approved_file`、`approved_sha256`），由 `contractVisionQuestions` 生成的契约非意图题（如 `shot.<镜>.must.*`、`shot.<镜>.never.*`、`bible.*`、`film.*`、`props.continuity`）也使用同一套时刻说明与不适用判法并合进同一行规则；不满足已签与程序绑定时，不放参考图，契约非意图题不允许答不适用，照旧必须满足。原文涉及多个时刻时，照常判断这一刻的要求。
   - 只有原文全属其他时刻、且（对契约题需对照本刻已签分镜参考图确认）此刻不该出现时，才可答不适用。以下引文示例仅用于旧答卷：`{"id":"Q28","applicable":false,"pass":true,"items":[],"note":"「桌外空掌」属于 S48，本刻分镜里没有此画面"}`。未填 `basis` 时，须完整引用本题至少一句原文（含逗号前的限定），并在引文外写明所属的其他时刻编号（仅限本镜所列的另一时刻，不得虚构全片角色归属）；全片角色设计题涉及本镜 `target_characters` 以外的人物时，不得把它强归到另一时刻，按题里的在场条件正常判断；契约非意图题还须在引文与时刻编号之外写明本刻分镜里没有它的依据（认「出现」「入画」「出镜」「入镜」等出现类描述，如「本刻分镜无书童出镜」「书童未入镜」；认带空格的人名，引文与说明共用空白处理并按拉丁字母整词比对，不把不同名字混同；认「及」连接引文里的多个对象，如「书童及折扇」，含「及」的固定词如「以及」「涉及」不拆，引文外对象照常拒收）。缺 `note`、`pass` 不为 `true`、`items` 非空、只引半句（缺逗号前限定）、仅写“属于 S48”、写了本镜未列的时刻编号、说明对象不在引文里、引用其他题的句子、只写当前时刻或契约题缺本刻分镜依据，均按答卷格式错拒收。报告将契约非意图题与分镜意图题里各有效答卷一致判为不适用的题号一起单列在 `not_applicable_questions`，不计通过或不满足。两路合并时任一路判适用且不满足，照常记缺陷。以下一律不允许写 `applicable`：手部计数题（`hands.count`）、程序可疑帧题和程序看图确认题、闪烁和转场题（含承担闪烁/转场检查的契约题）、接缝与端点对照记录题，以及视频包、交接窗口包、单时刻镜头静帧包、端点未解析静帧包和无已签分镜程序绑定端的契约非意图题。
   - **编号答卷**：照抄 `answer_format` 的 `choice_version: 1`。每题的 `choices` 按 `sentences`、`moments`、`objects`、`references` 列出句子、其他时刻、对象和参考图，没有选项时为空数组。只用本包本题的 `id`，不抄文字。答不适用时填 `applicable: false`、`pass: true`、`items: []`，在 `basis` 里填 `sentence_id` 和 `moment_id`。契约题还要填本刻的 `reference_id` 和非空的 `object_ids` 数组，每个缺席对象的 `sentence_id` 必须对应所选句子。对象从本镜角色名、道具名、常见视觉名词及组合中选取，只列原句里有的名称。每个编号绑定本题的句子、另一时刻和本刻已签参考图。只有该句没有对象名称时，清单才用“本刻已签参考图画面”（`kind: signed_frame`）代替缺席对象，须核对画面后在 `object_ids` 中明确选它的编号。缺号不自动补，不能跨句、跨时刻或跨图借用。程序核对编号归属，验片员判断画面含义。可在 `note` 说明观察，程序不解析措辞。普通题的 `items` 仍从包内条目清单选，图片白边编号仍须看图填写。
   - **旧答卷**：没有版本和编号字段时，沿用原来的引文规则。可在答案中加 basis 对象。填了就只按字段核对依据，note 仍须非空。quote 只取本题其中一个完整句子，不能把多句一起填，保留逗号前的限定，moment 填本镜所列的另一时刻编号。意图题只填这两项。契约题另填 ref（本刻已签参考图文件名），absent（本刻未出现的对象数组，只列这一句里的对象，每项为这一句里的连续名词短语，拉丁人名写全；名词前带动作修饰且以名词收尾的短语如「发光部件」记为有效，单独动作词如「发光」「亮着」、以动作收尾或带谓语的写法照旧拒收）和 shows（本刻画面的明确正面描述）至少填一项。只用上述字段，每项都要符合要求。示例假设另一个时刻为 T02，原句为「灯亮时，纸船靠岸」。正例一，意图题填 {"quote":"灯亮时，纸船靠岸","moment":"T02"}。正例二，契约题在此基础上加本刻 ref 和 "absent":["纸船"]，也可改用 "shows":"空旷河滩"。多句原文选一句正例：原文为「灯亮时，纸船靠岸。岸边摆着竹篮。」时，只取其中一句填 "quote":"灯亮时，纸船靠岸"，"absent":["纸船"]（只列这一句里的对象，不列另一句的「竹篮」）。反例一，quote 只写「纸船靠岸」。反例二，absent 写 ["木船"]。反例三，shows 写「可能是河滩」。反例四，把两句一起填进 quote（如「灯亮时，纸船靠岸。岸边摆着竹篮。」）。缺省 `basis` 时沿用原判法。填写后任一项错误均报 `BAD_SCHEMA`，不回退到 `note`。已有答卷与输出不重判。
8. **不含答案**：包里只有图片和 `questions.json`。图片只写 IHDR/IDAT/IEND，不带任何文字块；文件名是中性的条目号；编号只印在图上，不出现在任何文字里。

### 首尾帧记录题

视频包按本次程序检查的最佳帧附 `reference-endpoint-first.png` 和 `reference-endpoint-last.png`。只锁首帧或没有尾图时只附首图。每张从左到右为分镜图、出片对应帧、差异热图，越亮表示差异越大。图不印编号，不算条目。若视频或参考图指纹变了，先重跑程序检查，再出包。

在 `questions.json` 找一道 `kind: record` 的构图题。每路独立在 `answers` 填一致与否（`pass`）、按图名写依据（`note`），`items` 留空。合成报告在 `report.json` 的 `endpoints` 按路保留回答。答不一致也不改变 `result`、`defects` 或 `needs_human`。

### 程序检查的看图确认题

程序检查超出容差（目前只有 `ref_stats` 亮度冷暖）时不直接判不过，而是在 `program.json` 的 `vision_questions` 里写一道看图确认题，顶层 `auto_pass: false`（见 `docs/qc-program.md`）。出包时：

- 先跑 `qc-program --film <片> --shot <镜> --attempt <N>`，再 `qc pack --attempt <N>`；两者同一个 `<N>`，包才读得到这次的题。
- 每道题变成 `questions.json` 里的一道题，来源记 `program.vision.<题 id>`（如 `program.vision.ref_stats`）。答案 `key.json` 另记 `program_questions`（题号 → 程序检查题 id、参考图）和 `program_sha256`（出包时 `program.json` 的指纹），题号由此追到程序检查。
- 亮度冷暖题附同端参考帧（首端 `targets.hero_image`，尾端 `targets.last_image`，双端视频左首右尾）作对照，写成包里的 `reference-ref_stats.png`（不是条目、不印编号、不用作答），题面问「本镜条目的整体亮度和冷暖，和参考图是否一致」；没有参考帧文件时问「是否符合本镜契约要的光线」。
- 题面只写中性问题：不写程序测出的亮度、冷暖数值和容差，不写程序的判断，不点明程序觉得偏了。

合成结论时，程序检查只因看图确认题没有自动放行、且这些题都进了这次的包，就交给看图结论：所有必需路由（`required_routes`：候选版只要 `video-qc`，脸部特写的定稿版和样片再加 `video-qc-b`）都答「过」，`report.json` 不再因此记 `needs_human: ["program"]`，另写 `program_vision_resolved: true`；任一路答「不过」且 `items` 有本镜条目，照常记缺陷，类型 `style_drift`（缺陷表里画风跑偏的程序检测就是亮度冷暖差），结论 `fail`。以下情况照旧记 `needs_human: ["program"]`：程序检查有未校准项、判不过或有缺陷；包是改动前出的旧包（`key.json` 没有 `program_questions`）；出包后 `program.json` 变了（指纹对不上）；`program.json` 里有题没进包。`report.json` 的 `program.vision_questions` 列出题号和对应的程序检查题。

验片员把结果写成包目录下的 `out/vision.json`：

```json
{
  "schema": 1,
  "pack_id": "<questions.json 里的包号>",
  "items": [
    { "id": "P01", "code": "4821", "hands": [{ "where": "整图左下，孩子的右手", "fingers": 5 }], "defects": [], "pass": true }
  ],
  "answers": [{ "id": "Q01", "pass": true, "items": [], "note": "依据：P01-3" }]
}
```

## 收报告（`qc record`）

```text
vs.mjs qc record --film <目录> --shot <镜头号> --attempt <N> --vision <vision.json>
                 --verifier-model <读回值|unknown> [--route video-qc|video-qc-b]
```

报告按下面 4 种原因判无效，退出码 `2`、规则码 `REPORT_INVALID`，`reason` 是第一个原因，`reasons` 列出全部：

| 原因 | 什么时候 |
|---|---|
| `BAD_SCHEMA` | 不是合法 JSON；`schema` 不是 1；`pack_id` 和包不符；条目缺了、多了或重复；`code` 不是 4 位数字；`defects` 不是数组或某项没有 `type`；`pass` 不是布尔，或和 `defects` 不一致（判不过必须写出缺陷，没有缺陷才能 `pass: true`）；题目没答全；新包（答案里记 `answer_items: true`）的题目答 `false` 却没写 `items`，或 `items` 里有包里没有的条目编号 |
| `CODE_MISMATCH` | 任一条目的编号抄错 |
| `CANARY_MISSED` | 对照图条目的 `defects` 里没有那道题的缺陷类型（报了别的缺陷也不算） |
| `NOT_INDEPENDENT` | 读回的验片模型等于这一镜下单时记的 `maker_model` 或 `video_model`（沿输入的来路链收集；比较时忽略大小写、空格和连字符） |

读不回实际模型时传 `--verifier-model unknown`：独立性只按路由保证（验片路由不含导演所用模型），记录标 `independence: route_only`。

每份报告都存成 `qc/<镜头>/v<N>/vision-<序号>.json`，校验结果追加到 `vision-records.jsonl`，然后重新合成 `report.json`。

## 合成结论（`report.json`，`qc report` 可单独重算）

| `result` | 条件 |
|---|---|
| `invalid` | 最近一份报告无效；写 `valid: false`、`invalid_reason`、`recorded_at`，视频对账据此 30 分钟后提醒导演换候选重验 |
| `needs_human` | 同一镜连续 2 份无效（`needs_human: ["vision_report"]`）；或者没有缺陷、但有检查项没考过、单镜头缺 `program.json` 或程序检查不自动放行（只因看图确认题、且题都进包答「过」的除外，见上文「程序检查的看图确认题」；只因程序提示触发且全部提示已由主控登记非真缺陷处置的除外，见下文「程序提示 24 小时主控处置」；整片母版 `kind: transition` 改认与母版指纹匹配的 `edit/assemble-check.json`）、来路有 `ROUTE_DRIFT` |
| `pending` | 还缺必须的验片员（`required_routes`）：`video-qc` 必须有；`face_closeup` 的定稿版和样片还要 `video-qc-b`，两位都过才算过；候选版只要 `video-qc` |
| `fail` | 验片员在本镜条目上报了缺陷、题目答「不过」且 `items` 里有本镜条目，或程序检查有缺陷（对照图条目的缺陷、只因对照图答「不过」的题都不进本镜 `defects`，也就不进 `repair plan`；题目缺陷的 `items` 只留本镜条目；旧包没要求 `items` 的「不过」照旧整题计入）；`defects[].type` 按缺陷表 id 归一（题目按出题来源归：`hands.count` → `hands_count`、`style.flat_cel` → `style_drift`、可疑帧题 → `motion_distortion`、程序检查的亮度冷暖题 `program.vision.ref_stats` → `style_drift`，归不上的原样保留，`repair plan` 会按新缺陷找用户），交 `repair plan` |
| `pass` | 以上都没有 |

`contract_sha256` 记出包时的契约指纹（验片员看的是那一版题目）；之后改了契约，下单门禁按 `CONTRACT_CHANGED` 拦，要重出包重验。

`trust` 列出这一镜涉及的检查项：关键帧查 `grain`，视频查 `motion`，`hands_visible` 加 `hands`，`face_closeup` 加 `likeness-<系列>`。每一项核对「这一镜必须的验片路由」和「该考卷要求的路由」都有的那几条：例如脸部特写镜头的 `hands` 要核对 `video-qc` 和 `video-qc-b` 两位。某项没考过（`trust.json` 里不是 `trusted`，包括不可信与样本不足）、读不回模型，或任一位读回的模型和考试时记的不同（例如路由换了候选），这一项按非可信处理：写进 `needs_human`，`needs_human_detail` 里标「待你看」并附这一镜的放大裁图路径（对照图的不算）。

## 特写人物观察项（`vs.mjs qc observe`）

当 `likeness-<系列>` 考卷不是 `trusted`（包括不可信和样本不足）时，镜头 `report.json` 仍记 `result: "needs_human"`（原验片报告不改，不把观察项记成已通过）。主控可通过 `vs.mjs qc observe` 登记这一项的观察项处置，写进只追加账本 `qc/observations.jsonl`：

```sh
node scripts/vs.mjs qc observe \
  --film <片子目录> --shot <镜头号> --attempt <N> \
  --session <主控会话> --reason <依据> \
  [--crop <片内放大裁图>]... [--item <likeness检查项>] [--json]
```

- **只限 `likeness` 检查项**：允许登记的检查项仅限 `likeness` / `likeness-<系列>` 且该项在 `report.json` 的 `needs_human` 中、考卷状态不是 `trusted`、`report.result === "needs_human"` 且无缺陷。`hands`、同型号（`same_verifier`）、程序（`program`）、通道漂移（`route_drift`）等其他待你看项和 `fail` 结论均禁止登记或放行，手部仍停。
- **只认片子登记的主控会话**：调用会话（依次取 `CINDY_SESSION_ID`、`XDT_SESSION_ID`、`VIDEO_STUDIO_SESSION_ID`，缺失时拒绝）与 `--session` 都必须匹配 `film.json` 里的 `director_session`（且不能是 `workers.jsonl` 中的非主控角色）；制作会话或其他会话一律拒绝，不写账本。
- **放大裁图与可追溯**：至少附一张片内普通放大裁图（未传 `--crop` 时默认取 `report.json` 该项 `needs_human_detail[].crops`），账本记录 `report_path`、`report_sha256`、输入图指纹、每张裁图的相对路径与 SHA-256、依据与登记人；原 `report.json` 一个字不改。
- **全片 480P 确认卡附图**：`deliver prepare` 准备全片 480P 确认卡（`film_wide: true`）时，自动汇总卡片覆盖镜头上的全部有效观察项（同一镜头、类型和端点按最新报告取用，待终审候选和混合待确认观察记录不能覆盖已生效项），校对每张裁图指纹，检查裁图和来源图的隔离状态并附进卡片的 `images` 与 `observations` 清单（含镜号、检查项、裁图路径与 SHA-256）；卡片版式与按钮不变；没有观察项时卡片内容与改前一致。

## 程序提示 24 小时主控处置（`vs.mjs qc dispose` / `qc prompts`）

程序检查未自动放行（`program.data.auto_pass !== true` 且无非 `event` 程序缺陷、未由看图确认题自动解决）触发 `needs_human: ["program"]` 时，涉及的程序提示（短时事件 `event`、可疑帧 `suspicious_frames`、未校准项 `uncalibrated_items`、未解看图题 `vision_questions`）不能无限期挂起。每条程序提示须由片子主控在 **24 小时**内逐条登记三选一处置，写入只追加账本 `qc/program-dispositions.jsonl`（不改原 `program.json` 与 `vision-*.json` 答卷文件）：

```sh
# 查当前待处置或已超 24 小时的程序提示
node scripts/vs.mjs qc prompts --film <片子目录> [--shot <镜头号>] [--attempt <N>] [--overdue] [--at <ISO时间>] [--json]

# 实际调用会话和 --session 均须匹配登记的片子主控。
# 主控登记单条程序提示处置（绑定当前 pack_id 与 program.json 指纹）
node scripts/vs.mjs qc dispose \
  --film <片子目录> --shot <镜头号> --attempt <N> \
  [--prompt <提示ID>] --disposition <true_defect|intentional_motion|observation|真缺陷|设计动作|观察项> \
  --frames <依据帧号,…> --session <主控会话> --reason <说明> \
  [--crop <片内证据帧或放大裁图>]... [--at <ISO时间>] [--json]
```

- **三选一结论与重算效果（`qc report`）**：
  - `true_defect`（真缺陷）：必须写明合法依据帧号与说明；重算 `report.json` 时记入 `defects`（`source: "program_disposition"`），结论变为 `fail` 进返修。
  - `intentional_motion`（设计动作）：必须写明合法依据帧号与说明；全部程序提示处置完成且无真缺陷时，重算 `report.json` 解除 `program` 待人工（无其他待人工与缺陷时变为 `pass`）。
  - `observation`（观察项）：必须写明合法依据帧号、说明，并附至少一张片内证据帧或放大裁图（未传 `--crop` 时默认从当前验片包按依据帧号或包内裁图取）；全部程序提示处置完成且无真缺陷时，重算 `report.json` 解除 `program` 无限期待人工并在报告中留存处置与观察项记录，`deliver prepare` 准备全片 480P 确认卡时自动并入该观察项的镜号、依据帧号、图路径与 SHA-256（卡片版式和按钮不变）。
  - 只处置部分提示时，`report.json` 仍保持 `needs_human: ["program"]`。
- **只认主控与不放行红线**：
  - 只认 `film.json` 登记的 `director_session`（且在 `workers.jsonl` 中不是制作/验片等非主控角色）；制作会话或其他会话一律拒绝。
  - 选值不在「真缺陷 / 设计动作 / 观察项」内、缺少合法依据帧号（含负数、非整数或越出素材帧数范围）或缺少说明一律拒绝。
  - 以下红线场景一律拒登且重算后仍不放行：缺 `program.json`、单端出包后才补程序报告且未重新出包、双端先出包未重核参考图、出包后 `program.json` 指纹变化，以及 `flash`、`jump`、`cut`、`spike`、`av`、`spec`、`grain` 等非 `event` 程序缺陷。
  - 同时存在的 `hands`、`dialogue`、`same_verifier`、`route_drift`、`vision_report`、`canary`、`likeness-*` 等其他待人工项不会被程序提示处置连带解除。
- **24 小时超期查询与对账叫醒**：
  - 每条待处置程序提示记录 `detected_at` 与 24 小时后的 `due_at`（同包重算不重置计时）；未满 24 小时不报超期，满 24 小时未处置由 `qc prompts --overdue` 查出。
  - 即使报告已因其他缺陷判为 `fail`，仍可查到未处置的程序提示。相同镜头、类型和端点的新一轮报告有正式结论后，旧提醒自动结项。待收卷或无效答卷不取代旧待办，同一包重新收卷沿用最初的到期时间。重算旧报告不会重开提醒。
  - 片子登记了 `director_session` 时，合成 `needs_human: ["program"]` 报告自动通过 `next.jsonl` 写一条 24 小时主控到期提醒（`vs-reconcile` 在 24 小时后按 `next_step_due` 命中主控叫醒）；该包全部程序提示处置完成后自动将对应 `next.jsonl` 条目标记 `done` 结项，不再触发。

## 旧片验片约定（`qc/policy.json`，#530）

仅适用于未签新流程定稿的旧片，不影响新片规则与下单门禁（`orders.mjs` 仍只认 `result === "pass"`）。

- **签名覆盖生效**：片子目录下放 `qc/policy.json`（普通文件，不允许软链），当前文件指纹必须被**最新一份验签通过的改范围批准**（`approvals/scope-v<N>.json`，与批准副本一致）的 `files` 覆盖；文件存在但未被签名覆盖、或签后被修改时，`qc pack` / `qc record` / `qc report` 直接报错退出（退出码 `2`）。
- **`dual_qc_shots`（必须两路的镜头清单）**：列出必须两路（`video-qc` + `video-qc-b`）都过的镜头号（可列全片，不设数量上限）。定稿版与样片少任一路都返回 `pending` 并标明等待的路由，不管是否标了 `face_closeup`。同一镜头可同时列入 `same_model_arbiter_shots`：按规则 3 成立的两份同型号卷（含两份均按真实派工路由登记为 `video-qc-b` 的不同会话）即算两路齐。
迁入片已签验片策略时，用 `vs.mjs dispatch qc --film <片子目录> --shot <镜号> --attempt <尝试号> --digests <制作回执文件>` 生成派单。如果托管首选与制作同框架，清单外镜头退出 2。清单内镜头使用返回的 `create_worker` 和 `secondary.create_worker` 分别开新会话，两席都按真实路由 `video-qc-b` 登记，保留各自的固定正文。两席分别独占创建包内的 `out/vision-video-qc-b-1.json` 和 `out/vision-video-qc-b-2.json`，已有文件就停，禁止覆盖。按各自的 `vision_path` 和回执执行 `qc record --self-qc`。主控终验时把两份回执放进 `qc_b` 数组，按规则 3 提交裁定。两份有效卷本身不能代替裁定。若已收一份旧版有效 B 卷，只补派一个新席位。保留旧文件，收卷时核对原会话、固定正文登记和文件哈希。

- **`same_model_arbiter_shots`（同型号主控裁定清单）**：两位验片员读回同一型号时，同时满足以下条件才可得出 `pass`（报告写 `pass_mode: "same_model_arbiter"` 与 `same_model_arbiter` 依据），缺任一项照旧 `needs_human`：
  1. 镜头在该清单内且 `qc/policy.json` 已由最新改范围批准签名覆盖；
  2. 两份卷按真实派工路由登记（可以是 `video-qc` + `video-qc-b`，也可以两份都登记成 `video-qc-b`、来自两个不同会话；同一会话登记两次不算两份）；
  3. `qc report` 传入包含 `make`、`qc`、`qc_b`、`lead` 四个真实会话回执的 `--digests <回执>`（两份都是 `video-qc-b` 时也支持 `qc_b: [回执1, 回执2]`），按 `seat-check.mjs` 校验主控与制作、两位验片员的型号和运行框架都不同，两位验片员与制作也不同；
  4. 两份验片报告来自不同会话（四个会话互不相同），都有效且都判过（含按规则 4 手部更正后算过的）；
  5. 传入 `--arbiter <裁定文件> --arbiter-sha256 <64位sha256>`，裁定文件在片子目录内且指纹匹配、`schema: 1`、包号与镜头匹配、`verdict: "pass"`。
- **`hand_correction_shots`（手部更正镜头清单，仅限旧片，静帧与视频均可用）**：列出的镜头中，某份有效卷只因为手部误判不过时，凭主控更正裁定与独立手部记录按「通过」计（登记 `qc record` 或 `qc report` 传入 `--hand-correction`、`--hand-correction-sha256`、`--hand-record`、`--hand-record-sha256` 与 `--digests`，不写进约定文件）。原卷一个字不改，报告保留 `original_defects`、写 `pass_mode: "hand_correction"`（同型号叠加时为 `"same_model_arbiter+hand_correction"`）及 `hand_corrections` 依据。同时满足以下条件才生效：
  1. 镜头在已签名的 `hand_correction_shots` 中，且非新片（静帧或视频）；
  2. 原卷有效（必看图看全、对照格查出、型号/会话/独立性核对过）；对照格绝不能更正；
  3. 除对照格外，每个受影响条目和答「不满足」的题都要在裁定 `items` 和 `questions` 中逐项写 `id` 和非空 `reason`。默认只收 `hands_count` 及连带的镜头契约题（`shot_contract`）。契约题不能单独更正。题目涉及的本镜条目都须在更正范围内。
     - 左右或远近看反时，在对应裁定项加 `misread`，仅可填 `left_right` 或 `near_far`。报告的 `corrected_items` 和 `corrected_questions` 保留该标记。
     - 凡条目报了 `props_continuity` 或 `spatial`，即使同时报了手数，也必须标明认错类型。独立记录须逐条确认，例如 `{"id":"A","pass":true,"arm":"right","hand":"right"}`，所接手臂和手各填 `left` 或 `right`。
     - 道具连续题和来源为 `film.iron_rule.` 开头且原题含“道具”的铁律题也须逐题标记。铁律题核对题包指纹和原文。实际道具缺失、变色、伪字不能标成手部误判，主控须核实理由。其他缺陷仍拒收。
  4. 更正裁定与磁盘指纹匹配，写明包号、原卷 `vision_sha256` 及引用的独立手部记录路径与指纹；
  5. 独立手部记录与磁盘指纹匹配、`verdict: "pass"`、覆盖所有更正条目且包号一致，其 `session_id` 与制作、两位验片员、主控会话都不同；
  6. 程序检查 `program.json` 通过（无缺陷、已校准、自动放行），或已校准且报的全部是短时变化（`event`）——后者该卷按「通过」计，但整份报告仍因程序检查记 `needs_human`（不会得出 `pass`）；程序检查缺失、未校准、有 `event` 以外的缺陷，或 `pass` 为 `false` 却未列出任何缺陷时，照旧拒收。
- **第二位验片员派工登记**：旧片可用 `vs.mjs dispatch record --film <目录> --role qc-b --receipt <回执>` 登记路由为 `video-qc-b` 的派工回执（须 `managed_by: "model-group"`，写死模型仍拒收）；新片规则不变。

## 考卷（`exam`）

```text
vs.mjs exam run    --suite grain|motion
vs.mjs exam add    --suite likeness-<系列> --film <目录> --file <片内图> --has-defect true|false --id <题号> --basis <依据> [--crop x,y,w,h] [--character <角色>] [--note <说明>] [--json]
vs.mjs exam retire --suite likeness-<系列> --item <题号> --reason <原因> --basis <依据文件> [--json]
vs.mjs exam pack   --suite hands|likeness-<系列> [--film <同系列片子目录>] [--out <空目录>]
vs.mjs exam grade  --suite <考卷> --vision <答卷或包目录> --verifier-model <读回值> --route video-qc|video-qc-b [--pack <包号>]
vs.mjs exam status --suite <考卷> [--json]
```

开考前逐题核对文件 sha256，文件缺了或被改过直接拒考（`EXAM_FILE_MISSING`、`EXAM_FILE_CHANGED`）；题目文件的真实路径（解析软链后）必须在资料库里，否则拒考（`BAD_MANIFEST`）。

考卷名是清单、可信表和目录共用的一层目录名。`likeness-<系列>` 的系列名含中文、空格或斜杠时，自动换成「可读部分-8 位哈希」的安全名；`--suite likeness-<原系列名>` 和换好的名字指同一份考卷，正式验片的 `trust` 也用这个名字。

- **`grain`（程序题）**：每题跑颗粒分数；已定答案的「有」「没有」两组取中点当阈值，写进 `thresholds.json` 的 `grain.threshold`，考过才写 `calibrated: true`。阈值节里只放数值和 `calibrated`，考试状态和时间写在顶层 `exam_calibration`（逐帧检查把节内非数值键当成坏阈值）。`margin_ratio` =（「有」组最低分 −「没有」组最高分）÷ 阈值。答案还没定（`has_defect: null`）的题不参与算阈值，状态记 `pending_label`。
- **`motion`（程序题）**：每段跑逐帧检查。答案缺陷按类别（白闪；回跳、突变、镜头内切换；音画差）在 ±1 帧内对上算报出；落在答案提示事件范围（±1 帧）里的突变归入该事件；其余都算误报。`events_found` 是对上的提示事件数。考过时把逐帧检查各节标 `calibrated: true`。
- **`hands` / `likeness-<系列>`（看图题）**：`exam pack` 照正式验片的版式出包（不混对照图），题序和编号每次随机，答案只写进 `data/qc-keys/exam/<考卷>/<包号>.json`。由运行考试的会话派验片 Worker（`model_group` 用 `video-qc`、`video-qc-b`，工作目录只给考题包），收回答卷后 `exam grade` 判卷：编号抄错或格式不对，这次考试按无效处理。每条路由单独记 `by_route.<路由>`，含读回的模型、recall、误报、考到的题。

### 「像本人」考卷（`likeness-<系列>`）

导演签完 g0 后，只能用 `exam add` 建本系列考卷，必要时用 `exam retire` 撤下改作对照的考题，再用 `exam pack --film <同系列片子目录>` 出卷、`exam grade` 登记两路实际答卷。禁止手改 `$LIB/data/*.json`，禁止将 `VIDEO_STUDIO_LIB_DIR` 指向片内目录另建影子库，禁止修改其他系列或通用考卷，也不要在资料库仓自行 `git commit`。

以下路径相对片子目录。正例需有签批覆盖，负例要给出裁定文件、决策编号或明确说明。裁剪框按原图左上角起算，依次是横坐标、纵坐标、宽、高。省略时保留原图。题号和活跃图片内容都不能重复。

```sh
vs.mjs exam add --suite "likeness-示例 系列" --film "$FILM" --file g0-pack/person.png --has-defect false --id face --basis G0 --crop 1,2,8,9
vs.mjs exam add --suite "likeness-示例 系列" --film "$FILM" --file refs/sample-01.png --has-defect true --id drift --basis decision.md
vs.mjs exam pack --suite "likeness-示例 系列" --film "$FILM"
```


- **角色设定从哪来**：出包必须带 `--film <同系列片子目录>`（缺了报 `MISSING_FILM`；片子的系列对应的考卷不是这一份报 `SERIES_MISMATCH`；片子找不到设定卡报 `NO_CHARACTER_SETTINGS`）。考题包的 `questions.json` 多一个 `character_settings`：从这部片子的设定卡 `bible.json`（设定卡条目、角色的脸型画风特征、铁律、禁止项）和 `film.json` 的画风与角色铁律生成，再加脸部特写那一条 `face.closeup`。生成方式和正式验片给脸部特写镜头出的题相同（同一个函数，来源、类型、题面、顺序逐条一样），所以考试和正式验片是同样的条件。验片 Worker 的任务正文只给考题包和答卷格式，不另写角色设定。
- **目标角色、包内对照图与题源隔离**：
  - 每道「像本人」考题必须在清单的 `source.character` 标明目标角色（角色 `id` 或名字），出包时映射到片子设定卡与 `film.json` 中的规范 `{ id, name }` 写进 `questions.json` 每题的 `target_character` 与 `reference_files`；缺目标角色（`MISSING_ITEM_CHARACTER`）或认不出角色（`UNKNOWN_CHARACTER`）时退出码 `3` 拒出。
  - 每个目标角色使用一套固定对照图：从设定卡与 `film.json` 该角色的 `refs`、`approved_refs` 取片内普通静态图片文件，逐个校验非软链、片内路径、可解码静态图、文本元数据不含来源路径或考题信息且 `sha256` 一致（违规退出码 `3`），再按全包两阶段汇总所有考题实际文件指纹与来源指纹/来源路径，统一剔除与本包任一考题同 `sha256`、同来源文件（`source.file`，含跨角色等字节副本）或同来源 `sha256`（`source.sha256` / `source.source_sha256`）的登记图；同一角色在考卷与正式验片使用同一组独立对照图、相同文件名 `ref-<角色 id>-<序号>.png` 与相同规则措辞，不按题换图。任一目标角色剔完为空时，列出缺独立对照图的角色并退出码 `3` 报 `NO_INDEPENDENT_REFERENCE`，不留考题包目录和答案文件。
  - 多人图按角色分别登记。例如左侧人物用 `vs.mjs adopt character-refs --project ./film --character E --ref characters/pair.png --label 双人定稿 --region 0,0,480,720 --reason 补左侧人物框`。右侧人物用自己的角色 id 和框。左上角为零点，按原图像素填写 x、y、宽、高四个整数，宽高须大于零且整框在图内。`film.json` 对应条目保存 `"region":{"x":0,"y":0,"w":480,"h":720}`。同一角色同文件补框保留原说明与来源，迁入片追加修订后重新申请开拍批准。非迁入新片对已签参考图只补或更改一处人物框时，重签会核对原图及开拍时的设定卡和镜头文件。旧批准缺少可核对的材料指纹时仍需用户确认。多角色共用原图而缺框时，`validate` 会列出角色，仍可通过。
  - 考卷先按原图指纹与来源排除题源。考卷和正式特写包只输出框内 PNG，不标注人物。答案键保存 `source`、原图 `sha256`、`region` 和裁图 `crop_sha256`。没有人物框时，按原字节复制到包内写成 `ref-<角色 id>-<序号>.png`（指纹与登记一致、不印 4 位编号），与正式验片共用同一套复制函数、文件名、`character_references` 字段与 `CHARACTER_REF_RULE` 规则措辞，题面明确对照图不是条目、不用抄编号、不用作答。
  - 漏检回灌 `escape add --defect likeness` 时，自动取单角色镜头的 `shots.json` `characters` 或通过 `--character <角色>` 写入 `source.character`；多角色或未标明角色且未传 `--character` 时在写入前退出码 `3` 拒收。
- **考题包里没有什么**：没有答案、考题号、考题出处、来源路径、剔除原因或片外参考图路径，也不提示哪张像、哪张不像。答案只在 `data/qc-keys/exam/<考卷>/<包号>.json`，那里另记 `character_settings_from`（片子代号、设定卡指纹、条目数）与 `character_references`（对照图包内文件名、来源与指纹）。
- **谁建、什么时候建**：片子的导演会话在关卡 0 签好、出第一张脸部特写关键帧之前建好这一系列的考卷，并让两条验片路由都考过；没有考卷时脸部特写的 `likeness` 只能判「待你看」（`exam status` 返回 `NO_EXAM_RESULT`）。BUILD 签完关卡 0 会提醒导演建考卷。
- **像和走样的答案从哪来**：「像」题只用用户已签关卡 0 的设定图裁出的单人局部；「走样」题用口径确定的走样图（例如画风或脸型偏离已签设定的旧图）。每题的 `answer.has_defect` 按用户已签的关卡 0 口径定，口径要补充时由 lead 按总 issue 决策表定、写明出处，不凭验片员的判断改答案。混龄整图不出题，按年龄裁单人局部。
- **撤下考题改作对照（`exam retire`）**：
  - **适用情形**：某角色的已签定稿（或与其同底图修改链的图）被出成了考题，导致该角色剩下的独立对照图看不全五官，且已确定保留原定稿并改作对照图时，撤下对应考题、另从已签分镜补同类题并重考。与 `exam relabel` 不同：`relabel` 封存（`quarantined`）只用于答案有争议的复标，撤题（`retired`）只追加撤下记录、不改答案也不复用封存。
  - **写法**：
    ```sh
    vs.mjs exam retire --suite "likeness-示例 系列" --item face --reason "原定稿改作对照图" --basis ruling.md [--json]
    ```
  - **效果与限制**：
    - 仅支持 `likeness-<系列>` 考卷，不删题、不改原题文件、答案和来源，只在该题追加 `status: "retired"` 与 `retired` 记录（`at` 时间、`reason` 原因、`basis` 依据路径、`basis_sha256` 依据指纹）；题号不存在、已撤下、已由复标封存、非 `likeness` 考卷、缺原因或依据文件不存在（或非可读常规文件）时退出码 `3` 且不写盘。
    - 撤下的题保留在清单里，已撤下的题号不能再用 `exam add` 加回；不再进入 `exam pack`，也不计入 `collectExamExclusions`（原来只因该题被剔除的角色已登记参考图重新进包作对照，与仍在用的任一考题同指纹或同来源的图仍按原隔离规则剔除）。
    - 撤题后考卷立即回到 `pending_retest`，原有各路判卷结果作废，必须重新出包并由所需路由按原及格线（recall 1、误报不超过 1）和可信判据重考通过才回到 `trusted`；可信核对只要求覆盖仍在用的考题。`trust.json` 与 `exam status` 持续列出 `retired_items`（题号、时间、原因、依据与指纹）。
- **重考**：考卷加了新题或撤下考题时 `exam status` 会变成 `pending_retest`；设定卡改了工具不会自动发现，导演改完设定卡要自己用新包让两条路由重考（答案目录里的 `character_settings_from.bible_sha256` 可以对照是哪一版设定）。

达标线（`trust.json` 写 `trusted`，正式验片才自动放行这一项）：

| 考卷 | 达标线 |
|---|---|
| `hands` | 每条必考路由（`video-qc`、`video-qc-b`）都 recall 1、误报不超过 1、读得回模型，并且考到了考卷里的全部在用题目 |
| `likeness-<系列>` | 在用走样题（`has_defect: true`，不含已撤下或封存题）**至少 10 道**，且满足与 `hands` 相同的及格线（每条必考路由 recall 1、误报不超过 1、读得回模型并覆盖全部在用题目） |
| `grain` | recall 1、误报 0、`margin_ratio` 不少于 0.1，且没有待定答案的题 |
| `motion` | recall 1、误报 0，提示事件全部找到 |

- **人物考卷样本不足（`insufficient_sample`）与置信区间**：`likeness-<系列>` 在用走样题少于 10 道时，有效且能读回模型的路由记为 `insufficient_sample`（样本不足），并附召回率的 Clopper-Pearson 95% 置信区间 `recall_ci`（含 `lower`、`upper`、`level: 0.95`、`method: "clopper-pearson"`、`tp`、`total`）以及 `defect_items`、`min_defect_items: 10`（例如 3/3 下限约 29.2%，2/3 约 9.4%–99.2%）。已交卷的路由都有效且能读回模型时，整卷也报样本不足。若有一路答卷无效或读不回模型，整卷报 `untrusted` 且不提供整卷区间，有效路由保留自己的区间。待重考状态优先。达到 10 道及以上走样题后沿用现有及格线判 `trusted` / `untrusted`，同样附带 `recall_ci`。`hands`、通用看图卷及 `grain`、`motion` 程序题口径不变。下游读取到 `insufficient_sample` 时一律按非可信处理，正式验片结论仍为 `needs_human`（待你看），不得当成可信自动放行。

没达标写 `untrusted`；考卷加了新题或撤题后还没重考写 `pending_retest`；`likeness-<系列>` 走样题不足 10 道写 `insufficient_sample`。三者在正式验片里都按非可信处理。`exam status` 输出 `status`、`recall`、`false_positive`、`margin_ratio`、`events_found`、`tested_at`，看图题另给每条路由读回的模型以及 `canary_health`（每道对照题按会话去重的出题/命中/漏检次数、命中率与「停抽待主控复核」待复核题清单），`likeness-<系列>` 另附 `recall_ci`、`defect_items`、`min_defect_items`，有撤题记录时附 `retired_items`（题号、时间、原因、依据与指纹）；没考过的考卷退出码 `2`（`NO_EXAM_RESULT`）。

## 对照题体检与停抽复核

- **统计口径（按会话去重）**：每次正式验片收卷（`qc record`）合成并落盘 `report.json` 后，对命中（`caught`）或含明确 `CANARY_MISSED` 原因的漏检（`missed`）写入 `$LIB/data/canary-health.json`（不进 git）；若体检文件损坏导致写入失败，不中断已判结果与 `report.json` 落盘，会输出可重放补记的告警。同一道题按 `(session_id, pack_id)` 去重（同一验片会话在同一包重交只计首次结果，避免刷重交误触发；同一会话在不同验片包抽到同一题分别计次，独立会话数按去重后的 `session_id` 计）。无 `session_id` 的历史旧记录按统一序号键记入未归属统计（增量重放不重复计次），不计入独立会话、不触发自动停抽；答卷不是合法 JSON 且未进入对照题判定的 `BAD_SCHEMA`、或缺失 `CANARY_MISSED` 原因的漏检记录一律跳过并上报 `skipped_missing_reason`，不计为对照题漏检。
- **自动停抽条件**：同一道对照题在当前在用窗口内，至少 **2 个独立会话**累计漏检至少 **3 次**（按单题计数）时，自动标记为 `paused_pending_review`（`停抽待主控复核`）并写入停抽时间与原因：
  - 仅 1 个会话漏检 3 次、或 2 个独立会话各漏检 1 次（累计 2 次）时，不触发停抽，照常抽用。
  - 停抽后，下一次 `selectCanary`（`qc pack`）自动跳过该题；若某考卷所有可用对照题均已停抽，出包直接报 `NO_CANARY`（`canary_version: 1` 写 `needs_human: ["canary"]`），不回退抽用停抽题。
  - `vs.mjs exam status --suite <考卷> --json` 在 `canary_health` 中列出每道对照题的 `shown`、`caught`、`missed`、`hit_rate`、`sessions`、`caught_sessions`、`missed_sessions` 与状态，并在 `canary_health.paused_items` 列出所有「停抽待主控复核」题目（纯文本输出亦附列 `CANARY_PAUSED` 行）。存量片子或隔离复制品重放历史验片记录可执行 `vs.mjs exam canary-replay --film <目录> [--since <ISO>] [--until <ISO>] [--reset] [--json]`；未知参数、多余位置参数、重复时间边界或非法日历日期（如 `2027-02-30`）均在写盘前拒绝，`--reset` 只接受布尔开关或 `--reset=true|false`。重放扫描在校验锁主存活与释放权的体检文件锁内执行，重建范围仅限于当前片子未过滤历史中具备对应答案键与答卷记录的可重建观测，保留其他片子统计、缺键或残缺历史对应的既有统计与已登记的主控复核/恢复窗口。
- **红线不变**：
  - **不改标准答案**，**不删题**（停抽只暂停 `selectCanary` 抽用，考卷清单 `exam-manifest.json` 里的原题与原答案不动）；
  - **不放宽对照题漏检作废**：含对照题漏检（`CANARY_MISSED`）的答卷仍整卷作废，触发停抽当次及停抽前已判的结论不变；
  - **不替主控做复核结论**：工具只负责停抽和呈报待复核题，是否恢复或封存由主控复核后定夺。
- **主控复核口径（2027-01-01 已定）**：
  1. **先查近重复题**：复核停抽题时，先核查与题库内其他题是否为同一底图/同一构图的近重复题（例如同图不同尺寸）。近重复题合并看命中率，不当作两道独立题证明「模型不行」。
  2. **对比单题出包与混排验片包**：复核证据须包含「按考卷版式单题出包」与「混排验片包（含真实镜头、视频 560px 六格拼页等）」的对比。若单题出包能稳定命中、仅在混排验片包高频漏检，先怀疑出包版式（缩放尺寸、拼页清晰度、多图干扰），不先换模型、不改标准答案。
  3. **隐私边界**：盲测原始证据与片子样本只保存在片子所在电脑及私有单 `PraiseZhu/project-reverie#42`，公开仓文档与 PR 只写结论和私有单链接。
- **复核后处置（恢复或封存）**：
  - `reviewCanaryItem` 仅允许对处于「停抽待主控复核」（`paused_pending_review`）状态的非留出集缺陷对照题执行恢复或封存；普通考题与未停抽题目须走原双路复标 `exam relabel`。
  - **恢复抽用**：确认题目本身无问题（如漏检由混排版式引起且已定位）时，由主控登记复核恢复（`reviewCanaryItem` 的 `resume` 或双路复标 `exam relabel` 全一致确认在用）；历史累计统计完整保留，并从复核时刻起重新计算新的停抽窗口（重放旧记录不会覆盖已登记的恢复窗口）。
  - **封存**：确认题目本身不适合作对照题（例如裁图过小、指根不可辨、近重复冗余）时，由主控登记复核封存（`quarantined`，可经 `exam relabel` 或针对已停抽对照题的 `reviewCanaryItem` `quarantine`）；原题文件、原标准答案与历史成绩完整保留，不删除原题。

## 漏检回灌（`escape add`）

```text
vs.mjs escape add --film <目录> --shot <镜头号> --file <图或视频> [--frame <帧号>] --defect <缺陷或考卷名> --words "<用户原话>"
```

- `--defect` 可写考卷名（`hands`、`grain`、`motion`、`likeness`）或缺陷表的 id、别名；手指问题进 `hands`，白闪、回跳、突变、音画差进 `motion`，角色走样进 `likeness-<系列>`，其余按缺陷 id 新开一份看图考卷。
- 白闪、回跳、突变（`motion`、`flash`、`jump`、`motion_distortion`）必须带 `--frame <缺陷帧号>`，不带就拒绝（`MISSING_FRAME`），不写任何文件；音画差不用帧号。
- 图片原样复制进 `$LIB/assets/exam/<考卷>/`（给了 `--frame` 就抽那一帧存 PNG；`motion` 复制整段视频，答案写缺陷帧号），源文件不动。只新建文件、不覆盖：目标是软链（含悬空软链）时拒绝（`ESCAPE_TARGET_SYMLINK`），考卷目录的真实路径不在资料库里时拒绝（`ESCAPE_TARGET_OUTSIDE`）。
- 考卷清单加一道题，标准答案为「有问题」，出处写片子、镜头、帧号和用户原话。
- 内容（sha256）和已有题目相同时不再复制，以用户这次的原话为准改该题答案：看图题改成有问题；动作题把新的缺陷帧追加进答案。旧答案留在该题的 `history`，登记记录留在 `escapes`。
- `escapes.jsonl` 追加一行（`metrics` 的漏检数读它）。
- 可信表里这一项改为 `pending_retest`，重考（新题进了考题包）并判卷达标后才回到 `trusted`。

## 新片专项对照题（canary_version 1）

新片初始化写入 `film.json` 的 `"canary_version": 1`。接管项目不写。未标记的片子保留原抽法并提示一次，可手动加标记，不重判已出报告。新规则对关键帧和视频相同，按以下顺序取第一项。

- 手部可见（`hands_visible`）用 `hands`。
- 其余有角色（特写、人物列表或人数非零）用 `likeness-<series>`。错主体、主体换人、非本片角色都报 `character_drift`。
- 字卡（`shot_type` 为 `title_card` 或 `typography`，或 `title_card: true`）用 `typography`。
- 道具列表非空用 `props`。其余无人镜中，做法 C 的全黑字卡用 `typography`，普通空间用 `spatial`。

`--canary-suite` 与锁定类别冲突时退出 3（`CANARY_CATEGORY_MISMATCH`）。缺题、未认证、版本不支持时退出 2，新尝试在 report.json 写 `needs_human` 与原因，不覆写旧报告。人工复核不自动重派，也不算验片通过。

在独立资料库逐类运行 `vs.mjs exam generate --suite props`（另两类换为 typography、spatial）。不会覆盖已有考卷。原创三联图从左到右表示连续三帧，仅中帧注入一个错误。字卡查错字、缺字、越线、闪断，道具查柄数、缺口左右、纹样断裂，空间查穿插、投影方向、透视。项目题库也按 `pair_version: 1` 登记，来源为 synthetic 或带 license 的 licensed，逐图固定 SHA-256。同一 pair 一正一负，整对只归一个 split。只把出卷目录交给验片员，图源在 assets/exam，标签与配对在 data/exam-manifest.json，随机编号答案在 data/qc-keys/exam，包目录不能与答案目录重叠。

新片只由 Muse、旧片由两位验片员各自用 `exam pack --role qc --suite props --split calibration` 和 `--split holdout` 独立答卷，按原 exam grade 命令登记真实模型。每路每集召回率须为 100%，误报最多 1，旧片两位的模型须不同。两集都过才有资格，留出集不参与日常抽题。旧版未分集卷仍按整卷核验。

复标用 `exam relabel --suite hands --item 题号 --reviews 双路.json`。输入数组两项，route 分别为 video-qc、video-qc-b，填实际 model、原图 sha256、布尔 has_defect 和 visible_roots。任一路看不清指根、结果与原标不符或两路分歧，题目标为 quarantined，成对题连同配对题退出新卷。保留复标记录、原标签、文件和历史成绩。返修用 `repair plan --defects 项目词表.json` 指定完整扩展表。

成对专项卷不接受 `escape add` 单图回灌（`PAIR_REQUIRED`），请按相同分集的一对基准图和缺陷图登记。转人工后重出包时，使用新尝试号或明确指定 `--force`。强制重出成功时，原报告保留在 `superseded/`。

### 旧片同路由补验

已签约定允许同型号裁定的镜头，原包须恰有三份有效答卷，来自三个不同会话。只接受三份 `video-qc-b`，或一份 `video-qc` 加两份 `video-qc-b`。两份第一路、卷数不符、重复会话和新片均拒收。

在原有 `qc report` 命令追加 `--void-ruling qc/void.json --void-ruling-sha256 <裁定文件指纹>`。制作、主控和三位验片员须为五个不同会话。可作废其中任一份有客观误报依据的缺陷卷。保留卷须读回同一已知型号，通过仍需主控裁定。保留两份 B 卷时按同路由双验，回执用 `qc_b` 数组。保留两路时按真实路由核对，`video-qc` 对应 `qc`，另一份对应 `qc_b`，与登记先后无关。省略两个参数沿用原选卷顺序。

裁定 JSON 填 `schema`（1）、`shot`、`attempt`、`pack_id`、作废卷的 `session_id` 和 `vision_sha256`、`reason`、`lead_session_id`、`evidence_file` 和 `evidence_sha256`。两个文件路径都相对片子目录。仅在客观依据确认误报时作废报缺陷的卷。每包一次，轮次目录下的 `void-*.json` 留存裁定记录。报告的 `vision[].selected` 标明参与计算的答卷，`voided` 保留原缺陷和依据。保留卷仍报缺陷时照旧判失败。

当结果为 `needs_human` 时，补齐主控裁定或其他前置条件后可用同一演练流程重试。只有写出最终 `pass` 或 `fail` 报告才占用作废名额。重复作废、裁定格式错误或回执不合格均返回 `VOID_RULING_INVALID`，已有报告保留。

## 带声首看先留原话

给没读过答案的验片人播放同版无标题原片和混音，正常尺寸、原速一次看完。只问「发生了什么？」「你什么时候改变了预期？」「你看到或听到了什么，才这样判断？」允许没有变化或记不清。按版本、画面和混音摘要保存未经提示的原话及可定位的声画依据，再由主控打开意图对照。不给标题寓意、推荐记录、导演理由、候选答案或目标帧。读过答案的人可复核，不能再算新盲看。

以下只供主控对照，不能随片发出。《等一下》中只复述系鞋，选择尚未证实，追问最早能确认的动作。说大人代系，回看手和鞋带是否接触。说孩子再次捏住鞋带，大人在结打好前就松手退回膝上，核心成立。至于犹豫源于担心还是尊重，可以留白。只剩偏好就停止返修。统计异常只引导回看，不能把主动停手当卡帧。记下首处偏差的帧与实际所见，原试片、手脸细查和终验照做。

## 跨场验片与首看首听

三个动作都用片内相对路径指定计划。试片先听最能辨别角色的一句，完整粗剪和精修分别从头原速带声复看。原有单镜考卷、双人复核与相邻切点检查照常执行。

```sh
node scripts/vs.mjs qc pack --film "$F" --cross review.json --json
node scripts/vs.mjs qc record --film "$F" --cross review.json --vision first.json --json
node scripts/vs.mjs qc report --film "$F" --cross review.json --vision comparison.json --json
```

计划从当前入剪表带入 movie、usage（pilot、candidate 或 delivery）、version、fps、rows 和 lines。rows 用全片帧 [start,end)，带入镜号 id 与源 sha256。把镜头契约 props 或 must_keep 中要复查的对象按 subject 串起来，首次出现给出 state（例如服饰、人物自身的 side、破口、场景光源），后续沿用。expected_events 和 intentional 中写 subject、frame、reason 和变化后的 state 字段。换装和换光须能追到已批设定。闪回用 flashback 引用原状态帧。先核定稿关键帧，再选实际入剪清晰帧 frame，默认取中间帧。lines 用 id、speaker、text、start、end 和导演的 intent。

只把 blind 子目录给未见答案的首看者。先独立复述，再谈意图。first.json 带出包 key、listener、seenAnswer=false、listened=true、speed=1、完整 start/end、复述 words 和逐句 lines。每句引用对应问题的 original、start/end，单独记录 listener、seenAnswer、listened、speed、听出的 speaker、words、attitude 及停顿或重音 accent 的 frame。没有听到就报未核，不能以波形、转写或音高充数。

锁定原话后再给导演对照。comparison.json 填 key、locked、另一位 reviewer、未决清单 pending、锁定事实 facts（id、frame、matches、evidence）、逐切点 seams（frame、picture、sound、matches）和 observations（subject、frame、visible、state、evidence）。以人物自身左右为准，反打不换侧，仅记录反射像侧别时标 mirrored。遮挡时 visible=false，另找清晰画面。按 samples 的帧号查看整帧、中心放大和原速短片，偏离中心时看整帧。对照 previous 检查首次偏差，先排机位和剪点，再查首帧和源动作。

逐句对照 lines 写 matches 和 basis。听感有多种合理解释时保留有依据的 ambiguity。误读先听同词另一版和对白单轨，记录 alternativeEvidence、soloEvidence、soloMatches。仅混音遮蔽就修混音，单轨也演错只返修该句。改动后重新出包并核对远端同物、两侧剪点、相关声音与全片，不能把旧通过记录复制过来。
