# 网页收图与隔离

收图前打开平台任务详情页，同时核对参数文字和每个参考图标的无障碍标签。比如正文无参数，但图标标签显示 Edit Reference，就要把这张编辑参考算进去。找不到原图时保留证据，核清后再收，不能填 none。

```sh
node scripts/vs.mjs order collect --film "$film" --order frame-a --file shots/S06/v1/first.png --actual-refs none
node scripts/vs.mjs order collect --film "$film" --order frame-b --file shots/S06/v1/last.png --actual-refs inputs/a.png,inputs/b.png
```

网页单必须填 --actual-refs。没有任何参考才填 none。可以用片内路径或 SHA-256，多个用逗号分开。工具按指纹集合比对下单时的输入图和参考图，忽略顺序、大小写不同的十六进制指纹和重复项。收图成功仍要看隔离标记。ACTUAL_INPUT_MISMATCH 表示实际输入不符，整单所有图都隔离。Mivo 收图方式不变。

已收图后发现问题，由片子登记的主控会话执行下列命令。证据保存在片内。对同一任务未入账的变体，每张加一个 --sha。

```sh
node scripts/vs.mjs order quarantine --film "$film" --order frame-a --reason '详情页有未声明的编辑参考' --evidence review/detail.png --sha "$variant"
```

隔离只追加记录，保留订单、收图、成本和审计证据。相同登记不重复写。禁止把隔离图送验、用作参考、派生、导入、下单、拼接或交付，换文件名也会报 QUARANTINED_IMAGE。工具不会自动重发。取错图走收图更正，误导入走 import-void，两者都不能解除隔离。
