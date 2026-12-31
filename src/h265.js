import { readFile } from 'fs/promises'

let modulePromise
const loadModule = () => modulePromise ||= readFile(new URL('./vendor/libde265/de265_wasm.wasm', import.meta.url))
    .then(bytes => WebAssembly.compile(bytes))

/**
 * A fresh libde265 decoder. push()/flush() hand back every frame that is ready,
 * as [{ width, height, yuv (packed I420), pts }].
 */
async function createH265Decoder() {
    let ex
    const view = () => new DataView(ex.memory.buffer)
    const imports = {
        env: { emscripten_notify_memory_growth() {} },
        wasi_snapshot_preview1: {
            // Discard log messages, but report them as written (see h264.js).
            fd_write(fd, iovs, n, written) {
                const v = view()
                let total = 0
                for (let i = 0; i < n; i++) total += v.getUint32(iovs + i * 8 + 4, true)
                v.setUint32(written, total, true)
                return 0
            },
            fd_close: () => 0,
            fd_seek: () => 0
        }
    }
    ex = (await WebAssembly.instantiate(await loadModule(), imports)).exports
    ex._initialize()
    const decoder = ex.dk_decoder_create()
    if (!decoder) throw new Error('h265: could not create decoder')
    const sizePtr = ex.dk_alloc(4)

    // Output blob: [magic, version, frame count, pixel data offset], then one
    // 64-byte record per frame, then the planes.
    const take = code => {
        if (code !== 1) return []
        const ptr = ex.dk_output_blob(decoder, sizePtr)
        if (!ptr) return []
        const v = view()
        const count = v.getUint32(ptr + 8, true)
        const dataStart = ptr + v.getUint32(ptr + 12, true)
        return Array.from({ length: count }, (_, i) => {
            const field = k => v.getUint32(ptr + 16 + i * 64 + k * 4, true)
            const size = field(6) + field(7) + field(8)
            return {
                width: field(0),
                height: field(1),
                pts: field(4),
                yuv: new Uint8Array(ex.memory.buffer, dataStart + field(9), size)
            }
        })
    }

    return {
        push(accessUnit, pts) {
            const ptr = ex.dk_alloc(accessUnit.length)
            if (!ptr) throw new Error('h265: out of memory')
            new Uint8Array(ex.memory.buffer).set(accessUnit, ptr)
            const code = ex.dk_decode(decoder, ptr, accessUnit.length, BigInt(pts))
            ex.dk_free(ptr)
            return take(code)
        },
        flush() {
            return take(ex.dk_flush(decoder))
        }
    }
}

export { createH265Decoder }
