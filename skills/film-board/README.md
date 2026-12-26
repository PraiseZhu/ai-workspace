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

`node "$BOARD" migrate v1 migrate.json`

- `migrate.json` 需包含：`source`（单一迁入来源说明）、`script`（`shots` 列表）、`dialogue`（可选，省略时按 `script` 台词折算）、`frames`（每镜至少一张分镜图，也可挂在 `script.shots[].images`）、`segments`（可选，省略时按 `split` 生成）、`movie`（已有带声粗片路径，须含视频轨与音轨）以及 `approval`（`{"approved":true,"version":1,"record":"<用户本人点头记录>"}`）。
- 产物：`choices.json` 只记单一迁入来源（`[{"source":"legacy-migrate","story":"..."}]`），`pick.json` 记录迁入来源，`board/` 保存快照后的分镜图、`preview.mp4`、`board.json` 与 `shots.json`，校验全部通过后写出 `approved.json`。
- 缺少用户点头记录、`approved !== true` 或 `approval.version` 与目录版本号不符时，拒绝执行、不写 `approved.json`、退出码为 `1`。迁入完成后同样用 `node "$BOARD" check v1` 核对并交给 `film-roll`。

仓库根目录运行 `node --test skills/film-board/tests/*.test.mjs`。缺媒体工具时实拼用例跳过，须补跑。
