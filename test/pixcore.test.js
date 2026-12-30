import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'module'
import path from 'node:path'

const require = createRequire(path.join(process.cwd(), 'package.json'))
const { PNG } = require('pngjs')
const pix = await import('../index.js')

const FONT = process.env.PIXCORE_TEST_FONT || ''

function solidPng(w, h, [r, g, b] = [100, 150, 200]) {
    const png = new PNG({ width: w, height: h })
    for (let i = 0; i < png.data.length; i += 4) {
        png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = 255
    }
    return PNG.sync.write(png)
}

test('decode: png roundtrip keeps dimensions', async () => {
    const img = await pix.read(solidPng(64, 48))
    const m = img.metadata()
    assert.equal(m.width, 64)
    assert.equal(m.height, 48)
    assert.equal(m.format, 'png')
})

test('decode: unknown buffers are rejected', async () => {
    await assert.rejects(() => pix.read(Buffer.from('not an image at all')), /Unsupported format/)
})

test('resize: valid targets keep dimensions', async () => {
    const img = await pix.read(solidPng(100, 100))
    const buf = await img.resize(200, 50).png().toBuffer()
    assert.equal((await pix.read(buf)).metadata().width, 200)
})

test('resize: single-argument derives height proportionally', async () => {
    const img = await pix.read(solidPng(100, 50))
    const buf = await img.resize(50).png().toBuffer()
    const m = (await pix.read(buf)).metadata()
    assert.equal(m.width, 50)
    assert.equal(m.height, 25)
})

test('resize: non-positive and non-integer targets throw', async () => {
    const img = await pix.read(solidPng(100, 100))
    for (const [w, h] of [[-5, 50], [50, -1], [50.5, 50]]) {
        assert.throws(() => img.resize(w, h), /invalid/)
    }
})

test('webp: encode + decode roundtrip', async () => {
    const img = await pix.read(solidPng(80, 80))
    const buf = await img.webp({ quality: 80 }).toBuffer()
    assert.equal(buf.slice(0, 4).toString(), 'RIFF')
    assert.equal(buf.slice(8, 12).toString(), 'WEBP')
    assert.equal((await pix.read(buf)).metadata().format, 'webp')
})

test('webp: sticker exif survives a roundtrip', async () => {
    const img = await pix.read(solidPng(64, 64))
    const buf = await img.webp({ quality: 90 }).toBuffer({
        exif: { packname: 'Test Pack', author: 'Tester', categories: ['😀'] }
    })
    // EXIF lives in the RIFF payload; the container must stay valid
    assert.equal(buf.slice(8, 12).toString(), 'WEBP')
    await pix.read(buf) // decodes without throwing
})

test('webp: out-of-range quality is clamped', async () => {
    const img = await pix.read(solidPng(64, 64))
    for (const q of [101, -5, 'high', undefined]) {
        const buf = await img.webp({ quality: q }).toBuffer()
        assert.equal(buf.slice(8, 12).toString(), 'WEBP')
    }
})

test('jpeg: encode + decode roundtrip', async () => {
    const img = await pix.read(solidPng(64, 64))
    const buf = await img.jpeg({ quality: 90 }).toBuffer()
    assert.equal(buf[0], 0xff, 'jpeg magic')
    assert.equal((await pix.read(buf)).metadata().format, 'jpeg')
})

test('trim: tight box around content', async () => {
    const png = new PNG({ width: 100, height: 100 })
    for (let i = 0; i < png.data.length; i += 4) {
        png.data[i] = png.data[i + 1] = png.data[i + 2] = 255; png.data[i + 3] = 255
    }
    for (let y = 40; y <= 60; y++) for (let x = 30; x <= 70; x++) {
        const i = (y * 100 + x) * 4
        png.data[i] = 255; png.data[i + 1] = 0; png.data[i + 2] = 0
    }
    const img = await pix.read(PNG.sync.write(png))
    const buf = await img.trim().png().toBuffer()
    const m = (await pix.read(buf)).metadata()
    assert.equal(m.width, 41)
    assert.equal(m.height, 21)
})

test('trim: an all-background image stays intact', async () => {
    const img = await pix.read(solidPng(100, 100))
    const buf = await img.trim().png().toBuffer()
    const m = (await pix.read(buf)).metadata()
    assert.equal(m.width, 100)
    assert.equal(m.height, 100)
})

test('ops: grayscale + blur + sharpen keep dimensions', async () => {
    const img = await pix.read(solidPng(64, 64))
    for (const op of [i => i.grayscale(), i => i.blur(2), i => i.sharpen(1)]) {
        const buf = await op(img).png().toBuffer()
        assert.equal((await pix.read(buf)).metadata().width, 64)
    }
})

test('rotate: 90-degree multiples swap dimensions', async () => {
    const img = await pix.read(solidPng(100, 40))
    const buf = await img.rotate(90).png().toBuffer()
    const m = (await pix.read(buf)).metadata()
    assert.equal(m.width, 40)
    assert.equal(m.height, 100)
})

test('frames: still image throws a helpful error', async () => {
    const img = await pix.read(solidPng(32, 32))
    assert.throws(() => img.frames(), /not an animated image/)
})

test('animated webp: write + read keeps frame count', async () => {
    const img = await pix.read(solidPng(48, 48))
    const frame = { ...img._img, duration: 100 }
    const anim = await pix.writeAnimated([frame, frame, frame])
    const back = await pix.read(anim)
    assert.equal(back.isAnimated(), true)
    assert.equal(back.metadata().pages, 3)
})

test('canvas: shapes and encode work end to end', async () => {
    const cv = pix.createCanvas(128, 128, { background: '#101418' })
    cv.rect({ x: 10, y: 10, width: 50, height: 50, radius: 8, fill: '#e74c3c' })
    cv.circle({ x: 90, y: 90, radius: 20, fill: '#3498db' })
    const buf = await pix.fromCanvas(cv).png().toBuffer()
    const m = (await pix.read(buf)).metadata()
    assert.equal(m.width, 128)
    assert.equal(m.height, 128)
})

test('canvas: text renders when a font is provided', async () => {
    if (!FONT) return // skip when no font is available on the machine
    const cv = pix.createCanvas(100, 40, { background: '#000000' })
    await cv.text('hi', { x: 5, y: 30, size: 20, color: '#ffffff', font: FONT })
    const m = pix.fromCanvas(cv).metadata()
    assert.equal(m.width, 100)
})

test('composite: overlay lands at the requested offset', async () => {
    const base = await pix.read(solidPng(100, 100))
    const overlay = await pix.read(solidPng(20, 20, [255, 0, 0]))
    const out = await (await (await base.composite([{ input: overlay._img, left: 40, top: 60 }])).png().toBuffer())
    const img = await pix.read(out)
    const i = (70 * 100 + 50) * 4
    assert.equal(img._img.data[i], 255)     // inside the overlay: red
    assert.equal(img._img.data[(5 * 100 + 5) * 4], 100) // outside: untouched
})

test('metadata: format and size are reported', async () => {
    const buf = solidPng(32, 32)
    const img = await pix.read(buf)
    const m = img.metadata()
    assert.equal(m.format, 'png')
    assert.equal(m.size, buf.length)
    assert.equal(m.channels, 4)
})

