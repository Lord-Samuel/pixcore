#!/bin/sh
# Builds de265.wasm from libde265 v1.1.3 sources in ./libde265 (clang-18, wasi-libc, libc++ wasm32).
set -e
cd "$(dirname "$0")"
S=libde265/libde265
sed -e 's/@NUMERIC_VERSION@/0x01010300/' -e 's/@PACKAGE_VERSION@/1.1.3/' $S/de265-version.h.in > $S/de265-version.h
: > config.h
FL="--target=wasm32-wasi -O3 -fno-exceptions -fno-rtti -Ishim -I. -include compat.h -Ilibde265 -I$S -DHAVE_STDBOOL_H -DNDEBUG -D_WASI_EMULATED_SIGNAL -std=c++17"
rm -rf o && mkdir o
for f in $(grep -oE '^ +[a-z0-9_-]+\.cc' $S/CMakeLists.txt); do clang++-18 $FL -c $S/$f -o o/${f%.cc}.o; done
clang++-18 $FL -c wrapper.cc -o o/wrapper.o
clang++-18 --target=wasm32-wasi -mexec-model=reactor -O3 -fno-exceptions o/*.o -o de265.wasm -Wl,-z,stack-size=1048576 -Wl,--strip-all -Wl,--max-memory=1073741824 -lwasi-emulated-signal
