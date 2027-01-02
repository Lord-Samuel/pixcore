import { Worker } from 'worker_threads'
import { parseMp4 } from './mp4.js'
import { createH264Decoder } from './h264.js'
import { createH265Decoder } from './h265.js'
import { rotate90, resizeSmooth } from './ops.js'
import { hdrToSdr } from './hdr.js'

const START_CODE = Buffer.from([0, 0, 0, 1])

/** MP4 length-prefixed NALs -> Annex B, with parameter sets before key frames. */
function accessUnit(buf, video, sample, withParams = false) {
    if (!(sample.offset + sample.size <= buf.length)) throw new Error('mp4: file is truncated or damaged')
    const parts = []
    let idr = false, keyed = false
    for (let off = sample.offset, end = off + sample.size; off + video.nalSize <= end;) {
        const len = buf.readUIntBE(off, video.nalSize)
        off += video.nalSize
        const nal = buf.subarray(off, Math.min(off + len, end))
        if (video.codec === 'hevc') {
            const type = (nal[0] >> 1) & 0x3f
            if (type === 19 || type === 20) idr = true // safe to start decoding here
            if (type >= 16 && type <= 21) keyed = true
        } else if ((nal[0] & 0x1f) === 5) idr = keyed = true
        parts.push(START_CODE, nal)
        off += len
    }
    if (keyed || withParams) parts.unshift(...video.paramSets.flatMap(p => [START_CODE, p]))
    return { data: Buffer.concat(parts), idr }
}

function toRgba(frame, video) {
    const { width, height, yuv } = frame
    const { fullRange } = video
    // prefer what the HEVC stream says over the container
    const matrix = frame.matrix !== undefined && frame.matrix !== 2 ? frame.matrix : video.matrix
    const transfer = frame.transfer !== undefined && frame.transfer !== 2 ? frame.transfer : video.transfer
    const data = new Uint8ClampedArray(width * height * 4)
    const cw = (width + 1) >> 1, ch = (height + 1) >> 1
    const uOff = width * height, vOff = uOff + cw * ch
    const yScale = fullRange ? 1 : 255 / 219
    const cScale = fullRange ? 1 : 255 / 224
    const [kr, kb] = matrix === 9 || matrix === 10 ? [0.2627, 0.0593]
        : matrix === 1 || (matrix === 2 && video.bt709) ? [0.2126, 0.0722]
            : [0.299, 0.114]
    const kg = 1 - kr - kb
    const rv = 2 * (1 - kr) * cScale, bu = 2 * (1 - kb) * cScale
    const gu = bu * kb / kg, gv = rv * kr / kg

    for (let y = 0, d = 0; y < height; y++) {
        const row = (y >> 1) * cw
        for (let x = 0; x < width; x++, d += 4) {
            const luma = (yuv[y * width + x] - (fullRange ? 0 : 16)) * yScale
            const u = yuv[uOff + row + (x >> 1)] - 128
            const v = yuv[vOff + row + (x >> 1)] - 128
            data[d] = luma + rv * v
            data[d + 1] = luma - gu * u - gv * v
            data[d + 2] = luma + bu * u
            data[d + 3] = 255
        }
    }
    if (transfer === 16 || transfer === 18) hdrToSdr(data, transfer)
    return { data: new Uint8Array(data.buffer), width, height }
}

function finish(frame, video, maxSize) {
    let img = toRgba(frame, video)
    const scale = maxSize ? Math.min(1, maxSize / Math.max(img.width, img.height)) : 1
    if (scale < 1) {
        img = resizeSmooth(img, Math.max(1, Math.round(img.width * scale)), Math.max(1, Math.round(img.height * scale)))
    }
    for (let i = 0; i < video.rotation / 90; i++) img = rotate90(img)
    return img
}

function indexAt(shown, time) {
    let lo = 0, hi = shown.length - 1
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (shown[mid].time <= time + 1e-6) lo = mid
        else hi = mid - 1
    }
    return lo
}

/** Decodes only as far as needed: Map(sample -> image). */
async function decodeSamples(buf, video, wanted, maxSize) {
    const { samples } = video
    const earliest = Math.min(...[...wanted].map(s => s.time))

    // jump to the last IDR at or before the first frame we want
    let start = 0
    for (let i = 1; i < samples.length; i++) {
        if (samples[i].time <= earliest && accessUnit(buf, video, samples[i]).idr) start = i
    }

    const hevc = video.codec === 'hevc'
    if (hevc && video.bitDepth > 12) throw new Error(`video: ${video.bitDepth}-bit HEVC is not supported`)
    const decoder = await (hevc ? createH265Decoder() : createH264Decoder())
    const found = new Map()
    const keep = (sample, frame) => {
        if (wanted.has(sample)) found.set(sample, finish(frame, video, maxSize))
    }
    // OpenH264 outputs in display order; libde265 hands back the pts we pushed
    // (the sample index).
    const order = hevc ? null : samples.slice(start).sort((a, b) => a.pts - b.pts)
    let n = 0
    const collect = output => {
        if (hevc) output.forEach(frame => keep(samples[frame.pts], frame))
        else if (output) keep(order[n++], output)
        return hevc ? output.length > 0 : !!output
    }

    for (let i = start; i < samples.length && found.size < wanted.size; i++) {
        collect(decoder.push(accessUnit(buf, video, samples[i], i === start).data, i))
    }
    while (found.size < wanted.size && collect(decoder.flush()));

    if (found.size < wanted.size) {
        const kind = { 110: '10-bit', 122: '4:2:2', 244: '4:4:4' }[video.profile]
        throw new Error(kind
            ? `video: ${kind} H.264 is not supported (only 8-bit 4:2:0)`
            : 'video: could not decode the requested frames (corrupt or unsupported stream)')
    }
    return found
}

