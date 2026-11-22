#!/usr/bin/env python3
"""Translate Claude Code Insights HTML report from English to Chinese.

Usage: python3 translate-insights-html.py <source.html> [--obsidian-dir <path>]
"""
import sys, os, shutil, re
from datetime import datetime

REPLACEMENTS = [
    # Title
    ("<title>Claude Code Insights</title>", "<title>Claude Code 使用洞察</title>"),
    ("<h1>Claude Code Insights</h1>", "<h1>Claude Code 使用洞察</h1>"),

    # At a Glance
    ("At a Glance", "总览"),
    ("What's working:</strong>", "做得好的：</strong>"),
    ("What&#x27;s working:</strong>", "做得好的：</strong>"),
    ("What&apos;s working:</strong>", "做得好的：</strong>"),
    ("What's hindering you:</strong>", "拖后腿的：</strong>"),
    ("What&#x27;s hindering you:</strong>", "拖后腿的：</strong>"),
    ("What&apos;s hindering you:</strong>", "拖后腿的：</strong>"),
    ("Quick wins to try:</strong>", "速效改进：</strong>"),
    ("Ambitious workflows:</strong>", "前瞻工作流：</strong>"),
    ("Impressive Things You Did →", "亮眼工作流 →"),
    ("Where Things Go Wrong →", "问题出在哪 →"),
    ("Features to Try →", "推荐功能 →"),
    ("On the Horizon →", "前瞻机会 →"),

    # Nav TOC
    (">What You Work On<", ">工作领域<"),
    (">How You Use CC<", ">使用方式<"),
    (">Impressive Things<", ">亮眼工作流<"),
    (">Where Things Go Wrong<", ">问题出在哪<"),
    (">Features to Try<", ">推荐功能<"),
    (">New Usage Patterns<", ">新使用模式<"),
    (">On the Horizon<", ">前瞻机会<"),
    (">Team Feedback<", ">团队反馈<"),

    # Stats labels
    (">Messages<", ">消息数<"),
    (">Lines<", ">代码行<"),
    (">Files<", ">文件数<"),
    (">Days<", ">天数<"),
    (">Msgs/Day<", ">消息/天<"),

    # Section headers
    ("What You Work On</h2>", "工作领域</h2>"),
    ("How You Use Claude Code</h2>", "你如何使用 Claude Code</h2>"),
    ("Impressive Things You Did</h2>", "亮眼工作流</h2>"),
    ("Where Things Go Wrong</h2>", "问题出在哪</h2>"),
    ("Existing CC Features to Try</h2>", "推荐的 CC 功能</h2>"),
    ("New Ways to Use Claude Code</h2>", "新的使用方式</h2>"),
    ("On the Horizon</h2>", "前瞻机会</h2>"),

    # Chart titles
    (">What You Wanted<", ">你想做什么<"),
    (">Top Tools Used<", ">最常用工具<"),
    (">Languages<", ">编程语言<"),
    (">Session Types<", ">会话类型<"),
    (">What Helped Most (Claude's Capabilities)<", ">最有帮助的能力（Claude）<"),
    (">What Helped Most (Claude&#x27;s Capabilities)<", ">最有帮助的能力（Claude）<"),
    (">What Helped Most (Claude&apos;s Capabilities)<", ">最有帮助的能力（Claude）<"),
    (">Outcomes<", ">结果达成<"),
    (">User Response Time Distribution<", ">用户响应时间分布<"),
    (">Multi-Clauding (Parallel Sessions)<", ">多实例并行（并行会话）<"),
    (">Tool Errors Encountered<", ">遇到的工具错误<"),
    (">Primary Friction Types<", ">主要摩擦类型<"),
    (">Inferred Satisfaction (model-estimated)<", ">推断满意度（模型估算）<"),

    # Bar labels - Goals
    (">Iterate Design Versions<", ">迭代设计版本<"),
    (">Information Lookup<", ">信息查询<"),
    (">Feature Inquiry<", ">功能咨询<"),
    (">Knowledge Question<", ">知识问答<"),
    (">Configuration Change<", ">配置变更<"),
    (">Troubleshooting<", ">故障排查<"),
    (">Code Generation<", ">代码生成<"),
    (">Bug Fix<", ">修复 Bug<"),
    (">New Feature<", ">新功能<"),
    (">Refactoring<", ">重构<"),

    # Bar labels - Session Types
    (">Iterative Refinement<", ">迭代优化<"),
    (">Multi Task<", ">多任务<"),
    (">Single Task<", ">单任务<"),
    (">Exploration<", ">探索<"),
    (">Quick Question<", ">快速提问<"),

    # Bar labels - Capabilities
    (">Good Explanations<", ">优质解释<"),
    (">Multi-file Changes<", ">多文件修改<"),
    (">Proactive Help<", ">主动帮助<"),
    (">Fast/Accurate Search<", ">快速精准搜索<"),
    (">Good Debugging<", ">优质调试<"),
    (">Correct Code Edits<", ">准确代码编辑<"),

    # Bar labels - Outcomes
    (">Not Achieved<", ">未达成<"),
    (">Partially Achieved<", ">部分达成<"),
    (">Mostly Achieved<", ">基本达成<"),
    (">Fully Achieved<", ">完全达成<"),

    # Bar labels - Friction
    (">Wrong Approach<", ">走错路线<"),
    (">Misunderstood Request<", ">误解请求<"),
    (">Buggy Code<", ">有 Bug 的代码<"),
    (">External Tool Failures<", ">外部工具失败<"),
    (">User Rejected Action<", ">用户拒绝操作<"),
    (">Excessive Changes<", ">过度修改<"),

    # Bar labels - Satisfaction
    (">Frustrated<", ">沮丧<"),
    (">Dissatisfied<", ">不满<"),
    (">Likely Satisfied<", ">可能满意<"),
    (">Satisfied<", ">满意<"),
    (">Happy<", ">开心<"),

    # Bar labels - Tool Errors
    (">Other<", ">其他<"),
    (">Command Failed<", ">命令失败<"),
    (">User Rejected<", ">用户拒绝<"),
    (">File Not Found<", ">文件未找到<"),
    (">Edit Failed<", ">编辑失败<"),
    (">File Changed<", ">文件已变更<"),

    # Bar labels - Time of Day (static HTML)
    (">Morning (6-12)<", ">上午 (6-12)<"),
    (">Afternoon (12-18)<", ">下午 (12-18)<"),
    (">Evening (18-24)<", ">晚上 (18-24)<"),
    (">Night (0-6)<", ">凌晨 (0-6)<"),

    # Multi-clauding
    (">Overlap Events<", ">重叠事件<"),
    (">Sessions Involved<", ">涉及会话<"),
    (">Of Messages<", ">消息占比<"),

    # Response time
    (">2-10s<", ">2-10秒<"),
    (">10-30s<", ">10-30秒<"),
    (">30s-1m<", ">30秒-1分钟<"),
    (">1-2m<", ">1-2分钟<"),
    (">2-5m<", ">2-5分钟<"),
    (">5-15m<", ">5-15分钟<"),
    (">>15m<", ">>15分钟<"),

    # CLAUDE.md section
    (">Suggested CLAUDE.md Additions<", ">建议的 CLAUDE.md 新增内容<"),

    # Features section
    (">Hooks<", ">Hooks（钩子）<"),
    (">Custom Skills<", ">自定义技能<"),
    (">Headless Mode<", ">Headless 模式<"),
    (">Git Worktrees<", ">Git Worktrees（工作树）<"),
    (">Sub-agents<", ">子 Agent<"),

    # Buttons (HTML text)
    (">Copy<", ">复制<"),

    # Time labels in JS
    ('label: "Morning (6-12)"', 'label: "上午 (6-12)"'),
    ('label: "Afternoon (12-18)"', 'label: "下午 (12-18)"'),
    ('label: "Evening (18-24)"', 'label: "晚上 (18-24)"'),
    ('label: "Night (0-6)"', 'label: "凌晨 (0-6)"'),

    # JS button text
    ("'Copy All Checked'", "'复制所有选中项'"),
    ("'Copied ' + texts.length + ' items!'", "'已复制 ' + texts.length + ' 项!'"),
    ("btn.textContent = 'Copy';", "btn.textContent = '复制';"),
    ("btn.textContent = 'Copied!';", "btn.textContent = '已复制!';"),
    ("btn.textContent = 'Copy All Checked';", "btn.textContent = '复制所有选中项';"),

    # Misc UI text
    ("User Messages by Time of Day", "用户消息按时段分布"),
    ("Just copy this into Claude Code to add it to your CLAUDE.md.", "复制到 Claude Code 即可添加到你的 CLAUDE.md。"),
    ("Just copy this into Claude Code and it'll set it up for you.", "复制到 Claude Code 即可自动设置。"),
    ("Just copy this into Claude Code and it'll walk you through it.", "复制到 Claude Code 即可引导你完成。"),
    (">Copy All Checked<", ">复制所有选中项<"),
]

