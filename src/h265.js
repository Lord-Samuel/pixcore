import { readFile } from 'fs/promises'

let modulePromise
const loadModule = () => modulePromise ||= readFile(new URL('./vendor/libde265/de265_wasm.wasm', import.meta.url))
    .then(bytes => WebAssembly.compile(bytes))

/** push()/flush() return all ready frames: [{ width, height, yuv, pts, ... }] */
async function createH265Decoder() {
    let ex
    const view = () => new DataView(ex.memory.buffer)
    const imports = {
        wasi_snapshot_preview1: {
            // swallow logs (see h264.js)
            fd_write(fd, iovs, n, written) {
                const v = view()
                let total = 0
                for (let i = 0; i < n; i++) total += v.getUint32(iovs + i * 8 + 4, true)
                v.setUint32(written, total, true)
                return 0
            },
            fd_fdstat_get: () => 8, // EBADF, there are no files
            fd_close: () => 0,
            fd_seek: () => 0
        }
    }
    ex = (await WebAssembly.instantiate(await loadModule(), imports)).exports
    ex._initialize()
    const decoder = ex.pc_new()
    if (!decoder) throw new Error('h265: could not create decoder')

    // record: width, height, pts, transfer, matrix, depth, data, size
    const take = count => {
        if (ex.pc_unsupported(decoder)) throw new Error('video: only 4:2:0 HEVC is supported')
        return Array.from({ length: count }, (_, i) => {
            const ptr = ex.pc_frame(decoder, i)
            const v = view()
            const field = k => v.getUint32(ptr + k * 4, true)
            return {
                width: field(0),
                height: field(1),
                pts: field(2),
                transfer: field(3),
                matrix: field(4),
                yuv: new Uint8Array(ex.memory.buffer, field(6), field(7))
            }
        })
    }

    return {
        push(accessUnit, pts) {
            const ptr = ex.pc_alloc(accessUnit.length)
            if (!ptr) throw new Error('h265: out of memory')
            new Uint8Array(ex.memory.buffer).set(accessUnit, ptr)
            const count = ex.pc_push(decoder, ptr, accessUnit.length, pts)
            ex.pc_free(ptr)
            return take(count)
        },
        flush() {
            return take(ex.pc_flush(decoder))
        }
    }
}

export { createH265Decoder }
