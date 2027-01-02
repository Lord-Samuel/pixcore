// Minimal libde265 interface for pixcore: push Annex B access units, collect
// frames as packed 8-bit I420 (higher bit depths are rounded down to 8).
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <new>
#include "de265.h"

#define EXPORT(n) extern "C" __attribute__((export_name(n)))

struct Frame { int32_t width, height, pts, transfer, matrix, depth; uint32_t data, size; };
struct Decoder { de265_decoder_context* ctx; Frame frames[64]; int count; int failed; };

void* operator new(size_t n) { void* p = malloc(n ? n : 1); if (!p) __builtin_trap(); return p; }
void* operator new[](size_t n) { return operator new(n); }

static void copy_plane(uint8_t* dst, const de265_image* img, int c, int w, int h) {
  int stride = 0, depth = de265_get_bits_per_pixel(img, c), shift = depth - 8;
  const uint8_t* src = de265_get_image_plane(img, c, &stride);
  for (int y = 0; y < h; y++, dst += w, src += stride) {
    if (!shift) { memcpy(dst, src, w); continue; }
    const uint16_t* s = (const uint16_t*)src;
    for (int x = 0; x < w; x++) { int v = (s[x] + (1 << (shift - 1))) >> shift; dst[x] = v > 255 ? 255 : v; }
  }
}

static void collect(Decoder* d) {
  const de265_image* img;
  while (d->count < 64 && (img = de265_peek_next_picture(d->ctx))) {
    if (de265_get_chroma_format(img) != de265_chroma_420) { d->failed = 1; de265_release_next_picture(d->ctx); continue; }
    int w = de265_get_image_width(img, 0), h = de265_get_image_height(img, 0);
    int cw = de265_get_image_width(img, 1), ch = de265_get_image_height(img, 1);
    uint32_t size = w * h + 2 * cw * ch;
    uint8_t* out = (uint8_t*)malloc(size);
    if (!out) { d->failed = 1; return; }
    copy_plane(out, img, 0, w, h);
    copy_plane(out + w * h, img, 1, cw, ch);
    copy_plane(out + w * h + cw * ch, img, 2, cw, ch);
    d->frames[d->count++] = { w, h, (int32_t)de265_get_image_PTS(img), de265_get_image_transfer_characteristics(img),
      de265_get_image_matrix_coefficients(img), de265_get_bits_per_pixel(img, 0), (uint32_t)(uintptr_t)out, size };
    de265_release_next_picture(d->ctx);
  }
}

static void run(Decoder* d) {
  int more = 1;
  for (int i = 0; more && i < 10000; i++) {
    more = 0;
    de265_error err = de265_decode(d->ctx, &more);
    collect(d);
    if (err != DE265_OK && err != DE265_ERROR_IMAGE_BUFFER_FULL) break;
    if (d->count == 64) break;
  }
}

static void reset(Decoder* d) {
  for (int i = 0; i < d->count; i++) free((void*)(uintptr_t)d->frames[i].data);
  d->count = 0;
}

EXPORT("pc_new") Decoder* pc_new() {
  Decoder* d = (Decoder*)calloc(1, sizeof(Decoder));
  if (d) d->ctx = de265_new_decoder();
  return d && d->ctx ? d : nullptr;
}
EXPORT("pc_alloc") void* pc_alloc(int n) { return malloc(n); }
EXPORT("pc_free") void pc_free(void* p) { free(p); }
EXPORT("pc_push") int pc_push(Decoder* d, const void* data, int len, int pts) {
  reset(d);
  if (de265_push_data(d->ctx, data, len, pts, nullptr) != DE265_OK) return 0;
  de265_push_end_of_NAL(d->ctx);
  run(d);
  return d->count;
}
EXPORT("pc_flush") int pc_flush(Decoder* d) {
  reset(d);
  de265_flush_data(d->ctx);
  run(d);
  return d->count;
}
EXPORT("pc_frame") const Frame* pc_frame(Decoder* d, int i) { return &d->frames[i]; }
EXPORT("pc_unsupported") int pc_unsupported(Decoder* d) { return d->failed; }
