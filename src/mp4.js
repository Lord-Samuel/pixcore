/** Minimal MP4/MOV demuxer: pulls the H.264 or HEVC video track's samples and timing. */

function boxes(buf, start, end) {
    const out = []
    for (let off = start; off + 8 <= end;) {
        let size = buf.readUInt32BE(off), head = 8
        const type = buf.toString('latin1', off + 4, off + 8)
        if (size === 1) { size = Number(buf.readBigUInt64BE(off + 8)); head = 16 }
        else if (size === 0) size = end - off
        if (size < head) break
        out.push({ type, offset: off, start: off + head, end: Math.min(off + size, end) })
        off += size
    }
    return out
}

const child = (buf, box, type) => box && boxes(buf, box.start, box.end).find(b => b.type === type)
const path = (buf, box, ...types) => types.reduce((b, t) => child(buf, b, t), box)

const MAX_SAMPLES = 1e6

const isMp4 = buf => buf.length >= 12 && ['ftyp', 'moov'].includes(buf.toString('latin1', 4, 8))

/** First real edit of the track: where playback starts and how long it lasts. */
function readEdit(buf, trak, moov) {
    const elst = path(buf, trak, 'edts', 'elst')
    if (!elst) return null
    const wide = buf[elst.start] === 1
    const read = (o, signed) => wide
        ? Number(signed ? buf.readBigInt64BE(o) : buf.readBigUInt64BE(o))
        : (signed ? buf.readInt32BE(o) : buf.readUInt32BE(o))
    const step = wide ? 20 : 12
    const count = buf.readUInt32BE(elst.start + 4)
    for (let i = 0; i < count; i++) {
        const at = elst.start + 8 + i * step
        const mediaTime = read(at + (wide ? 8 : 4), true)
        if (mediaTime < 0) continue // empty edit (a delay before the video)
        const mvhd = child(buf, moov, 'mvhd')
        const movieScale = buf.readUInt32BE(mvhd.start + (buf[mvhd.start] === 1 ? 20 : 12))
        return { mediaTime, duration: read(at, false) / movieScale }
    }
    return null
}

function sampleTable(buf, stbl) {
    const get = t => child(buf, stbl, t)
    const u32 = o => buf.readUInt32BE(o)

    const stsz = get('stsz'), fixed = u32(stsz.start + 4), count = u32(stsz.start + 8)
    if (count > MAX_SAMPLES) throw new Error('mp4: file is truncated or damaged')
    const samples = Array.from({ length: count }, (_, i) => ({ size: fixed || u32(stsz.start + 12 + i * 4) }))

    // chunk offsets + sample-to-chunk -> per-sample file offset
    const co = get('stco') || get('co64'), wide = co.type === 'co64'
    const chunks = Array.from({ length: u32(co.start + 4) }, (_, i) =>
        wide ? Number(buf.readBigUInt64BE(co.start + 8 + i * 8)) : u32(co.start + 8 + i * 4))
    const stsc = get('stsc'), runs = u32(stsc.start + 4)
    for (let r = 0, s = 0; r < runs; r++) {
        const e = stsc.start + 8 + r * 12
        const last = Math.min(r + 1 < runs ? u32(e + 12) - 1 : chunks.length, chunks.length)
        for (let c = u32(e) - 1; c < last; c++) {
            let off = chunks[c]
            for (let n = 0; n < u32(e + 4) && s < count; n++, s++) {
                samples[s].offset = off
                off += samples[s].size
            }
        }
    }

    // decode times (stts) plus composition offsets (ctts, needed for B-frames)
    const expand = (box, fn) => {
        if (!box) return
        for (let e = 0, i = 0; e < u32(box.start + 4); e++) {
            const at = box.start + 8 + e * 8
            for (let n = 0; n < u32(at) && i < count; n++, i++) fn(samples[i], at + 4)
        }
    }
    let dts = 0
    expand(get('stts'), (s, at) => { s.pts = dts; s.duration = u32(at); dts += s.duration })
    expand(get('ctts'), (s, at) => { s.pts += buf.readInt32BE(at) })

    return samples
}

