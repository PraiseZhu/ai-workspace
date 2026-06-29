#!/usr/bin/env python3
"""
ECC Architecture Canvas Generator
Generates an Obsidian Canvas (.canvas) file visualizing the ECC system.
"""

import json
import os
import re
import uuid
from pathlib import Path

HOME = Path.home()
CLAUDE_DIR = HOME / ".claude"
VAULT_DIR = HOME / "Library/Mobile Documents/iCloud~md~obsidian/Documents"
OUTPUT = VAULT_DIR / "Praise Space" / "ECC-Architecture.canvas"

# Color codes for Obsidian Canvas (1-6)
COLORS = {
    "rules":    "1",  # red
    "skills":   "2",  # orange
    "agents":   "3",  # yellow
    "hooks":    "4",  # green
    "mcp":      "5",  # cyan
    "workflow": "6",  # purple
    "data":     "6",  # purple
}

def uid():
    return uuid.uuid4().hex[:16]

def make_node(x, y, w, h, text, color=None, node_type="text"):
    n = {"id": uid(), "type": node_type, "x": x, "y": y, "width": w, "height": h, "text": text}
    if color:
        n["color"] = color
    return n

def make_edge(from_id, to_id, label=None):
    e = {"id": uid(), "fromNode": from_id, "toNode": to_id, "fromSide": "right", "toSide": "left"}
    if label:
        e["label"] = label
    return e

def make_group(x, y, w, h, label, color=None):
    n = {"id": uid(), "type": "group", "x": x, "y": y, "width": w, "height": h, "label": label}
    if color:
        n["color"] = color
    return n

def get_skills(limit=20):
    skills_dir = CLAUDE_DIR / "skills"
    if not skills_dir.exists():
        return []
    skills = sorted(skills_dir.iterdir())
    # Prioritize key skills
    priority = ["workday-sod", "workday-eod", "deep-research",
                "akb-search", "workflow", "research-ops"]
    result = [s.name for s in skills if s.name in priority]
    result += [s.name for s in skills if s.name not in priority and s.is_dir()]
    return result[:limit]

def get_agents(limit=20):
    agents_dir = CLAUDE_DIR / "agents"
    if not agents_dir.exists():
        return []
    return [f.stem for f in sorted(agents_dir.iterdir()) if f.suffix == ".md"][:limit]

def get_core_rules():
    return [
        "context-guard", "auto-harvest",
        "memory-zones", "skill-trigger-scan", "autonomous-execution",
        "ingest-routing"
    ]

def get_workflow_phases():
    return ["P1 辩论", "P2 PRD", "P3 验证", "P4 派发", "P5 审查", "P6 集成", "P7 交付"]

def get_data_flows():
    return ["AKB", "Memory\npriority/", "Memory\nworkspace/", "Digest", "Checkpoint", "HANDOVER"]

def main():
    nodes = []
    edges = []

    # ── Zone 1: Core Rules (top center) ─────────────────────────────
    rules_group = make_group(-600, -800, 1200, 220, "Core Rules", COLORS["rules"])
    nodes.append(rules_group)

    rules = get_core_rules()
    rx = -570
    for i, r in enumerate(rules):
        n = make_node(rx + i * 175, -770, 160, 60, f"📋 {r}", COLORS["rules"])
        nodes.append(n)

    # ── Zone 2: Skills (left) ────────────────────────────────────────
    skills_group = make_group(-1400, -500, 650, 900, f"Skills (Top 20 / 293 total)", COLORS["skills"])
    nodes.append(skills_group)

    skills = get_skills(20)
    for i, s in enumerate(skills):
        col = i % 2
        row = i // 2
        n = make_node(-1380 + col * 310, -470 + row * 90, 290, 70, f"⚡ {s}", COLORS["skills"])
        nodes.append(n)

    # ── Zone 3: Agents (right) ───────────────────────────────────────
    agents_group = make_group(760, -500, 620, 900, f"Agents (45 total)", COLORS["agents"])
    nodes.append(agents_group)

    agents = get_agents(20)
    for i, a in enumerate(agents):
        col = i % 2
        row = i // 2
        n = make_node(780 + col * 295, -470 + row * 90, 275, 70, f"🤖 {a}", COLORS["agents"])
        nodes.append(n)

    # ── Zone 4: Hooks (center) ──────────────────────────────────────
    hooks_group = make_group(-500, -500, 1200, 260, "Hooks (50 total)", COLORS["hooks"])
    nodes.append(hooks_group)

    key_hooks = [
        "mcp-health-check", "pre-compact", "skill-yaml-validate",
        "secret-detection", "governance-capture", "pre-agent-model-route",
        "session-end-marker", "vault-pollution-guard"
    ]
    for i, h in enumerate(key_hooks):
        col = i % 4
        row = i // 4
        n = make_node(-480 + col * 295, -470 + row * 100, 275, 70, f"🪝 {h}", COLORS["hooks"])
        nodes.append(n)

    # ── Zone 5: Workflow Pipeline (bottom center) ────────────────────
    workflow_group = make_group(-700, 520, 1400, 160, "Workflow Pipeline (P1→P7)", COLORS["workflow"])
    nodes.append(workflow_group)

    phase_nodes = []
    for i, phase in enumerate(get_workflow_phases()):
        n = make_node(-670 + i * 200, 550, 175, 100, phase, COLORS["workflow"])
        nodes.append(n)
        phase_nodes.append(n)

    # Connect phases in sequence
    for i in range(len(phase_nodes) - 1):
        edges.append(make_edge(phase_nodes[i]["id"], phase_nodes[i+1]["id"]))

    # ── Zone 6: Data Flows (bottom right) ────────────────────────────
    data_group = make_group(760, 520, 650, 380, "Data Flows", COLORS["data"])
    nodes.append(data_group)

    data_items = get_data_flows()
    data_nodes = []
    for i, d in enumerate(data_items):
        col = i % 2
        row = i // 2
        n = make_node(780 + col * 310, 550 + row * 110, 290, 90, d, COLORS["data"])
        nodes.append(n)
        data_nodes.append(n)

    # Canvas JSON
    canvas = {"nodes": nodes, "edges": edges}

    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    with open(OUTPUT, "w", encoding="utf-8") as f:
        json.dump(canvas, f, ensure_ascii=False, indent=2)

    print(f"[Canvas] Generated: {OUTPUT}")
    print(f"  Nodes: {len(nodes)}, Edges: {len(edges)}")
    print(f"  Skills: {len(skills)}/293, Agents: {len(agents)}/45")

if __name__ == "__main__":
    main()
