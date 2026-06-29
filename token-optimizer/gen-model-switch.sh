#!/usr/bin/env bash
# 从 model-windows.json 生成 model-switch SKILL.md 的模型清单
# 用法: ./gen-model-switch.sh
set -euo pipefail

JSON="$HOME/.claude/token-optimizer/model-windows.json"
SKILL_MD="$HOME/.claude/skills/model-switch/SKILL.md"

if [ ! -f "$JSON" ]; then
  echo "错误: $JSON 不存在" >&2
  exit 1
fi

python3 << 'PYEOF'
import json, re, os

json_path = os.path.expanduser('~/.claude/token-optimizer/model-windows.json')
skill_path = os.path.expanduser('~/.claude/skills/model-switch/SKILL.md')

models = json.load(open(json_path))
models.pop('_comment', None)

def fmt(n):
    if n >= 1_000_000: return f"{n/1_000_000:.1f}M"
    elif n >= 1_000: return f"{n/1_000:.0f}K"
    return str(n)

lines = []
for model_id, window in sorted(models.items()):
    name = model_id.split('/')[-1]
    lines.append(f"/model {model_id}{' ' * max(1, 34 - len(model_id))}# {name:20s}{fmt(window)} ctx")

model_block = '\n'.join(lines)
fence = '`' * 3
new_block = f'{fence}\n{model_block}\n/model opus                         # 换回 Claude Opus\n{fence}'

content = open(skill_path).read()

# 替换代码块: 从 ``` 后紧跟 /model deepseek 的那个 fenced block 起, 到下一个 ``` 止
pattern = fence + r'\n/model deepseek.*?' + fence
updated = re.sub(pattern, new_block, content, flags=re.DOTALL)

if updated == content:
    print("警告: 未找到匹配的代码块, SKILL.md 未修改")
else:
    # 备份后写入
    with open(skill_path + '.bak', 'w') as f:
        f.write(content)
    with open(skill_path, 'w') as f:
        f.write(updated)
    print(f"已更新 {skill_path}")
    print(f"备份: {skill_path}.bak")
    print()
    print("新增模型清单:")
    for l in lines:
        print(f"  {l}")
PYEOF