/** Samples of a fragmented MP4: each moof box describes the data after it. */
function fragmentSamples(buf, top, moov, trackId, samples) {
    const u32 = o => buf.readUInt32BE(o)
    const mvex = child(buf, moov, 'mvex')
    const trex = mvex && boxes(buf, mvex.start, mvex.end)
        .find(b => b.type === 'trex' && u32(b.start + 4) === trackId)
    const defaults = {
        duration: trex ? u32(trex.start + 12) : 0,
        size: trex ? u32(trex.start + 16) : 0
    }
    // carry on after any samples that moov already holds
    let dts = samples.reduce((sum, s) => sum + s.duration, 0)

    for (const moof of top.filter(b => b.type === 'moof')) {
        let previousEnd = moof.offset
        for (const traf of boxes(buf, moof.start, moof.end).filter(b => b.type === 'traf')) {
            const tfhd = child(buf, traf, 'tfhd')
            const flags = u32(tfhd.start) & 0xffffff
            const id = u32(tfhd.start + 4)
            let at = tfhd.start + 8
            let base = flags & 0x020000 ? moof.offset : previousEnd
            if (flags & 0x01) { base = Number(buf.readBigUInt64BE(at)); at += 8 }
            if (flags & 0x02) at += 4
            let { duration, size } = id === trackId ? defaults : { duration: 0, size: 0 }
            if (id !== trackId) {
                // Only its data length matters, to place a later traf.
                const other = mvex && boxes(buf, mvex.start, mvex.end)
                    .find(b => b.type === 'trex' && u32(b.start + 4) === id)
                if (other) size = u32(other.start + 16)
            }
            if (flags & 0x08) { duration = u32(at); at += 4 }
            if (flags & 0x10) size = u32(at)

            const tfdt = child(buf, traf, 'tfdt')
            if (tfdt && id === trackId) {
                dts = buf[tfdt.start] === 1 ? Number(buf.readBigUInt64BE(tfdt.start + 4)) : u32(tfdt.start + 4)
            }

            let offset = base
            for (const trun of boxes(buf, traf.start, traf.end).filter(b => b.type === 'trun')) {
                const f = u32(trun.start) & 0xffffff
                const count = u32(trun.start + 4)
                if (count > MAX_SAMPLES - samples.length) throw new Error('mp4: file is truncated or damaged')
                let p = trun.start + 8
                if (f & 0x001) { offset = base + buf.readInt32BE(p); p += 4 }
                if (f & 0x004) p += 4
                for (let i = 0; i < count; i++) {
                    const s = { offset, size, duration }
                    if (f & 0x100) { s.duration = u32(p); p += 4 }
                    if (f & 0x200) { s.size = u32(p); p += 4 }
                    if (f & 0x400) p += 4
                    let shift = 0
                    if (f & 0x800) { shift = buf.readInt32BE(p); p += 4 }
                    offset += s.size
                    if (id !== trackId) continue
                    s.pts = dts + shift
                    dts += s.duration
                    samples.push(s)
                }
            }
            previousEnd = offset
        }
    }
    return samples
}

function setTimes(samples, timescale, edit) {
    const first = edit ? edit.mediaTime : samples.reduce((m, s) => Math.min(m, s.pts), Infinity)
    for (const s of samples) {
        s.time = (s.pts - first) / timescale
        s.length = s.duration / timescale
    }
}

/** avcC box -> NAL length size, parameter sets, profile, bit depth. */
function readAvcC(buf, box) {
    const paramSets = []
    let off = box.start + 5
    for (const mask of [0x1f, 0xff]) { // SPS list, then PPS list
        for (let n = buf[off++] & mask; n > 0; n--) {
            const len = buf.readUInt16BE(off)
            paramSets.push(buf.subarray(off + 2, off + 2 + len))
            off += 2 + len
        }
    }
    return { codec: 'h264', nalSize: (buf[box.start + 4] & 3) + 1, paramSets, profile: buf[box.start + 1] }
}

