#!/bin/zsh
# SC6（PraiseZhu/ai-workspace#341）端到端：在临时片子目录里依次跑 init → 视频单回执登记 → 裁帧 → qc-program → assemble → audit。
# 用法：zsh tests/e2e/trim-e2e.sh "$PWD/scripts/vs.mjs"（在 skills/video-studio 下运行；只用临时目录，不碰任何真实片子目录）
set -u
VS="$1"; WORK=$(mktemp -d "${TMPDIR:-/tmp}/vs-sc6-XXXXXX")
step() { local name="$1"; shift; echo "\$ $name"; "$@"; local rc=$?; echo "→ exit $rc"; [ $rc -eq 0 ] || { echo "STEP FAILED: $name"; exit $rc; }; }
cd "$WORK" && git init -q proj && cd proj
step "vs.mjs init" node "$VS" init --project "$WORK/proj" --title e2e --codename e2e-trim --duration 2.0833333 --fps 24 --resolution 320x180 --json
FILM="$WORK/proj"
# 这一镜契约 50 帧（2.0833 秒 × 24fps）
node -e '
const fs=require("fs");const p=process.argv[1]+"/shots.json";const d=JSON.parse(fs.readFileSync(p,"utf8"));
const list=Array.isArray(d)?d:d.shots; list.splice(1); Object.assign(list[0],{id:"S01",start_sec:0,end_sec:50/24,duration_sec:50/24,mode:"A"});
fs.writeFileSync(p,JSON.stringify(d,null,2));' "$FILM"
mkdir -p "$FILM/shots/S01/v1"
step "ffmpeg 生成 97 帧 24fps 片段" ffmpeg -v error -y -f lavfi -i "color=c=gray:size=320x180:rate=24" -frames:v 97 -c:v libx264 -pix_fmt yuv420p "$FILM/shots/S01/v1/clip.mp4"
# 下单行（order add 的门禁另有测试覆盖），回执用 order collect 登记
node --input-type=module -e "
import { appendOrderRecord } from '$(dirname $VS)/lib/orders.mjs';
appendOrderRecord(process.argv[1], { type:'order', order_id:'e2e-v1', service:'mivo', shot:'S01', version:1, step:'video', input_sha:null, maker_model:'m', video_model:'seedance-2.5', duration_sec:3, dedupe_key:'S01|1|video|', created_at:new Date().toISOString() });" "$FILM"
step "vs.mjs order collect（视频单回执登记）" node "$VS" order collect --film "$FILM" --order e2e-v1 --files shots/S01/v1/clip.mp4 --json
step "vs.mjs order trim（裁帧）" node "$VS" order trim --film "$FILM" --order e2e-v1 --start 0 --json
step "vs.mjs qc-program（派生片段）" node "$VS" qc-program --film "$FILM" --shot S01 --video "$FILM/shots/S01/v1/clip.trim-f0-f49.mp4" --json
mkdir -p "$FILM/audio" "$FILM/edit"
ffmpeg -v error -y -f lavfi -i "sine=frequency=330:sample_rate=48000:duration=3" "$FILM/audio/music.wav"
echo '{"fps":24,"resolution":"320x180","audio_track":"audio/music.wav","clips":[{"shot":"S01","file":"shots/S01/v1/clip.trim-f0-f49.mp4"}]}' > "$FILM/edit/edl.json"
step "vs.mjs assemble" node "$VS" assemble --film "$FILM" --master-only --json
step "vs.mjs audit（全片扫描）" node "$VS" audit --film "$FILM" --json
step "vs.mjs audit --sha（派生片段追来路）" node "$VS" audit --film "$FILM" --sha "$FILM/shots/S01/v1/clip.trim-f0-f49.mp4"
echo "ALL STEPS EXIT 0"; rm -rf "$WORK"
