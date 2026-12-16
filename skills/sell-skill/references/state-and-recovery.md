# 记录与恢复

每次执行在任务/项目发布目录保留 `publication-state.json`。不要把个人资产ID、价格、账号资料或运行记录写回本技能。

## 建议记录

```json
{
  "platform": "workbuddy",
  "status": "preparing",
  "browser": {"space_id": null},
  "account": {"subject_label": null, "developer_profile_verified": false},
  "products": [
    {
      "name": "example-skill",
      "source_dir": null,
      "staging_dir": null,
      "archive": null,
      "archive_sha256": null,
      "version": "1.0.0",
      "rights_note": null,
      "pricing": {
        "mode": null,
        "currency": "CNY",
        "amount": null,
        "confirmed": false,
        "confirmation_basis": null
      },
      "validation": {"passed": [], "failed": [], "skipped": [], "not_verified": []},
      "platform_asset_id": null,
      "icon_path": null,
      "illustration_paths": [],
      "state": "preparing",
      "listing_displayed_price": null,
      "form_persisted": false,
      "submitted": false,
      "receipt_text": null,
      "checked_at": null,
      "blocker": null
    }
  ]
}
```

`state` 可用：`preparing`、`validated_local`、`parsed`、`draft`、`ready_to_submit`、`submitted`、`in_review`、`approved`、`published`、`rejected`、`blocked`、`submission_unknown`。状态由可观察证据更新，不靠预期推进。

价格模式：`free`金额为0；`one_time`/`monthly`必须有正的人民币金额和确认依据。优先保存金额十进制字符串避免浮点计算歧义。记录目标价格不能替代最终页实际价格核对。

## 恢复规则

1. 先核对当前主体；目标主体不同则询问，不搬用其他主体资产ID。
2. 有资产ID就在列表查实际状态；找不到时先确认是否主体切换/筛选/权限问题，不立即新建。
3. 审核中不重提。已发布且用户只问状态时只报告；用户要更新则走平台版本更新入口。
4. 草稿恢复时核对包版本和当前素材。未保存表单字段重新填；素材上传URL可能带短期签名，不保存签名参数作持久定位。
5. 提交超时标 `submission_unknown`，只读查回执/列表确认。同一主体、同一资产ID的列表已显示审核中时，更新为 `in_review`、`submitted: true`，`receipt_text` 保持 null，并说明“依据平台列表确认，未取得提交回执”；不能继续保留结果未知或重提。只有确认未提交后才重新尝试。
6. 等待审核/签约属于真实阻塞。记录下一步，交还浏览器；没有调度授权不创建后台轮询。

## 收口示例

“甲已送审，平台预计X个工作日；乙代码包已形成草稿，目标为Y元买断，但后台当前只允许免费提交，故未提交。两款材料已保存在……。乙下一步需完成收款开通。”

交付需自包含，不要求用户展开中间进度才能知道哪款实际提交了。用户要求查看图片时使用可交付的受管媒体地址或当前任务文件；不要把本机已导入说成远端设备已下载。
