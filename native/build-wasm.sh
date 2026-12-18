#!/usr/bin/env bash
# Compila qpdf + jpegli + bridge.cpp a WebAssembly (src/wasm/pdffacil.{js,wasm}).
# Usa las mismas fuentes fijadas que la app de iOS (../PDFFacil/Vendor/src, las baja
# build-vendor.sh) y el mismo wrapper de CMake para jpegli.
#
#   native/build-wasm.sh            # compila (incremental)
#   native/build-wasm.sh --clean    # borra build-wasm/ antes
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB="$(cd "$HERE/.." && pwd)"
VENDOR="$(cd "$WEB/../PDFFacil/Vendor" && pwd)"
SRC="$VENDOR/src"
BUILD="$HERE/build-wasm"
OUT="$WEB/src/wasm"
JOBS="$(sysctl -n hw.ncpu)"

[[ "${1:-}" == "--clean" ]] && rm -rf "$BUILD"
for tool in emcmake emcc cmake ninja; do
  command -v "$tool" >/dev/null || { echo "falta $tool (brew install emscripten cmake ninja)" >&2; exit 1; }
done
[[ -d "$SRC/qpdf" && -d "$SRC/jpegli" ]] || { echo "faltan las fuentes: corré PDFFacil/Vendor/build-vendor.sh" >&2; exit 1; }
mkdir -p "$BUILD" "$OUT"
export PKG_CONFIG_PATH="" PKG_CONFIG_LIBDIR="$BUILD/no-pkgconfig"

# SIMD de WebAssembly (Safari 16.4+): jpegli/highway lo usan para ir mucho más rápido.
FLAGS="-O3 -msimd128 -fexceptions"
COMMON=(-G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTING=OFF
        "-DCMAKE_C_FLAGS=$FLAGS" "-DCMAKE_CXX_FLAGS=$FLAGS"
        "-DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew;/usr/local")

# zlib de los "ports" de Emscripten.
embuilder build zlib >/dev/null
SYSROOT="$(em-config CACHE)/sysroot"
ZLIB_LIB="$(ls "$SYSROOT"/lib/wasm32-emscripten/libz.a)"

echo "==> jpegli"
emcmake cmake -S "$VENDOR/cmake/jpegli-ios" -B "$BUILD/jpegli" "${COMMON[@]}" \
  -DJPEGLI_SOURCE_DIR="$SRC/jpegli" \
  -DJPEGLI_ENABLE_TOOLS=OFF -DJPEGLI_ENABLE_DEVTOOLS=OFF -DJPEGLI_ENABLE_BENCHMARK=OFF \
  -DJPEGLI_ENABLE_FUZZERS=OFF -DJPEGLI_ENABLE_DOXYGEN=OFF -DJPEGLI_ENABLE_MANPAGES=OFF \
  -DJPEGLI_ENABLE_JNI=OFF -DJPEGLI_ENABLE_SJPEG=OFF -DJPEGLI_ENABLE_OPENEXR=OFF \
  -DJPEGLI_ENABLE_TCMALLOC=OFF -DJPEGLI_ENABLE_SKCMS=ON -DJPEGLI_ENABLE_JPEGLI_LIBJPEG=OFF \
  -DJPEGLI_LIBJPEG_LIBRARY_SOVERSION=62 -DJPEGLI_WARNINGS_AS_ERRORS=OFF -DJPEGLI_BUNDLE_LIBPNG=OFF \
  -Wno-dev > "$BUILD/jpegli.configure.log" 2>&1 || { tail -40 "$BUILD/jpegli.configure.log"; exit 1; }
cmake --build "$BUILD/jpegli" --parallel "$JOBS" --target jpegli-libjpeg jpegli-static hwy
JINC="$BUILD/jpeg-headers"
mkdir -p "$JINC"
cp -f "$BUILD/jpegli/jpegli/lib/include/jpegli/"{jpeglib.h,jconfig.h,jmorecfg.h} \
      "$SRC/jpegli/third_party/libjpeg-turbo/jerror.h" "$JINC/"
JLIBS=("$BUILD/jpegli/libjpegli-libjpeg.a" "$BUILD/jpegli/jpegli/lib/libjpegli-static.a"
       "$BUILD/jpegli/jpegli/third_party/highway/libhwy.a")
# qpdf enlaza una sola biblioteca jpeg: se arma una con las tres.
mkdir -p "$BUILD/jpegli-merged"
(cd "$BUILD/jpegli-merged" && rm -f ./*.o && for a in "${JLIBS[@]}"; do emar x "$a"; done \
  && rm -f ../libjpegli-all.a && emar rcs ../libjpegli-all.a ./*.o)

echo "==> qpdf"
emcmake cmake -S "$SRC/qpdf" -B "$BUILD/qpdf" "${COMMON[@]}" \
  -DBUILD_STATIC_LIBS=ON -DBUILD_DOC=OFF -DMAINTAINER_MODE=OFF \
  -DUSE_IMPLICIT_CRYPTO=OFF -DREQUIRE_CRYPTO_NATIVE=ON \
  -DREQUIRE_CRYPTO_OPENSSL=OFF -DREQUIRE_CRYPTO_GNUTLS=OFF \
  -DSTATIC_JPEG=ON -DLIBJPEG_H_PATH="$JINC" -DLIBJPEG_LIB_PATH="$BUILD/libjpegli-all.a" \
  -DZLIB_H_PATH="$SYSROOT/include" -DZLIB_LIB_PATH="$ZLIB_LIB" \
  -DINSTALL_PKGCONFIG=OFF -DINSTALL_CMAKE_PACKAGE=OFF -DINSTALL_EXAMPLES=OFF \
  -DINSTALL_MANUAL=OFF -DGENERATE_AUTO_JOB=OFF \
  -Wno-dev > "$BUILD/qpdf.configure.log" 2>&1 || { tail -40 "$BUILD/qpdf.configure.log"; exit 1; }
cmake --build "$BUILD/qpdf" --parallel "$JOBS" --target libqpdf

echo "==> bridge"
QINC=("-I$SRC/qpdf/include" "-I$BUILD/qpdf/libqpdf")
em++ $FLAGS -std=c++20 "${QINC[@]}" "-I$JINC" "$HERE/bridge.cpp" \
  "$BUILD/qpdf/libqpdf/libqpdf.a" "$BUILD/libjpegli-all.a" "$ZLIB_LIB" \
  -lembind \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createPDFFacilModule \
  -sENVIRONMENT=web,worker -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=2GB \
  -sSTACK_SIZE=2MB -sFILESYSTEM=0 \
  -o "$OUT/pdffacil.js"
ls -l "$OUT"
