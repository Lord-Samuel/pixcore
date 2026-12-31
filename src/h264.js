import { readFile } from 'fs/promises'

let modulePromise
const loadModule = () => modulePromise ||= readFile(new URL('./vendor/openh264/openh264_wasm.wasm', import.meta.url))
    .then(bytes => WebAssembly.compile(bytes))

/**
 * A fresh OpenH264 decoder. push()/flush() hand back frames in DISPLAY order as
 * { width, height, yuv } (packed I420), or null when none is ready yet.
 */
async function createH264Decoder() {
    let ex
    const view = () => new DataView(ex.memory.buffer)
    const imports = {
        env: { emscripten_notify_memory_growth() {} },
        wasi_snapshot_preview1: {
            // Discard decoder log messages, but report them as written: claiming
            // 0 bytes makes libc retry forever on the first warning.
            fd_write(fd, iovs, n, written) {
                const v = view()
                let total = 0
                for (let i = 0; i < n; i++) total += v.getUint32(iovs + i * 8 + 4, true)
                v.setUint32(written, total, true)
                return 0
            },
            fd_close: () => 0,
            fd_seek: () => 0,
            clock_time_get(id, precision, out) { view().setBigUint64(out, 0n, true); return 0 }
        }
    }
    ex = (await WebAssembly.instantiate(await loadModule(), imports)).exports
    ex._initialize()
    const decoder = ex.ok_decoder_create()
    if (!decoder) throw new Error('h264: could not create decoder')
    const sizePtr = ex.ok_alloc(4)

    const take = () => {
        if (!ex.ok_decoder_frame_ready(decoder)) return null
        const width = ex.ok_decoder_frame_width(decoder)
        const height = ex.ok_decoder_frame_height(decoder)
        const ptr = ex.ok_decoder_frame_blob(decoder, sizePtr)
        const size = view().getUint32(sizePtr, true)
        // 64-byte header, then tightly packed Y, U, V planes
        return { width, height, yuv: new Uint8Array(ex.memory.buffer, ptr + 64, size - 64) }
    }

    return {
        push(accessUnit) {
            const ptr = ex.ok_alloc(accessUnit.length)
            if (!ptr) throw new Error('h264: out of memory')
            new Uint8Array(ex.memory.buffer).set(accessUnit, ptr)
            ex.ok_decoder_decode(decoder, ptr, accessUnit.length, 0n)
            ex.ok_free(ptr)
            return take()
        },
        flush() {
            ex.ok_decoder_flush(decoder)
            return take()
        }
    }
}

export { createH264Decoder }