REGEX_REPLACEMENTS = [
    (r"Median: ([\d.]+)s", r"中位数：\1秒"),
    (r"Average: ([\d.]+)s", r"平均：\1秒"),
    (r"(\d+) messages across (\d+) sessions \((\d+) total\) \| (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})",
     r"\1 条消息 · \2 个已分析会话（共 \3 个）· \4 至 \5"),
    (r"~(\d+) sessions", r"~\1 个会话"),
]


def translate(source_path, obsidian_dir=None):
    with open(source_path, "r", encoding="utf-8") as f:
        content = f.read()

    for old, new in REPLACEMENTS:
        content = content.replace(old, new)

    for pattern, repl in REGEX_REPLACEMENTS:
        content = re.sub(pattern, repl, content)

    zh_path = re.sub(r"\.html$", "-zh.html", source_path)
    with open(zh_path, "w", encoding="utf-8") as f:
        f.write(content)
    print(f"Written: {zh_path}")

    if obsidian_dir:
        os.makedirs(obsidian_dir, exist_ok=True)
        # Extract timestamp from source filename (report-YYYY-MM-DD-HHMMSS.html)
        basename = os.path.basename(source_path)
        m = re.match(r"report-(\d{4}-\d{2}-\d{2})-(\d{6})\.html", basename)
        if m:
            date_str = m.group(1)
            time_str = m.group(2)
            dest_name = f"{date_str}-{time_str}-insights.html"
        else:
            date_str = datetime.now().strftime("%Y-%m-%d-%H%M%S")
            dest_name = f"{date_str}-insights.html"
        dest = os.path.join(obsidian_dir, dest_name)
        shutil.copy2(zh_path, dest)
        print(f"Copied to Obsidian: {dest}")

    return zh_path


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(f"Usage: {sys.argv[0]} <source.html> [--obsidian-dir <path>]", file=sys.stderr)
        sys.exit(1)

    source = sys.argv[1]
    obsidian = None
    if "--obsidian-dir" in sys.argv:
        idx = sys.argv.index("--obsidian-dir")
        if idx + 1 < len(sys.argv):
            obsidian = sys.argv[idx + 1]

    if not os.path.exists(source):
        print(f"Source not found: {source}", file=sys.stderr)
        sys.exit(1)

    translate(source, obsidian)
