# 本机派生静帧导入与空目录复现（`import --derive`）

本机派生的静帧（由已入账生产原图经裁切、拼接修补或脚本化局部处理得到）如需入账，可以通过 `vs.mjs import --derive <派生说明.json>` 走工具当场复现通道。

## 目录约定（硬规矩）

- **本机派生的输出写在 `_tmp/` 或分段工作目录，不写进 `review/`；`review/` 只放给人或验片员看的东西。**
- 已有落在 `review/` 下的历史候选文件，**禁止删除、移动、改名或重编码换指纹**；如需入账，保留 `review/` 原样，通过本页的 `--derive` 由工具在全新空目录复现核验后放行。

## 命令用法

```sh
node skills/video-studio/scripts/vs.mjs import \
  --film <片子目录> \
  --shot <镜头号> \
  --version <版本号> \
  --step <步骤> \
  --source manual \
  --file <待导入的片内静帧路径> \
  --derive <派生说明.json> \
  [--note <说明>] \
  [--json]
```

不带 `--derive` 时，审阅图副本检查（`REVIEW_COPY_FORBIDDEN`）保持原样，不会放宽；同一文件即使曾通过 `--derive` 导入，不带 `--derive` 再次导入仍会拒收。

## 派生说明 JSON 格式

```json
{
  "script": "_tmp/derive-v1/reproduce.mjs",
  "parents": [
    "shots/S01/v1/first.png",
    "shots/S01/v1/last.png"
  ],
  "outputs": [
    {
      "target": "shots/S01/v2/first.png",
      "output": "_tmp/derive-v1/out/S01-v2-first.png",
      "parents": ["shots/S01/v1/first.png"]
    },
    {
      "target": "shots/S01/v2/last.png",
      "output": "_tmp/derive-v1/out/S01-v2-last.png",
      "parents": ["shots/S01/v1/last.png"]
    }
  ]
}
```

字段说明：

| 字段 | 必填 | 说明 |
|---|---|---|
| `script` | 是 | 派生脚本的片内相对路径（仅支持已落实沙盒守卫的 Node 脚本：`.mjs`/`.js`/`.cjs`），也可写成 `{"path": "...", "sha256": "..."}`。不支持绝对路径、`..` 与软链。 |
| `parents` | 是 | 脚本运行所需的全部父图片内相对路径（非空数组，每项须为有效静帧 `.png`/`.jpg`/`.jpeg`/`.webp`），每项可为字符串或 `{"path": "...", "sha256": "..."}`。 |
| `outputs` | 是 | 非空数组，声明每个目标与脚本输出的对应关系。 |
| `outputs[].target` | 是 | 待导入目标静帧的片内相对路径（须为有效静帧 `.png`/`.jpg`/`.jpeg`/`.webp`，不得位于 `review/` 下，不可重复），须与 `--file` 对应的片内路径一致。 |
| `outputs[].output` | 是 | 脚本在空目录里产出的对应文件相对路径（不得与 `script` 或任一 `parents` 重合）。 |
| `outputs[].parents` | 否 | 该目标直接依赖的父图子集（每项必须已列在顶层 `parents` 中）；填写后作为该目标的优先父图排序，**但全部顶层 `parents` 均会参与校验并写入记录**。 |
| `outputs[].shot` | 否 | 可选镜头号约束；填写后必须与 `--shot` 一致。 |
| `outputs[].sha256` | 否 | 可选期望指纹；即使填写也**绝不作为放行证明**，工具仍会当场空目录复现并核对一致。 |

> 即使说明里填写了 `sha256`，工具也只认自己实测和当场复现的结果，不认自填证明；若自填指纹与实测不符直接拒收。

### 兼容格式：多候选清单（`reproduce_script` + `candidates`）

若已有派生脚本产出过候选清单（顶层含 `reproduce_script` 与非空 `candidates` 数组，每项含 `target_import_path`、`file`、`source`，可选 `source_sha256`、`shot`、`sha256`），可直接将该清单传给 `--derive`。工具会将其规范化为同一 `script`/`parents`/`outputs` 结构并执行完全相同的空目录复现与父图来路校验（不信任清单中任何自填指纹，也不允许与标准字段混写）。

## 复现与校验规则

调用 `vs.mjs import --derive <说明.json>` 时，工具从读账本、复现到追加记录全程持订单锁（与 `import-void`、收图更正共用），期间作废父图的命令会报「另一条下单命令正在运行」，等导入结束再作废；工具按以下顺序校验，任一项不通过即拒收（退出码 `3`，不写 `orders.jsonl`）：

