#!/usr/bin/env bash
# EOD-5.5 entry: extract engineering lessons from current session transcript
# Usage:
#   eod-lesson-extract.sh <transcript.jsonl> [lessons_output.md]
#   eod-lesson-extract.sh --stdout <transcript.jsonl>
#
# --stdout: output candidate lessons to stdout without writing to file
#           (Claude uses Write/Edit to persist)
#
# Defaults:
#   lessons_output.md = ~/.claude/history/lessons.md
#
# Requires AKB Python venv (Ollama-based LLM router).
set -euo pipefail

STDOUT_MODE=false
if [[ "${1:-}" == "--stdout" ]]; then
  STDOUT_MODE=true
  shift
fi

if [[ $# -lt 1 ]]; then
  echo "usage: eod-lesson-extract.sh [--stdout] <transcript.jsonl> [lessons_output.md]" >&2
  exit 2
fi

TRANSCRIPT="$1"
LESSONS_OUT="${2:-$HOME/.claude/history/lessons.md}"

AKB_ROOT="$HOME/AI-Agent/Claude/archive/projects/Project AKB"
AKB_PY="$AKB_ROOT/.venv/bin/python3"

if [[ ! -x "$AKB_PY" ]]; then
  echo "AKB venv python missing: $AKB_PY" >&2
  exit 3
fi

if [[ ! -f "$TRANSCRIPT" ]]; then
  echo "Transcript not found: $TRANSCRIPT" >&2
  exit 4
fi

if [[ "$STDOUT_MODE" == "true" ]]; then
  cd "$AKB_ROOT"
  exec env _EOD_TRANSCRIPT="$TRANSCRIPT" "$AKB_PY" -c "
import os, sys
from pathlib import Path
sys.path.insert(0, 'scripts')
from utils.lesson_extractor import LessonExtractor
from utils.router import LLMRouter

router = LLMRouter()
extractor = LessonExtractor(router=router)
lessons = extractor.extract_from_transcript(Path(os.environ['_EOD_TRANSCRIPT']))
for l in lessons:
    print(f'## {l.date}: {l.title}')
    print(f'')
    print(f'**问题**: {l.problem}')
    print(f'**根因**: {l.root_cause}')
    print(f'**最终方案**: {l.solution}')
    if l.key_code:
        print(f'**关键代码**: {l.key_code}')
    print(f'**教训**: {l.lesson}')
    print()
print(f'---')
print(f'extracted={len(lessons)} (stdout mode, not saved)')
"
else
  cd "$AKB_ROOT"
  exec env _EOD_TRANSCRIPT="$TRANSCRIPT" _EOD_LESSONS_OUT="$LESSONS_OUT" "$AKB_PY" -c "
import os, sys
from pathlib import Path
sys.path.insert(0, 'scripts')
from utils.lesson_extractor import LessonExtractor
from utils.router import LLMRouter

router = LLMRouter()
extractor = LessonExtractor(router=router)
transcript = Path(os.environ['_EOD_TRANSCRIPT'])
output = Path(os.environ['_EOD_LESSONS_OUT'])
lessons = extractor.extract_from_transcript(transcript)
saved = extractor.save_lessons(lessons, output)
print(f'extracted={len(lessons)} saved={saved} → {output}')
"
fi
