# 剧本写法

从选中的方向提取起点、变化、落点。场景连续编号，每镜的 action 只写看得见的动作，按发生顺序逐句填 lines。说话人与原文分列，无台词用空数组，留出呼吸和停顿。用下列虚构结构准备 script.json。

```json
{
  "rates": {"zh": 4, "en": 2.5},
  "shots": [{
    "id": "S01", "scene": "SC01", "seconds": 10,
    "action": "色块由左滑向右",
    "lines": [{"speaker":"A", "text":"蓝色。"}],
    "images": [{"file":"start.png","final":false},{"file":"end.png","final":false}],
    "audio": "voice.wav",
    "direction": {"shot_type":"wide","camera":"static"}
  }]
}
```

语速可省略，默认每秒 4 个汉字或数字、2.5 个英文单词。混排分别计时相加，标点不计，缩写数字应先写成实际念法。超时时按提示减字词或加秒，改完重新核对整场。镜长用秒，最多三位小数。每镜提供一条已排好停顿的 WAV，静默镜也给静音轨，短音轨自动补静音，长音轨退回。