function videoInfo(input) {
    const video = parseMp4(Buffer.from(input))
    const turned = video.rotation % 180 !== 0
    return {
        format: 'mp4',
        codec: video.codec,
        width: turned ? video.height : video.width,
        height: turned ? video.width : video.height,
        rotation: video.rotation,
        duration: video.duration,
        frames: video.shown.length,
        fps: video.shown.length / video.duration
    }
}

function checkMaxSize(maxSize) {
    if (maxSize && !(maxSize >= 1)) throw new Error(`video: "maxSize" must be at least 1 (or 0 for full size), got ${maxSize}`)
}

async function frameInThread(input, { at = 0, maxSize } = {}) {
    checkMaxSize(maxSize)
    const buf = Buffer.from(input)
    const video = parseMp4(buf)
    if (!(at >= 0)) throw new Error(`video: "at" must be a time in seconds >= 0, got ${at}`)
    const { shown } = video
    const sample = shown[indexAt(shown, at)]
    const img = (await decodeSamples(buf, video, new Set([sample]), maxSize)).get(sample)
    return { ...img, format: 'mp4', originalSize: buf.length }
}

async function clipInThread(input, { start = 0, duration = 10, fps = 10, maxSize = 512 } = {}) {
    checkMaxSize(maxSize)
    const buf = Buffer.from(input)
    const video = parseMp4(buf)
    if (!(fps > 0) || !(duration > 0) || !(start >= 0)) throw new Error('video: start, duration and fps must be positive numbers')
    if (fps > 120) throw new Error(`video: fps can be at most 120, got ${fps}`)
    if (start >= video.duration) throw new Error(`video: start ${start}s is past the end (${video.duration.toFixed(2)}s)`)

    const { shown } = video
    const length = Math.min(duration, video.duration - start)
    const count = Math.max(1, Math.ceil(length * fps - 1e-6))
    const picks = []
    for (let i = 0; i < count; i++) {
        const sample = shown[indexAt(shown, start + i / fps)]
        const ms = Math.round(Math.min((i + 1) / fps, length) * 1000) - Math.round(i / fps * 1000)
        const last = picks[picks.length - 1]
        if (last?.sample === sample) last.duration += ms
        else picks.push({ sample, duration: ms })
    }

    const images = await decodeSamples(buf, video, new Set(picks.map(p => p.sample)), maxSize)
    const frames = picks.map(p => {
        const img = images.get(p.sample)
        return { ...img, duration: p.duration, format: 'raw', originalSize: img.data.length }
    })
    const still = frames.length === 1
    return {
        ...frames[0],
        format: 'mp4',
        originalSize: buf.length,
        ...(still ? {} : { animated: true, frames, loop: 0 })
    }
}

/**
 * Decode in a worker. A corrupt stream can send the WASM decoder into an
 * infinite loop, and killing the thread is the only way out.
 */
function inWorker(task, input, opts) {
    const { timeout = 30000, ...options } = opts || {}
    if (!(timeout > 0)) return Promise.reject(new Error(`video: "timeout" must be a positive number of ms, got ${timeout}`))
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./video-worker.js', import.meta.url), {
            workerData: { task, input: new Uint8Array(input), options },
            execArgv: []
        })
        const finishWith = (fn, value) => {
            clearTimeout(timer)
            worker.terminate()
            fn(value)
        }
        const timer = setTimeout(() => finishWith(reject,
            new Error(`video: decoding timed out after ${timeout}ms (corrupt file, or raise "timeout")`)),
            Math.min(timeout, 2147483647))
        worker.once('message', ({ image, error }) =>
            error ? finishWith(reject, new Error(error)) : finishWith(resolve, image))
        worker.once('error', error => finishWith(reject, error))
        worker.once('exit', code => finishWith(reject, new Error(`video: decoder thread exited (code ${code})`)))
    })
}

const decodeVideoFrame = (input, options) => inWorker('frame', input, options)
const decodeVideo = (input, options) => inWorker('clip', input, options)

export { videoInfo, decodeVideoFrame, decodeVideo, frameInThread, clipInThread }