/** hvcC box -> the same, for HEVC (VPS, SPS, PPS and SEI arrays). */
function readHvcC(buf, box) {
    const paramSets = []
    let off = box.start + 23
    for (let arrays = buf[box.start + 22]; arrays > 0; arrays--) {
        off++ // NAL type
        let n = buf.readUInt16BE(off)
        for (off += 2; n > 0; n--) {
            const len = buf.readUInt16BE(off)
            paramSets.push(buf.subarray(off + 2, off + 2 + len))
            off += 2 + len
        }
    }
    return {
        codec: 'hevc',
        nalSize: (buf[box.start + 21] & 3) + 1,
        paramSets,
        bitDepth: (buf[box.start + 17] & 7) + 8
    }
}

function readMp4(buf) {
    const top = boxes(buf, 0, buf.length)
    const moov = top.find(b => b.type === 'moov')
    if (!moov) throw new Error('mp4: no "moov" box (file is incomplete or not an MP4)')

    for (const trak of boxes(buf, moov.start, moov.end).filter(b => b.type === 'trak')) {
        const mdia = child(buf, trak, 'mdia')
        const hdlr = child(buf, mdia, 'hdlr')
        if (!hdlr || buf.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') continue

        const stbl = path(buf, mdia, 'minf', 'stbl')
        const stsd = child(buf, stbl, 'stsd')
        const entry = boxes(buf, stsd.start + 8, stsd.end)[0]
        const avc = ['avc1', 'avc3'].includes(entry.type)
        if (!avc && !['hvc1', 'hev1'].includes(entry.type)) {
            throw new Error(`mp4: unsupported video codec "${entry.type}" (only H.264 and HEVC are supported)`)
        }
        const width = buf.readUInt16BE(entry.start + 24)
        const height = buf.readUInt16BE(entry.start + 26)
        const extra = boxes(buf, entry.start + 78, entry.end)
        const config = extra.find(b => b.type === (avc ? 'avcC' : 'hvcC'))
        const setup = avc ? readAvcC(buf, config) : readHvcC(buf, config)

        // colour description, if the file has one
        const colr = extra.find(b => b.type === 'colr' && buf.toString('latin1', b.start, b.start + 4) === 'nclx')
        const bt709 = colr ? buf.readUInt16BE(colr.start + 8) === 1 : height >= 720
        const fullRange = colr ? !!(buf[colr.start + 10] & 0x80) : false

        // display rotation from the track header matrix (phone videos)
        const tkhd = child(buf, trak, 'tkhd')
        const m = tkhd.start + (buf[tkhd.start] === 1 ? 52 : 40)
        const rotation = (Math.round(Math.atan2(buf.readInt32BE(m + 4), buf.readInt32BE(m)) / (Math.PI / 2)) * 90 + 360) % 360

        const mdhd = child(buf, mdia, 'mdhd')
        const timescale = buf.readUInt32BE(mdhd.start + (buf[mdhd.start] === 1 ? 20 : 12))
        const edit = readEdit(buf, trak, moov)
        const trackId = buf.readUInt32BE(tkhd.start + (buf[tkhd.start] === 1 ? 20 : 12))
        const samples = fragmentSamples(buf, top, moov, trackId, sampleTable(buf, stbl))
        if (!samples.length) throw new Error('mp4: no samples in the video track')
        setTimes(samples, timescale, edit)
        const end = samples.reduce((d, s) => Math.max(d, s.time + s.length), 0)
        const duration = edit?.duration ? Math.min(end, edit.duration) : end
        // Samples outside the edit are still needed for decoding, but never shown.
        const shown = samples
            .filter(s => s.time + s.length > 1e-6 && s.time < duration - 1e-6)
            .sort((a, b) => a.pts - b.pts)
        if (!shown.length) throw new Error('mp4: the edit list leaves no frames to show')

        return { width, height, rotation, bt709, fullRange, ...setup, samples, shown, duration }
    }
    throw new Error('mp4: no video track found')
}

function parseMp4(buf) {
    try {
        return readMp4(buf)
    } catch (error) {
        // a short or damaged file trips Buffer bounds checks or missing boxes
        if (error instanceof RangeError || error instanceof TypeError) {
            throw new Error('mp4: file is truncated or damaged', { cause: error })
        }
        throw error
    }
}

export { parseMp4, isMp4 }
