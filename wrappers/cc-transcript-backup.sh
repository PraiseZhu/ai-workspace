#!/bin/bash
# Wrapper for LaunchAgent — runs from local disk to avoid iCloud permission issues
# Loads shell profile for PATH (python3) then delegates to the real script in iCloud

source "$HOME/.zprofile" 2>/dev/null
source "$HOME/.zshrc" 2>/dev/null

exec python3 "$HOME/AI-Agent/Claude/capabilities/source/scripts/cc-transcript-backup.py"
