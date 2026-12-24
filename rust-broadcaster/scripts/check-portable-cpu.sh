#!/usr/bin/env bash
# Fail if a binary or shared library contains AVX-512 or AMX opcodes.
# Ryzen 5 5600G and many other x86-64 CPUs SIGILL on those instructions.
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "usage: check-portable-cpu.sh FILE [FILE...]" >&2
  exit 2
fi

status=0
for file in "$@"; do
  if [[ ! -f "$file" ]]; then
    echo "portable CPU check: missing $file" >&2
    status=1
    continue
  fi
  dump="$(objdump -d "$file" 2>/dev/null || true)"
  if [[ -z "$dump" ]]; then
    echo "portable CPU check: objdump could not read $file" >&2
    status=1
    continue
  fi
  vmovw="$(printf '%s\n' "$dump" | grep -c 'vmovw' || true)"
  zmm="$(printf '%s\n' "$dump" | grep -c '%zmm' || true)"
  amx="$(printf '%s\n' "$dump" | grep -cE 'tileloadd|tilestored|tilerelease|ldtilecfg|sttilecfg|tdpbf16ps|tdpbssd|tdpbsud|tdpbusd|tdpbuud|tdpbf8ps|tdpbhf8ps' || true)"
  # The studio binary statically links a prebuilt ONNX Runtime that already
  # shipped AVX-512/AMX kernels behind CPUID checks in 0.3.11. Those paths did
  # not SIGILL on the Ryzen 5 5600G. whisper.cpp must still contain none of them.
  # CHECK_ZMM=0 skips the zmm/AMX count for that prebuilt runtime, but vmovw
  # (AVX-512 FP16, the live crash) is never allowed.
  allow_runtime="${CHECK_ZMM:-1}"
  if [[ "$vmovw" != "0" ]]; then
    echo "portable CPU check failed for $file: vmovw=$vmovw zmm=$zmm amx=$amx" >&2
    status=1
  elif [[ "$allow_runtime" != "0" && ( "$zmm" != "0" || "$amx" != "0" ) ]]; then
    echo "portable CPU check failed for $file: vmovw=$vmovw zmm=$zmm amx=$amx" >&2
    status=1
  else
    echo "portable CPU check passed for $file: vmovw=$vmovw zmm=$zmm amx=$amx"
  fi
done
exit "$status"
