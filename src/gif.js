const isGif = buf => buf.length >= 13 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))

const damaged = () => new Error('gif: file is truncated or damaged')

/** LZW data -> `size` palette indices */
function lzw(data, minCodeSize, size) {
    if (minCodeSize < 2 || minCodeSize > 8) throw damaged()
    const clear = 1 << minCodeSize, end = clear + 1
    const prefix = new Uint16Array(4096), suffix = new Uint8Array(4096)
    const first = new Uint8Array(4096), length = new Uint16Array(4096)
    for (let i = 0; i < clear; i++) { suffix[i] = first[i] = i; length[i] = 1 }

    const out = new Uint8Array(size)
    let width = minCodeSize + 1, next = end + 1, prev = -1
    let bits = 0, count = 0, pos = 0
    for (let i = 0; pos < size;) {
        while (count < width && i < data.length) { bits |= data[i++] << count; count += 8 }
        if (count < width) break // truncated: keep what we got, like browsers do
        const code = bits & ((1 << width) - 1)
        bits >>>= width
        count -= width

        if (code === clear) { width = minCodeSize + 1; next = end + 1; prev = -1; continue }
        if (code === end) break
        if (code > next || (code === next && prev < 0)) throw damaged()

        if (prev >= 0 && next < 4096) {
            prefix[next] = prev
            suffix[next] = code === next ? first[prev] : first[code]
            first[next] = first[prev]
            length[next] = length[prev] + 1
            next++
            if (next === 1 << width && width < 12) width++
        }

        // write the string back to front
        for (let c = code, at = pos + length[code] - 1; ; c = prefix[c], at--) {
            if (at < size) out[at] = suffix[c]
            if (length[c] === 1) break
        }
        pos += length[code]
        prev = code
    }
    return out
}

/** Returns the same shape as the animated WebP decoder. */
function decodeGif(buf, maxPixels = 100e6) {
    let off = 0
    const need = n => { if (off + n > buf.length) throw damaged() }
    const byte = () => { need(1); return buf[off++] }
    const word = () => { need(2); off += 2; return buf.readUInt16LE(off - 2) }
    const table = flags => {
        const n = 3 * (2 << (flags & 7))
        need(n)
        off += n
        return buf.subarray(off - n, off)
    }
    const subBlocks = () => {
        const parts = []
        while (off < buf.length) {
            const n = buf[off++]
            if (!n) break
            parts.push(buf.subarray(off, off + n))
            off += n
        }
        return Buffer.concat(parts)
    }

    off = 6
    const width = word(), height = word(), flags = byte()
    off += 2
    if (!width || !height) throw damaged()
    const globalTable = flags & 0x80 ? table(flags) : null

    function checkSize(count) {
        if (width * height * count > maxPixels) {
            throw new Error(`gif: ${count} frames of ${width}x${height} exceed the ${maxPixels} pixel limit (raise "maxPixels")`)
        }
        return width * height
    }

    const canvas = new Uint8Array(checkSize(1) * 4)
    const frames = []
    let loop = 1 // no NETSCAPE block means play once
    let control = { delay: 0, disposal: 0, transparent: -1 }

    while (off < buf.length) {
        const block = buf[off++]
        if (block === 0x3b) break
        if (block === 0x21) {
            const label = byte()
            const data = label === 0xff ? null : subBlocks()
            if (label === 0xf9 && data.length >= 4) {
                control = {
                    delay: data.readUInt16LE(1),
                    disposal: (data[0] >> 2) & 7,
                    transparent: data[0] & 1 ? data[3] : -1
                }
            } else if (label === 0xff) {
                const size = byte()
                need(size)
                const name = buf.toString('latin1', off, off + size)
                off += size
                const app = subBlocks()
                if ((name === 'NETSCAPE2.0' || name === 'ANIMEXTS1.0') && app.length >= 3 && app[0] === 1) {
                    const repeats = app.readUInt16LE(1)
                    loop = repeats ? Math.min(repeats + 1, 65535) : 0
                }
            }
            continue
        }
        if (block !== 0x2c) break

        const left = word(), top = word(), w = word(), h = word(), f = byte()
        const colors = f & 0x80 ? table(f) : globalTable
        const minCodeSize = byte()
        const data = subBlocks()
        if (!colors) throw damaged()
        checkSize(frames.length + 1)
        if (w * h > maxPixels) throw damaged()
        const indices = lzw(data, minCodeSize, w * h)

        const { delay, disposal, transparent } = control
        // "restore previous" on the first frame just clears it, the canvas was empty
        const previous = disposal === 3 ? canvas.slice() : null
        // interlaced rows come in four passes
        const rows = []
        if (f & 0x40) {
            for (const [from, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
                for (let y = from; y < h; y += step) rows.push(y)
            }
        }
        for (let i = 0; i < h; i++) {
            const y = top + (f & 0x40 ? rows[i] : i)
            if (y >= height) continue
            for (let x = 0; x < w && left + x < width; x++) {
                const index = indices[i * w + x]
                if (index === transparent || index * 3 + 2 >= colors.length) continue
                const d = (y * width + left + x) * 4
                canvas[d] = colors[index * 3]
                canvas[d + 1] = colors[index * 3 + 1]
                canvas[d + 2] = colors[index * 3 + 2]
                canvas[d + 3] = 255
            }
        }

        // browsers treat 0 and 10ms delays as 100ms
        frames.push({ data: canvas.slice(), width, height, duration: delay > 1 ? delay * 10 : 100 })

        if (disposal === 2) {
            for (let y = top; y < Math.min(top + h, height); y++) {
                canvas.fill(0, (y * width + left) * 4, (y * width + Math.min(left + w, width)) * 4)
            }
        } else if (previous) {
            canvas.set(previous)
        }
        control = { delay: 0, disposal: 0, transparent: -1 }
    }

    if (!frames.length) throw damaged()
    return { width, height, loop, frames }
}

export { isGif, decodeGif }
