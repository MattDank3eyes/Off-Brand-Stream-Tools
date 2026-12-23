# Portable x86-64 CPU for whisper.cpp / ggml.
# The AppImage is built on machines that may have AVX-512 and AMX. Those
# instructions SIGILL on CPUs such as the Ryzen 5 5600G. Keep the build at
# SSE4.2 / AVX / AVX2 and never use -march=native.

set(GGML_NATIVE OFF CACHE BOOL "ggml: portable CPU, not the build machine" FORCE)
set(GGML_AVX ON CACHE BOOL "ggml: enable AVX" FORCE)
set(GGML_AVX2 ON CACHE BOOL "ggml: enable AVX2" FORCE)
set(GGML_F16C ON CACHE BOOL "ggml: enable F16C" FORCE)
set(GGML_FMA ON CACHE BOOL "ggml: enable FMA" FORCE)
set(GGML_AVX_VNNI OFF CACHE BOOL "ggml: disable AVX-VNNI" FORCE)
set(GGML_AVX512 OFF CACHE BOOL "ggml: disable AVX512F" FORCE)
set(GGML_AVX512_VBMI OFF CACHE BOOL "ggml: disable AVX512-VBMI" FORCE)
set(GGML_AVX512_VNNI OFF CACHE BOOL "ggml: disable AVX512-VNNI" FORCE)
set(GGML_AVX512_BF16 OFF CACHE BOOL "ggml: disable AVX512-BF16" FORCE)
set(GGML_AVX512_FP16 OFF CACHE BOOL "ggml: disable AVX512-FP16" FORCE)
set(GGML_AMX_TILE OFF CACHE BOOL "ggml: disable AMX-TILE" FORCE)
set(GGML_AMX_INT8 OFF CACHE BOOL "ggml: disable AMX-INT8" FORCE)
set(GGML_AMX_BF16 OFF CACHE BOOL "ggml: disable AMX-BF16" FORCE)
