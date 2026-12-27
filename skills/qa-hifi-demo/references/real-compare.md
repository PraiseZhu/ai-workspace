# 真机对照：清单格式、截图裁剪、发布

`scripts/real-compare.mjs` 把真机截图和确认稿逐个状态比对，生成「确认稿 | 真机」并排的对照页。
它只比约定的裁剪区域。整屏逐像素比会因为窗口大小、画布内容、屏幕清晰度不同而到处误报。

## 怎么跑

```bash
node scripts/real-compare.mjs --manifest <清单.json> --out <PR 演示目录>
```

产物写到 `<PR 演示目录>/real/`：

| 文件 | 内容 |
|---|---|
| `real/index.html` | 对照页：每个状态一行，左边确认稿、右边真机，下面是三层结果 |
| `real/result.json` | 逐状态、逐层的结果和数值，给真机项流程和最终确认包读 |
| `real/img/<状态>.mock.png`、`real/img/<状态>.real.png` | 确认稿区域图、真机裁剪图 |

退出码：

| 退出码 | 意思 |
|---|---|
| 0 | 没有判不过的状态。可能有「请人看」，看 `summary.review` |
| 1 | 至少一个状态判不过 |
| 2 | 清单或输入有错。输出 `problems` 写明哪一项，不生成任何产物 |

`real/` 已存在时：上次本工具生成的会整个删掉重写；不是本工具生成的就退出码 2，不覆盖。

## 三层比对

| 层 | 比什么 | 判法 |
|---|---|---|
| ① 部件有无 | 界面结构 JSON 里，中心点落在裁剪区域内的部件 | `expect` 里缺一个、或 `absent` 里出现一个，判不过并写出部件名 |
| ② 位置偏差 | 部件中心换算到确认稿坐标后，和 `positions` 写的位置比 | 偏差取横纵两个方向较大的那个，超过 `tolerance` 判不过，写出 dx、dy 和偏差 |
| ③ 相似度 | 裁剪区域和确认稿区域，用 `scripts/lib/png-compare.mjs` 的 `comparePngs` 逐像素比，相似度 = 1 − 不同像素数 ÷ 参与比的像素数 | 低于 `similarityThreshold` 标「请人看」，不判不过；对照页这一行高亮 |

一个状态的结论：①或②判不过就是「判不过」；都过但③低于阈值是「请人看」；三层都过是「通过」。

## 清单格式

路径相对清单文件所在目录。

```json
{
  "title": "PR #123 真机对照",
  "similarityThreshold": 0.9,
  "pixelThreshold": 0.1,
  "structureScale": 2,
  "states": [
    {
      "key": "default-canvas",
      "label": "重新打开默认进画布",
      "mock": "mock/default-canvas.png",
      "mockCrop": { "x": 0, "y": 0, "width": 720, "height": 480 },
      "real": "shots/default-canvas.png",
      "structure": "shots/default-canvas.structure.json",
      "crop": { "x": 640, "y": 120, "width": 1440, "height": 960 },
      "expect": ["tab-canvas", "tab-assets", "filter"],
      "absent": ["tab-generate"],
      "positions": [
        { "part": "tab-canvas", "x": 48, "y": 18, "tolerance": 2 }
      ],
      "mask": [[0, 60, 720, 420]]
    }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `title` | 否 | 对照页标题 |
| `similarityThreshold` | 否 | 相似度阈值，0 到 1，默认 0.9；状态里可单独覆盖 |
| `pixelThreshold` | 否 | 单个像素算「不同」的色差门槛，0 到 1，默认 0.1；状态里可单独覆盖 |
| `structureScale` | 否 | 界面结构坐标乘这个数等于截图像素，默认 1。macOS 辅助功能给的是点，2 倍屏截图要写 2；状态里可单独覆盖 |
| `states[].key` | 是 | 状态名，只能用字母、数字、`-`、`_`，不能重复。也是图片文件名 |
| `states[].label` | 否 | 对照页上显示的人话名字 |
| `states[].mock` | 是 | 确认稿帧图（PNG），通常是演示页该状态的帧截图 |
| `states[].mockCrop` | 否 | 只取确认稿的这一块，默认整张 |
| `states[].real` | 是 | 真机截图（PNG） |
| `states[].structure` | 是 | 截图时一并存下的界面结构 JSON，格式见下 |
| `states[].crop` | 是 | 真机截图里要比的区域，截图像素，整数 |
| `states[].expect` | 否 | 应出现的部件名 |
| `states[].absent` | 否 | 不应出现的部件名 |
| `states[].positions` | 否 | 位置断言：`part` 部件名，`x`、`y` 是部件中心在确认稿区域里的坐标（确认稿像素），`tolerance` 容差（确认稿像素） |
| `states[].mask` | 否 | 相似度不比的区域，`[x, y, width, height]`，确认稿像素。画布内容这类每次都不同的地方用它盖掉；总面积不能超过 25% |

确认稿区域和裁剪区域的宽高比要一致（差 2% 以内），否则退出码 2：说明裁的不是同一块。
两者大小不同（比如确认稿是 2 倍图）时，真机裁剪图会缩放到确认稿大小再比，位置也按同样比例换算。

界面结构 JSON：

```json
{
  "parts": [
    { "name": "tab-canvas", "x": 668, "y": 130, "width": 64, "height": 24 }
  ]
}
```

`x`、`y`、`width`、`height` 是截图坐标除以 `structureScale`。其他字段（比如界面文字）会被忽略，不会写进产物。

## 截图和裁剪要求

- 截图存 PNG。整屏截图可以，裁剪区域只框插件自己的区域：不框 Cindy 侧栏、任务标题、伙伴头像、账号信息。
- 产物里只有裁剪后的像素。原始截图和结构 JSON 不复制进 `real/`，结果文件也不写输入文件的路径，只写清单点名的部件名。
- 原始截图放在 PR 演示目录之外（比如目标仓 `_tmp/`），不要放进要发布的目录。
- 同一状态的确认稿帧和真机截图要是同一个界面状态：同一页签、同一弹层、同样的窗口宽高比。

## 发布

沿用 P4 的 `PR_DEMOS_BIN`，取确认评论指定的 vN 作为比对基准，保留旧版链接。对照页放在 PR 演示目录的 `real/` 子目录，随演示一起用现有命令发布：

```bash
node "$PR_DEMOS_BIN" check --issue <owner/repo#号> --version <N>
node scripts/real-compare.mjs --manifest <清单.json> --out <demo-dir>
node "$PR_DEMOS_BIN" add --demo <demo-dir> --task "<任务名>" --pr <号>
```

再按 SKILL.md「P4 部署 + PR 附贴」的第 2、3 步发布并核对上线。
总站把演示目录原样放在 `demos/<owner>/<repo>/pr-<号>/`，所以对照页地址是
`https://<demo-site-host>/demos/<owner>/<repo>/pr-<号>/real/index.html`，结果文件在同目录的 `result.json`。
