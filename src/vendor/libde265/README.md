libde265 HEVC decoder (LGPL-3.0, see LICENSE) compiled to WebAssembly.

Source: https://github.com/strukturag/libde265, tag v1.1.3, with one change
(`hlg.patch`): stock 1.1.3 reports HLG (transfer 18) as unspecified.
`wrapper.cc` is pixcore's interface to it. To rebuild, clone that tag into
`./libde265` here, apply the patch (`git -C libde265 apply ../hlg.patch`) and run `build.sh` (clang-18, lld-18, wasi-libc,
libc++ for wasm32).
