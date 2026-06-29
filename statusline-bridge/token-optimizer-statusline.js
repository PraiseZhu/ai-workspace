#!/usr/bin/env node
// Statusline bridge: delegates rendering to ccstatusline-zh.
//
// WHY THIS FILE EXISTS — clobber defense:
// token-optimizer's `ensure-health` (SessionStart hook) auto-restores its own
// statusline.js over any "foreign" statusLine whenever its quality-cache hook
// is still installed. Its detector (measure.py `_is_quality_bar_installed`)
// considers a statusLine "ours" iff the command string contains BOTH the
// substrings "statusline.js" AND "token-optimizer". This file's path satisfies
// both, so token-optimizer treats it as its own and never force-restores —
// while we actually run ccstatusline-zh here. No token-optimizer source edits,
// so a token-optimizer update can't undo this.
//
// It simply spawns ccstatusline-zh with inherited stdio: the Claude status JSON
// on stdin flows straight through, and ccstatusline's output goes straight to
// Claude Code. ccstatusline's own custom-command widget then runs the
// token-optimizer segment for ContextQ/Eff (see ~/.config/ccstatusline/settings.json).

const { spawnSync } = require('child_process');

const CCSTATUSLINE = '/Users/praise/.npm-global/lib/node_modules/ccstatusline-zh/dist/ccstatusline.js';

const r = spawnSync(process.execPath, [CCSTATUSLINE], { stdio: 'inherit' });
process.exit(typeof r.status === 'number' ? r.status : 0);
