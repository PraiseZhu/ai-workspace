#!/usr/bin/env node
// Token Optimizer - SINGLE-LINE statusline segment for embedding inside
// ccstatusline-zh "custom-command" widgets.
//
// Modes (pick via argv):
//   (default)   full:      [corrected context bar %] | ContextQ | Eff | Fill/Tools | Compacts
//   --bar-only  bar:       [corrected context bar %]            (replaces ccstatusline's native
//                          context-bar so third-party model windows are corrected)
//   --grades    grades:    ContextQ | Eff | Fill/Tools          (adds the token-optimizer-exclusive
//                          grades next to ccstatusline's other widgets, no duplicate bar)
//
// The context bar is corrected for the real model window via model-windows.json
// (Claude Code defaults unknown third-party models to 200K, so a 1.1M-window
// model shows a wildly wrong %). ccstatusline's native context-bar cannot do this.
//
// Reads the Claude status JSON from stdin (ccstatusline forwards it via the
// custom-command widget's `input: JSON.stringify(context.data)`). ALWAYS
// preserves the VS Code sidecar writes (live-fill.json, rate-limits.json)
// regardless of display mode.

const fs = require('fs');
const path = require('path');
const os = require('os');

const MODE = process.argv.includes('--bar-only') ? 'bar'
           : process.argv.includes('--grades') ? 'grades'
           : 'full';
