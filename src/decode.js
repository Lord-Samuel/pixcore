import { PNG } from 'pngjs'
import jpeg from 'jpeg-js'
import { createRequire } from 'module'
import { readFile } from 'fs/promises'
import { isAnimatedWebp, decodeAnimatedWebp } from './animated.js'
import { isGif, decodeGif } from './gif.js'
import { isMp4 } from './mp4.js'
import { decodeVideo } from './video.js'
import { readJpegOrientation } from './exif.js'
import { flip, flop, rotate90 } from './ops.js'

// ops needed to turn each EXIF orientation upright
const ORIENT = {
    2: [flop], 3: [flip, flop], 4: [flip], 5: [rotate90, flop],
    6: [rotate90], 7: [rotate90, flip], 8: [rotate90, rotate90, rotate90]
}

const require = createRequire(import.meta.url)

let webpDecodeFn;
let webpInitialized = false;

async function getWebpDecoder() {
    if (webpDecodeFn === undefined) {
        try {
            const mod = await import('@jsquash/webp/decode.js');
            webpDecodeFn = mod.default;
            
            if (!webpInitialized && webpDecodeFn) {
                const wasmPath = require.resolve('@jsquash/webp/codec/dec/webp_dec.wasm')
                const wasmBuffer = await readFile(wasmPath)
                const wasmModule = new WebAssembly.Module(wasmBuffer)
        
                if (mod.init) {
                    await mod.init(wasmModule)
                    webpInitialized = true
                }
            }
        }
        catch {
            webpDecodeFn = null;
        }
    }
    if (!webpDecodeFn) {
        throw new Error('WebP decoding requires the optional "@jsquash/webp" package to be installed');
    }
    return webpDecodeFn;
}

function sniffFormat(buffer) {
    if (buffer.length >= 8 &&
        buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
        return 'png';
    }
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8) {
        return 'jpeg';
    }
    if (buffer.length >= 12 &&
        buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
        buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
        return 'webp';
    }
    if (isGif(buffer)) return 'gif';
    if (isMp4(buffer)) return 'mp4';
    throw new Error('Unsupported format (only PNG/JPEG/WebP/GIF images and MP4 video)');
}

/** Wraps any byte view / ArrayBuffer in a Buffer without copying. */
function asBuffer(input) {
    if (Buffer.isBuffer(input)) return input;
    if (ArrayBuffer.isView(input)) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    return input instanceof ArrayBuffer ? Buffer.from(input) : input;
}

async function decode(input, options) {
    const buffer = asBuffer(input);
    if (!Buffer.isBuffer(buffer)) throw new Error('read: input must be a Buffer, Uint8Array or ArrayBuffer');
    const format = sniffFormat(buffer);
    const originalSize = buffer.length;
    if (format === 'mp4') return decodeVideo(buffer, options);
    if (format === 'gif') {
        const { width, height, loop, frames } = decodeGif(buffer, options?.maxPixels);
        const still = frames.length === 1;
        return {
            data: frames[0].data, width, height, format, originalSize,
            ...(still ? {} : { animated: true, loop, frames })
        };
    }
    if (format === 'png') {
        const png = PNG.sync.read(buffer);
        return { data: new Uint8Array(png.data), width: png.width, height: png.height, format, originalSize };
    }
    if (format === 'jpeg') {
        const raw = jpeg.decode(buffer, { useTArray: true });
        let image = { data: raw.data, width: raw.width, height: raw.height };
        for (const op of ORIENT[readJpegOrientation(buffer)] || []) image = op(image);
        return { ...image, format, originalSize };
    }
    const webpDecode = await getWebpDecoder();

    if (isAnimatedWebp(buffer)) {
        const anim = await decodeAnimatedWebp(buffer, webpDecode, options?.maxPixels);
        const first = anim.frames[0];
        return {
            data: first ? first.data : new Uint8Array(anim.width * anim.height * 4),
            width: anim.width,
            height: anim.height,
            format,
            originalSize,
            animated: true,
            loop: anim.loop,
            background: anim.background,
            frames: anim.frames,
        };
    }

    const imageData = await webpDecode(buffer);
    return { data: new Uint8Array(imageData.data), width: imageData.width, height: imageData.height, format, originalSize };
}

export { decode, sniffFormat, isAnimatedWebp };
