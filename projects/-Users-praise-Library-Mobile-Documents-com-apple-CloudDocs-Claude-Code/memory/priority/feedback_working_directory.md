---
name: Working directory constraint
description: All files, plugins, tools must be created within iCloud/Claude Code folder only
type: feedback
---

All generated files, installed plugins, tools, and artifacts must stay within the iCloud/Claude Code working directory: `~/Library/Mobile Documents/com~apple~CloudDocs/Claude Code/`

**Why:** User explicitly requires all work to be contained in their iCloud-synced Claude Code folder. No files should be written to ~/.claude/, ~/Desktop, ~/Documents, or any other external location.

**How to apply:** Before creating any file or running any installer, verify the target path is inside the iCloud/Claude Code folder. If an installer defaults elsewhere, override the path or move output afterward.
