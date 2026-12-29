# 定分镜

开单前用本地分镜图和逐镜配音预览节奏。只在挑方向、看粗片时等用户。

## 出处与许可

借鉴 [shuohao-skills](https://github.com/eternityspring/shuohao-skills) 中 novel-script 的动作与台词分写、按语速折算，以及 novel-storyboard 的逐镜时间切点与台词核对。上游采用 [Apache-2.0](https://github.com/eternityspring/shuohao-skills/blob/main/LICENSE)。本目录独立实现，不打包上游代码或安装器。

## 本地操作

使用已有的 Node.js 24、ffmpeg（含 libx264）和 ffprobe。进入私有项目目录，把 BOARD 指向本技能的 scripts/board.mjs。所有输入文件均为 JSON，素材路径相对当前工作目录。只读授权素材，勿把成品或输入提交到公开仓。

1. `node "$BOARD" start v1 choices.json`。输入三个不同方向的字符串数组，展示后等用户挑。
2. `node "$BOARD" pick v1 pick.json`。输入形如 `{"choice":2,"record":"模拟选择第二项"}`，序号从 1 开始，实际使用写真实选择依据。
3. `node "$BOARD" preview v1 script.json`。按[剧本写法](references/script.md)和[分镜检查表](references/board.md)备料。先核算全镜台词，再按场景排段、检查分镜，最后合成 25 帧每秒的本地预览。失败时修正输入重试。成功后展示 board/preview.mp4 和 board/board.json 中的四项内容，等用户确认。
4. `node "$BOARD" approve v1 approval.json`。输入形如 `{"approved":true,"version":1,"record":"模拟确认第一版四项交付"}`。只有明确同意后才填写真实记录（日期和对话依据）。改稿从 v2 等新目录重走，不改旧目录。
5. `node "$BOARD" check v1`。成功退出并返回 complete 才能交给开拍。approved.json 的 script、dialogue、frames、segments 各含 version、approval、data。素材相对 board/，同目录 shots.json 可接 video-studio。记录用于追溯，脚本不验证说话人身份。

## 旧片迁入（`migrate`）

已有剧本、台词、关键分镜、分段表和带声粗片的在制旧片，不伪造三选一，直接建立迁入版本：

- 开拍前只干跑核对，不写文件：`node "$BOARD" migrate --dry-run v1 migrate.json`
- 本人独立发出「开拍」后再正式写入：`node "$BOARD" migrate v1 migrate.json`

- `migrate.json` 需包含：`source`（单一迁入来源说明）、`script`（`shots` 列表）、`dialogue`（可选，省略时按 `script` 台词折算）、`frames`（每镜至少一张分镜图，也可挂在 `script.shots[].images`）、`segments`（可选，省略时按 `split` 生成）、`movie`（已有带声粗片路径，须含视频轨与音轨）以及 `approval`（`{"approved":true,"version":1,"record":"<用户本人点头记录>"}`）。
- 跨场景预览分段对应表（可选 `segmentMap`）：当已确认的预览分段跨多个生产场景时，保持原 `segments` 镜头与切点不变，通过 `segmentMap` 为每个预览分段按场景列出镜头组。每项形如 `{"preview_segment":"P2","groups":[{"scene":"A","ids":["S03","S04"],"start_sec":10,"end_sec":20},{"scene":"B","ids":["S05","S06"],"start_sec":20,"end_sec":30}]}`（未显式写 `segments[i].id` 时默认编号为 `"1"`、`"2"`…）。各组镜头拼起来必须与原预览分段逐镜同序且不重不漏，起止时码与镜头时长之和误差不超过 2 毫秒；生成的每个单场景生产段记下 `preview_segment` 与同版 `start_sec`、`end_sec`，每段不超过 30 秒，不足 10 秒的独立短场仍需提供非空 `shortSceneReason`。不提供 `segmentMap` 时，仍按原规则要求每段内所有镜头与分段场景一致。
- 同场短段仅适用于带显式对应表的旧片迁入。以已确认的同版预览为准，不能改写原 `segments`。例如 P1 为 A 场 S01（0–10 秒），P2 为 S02、S03（10–26 秒）。若 S02 仍在 A 场、S03 转入 B 场，保留第 10 秒切点，另接 26–28 秒独立尾卡。对应表可写为

  ```json
  [
    {"preview_segment":"P1","groups":[{"scene":"A","ids":["S01"],"start_sec":0,"end_sec":10}]},
    {"preview_segment":"P2","groups":[
      {"scene":"A","ids":["S02"],"start_sec":10,"end_sec":16,"shortSceneReason":"保留第 10 秒已确认的预览切点"},
      {"scene":"B","ids":["S03"],"start_sec":16,"end_sec":26}
    ]}
  ]
  ```

  每一处同场相邻边界都须匹配相邻原预览段的切点，两侧同场就查两侧。工具逐镜核对归属和顺序，原切点两侧、生产段两侧与镜长累计时码的最大差不得超过 2 毫秒。同一预览段内切出同场短段、仅改编号、缺理由、改场景或挪切点均拒绝。带表迁入时，`script.data.migration_preview` 保存版本、粗片指纹与原分段镜号和时码，供 `check` 重建对应表复核。原分段由主控按已确认预览提供，工具不从画面推断切点。
- 品牌尾卡（可选 `tailCard`）：仅允许接在剧情最后一镜之后，不算镜头、不参与场景一致性与分段。形如 `{"file":"brand-tail.mp4","sha256":"<64位小写sha256>","frames":48,"fps":24,"start_sec":40,"end_sec":42,"after_shot":"S08"}`（支持视频或静帧图片，视频会用 `ffprobe` 核对实际帧数与时长，位置在两镜之间、指纹不符或帧数与时长不符时拒绝）。正式写入后单列在 `approved.json` 的 `tail_card` 中，总时长为剧情时长加尾卡时长。
- `--dry-run` 时机与语义：开拍前只跑 `migrate --dry-run`，校验全部素材与对应表并输出将要写入的 `approved.json` 摘要（含 `approved_sha256`、`segments`、`tail_card`、`story_duration_sec`、`total_duration_sec`），不建 `.migrating-` 临时目录、不写任何文件；待本人独立发出「开拍」后再执行不带 `--dry-run` 的 `migrate` 正式落盘。
- 产物：`choices.json` 只记单一迁入来源（`[{"source":"legacy-migrate","story":"..."}]`），`pick.json` 记录迁入来源，`board/` 保存快照后的分镜图、`preview.mp4`、`tail-card.*`（如有尾卡）、`board.json` 与 `shots.json`，校验全部通过后写出 `approved.json`。
- 缺少用户点头记录、`approved !== true` 或 `approval.version` 与目录版本号不符时，拒绝执行、不写 `approved.json`、退出码为 `1`。迁入完成后同样用 `node "$BOARD" check v1` 核对并交给 `film-roll`。

仓库根目录运行 `node --test skills/film-board/tests/*.test.mjs`。缺媒体工具时实拼用例跳过，须补跑。