const SHOW_BAR = MODE === 'bar' || MODE === 'full';
const SHOW_GRADES = MODE === 'grades' || MODE === 'full';
const SHOW_COMPACTS = MODE === 'full';

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  try {
    const data = JSON.parse(input);

    const remaining = data.context_window?.remaining_percentage;
    const usedPct = data.context_window?.used_percentage;
    const sessionId = data.session_id;
    const rateLimits = data.rate_limits || null;

    const DIM = '\x1b[38;5;245m';
    const RESET = '\x1b[0m';
    const SEP = ` ${DIM}|${RESET} `;
    const gradeFor = (s) => s >= 90 ? 'S' : s >= 80 ? 'A' : s >= 70 ? 'B' : s >= 55 ? 'C' : s >= 40 ? 'D' : 'F';

    const cacheDir = path.join(os.homedir(), '.claude', 'token-optimizer');

    // Model context window override: recompute used% from total_input_tokens /
    // real window when the model id is in model-windows.json.
    let MODEL_WINDOW = {};
    try {
      MODEL_WINDOW = JSON.parse(fs.readFileSync(path.join(cacheDir, 'model-windows.json'), 'utf8'));
    } catch (e) {}
    const modelId = data.model?.id || '';

    let used = null;
    if (usedPct != null) {
      const override = MODEL_WINDOW[modelId];
      const total = data.context_window?.total_input_tokens;
      used = (override && total && total > 0) ? Math.round(total / override * 100) : Math.round(usedPct);
    } else if (remaining != null) {
      used = 100 - Math.round(remaining);
    }

    const parts = [];

    if (used != null) {
      const clamped = Math.max(0, Math.min(100, used));
      if (SHOW_BAR) {
        const filled = Math.floor(clamped / 10);
        const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
        let color;
        if (clamped < 50) color = '\x1b[32m';
        else if (clamped < 70) color = '\x1b[33m';
        else if (clamped < 80) color = '\x1b[38;5;208m';
        else color = '\x1b[5;31m';
        parts.push(`${color}${bar} ${clamped}%${RESET}`);
      }

      // VS Code bridge: live fill data (written in every mode).
      try {
        const liveFillData = JSON.stringify({
          used_percentage: clamped,
          timestamp: Date.now(),
          session_id: sessionId || null
        });
        const tmpPath = path.join(cacheDir, `.live-fill.${process.pid}.tmp`);
        fs.writeFileSync(tmpPath, liveFillData);
        fs.renameSync(tmpPath, path.join(cacheDir, 'live-fill.json'));
      } catch (e) {}
    }

    // VS Code bridge: authoritative account-wide rate limits (every mode).
    const pickWindow = (w) => {
      if (!w || typeof w.used_percentage !== 'number' || !isFinite(w.used_percentage)) return null;
      return {
        used_percentage: Math.max(0, Math.min(100, w.used_percentage)),
        resets_at: typeof w.resets_at === 'number'
          ? w.resets_at
          : (typeof w.resets_at === 'string'
              ? (Math.floor(Date.parse(w.resets_at) / 1000) || null)
              : null)
      };
    };
    const fiveHour = rateLimits ? pickWindow(rateLimits.five_hour) : null;
    const sevenDay = rateLimits ? pickWindow(rateLimits.seven_day) : null;
    if (fiveHour || sevenDay) {
      try {
        const payload = JSON.stringify({
          five_hour: fiveHour,
          seven_day: sevenDay,
          timestamp: Date.now(),
          source: 'statusline-segment'
        });
        const rlTmp = path.join(cacheDir, `.rate-limits.${process.pid}.tmp`);
        fs.writeFileSync(rlTmp, payload);
        fs.renameSync(rlTmp, path.join(cacheDir, 'rate-limits.json'));
      } catch (e) {}
    }

    // Grades (read-only from the quality cache, written by the UserPromptSubmit hook).
    if (SHOW_GRADES) {
      const safeSessionId = sessionId ? sessionId.replace(/[^a-zA-Z0-9_-]/g, '') : null;
      let q = null;
      try {
        if (safeSessionId) {
          const sessionCache = path.join(cacheDir, `quality-cache-${safeSessionId}.json`);
          if (fs.existsSync(sessionCache)) q = JSON.parse(fs.readFileSync(sessionCache, 'utf8'));
        }
      } catch (e) {}

      if (q) {
        const ts = q.timestamp ? new Date(q.timestamp).getTime() : NaN;
        const stale = isNaN(ts) || (Date.now() - ts) / 1000 > 300;
        const rh = q.resource_health != null ? q.resource_health : q.score;
        if (rh != null) {
          const score = Math.round(rh);
          const grade = q.resource_health_grade || q.grade || gradeFor(score);
          const tag = `ContextQ:${stale ? '~' : ''}${grade}(${score})`;
          let color;
          if (score >= 85) color = '\x1b[32m';
          else if (score >= 75) color = '\x1b[33m';
          else if (score >= 50) color = '\x1b[38;5;208m';
          else color = '\x1b[31m';
          parts.push(`${color}${tag}${RESET}`);
        }

        const se = q.session_efficiency;
        if (se != null) {
          const seScore = Math.round(se);
          const seGrade = q.session_efficiency_grade || gradeFor(seScore);
          parts.push(`${DIM}Eff:${seGrade}(${seScore})${RESET}`);
        }

        const fw = q.fill_warning;
        if (fw && fw.level === 'CRITICAL') parts.push(`\x1b[5;31mFill:${Math.round(fw.fill_pct)}%!${RESET}`);
        else if (fw && fw.level === 'WARNING') parts.push(`\x1b[33mFill:${Math.round(fw.fill_pct)}%${RESET}`);

        const tcw = q.tool_call_warning;
        if (tcw && tcw.level === 'CRITICAL') parts.push(`\x1b[31mTools:${q.tool_calls}!${RESET}`);
        else if (tcw && tcw.level === 'WARNING') parts.push(`\x1b[33mTools:${q.tool_calls}${RESET}`);

        if (SHOW_COMPACTS) {
          const c = q.compactions;
          if (c != null && c > 0) {
            const lossPct = q.breakdown?.compaction_depth?.cumulative_loss_pct;
            const loss = lossPct ? `~${Math.round(lossPct)}%` : (c >= 3 ? '~95%' : c >= 2 ? '~88%' : '~65%');
            const color = c <= 2 ? '\x1b[33m' : '\x1b[31m';
            parts.push(`${color}Compacts:${c}(${loss} lost)${RESET}`);
          }
        }
      } else {
        parts.push(`${DIM}ContextQ:--${RESET}`);
      }
    }

    // Single line — no trailing newline (would corrupt ccstatusline's layout).
    process.stdout.write(parts.join(SEP));
  } catch (e) {
    // Silent fail — never break the status line.
  }
});
