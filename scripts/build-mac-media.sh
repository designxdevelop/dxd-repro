#!/bin/bash
# Build standalone command-line programs from unmodified upstream FFmpeg source.
# Repro launches these as separate processes. No GPL, third-party codec libraries or network protocols.
set -euo pipefail
cd "$(dirname "$0")"/..
test "$(uname -sm)" = "Darwin arm64" || { echo 'Use an Apple silicon Mac with Xcode installed.' >&2; exit 1; }
version=9.1
file="ffmpeg-$version.tar.xz"
checksum=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
mkdir -p artifacts/mac-media artifacts/releases
dest="$PWD/artifacts/mac-media"
archive="$PWD/artifacts/releases/$file"
if [[ ! -f "$archive" ]]; then
  curl --fail --location --proto '=https' --retry 3 --output "$archive.part" "https://ffmpeg.org/releases/$file"
  echo "$checksum  $archive.part" | shasum -a 256 -c -
  mv "$archive.part" "$archive"
fi
echo "$checksum  $archive" | shasum -a 256 -c -
build="$(mktemp -d "$PWD/artifacts/.ffmpeg-XXXXXXXX")"
trap 'rm -rf "$build"' EXIT
tar -xf "$archive" -C "$build"
cd "$build/ffmpeg-$version"
export MACOSX_DEPLOYMENT_TARGET=15.0
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
./configure --cc=clang --arch=arm64 --target-os=darwin --disable-autodetect \
  --disable-debug --disable-doc --disable-network --disable-ffplay --disable-avdevice \
  --disable-everything --enable-ffmpeg --enable-ffprobe --enable-zlib --enable-videotoolbox \
  --enable-protocol=file,pipe --enable-demuxer=mov,matroska,wav \
  --enable-muxer=mp4,image2pipe,framecrc,tee,wav,pcm_s16le \
  --enable-parser=aac,h264,hevc,vp8,vp9,opus,mpegaudio,av1,mpeg4video,mjpeg \
  --enable-decoder=h264,hevc,vp8,vp9,mjpeg,mpeg4,prores,aac,aac_latm,alac,flac,opus,vorbis,mp3,mp3float,pcm_s16le,pcm_s16be,pcm_f32le,pcm_s24le \
  --enable-encoder=mjpeg,aac,pcm_s16le,h264_videotoolbox \
  --enable-filter=amix,apad,aformat,aresample,asetnsamples,asetpts,asidedata,asplit,atrim,crop,drawbox,fps,format,hflip,null,scale,select,setpts,setsar,settb,sidedata,split,tpad,transpose,trim,vflip,volume \
  --enable-bsf=aac_adtstoasc,h264_mp4toannexb,hevc_mp4toannexb,extract_extradata
make -j"${REPRO_MEDIA_JOBS:-6}" ffmpeg ffprobe
for tool in ffmpeg ffprobe; do
  "./$tool" -L 2>&1 | grep -q 'Lesser General Public License'
  if otool -L "$tool" | tail -n +2 | grep -Ev '^[[:blank:]]+/(usr/lib/|System/Library/)'; then
    echo "Unexpected dynamic dependency in $tool" >&2
    exit 1
  fi
  /usr/bin/install -m 755 "$tool" "$dest/$tool"
done
cp COPYING.LGPLv2.1 "$dest/FFmpeg.txt"
cp LICENSE.md "$dest/FFmpeg-components.md"
"$dest/ffmpeg" -hide_banner -encoders 2>&1 | grep 'h264_videotoolbox'
filters=$("$dest/ffmpeg" -hide_banner -filters 2>&1)
for filter in asetnsamples asidedata drawbox settb sidedata volume; do
  grep -q " $filter " <<< "$filters" || { echo "Missing privacy filter $filter" >&2; exit 1; }
done
# Whisper decodes Repro's narration WAV with exactly this command.
printf 'RIFF$\0\0\0WAVEfmt \20\0\0\0\1\0\1\0\200>\0\0\0}\0\0\2\0\20\0data\0\0\0\0' > "$build/probe.wav"
"$dest/ffmpeg" -nostdin -threads 0 -i "$build/probe.wav" -f s16le -ac 1 -acodec pcm_s16le -ar 16000 - >/dev/null
echo 'Verified FFmpeg and FFprobe for macOS 15+.'
