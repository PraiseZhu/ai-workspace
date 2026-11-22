'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('js-yaml');

const SKILLS_DIR = path.join(require('os').homedir(), '.claude', 'skills');

/**
 * Parse YAML frontmatter from a SKILL.md file.
 * Returns null if no valid frontmatter found.
 */
function parseFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  try {
    return yaml.load(match[1]) || {};
  } catch {
    return null;
  }
}

/**
 * Normalize the tools_used field from various frontmatter conventions.
 * Reads: tools_used, tools, allowed-tools, allowed_tools
 */
function normalizeToolsUsed(fm) {
  const raw = fm.tools_used || fm.tools || fm['allowed-tools'] || fm.allowed_tools;
  if (!raw) return null;
  if (Array.isArray(raw)) return JSON.stringify(raw);
  if (typeof raw === 'string') return JSON.stringify([raw]);
  return null;
}

/**
 * Normalize triggers from frontmatter or description text.
 */
function normalizeTriggers(fm) {
  if (fm.triggers) {
    if (Array.isArray(fm.triggers)) return JSON.stringify(fm.triggers);
    if (typeof fm.triggers === 'string') return JSON.stringify([fm.triggers]);
  }
  return null;
}

/**
 * Compute SHA-256 hash of file content.
 */
function contentHash(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Discover all SKILL.md files in the skills directory.
 */
function discoverSkillFiles(skillsDir) {
  if (!fs.existsSync(skillsDir)) return [];

  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const skillPath = path.join(skillsDir, entry.name, 'SKILL.md');
    if (fs.existsSync(skillPath)) {
      files.push({
        dirName: entry.name,
        path: skillPath,
      });
    }
  }

  return files;
}

/**
 * Index all skills into the state-store skill_catalog table.
 *
 * @param {object} stateStore - The state-store instance (from createStateStore)
 * @param {object} [options]
 * @param {string} [options.skillsDir] - Override skills directory
 * @returns {{ total: number, indexed: number, skipped: number, errors: number }}
 */
function indexSkills(stateStore, options = {}) {
  const skillsDir = options.skillsDir || SKILLS_DIR;
  const db = stateStore._database;
  const now = Date.now();

  const skillFiles = discoverSkillFiles(skillsDir);

  // Pre-load existing hashes for incremental indexing
  const existingHashes = new Map();
  const rows = db.prepare('SELECT skill_id, content_hash FROM skill_catalog').all();
  for (const row of rows) {
    existingHashes.set(row.skill_id, row.content_hash);
  }

  // Track which skill_ids we see this run (for stale removal)
  const seenIds = new Set();

  const upsertStmt = db.prepare(`
    INSERT INTO skill_catalog (
      skill_id, name, description, category, triggers,
      tools_used, origin, priority, project, content_hash, indexed_at
    ) VALUES (
      @skill_id, @name, @description, @category, @triggers,
      @tools_used, @origin, @priority, @project, @content_hash, @indexed_at
    )
    ON CONFLICT(skill_id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      category = excluded.category,
      triggers = excluded.triggers,
      tools_used = excluded.tools_used,
      origin = excluded.origin,
      priority = excluded.priority,
      project = excluded.project,
      content_hash = excluded.content_hash,
      indexed_at = excluded.indexed_at
  `);

  const stats = { total: skillFiles.length, indexed: 0, skipped: 0, errors: 0 };

  const doIndex = db.transaction(() => {
    for (const file of skillFiles) {
      try {
        const content = fs.readFileSync(file.path, 'utf8');
        const hash = contentHash(content);
        const skillId = file.dirName;

        seenIds.add(skillId);

        // Skip if hash unchanged (incremental)
        if (existingHashes.get(skillId) === hash) {
          stats.skipped += 1;
          continue;
        }

        const fm = parseFrontmatter(content);
        if (!fm) {
          stats.errors += 1;
          continue;
        }

        upsertStmt.run({
          skill_id: skillId,
          name: fm.name || skillId,
          description: typeof fm.description === 'string'
            ? fm.description.slice(0, 2000)
            : null,
          category: fm.category || null,
          triggers: normalizeTriggers(fm),
          tools_used: normalizeToolsUsed(fm),
          origin: fm.origin || null,
          priority: fm.priority || null,
          project: fm.project || null,
          content_hash: hash,
          indexed_at: now,
        });

        stats.indexed += 1;
      } catch {
        stats.errors += 1;
      }
    }

    // Remove stale entries (skills that no longer exist on disk)
    const allExisting = db.prepare('SELECT skill_id FROM skill_catalog').all();
    for (const row of allExisting) {
      if (!seenIds.has(row.skill_id)) {
        db.prepare('DELETE FROM skill_catalog WHERE skill_id = ?').run(row.skill_id);
      }
    }
  });

  doIndex();

  return stats;
}

module.exports = {
  indexSkills,
  discoverSkillFiles,
  parseFrontmatter,
};
