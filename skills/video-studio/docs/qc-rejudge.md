# 历史验片答卷只读重判（`vs.mjs qc-rejudge`）

## 用途

判卷规则改动后，离线只读重判历史验片答卷，评估新规则对既有答卷的影响，并确认反例仍被拒收。

典型场景：

- 答卷格式或校验规则升级（如「不适用」依据改为编号选项）后，在隔离复制品（`vs.mjs replica run --input`）里把历史答卷离线重判一遍，核对原本有效卷、仅错格式卷与对照题漏检卷的判定结果。
- 历史验片包出包时还没有保存 `intent_scope.choices`；本命令按原 `pack_id`，复用出包时的同一套生成规则（`questionChoices` / `buildQuestions`）在内存中重建选项，再逐份交给正式校验 `validateVisionReport` 判卷。

本命令不做旧格式到新格式的答卷转换；答卷转换应在复制品外完成并记录原答卷与转换文件的 SHA-256，再由清单传入重判。

## 命令用法

```sh
node skills/video-studio/scripts/vs.mjs qc-rejudge \
  --film <片子目录> \
  --input <清单.json> \
  [--json]
```

查看帮助：

```sh
node skills/video-studio/scripts/vs.mjs qc-rejudge --help
```

## 清单格式（`--input <清单.json>`）

清单为 JSON 对象：

```json
{
  "schema": 1,
  "items": [
    {
      "id": "S06-v1-1",
      "shot": "S06",
      "attempt": 1,
      "pack_id": "20261231-abc123",
      "vision_file": "qc/S06/v1/vision-1.json",
      "vision_sha256": "<64位小写SHA-256>",
      "report": ".replica-inputs/S06-v1-1.json"
    }
  ],
  "counterexamples": [
    {
      "id": "ce-wrong-choice",
      "label": "编号不在本题选项里",
      "shot": "S06",
      "attempt": 1,
      "pack_id": "20261231-abc123",
      "vision_file": "qc/S06/v1/vision-1.json",
      "vision_sha256": "<64位小写SHA-256>",
      "report": { "schema": 1, "choice_version": 1, "pack_id": "20261231-abc123", "items": [], "answers": [] },
      "expected_reason": "BAD_SCHEMA"
    }
  ]
}
```

字段说明：

| 字段 | 必填 | 说明 |
|---|---|---|
| `schema` | 否 | 清单版本号，填写时必须为 `1` |
| `items` | 是 | 待重判的历史答卷数组，必须非空，计入全量汇总 `summary` |
| `counterexamples` | 否 | 反例数组，逐项用同一正式校验验证拒收，计入 `counterexample_summary`；任一反例未被拒或未命中 `expected_reason`/`expected_reasons` 时命令退出码为 `2` |
| `shot` | 是 | 镜头号（如 `S06`） |
| `attempt` | 是 | 尝试号（正整数） |
| `pack_id` | 是 | 原验片包 `pack_id`，必须与判卷清单库 `key.json` 和包内 `questions.json` 一致 |
| `vision_file` | 是 | 答卷文件路径（相对 `--film`、相对清单目录或绝对路径；在 `replica run` 内用片内相对路径或 `.replica-inputs/<文件名>`） |
| `vision_sha256` | 是 | `vision_file` 的 64 位十六进制 SHA-256，校验不通过即拒收 |
| `report` | 是 | 待交给 `validateVisionReport` 的答卷内容：可为 JSON 文件路径（可选配 `report_sha256`）或内联 JSON 对象 |
| `id` | 否 | 条目标识，省略时按位置生成 |
| `verifier_model` / `maker_models` | 否 | 仅在需要同时核对独立性时传入；省略时不校验席位与制作模型冲突 |
| `label` / `expected_reason` / `expected_reasons` | 否 | 仅用于 `counterexamples`，说明反例类别并断言期望拒收原因 |

### 预检拒收（不输出部分汇总）

逐项预检全部条目与反例，出现以下任一问题时退出非零（退出码 `2`，错误码 `REJUDGE_INPUT_INVALID`），逐项列出全部错误，**不输出 `summary` 或部分汇总冒充全量**：

- 缺验片包（片子目录缺 `pack/questions.json` 或判卷清单库缺 `key.json`）
- 清单 `pack_id` 与 `key.json`、`questions.json`、原答卷或 `report` 的顶层包号不一致
- `key.json` 缺少对照题，或对照题编号、缺陷类型与条目不符
- `vision_file` 不存在或 `vision_sha256` 校验不通过
- `report` 缺失、文件不存在、SHA-256 不符或不是合法 JSON 对象

## 只读保证

- 全程不写入、不创建、不修改、不删除任何文件：片子目录、验片包（`pack/`）、判卷清单库（`data/qc-keys/`）、`vision-records.jsonl`、`report.json` 与答卷文件运行前后逐字节不变。
- 对缺少 `intent_scope.choices` 的旧验片包，仅在内存中基于克隆后的 `key` 对象按原 `pack_id` 与出包同一套 `questionChoices` 规则重建选项，不回写 `key.json` 或 `questions.json`。
- 正式校验固定以 `requireCanary: true` 调用 `validateVisionReport`，对照题漏检卷一律判无效，不可绕过。

## 和 `qc record` 的区别

| 维度 | `vs.mjs qc record` | `vs.mjs qc-rejudge` |
|---|---|---|
| 用途 | 线上正式收卷并推动镜头状态 | 判卷规则改动后，离线评估历史答卷与反例 |
| 磁盘写入 | 复制答卷到片子目录、追加 `vision-records.jsonl`、重算并覆写 `report.json` | 严格只读，零写入 |
| 席位与回执校验 | 强制校验制作/验片席位、派单登记与真实回执 | 不校验席位与回执，不要求线上的 `--digests` |
| 旧包选项处理 | 直接读取判卷清单库 `key.json` 中的 `intent_scope.choices` | 若旧包缺失 `intent_scope.choices`，按原 `pack_id` 在内存中用同一 `questionChoices` 规则重建 |
| 核心判卷校验 | 调用 `validateVisionReport`（含对照题规则） | 调用同一 `validateVisionReport`（对照题规则照旧） |
| 失败处理 | 单卷不合规则写入一条无效记录并返回退出码 `2` | 预检缺项/指纹不符或反例未被拒时退出码 `2`，逐项报错且绝不输出部分汇总 |
