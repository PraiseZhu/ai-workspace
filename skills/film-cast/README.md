# 定角色

## 借鉴与许可

- [eternityspring/shuohao-skills](https://github.com/eternityspring/shuohao-skills/tree/main/skills/character-refs)（Apache-2.0）提供了单张正面全身作为所有视图共同参考的做法，避免逐张传递误差。
- [vargHQ/skills](https://github.com/vargHQ/skills/tree/main/character-passport)（MIT）的角色细节实测提醒我们，单侧小特征容易丢失或翻转，因此逐项出特写并对照左右。

只借鉴做法，未引入第三方代码、素材或服务。

## 操作

用 Node.js 24。在技能目录运行 `node scripts/cast.mjs 工作目录 动作 < 输入.json`。输入只在私有位置准备。每组使用一个不存在的新目录，避免写进旧作品。脚本全程离线，图片由操作者用已获授权的工具生成并逐张检查。失败返回非零，按报错修复，`status` 可随时恢复当前进度。

1. `start` 先列出方向和预计清单。ref 填向用户实际展示的本地参考图路径或素材编号。道具、场景相应更换 kind，可省略 outfits。没有单侧特征时显式填空数组。
   ```json
   {"kind":"角色","directions":[{"name":"纸","ref":"a.png"},{"name":"布","ref":"b.png"},{"name":"木","ref":"c.png"}],"outfits":["常服"],"details":["左肩扣"]}
   ```
2. `choose` 传 `{"picks":["A","C"],"reply":"A 的轮廓，C 的质感"}`。按实际回复记录。
3. `add` 登记正面。path 相对于调用目录，使用非交错 8 位 RGB 或 RGBA 静态 PNG。checks 的字段见[自查表](references/checklist.md)。以下仅示范格式。
   ```json
   {"index":0,"path":"front.png","model":"示例模型","prompt":"正面全身，左肩一枚扣子","checks":{"脸":true,"发型":true,"服装":true,"配饰":true,"左右方向":true,"体型":true,"画风":true}}
   ```
   展示工作目录中的 images[0].file，返修重复 add。明确同意后 `lock` 传 `{"approved":true,"reply":"就这张","sha":"当前 images[0].sha"}`。按选定图核对清单，如有变化在 lock 同时传完整 outfits 和 details。
4. 依 labels 数组下标逐张 `add`，从 1 开始，额外传 anchor，值为 lock 返回的 lock 字段。missing 列出缺项。道具和场景也按相应标签补齐。
5. `sheet` 无需输入，打开 preview.file 所指的自包含 SVG 展示给用户。返修用 `redo` 传 `{"index":2}`，仅该编号重新 add，重新 sheet。用户接受后 `approve` 与 lock 同格式，sha 用用户看到的 preview.sha。此时才生成 final 字段指向的独立目录，含原图、总图和 manifest.json。已定稿也能 redo，旧目录保留。

每个快照以内容校验码命名，current 指向当前版本，previous 指向上一版。脚本核对提交的来路和用户确认对应的版本，操作者负责如实记录，不得代用户确认。只在可信私有目录使用。

在仓库根运行 `node --test skills/film-cast/tests/*.test.mjs`。
