#!/bin/bash
# join.sh <h|v> <out dir> <run>…: (cloud) takes the pieces of the film out of those runs, makes one picture track of them and looks it over. The music is added at home.
set -euo pipefail
F=$1; OUT=$2; shift 2; TOTAL=51; P="$RUNNER_TEMP/pieces-$F"; mkdir -p "$P" "$OUT"
for r in "$@"; do mkdir -p "$P/$r"; gh run download "$r" -R "$GITHUB_REPOSITORY" -p "film-$F*" -D "$P/$r"; done
: > "$P/list.txt"; for ((s = 0; s < TOTAL; s += 2)); do n=$(printf "%s-%02d.mp4" "$F" "$s"); x=$(find "$P" -name "$n" -size +20k | sort | tail -1); [ -n "$x" ] || { echo "MISSING $n"; exit 1; }
  want=$(( s + 2 <= TOTAL ? 60 : (TOTAL - s) * 30 )); got=$(ffprobe -v error -count_packets -select_streams v:0 -show_entries stream=nb_read_packets -of csv=p=0 "$x" | tr -dc 0-9); [ "$got" = "$want" ] || { echo "WRONG $n: $got of $want"; exit 1; }; echo "file '$x'" >> "$P/list.txt"; done
ffmpeg -y -v error -f concat -safe 0 -i "$P/list.txt" -an -c:v libx264 -preset slow -crf "${CRF:-17}" -profile:v high -pix_fmt yuv420p -g 60 -bf 3 -color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 -movflags +faststart "$OUT/ink-$F.mp4"
echo "TRACK $F: $(ffprobe -v error -count_packets -select_streams v:0 -show_entries stream=width,height,r_frame_rate,nb_read_packets,duration -of csv=p=0 "$OUT/ink-$F.mp4"), $(du -m "$OUT/ink-$F.mp4" | cut -f1) MB"
# black or frozen pictures, and any jump between two neighbours that is not one of the film's own cuts
ffmpeg -v info -i "$OUT/ink-$F.mp4" -vf "blackdetect=d=0.05:pix_th=0.06,freezedetect=n=0.0003:d=0.15" -an -f null - 2>&1 | grep -E "black_start|freeze_(start|duration)" | sed 's/^.*\] /LOOK /' || true
ffmpeg -v error -i "$OUT/ink-$F.mp4" -vf "scale=320:-2,select='gt(scene,0.14)',metadata=print:file=-" -an -f null - | grep -E "pts_time" | sed -E 's/.*pts_time:([0-9.]+).*/JUMP \1/' || true
# full-size stills to look at
for t in $(echo "${STILLS:-1 3 5 7 9 10.8 12 13.6 15 17 19 21 23 25 27 29 31 33 35 37 39 41 43 45 47 49.5}"); do ffmpeg -y -v error -ss "$t" -i "$OUT/ink-$F.mp4" -frames:v 1 -q:v 2 "$OUT/$F-at-$t.jpg"; done