1. **目标边界、静帧与作废检查**：待导入文件必须位于片子目录内、无软链、不在 `review/` 下、且为有效静帧图片（`.png` 逐块校验 CRC 并按扫描线长度解压像素；`.jpg`/`.jpeg` 须以结束标记收尾、`.webp` 须块结构完整且只有一帧，并都交 `ffmpeg` 从内存实际解码；动图一律拒收）；其 SHA-256 不得出现在收图更正作废清单（`voided_files`）或历史导入作废记录（`import_void`）中（否则报 `VOIDED_IMAGE`）。
2. **脚本与父图核验**：派生脚本须为已落实沙盒隔离的 Node 脚本（`.mjs`/`.js`/`.cjs`）；全部顶层 `parents` 均须真实存在、无软链、位于片子目录内且为有效静帧图片；每张父图不得位于 `review/` 下、不得在历史 `voided_files` 或 `import_void` 中、不得与待导入目标字节完全相同（禁止原图自引用派生）、必须在 `orders.jsonl` 有合法来路、来路里不能已经包含待导入目标（禁止 A 派生 B 后再从 B 派生回 A，报 `DERIVE_LINEAGE_CYCLE`）、且本身不能是审阅图副本（`checkReviewCopy` 通过）。
3. **目标映射核验**：`outputs` 中必须存在唯一一条 `target` 与 `--file` 对应（若声明了 `shot` 须与 `--shot` 一致）。
4. **全新空目录复现**：工具在系统临时目录新建全新空目录，**只复制** `script` 与全部 `parents`（按原相对路径放置，不复制 `review/`、`orders.jsonl` 或任何未声明文件），以空目录作为首个命令行参数和工作目录执行 Node 脚本，不向子进程透传任何真实片子目录环境变量，并启用多层隔离：
   - Node 原生 `--permission` 文件系统边界（仅允许读写该临时空目录，禁止读取空目录外任何文件；不开 worker、原生插件与 WASI）；
   - `--frozen-intrinsics` 冻结内建原型，守卫另把它依赖的全局对象与 `path`/`url` 导出锁成只读，脚本改写 `String`、`RegExp.prototype` 等不能绕过判定；
   - 进程内沙盒守卫（锁死 `fs`、`child_process`、`process.execve` 与网络调用：禁止 `exec`/`execSync`/`fork`/`execve` 与 `shell: true`，路径参数只收字符串、文件描述符和真正的 `file:` URL，子进程仅白名单放行 `ffmpeg`/`ffprobe`/`magick`/`convert`，只能用命令名调用（不能写路径，防止执行沙盒里自写的同名程序），`ChildProcess.prototype.spawn` 只在这些包装函数内部放行，且放行时再查一遍命令、参数、目录并换成干净的环境变量（防止脚本借原型 setter 重入）；参数须为字符串，禁止变量展开、网络或外部文件协议（含 `async:`、`cache:` 等前缀与 `movie@名称=` 写法）、外部滤镜脚本，参数按 `:`、`=`、`,` 等拆开后每段路径都须落在空目录内（括号不拆，`crop=w:h:(iw-w)/2:(ih-h)/2` 这类表达式照常可用）；子进程选项只保留基本类型字段，环境变量重置为最小沙盒集）；
   - macOS 下额外套用内核级 `sandbox-exec` 策略：默认禁读文件内容，只放行系统运行库、Homebrew 程序目录、临时空目录与守卫自身文件，只准执行 Node 和按 PATH 找到的白名单图像工具本体，禁止查询系统服务（剪贴板、屏幕等）与打开设备，并禁止访问真实片子目录、说明文件、联网及空目录外写入；子进程继承同一策略；
   - Linux 没有内核级策略，不给 `--allow-child-process`，脚本不能启动任何子进程（需要 `ffmpeg` 的派生只能在 macOS 复现）；其他系统直接拒收（`DERIVE_REPRO_FAILED`：缺少可用的派生隔离环境）。
   执行完毕后在 `finally` 中清理临时空目录。
5. **逐字节一致性比对**：读取空目录产出的 `output` 文件与待导入目标文件，要求为非软链普通文件、长度相同、逐字节相等且 SHA-256 一致。
6. **失败口径**：待导入文件若与 `review/` 中文件同字节，且派生校验或复现未通过（待导入文件本身已作废除外），仍按原规则报 `REVIEW_COPY_FORBIDDEN` 并附具体复现失败原因；即使未命中 `review/`，只要显式传入 `--derive` 且复现不通过，也同样拒收且不写账本。

## 账本记录与来路审计

复现通过后，`orders.jsonl` 追加的 `import` 记录保留原有字段，并写入：

- `input_sha`：主父图 SHA-256
- `input_shas`：全部父图 SHA-256 数组
- `derive`：包含 `spec_path`、`spec_sha256`、`script`（`path`、`sha256`）、`parents`（每项 `path`、`sha256`）、`target`、`output`、`reproduction`（`ok: true`、`sandbox_isolated: true`、`byte_exact: true`、`output_sha256`、`verified_at`）。

`vs.mjs audit` 将这类导入认作合法来路，把其全部父图计入来路链（`traceLineage` 返回 `chain`、`input_shas`、`derive`、`derive_inputs`）；若任一父图后续被作废或缺失来路，审计不再承认该派生记录的来路。同一指纹已有收图或普通导入来路时，以原来路为准，后来的派生记录不改判；同一指纹有多条派生记录时，取最先能落到有效父图的那条，来路不会成环。多代派生反复引用同一组父图时，`audit --sha` 每个父图只完整展开一次，再次出现只给指纹、步骤和有无来路（标 `repeated: true`）。
