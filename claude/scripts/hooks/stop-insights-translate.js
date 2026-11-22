#!/usr/bin/env node
/**
 * Stop hook: auto-translate new Insights HTML reports to Chinese
 * and copy to Obsidian vault.
 *
 * Checks ~/.claude/usage-data/ for report-*.html files without
 * a corresponding -zh.html. If found, spawns the translation script.
 */
const { execSync, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const os = require("os");
const HOME_DIR = process.env.HOME || process.env.USERPROFILE || os.homedir();
const USAGE_DIR = path.join(HOME_DIR, ".claude", "usage-data");
const TRANSLATE_SCRIPT = path.join(HOME_DIR, ".claude", "scripts", "translate-insights-html.py");
const OBSIDIAN_ROOT = fs.existsSync("/Volumes/AKB2/Obsidian")
  ? "/Volumes/AKB2/Obsidian"
  : path.join(HOME_DIR, "Obsidian");
const OBSIDIAN_DIR = path.join(OBSIDIAN_ROOT, "Praise Space", "Claude Code Insights");

try {
  if (!fs.existsSync(USAGE_DIR)) process.exit(0);

  const files = fs.readdirSync(USAGE_DIR);
  const reports = files.filter(
    (f) => /^report-\d{4}-\d{2}-\d{2}-\d{6}\.html$/.test(f)
  );

  for (const report of reports) {
    const zhName = report.replace(/\.html$/, "-zh.html");
    if (!files.includes(zhName)) {
      const src = path.join(USAGE_DIR, report);
      // Spawn async — don't block the stop hook
      const child = spawn("python3", [TRANSLATE_SCRIPT, src, "--obsidian-dir", OBSIDIAN_DIR], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      // Only translate the newest unprocessed report per stop
      break;
    }
  }
} catch (e) {
  // Silent — hook must not block Claude
}
