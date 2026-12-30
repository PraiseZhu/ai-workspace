# 定角色

## 借鉴与许可

- [eternityspring/shuohao-skills](https://github.com/eternityspring/shuohao-skills/tree/main/skills/character-refs)（Apache-2.0）提供了单张正面全身作为所有视图共同参考的做法，避免逐张传递误差。
- [vargHQ/skills](https://github.com/vargHQ/skills/tree/main/character-passport)（MIT）的角色细节实测提醒我们，单侧小特征容易丢失或翻转，因此逐项出特写并对照左右。

只借鉴做法，未引入第三方代码、素材或服务。

## 出图通道

出图前先读片子画风套装和 midjourney、mivo 技能。没有套装先按 midjourney「建一套风格套装」请用户挑选。按套装通道查配方，缺通道就停下请用户选择。

方向图、锁定图优先用 Mivo MJ v9，只用数字风格码。Mivo 报错或离不开图片风格参考时，出 Iris 网页配方。网页提交和上传图片都要用户当次授权。先确认前单未受理、素材许可、隐私和费用均满足，受理不明时不重复提交。

锁定后补视角走 Mivo 改图。禁用自动选模型入口，禁止自动换模型。逐张按回执记录实际模型、版本和通道。

`start` 必填 `kit`，用 Project Iris 套装编号 id、允许的 channels（可只选一个）、模型 model 和字符串版本 version。旧生成组先用 `bind` 传 `{"kit":{"id":"sample","channels":["mivo-9","mj-web-9"],"model":"midjourney","version":"9"}}`，不覆盖已有绑定。独立的 `import` 挑旧素材流程保留原始来源，不认证为套装生成图。

需要补视角时，在组的 channels 中另列 `mivo-edit`，同时保留至少一个 MJ v9 通道。这是本组对 Mivo 改图的明确许可，仅用于锁定后的补图，按 Mivo 的 edit 配置核对 `{"channel":"mivo-edit","model":"seedream","version":"5.5"}` 和锁定图 anchor。只列 MJ 通道的组不会自动放行改图。

每次 `add` 都填实际 model、version、channel，包括补视角。与套装任一项不符时拒收，只有用户明确改口才在该张输入中附 `"override":{"quote":"这张改用编辑模型","message":"m1"}`，不能省略实际回执。离线脚本仅核对填报字段。旧图缺版本和通道时用 `supplement` 补录，例如 `{"sha":"该图哈希","model":"midjourney","version":"9","channel":"mivo-9"}`，保留原模型，不能推测来源。`status` 返回 kit 和按图片下标排列的 modelChecks，用户改口记录在对应 images 项中。

## 操作

用 Node.js 24。在技能目录运行 `node scripts/cast.mjs 工作目录 动作 < 输入.json`。输入只在私有位置准备。每组使用一个不存在的新目录，避免写进旧作品。脚本全程离线，图片由操作者用已获授权的工具生成并逐张检查。失败返回非零，按报错修复，`status` 可随时恢复当前进度。

1. `start` 先列出方向和预计清单。ref 填向用户实际展示的本地参考图路径或素材编号。道具、场景相应更换 kind，可省略 outfits。没有单侧特征时显式填空数组。
   ```json
   {"kit":{"id":"sample","channels":["mivo-9","mj-web-9"],"model":"midjourney","version":"9"},"kind":"角色","directions":[{"name":"纸","ref":"a.png"},{"name":"布","ref":"b.png"},{"name":"木","ref":"c.png"}],"outfits":["常服"],"details":["左肩扣"]}
   ```
2. `choose` 传 `{"picks":["A","C"],"reply":"A 的轮廓，C 的质感"}`。按实际回复记录。
3. `add` 登记正面。path 相对于调用目录，使用非交错 8 位 RGB 或 RGBA 静态 PNG。checks 的字段见[自查表](references/checklist.md)。以下仅示范格式。
   ```json
   {"index":0,"path":"front.png","model":"midjourney","version":"9","channel":"mivo-9","prompt":"正面全身，左肩一枚扣子","checks":{"脸":true,"发型":true,"服装":true,"配饰":true,"左右方向":true,"体型":true,"画风":true}}
   ```
   展示工作目录中的 images[0].file，返修重复 add。明确同意后 `lock` 传 `{"approved":true,"reply":"就这张","sha":"当前 images[0].sha"}`。按选定图核对清单，如有变化在 lock 同时传完整 outfits 和 details。
4. 依 labels 数组下标逐张 `add`，从 1 开始，额外传 anchor，值为 lock 返回的 lock 字段。missing 列出缺项。道具和场景也按相应标签补齐。
5. `sheet` 无需输入，打开 preview.file 所指的自包含 SVG 展示给用户。返修用 `redo` 传 `{"index":2}`，仅该编号重新 add，重新 sheet。用户接受后 `approve` 与 lock 同格式，sha 用用户看到的 preview.sha。此时才生成 final 字段指向的独立目录，含原图、总图和 manifest.json。已定稿也能 redo，旧目录保留。

每个快照以内容校验码命名，current 指向当前版本，previous 指向上一版。脚本核对提交的来路和用户确认对应的版本，操作者负责如实记录，不得代用户确认。只在可信私有目录使用。

### 单一用途分组（单张对照定稿）

开拍后需要按套装补一张单一用途的独立定稿（例如验片对照近景）时，使用单一用途分组，不必补齐正面全身、侧、背、表情和服装全套，也不会把新出图混进 `import` 旧素材流程。

1. `start` 传 `kit`、`kind` 和单一用途标签 `purpose`（非空，且不能与全套固定标签及 `服装·` / `特写·` 前缀重名；不可同时传 `directions`、`outfits`、`details`、`inherit`）。若候选来自编辑通道，可同时指定片子目录 `film` 与角色编号 `character`（也可在首次登记编辑候选时提供）。
   ```json
   {"kit":{"id":"sample","channels":["mivo-9","mj-web-9"],"model":"midjourney","version":"9"},"kind":"角色","purpose":"验片对照·睁眼近景","film":"/path/to/film","character":"E"}
   ```
2. `add` 逐张登记同一用途的多张候选 PNG，必填实际 `model`、`version`、`channel`、`prompt`、网页受理号 `job` 与 64 位小写配方指纹 `recipeSha`；不接受 `override` 绕过套装通道或版本。
   - 普通出图通道（`mivo-9` / `mj-web-9`）：须在 `kit.channels` 中，且 `model`、`version` 与套装一致。
     ```json
     {"path":"cand-1.png","model":"midjourney","version":"9","channel":"mj-web-9","prompt":"睁眼近景对照","job":"mj-job-001","recipeSha":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
     ```
   - 套装编辑通道（套装含 `mj-web-9` 时支持 `mj-web-9-edit`，回执实际版本 `version` 按 `mj-web-edit-engines.json` 为 `"8.2"`；套装含 `mivo-edit` 时支持 `mivo-edit`，`model` 为 `"seedream"`、`version` 为 `"5.5"`）：必须另传 `base`（`{"path":"<film.json 已登记相对路径>","sha256":"<64位小写SHA-256>"}`），脚本核对底图在 `film.json` 已登记的角色参考图中且路径、摘要与片内文件一致，并把 `base` 与 `actualVersion` 记入候选与定稿 manifest。
     ```json
     {"path":"edit-1.png","model":"midjourney","version":"8.2","channel":"mj-web-9-edit","prompt":"局部调整视线角度","job":"mj-edit-001","recipeSha":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","base":{"path":"cast/E/front.png","sha256":"fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"}}
     ```
3. 本人看图选中一张后执行 `confirm`，一次确认即锁定并生成仅含选中那张 PNG 与 `manifest.json` 的 `final` 目录（`manifest.json` 记录套装、全部候选记录、底图来源与实际版本、选中指纹、原话和消息号）。禁止跳过本人确认，也不允许一条确认锁多张。
   ```json
   {"approved":true,"sha":"选中候选的 64 位 SHA-256","reply":"就选第二张，睁眼角度对得上","message":"msg-001"}
   ```

在仓库根运行 `node --test skills/film-cast/tests/*.test.mjs`。

## 登记旧设定图

每组单独运行一次。先用 `node scripts/cast.mjs 新目录 import --check < 候选.json` 只读核对类型、数量、候选哈希、来源和 missing 缺口。去掉 `--check` 才会原样复制 PNG 到新目录。路径相对调用目录，格式限制同上。道具、场景分别填对应 kind。

```json
{"kind":"角色","candidates":[
  {"path":"a.png","label":"正面全身","prompt":"站姿","model":"示例模型","derivedFrom":"原稿"},
  {"path":"b.png","label":"侧面"}
]}
```

label 按实际视角填，标准名称见 [清单](scripts/lib/checklist.mjs)。可按已知需求列 details 和角色 outfits。未知的提示词、模型或派生关系留空，来源会标为不全。只有确认是原稿时才写「原稿」。同一视角可有多个候选。

1. 向用户展示该组，按真实回复执行 `choose`，传 `{"picks":["主图的 sha","其他入选图的 sha"],"reply":"用户挑选原话"}`。首张是用户选的主图。核对入选后仍缺的视角，由用户决定是否接受缺口。
2. 用户确认主图后按上文执行 `lock`，再执行 `sheet` 汇排入选原图。展示总图及缺口后，仅在用户认可时用总图哈希执行 `approve`。把各组 final 目录交给 film-roll。
3. 不代填任何确认，不生成缺图，不把锁图当作旧图的派生来源。若要调整候选或改选，另开新目录重新登记。

## 旧片重开时沿用已定事项

在原有 `start` 输入中加 `"film":"demo","inherit":["look","style","fps"]`。film 是片子目录，编号来自该片的 `intent/ledger.jsonl`。不传 inherit 或传空数组时仍按原流程操作。

- `status` 的 settled 保存开组时沿用的每条 id、原话 quote、来源 message 和最新 answer。「已做」核对证据，「用户改了」看 answer.quote 和 answer.message。未登记、未答复、用户不要了或证据失效会按编号报错，修正后再开组。开组后清单有变化时请用新目录重开。
- pending 列出未沿用、未取消的编号。还有方向要挑时，三个方向各加 `"item":"music"` 这样的待定编号。无需再挑方向就省略 directions，直接出正面。已定事项只能作为约束。
- 每次 `add` 附 `"questions":["music"]`，只列卡上实际要问的待定编号。仅确认新稿或补图时传 `"questions":[]`。重问会报「不可重问已定事项」并引用清单编号、消息号和原话。脚本只核对编号，主控核实卡面与编号一致。
- `lock` 传 `{"approved":true,"sha":"当前正面图哈希","reply":"确认这一版","message":"new-1"}`。只填用户对当前新稿的实际回复和消息号。oldMessages 中的原签字及历史改口消息号会被拒绝。成功后 confirmation 保存 sha、reply 和 message。脚本不验证聊天来源。

## 旧主图的私有图片配方

仅用于处于「锁定」步骤、未绑套装且未补录的旧生成组。以下文件留在私有目录。命令沿用上文的 `node scripts/cast.mjs 工作目录 动作`，通过标准输入传 JSON。

1. `bind` 输入 `{"web":{"recipe":"web.json","receipt":"accepted.json","paths":["风格.png","编辑主体.png"]}}`。配方用 Iris 网页原始 JSON，含成功的图片提交预检。提示词必须与旧图一致，不能混数字码。按 references 中各组 items 的顺序提供全部 PNG。路径相对执行目录，登记后保留原文件。只有已明确许可锁定后用 Mivo 补视角时才在 web 内加 `"allowEdit":true`。
2. 受理记录示例为 `{"accepted":true,"job":"example","recipeSha":"配方文件指纹","sha":"主图指纹","channel":"mj-web-9","model":"midjourney","version":"8.2","references":[{"role":"style","image":1,"sha":"风格图指纹"},{"role":"edit","image":2,"sha":"编辑主体指纹"}]}`。指纹均为原文件字节的 SHA-256 小写十六进制。只按原始受理证据登记，缺项停下。离线比对不能证明回执签发人。
3. `supplement` 输入 `{"sha":"主图指纹","model":"midjourney","channel":"mj-web-9","version":"8.2"}`。V9 网页编辑任务须同时有 edit 参考、配方 edit_model 和受理记录的实际引擎 8.2。普通网页出图无 edit 参考，edit_model 为 null，回执和补录版本均为 "9"。旧 model 原文保留，实际模型另存 actualModel。
4. 本人确认该版后才用 `lock` 输入 `{"approved":true,"sha":"主图指纹","reply":"本人确认原话"}`。用 `status` 复验，查看 kit.web、modelChecks 和 lock。分镜沿用相同依据，另行验收。未登记不得生成，不能代填用户改口。原回执不授权重新出图或外传。
