import { readFile } from 'fs/promises'
import { fileURLToPath } from 'url'
import path from 'path'
import { parseColor } from './color.js'
import { commandsToContours, fillContours } from './raster.js'
import { loadColorBitmapFont } from './emoji.js'
import { composite, resizeSmooth } from './ops.js'

// bundled CBDT emoji font, so emoji work without any setup
const BUNDLED_EMOJI_FONT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'font', 'NotoColorEmoji-Ed.ttf')

// Decoding and resizing emoji PNGs is slow, so cache them by font, codepoint
// and size. Sharing is safe: composite() never writes to the overlay.
const emojiBitmapCache = new WeakMap()

let opentypeMod = null
async function getOpentype() {
    if (opentypeMod !== null) return opentypeMod
    let mod
    try {
        mod = await import('opentype.js')
    } catch {
        throw new Error('Text rendering requires the optional "opentype.js" package: npm install opentype.js')
    }
    const resolved = typeof mod.parse === 'function' ? mod : mod.default
    if (!resolved || typeof resolved.parse !== 'function') {
        throw new Error('Text rendering: could not find opentype.parse on the "opentype.js" module (unexpected module shape)')
    }
    opentypeMod = resolved
    return opentypeMod
}

const fontCache = new Map()
async function loadFont(path) {
    if (fontCache.has(path)) return fontCache.get(path)
    const opentype = await getOpentype()
    const buffer = await readFile(path)
    const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    const font = opentype.parse(arrayBuffer)
    fontCache.set(path, font)
    return font
}

/** Rect path, rounded if radius > 0. */
function rectCommands(x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2)
    if (r <= 0) {
        return [
            { type: 'M', x, y },
            { type: 'L', x: x + width, y },
            { type: 'L', x: x + width, y: y + height },
            { type: 'L', x, y: y + height },
            { type: 'Z' }
        ]
    }
    const k = r * 0.5523
    return [
        { type: 'M', x: x + r, y },
        { type: 'L', x: x + width - r, y },
        { type: 'C', x1: x + width - r + k, y1: y, x2: x + width, y2: y + r - k, x: x + width, y: y + r },
        { type: 'L', x: x + width, y: y + height - r },
        { type: 'C', x1: x + width, y1: y + height - r + k, x2: x + width - r + k, y2: y + height, x: x + width - r, y: y + height },
        { type: 'L', x: x + r, y: y + height },
        { type: 'C', x1: x + r - k, y1: y + height, x2: x, y2: y + height - r + k, x, y: y + height - r },
        { type: 'L', x, y: y + r },
        { type: 'C', x1: x, y1: y + r - k, x2: x + r - k, y2: y, x: x + r, y },
        { type: 'Z' }
    ]
}

/** Ellipse path centred at (cx, cy). */
function ellipseCommands(cx, cy, rx, ry) {
    const kx = rx * 0.5523, ky = ry * 0.5523
    return [
        { type: 'M', x: cx + rx, y: cy },
        { type: 'C', x1: cx + rx, y1: cy + ky, x2: cx + kx, y2: cy + ry, x: cx, y: cy + ry },
        { type: 'C', x1: cx - kx, y1: cy + ry, x2: cx - rx, y2: cy + ky, x: cx - rx, y: cy },
        { type: 'C', x1: cx - rx, y1: cy - ky, x2: cx - kx, y2: cy - ry, x: cx, y: cy - ry },
        { type: 'C', x1: cx + kx, y1: cy - ry, x2: cx + rx, y2: cy - ky, x: cx + rx, y: cy },
        { type: 'Z' }
    ]
}

function normalizeStops(stops) {
    const parsed = stops
        .map(s => ({ ...parseColor(s.color), offset: Math.max(0, Math.min(1, s.offset)) }))
        .sort((a, b) => a.offset - b.offset)
    if (parsed.length === 0) {
        parsed.push({ r: 0, g: 0, b: 0, a: 1, offset: 0 })
        parsed.push({ r: 255, g: 255, b: 255, a: 1, offset: 1 })
    }
    return parsed
}

function sampleGradientAt(t, stops) {
    if (t <= stops[0].offset) return stops[0]
    if (t >= stops[stops.length - 1].offset) return stops[stops.length - 1]
    for (let i = 0; i < stops.length - 1; i++) {
        const s0 = stops[i], s1 = stops[i + 1]
        if (t >= s0.offset && t <= s1.offset) {
            const localT = (t - s0.offset) / (s1.offset - s0.offset)
            return {
                r: Math.round(s0.r + (s1.r - s0.r) * localT),
                g: Math.round(s0.g + (s1.g - s0.g) * localT),
                b: Math.round(s0.b + (s1.b - s0.b) * localT),
                a: s0.a + (s1.a - s0.a) * localT
            }
        }
    }
    return stops[stops.length - 1]
}

function buildGradientRamp(stops, steps = 256) {
    const ramp = new Array(steps + 1)
    for (let i = 0; i <= steps; i++) ramp[i] = sampleGradientAt(i / steps, stops)
    return ramp
}

function sampleRamp(ramp, t) {
    const clamped = t < 0 ? 0 : t > 1 ? 1 : t
    return ramp[Math.round(clamped * (ramp.length - 1))]
}

/** Returns (x, y) => color for a gradient. Canvas size is only used to default `to`. */
function makeGradientSampler({ type = 'linear', from = { x: 0, y: 0 }, to, stops = [] }, canvasWidth, canvasHeight) {
    const ramp = buildGradientRamp(normalizeStops(stops))

    if (type === 'radial') {
        const radius = typeof to === 'number' ? to : Math.max(canvasWidth, canvasHeight) / 2
        return (x, y) => {
            const dist = Math.hypot(x - from.x, y - from.y)
            const t = radius > 0 ? dist / radius : 0
            return sampleRamp(ramp, t)
        }
    }

    const target = to && typeof to === 'object' ? to : { x: canvasWidth, y: canvasHeight }
    const dx = target.x - from.x, dy = target.y - from.y
    const lengthSq = dx * dx + dy * dy
    return (x, y) => {
        const t = lengthSq > 0 ? ((x - from.x) * dx + (y - from.y) * dy) / lengthSq : 0
        return sampleRamp(ramp, t)
    }
}

function isGradientDescriptor(input) {
    return input && typeof input === 'object' && (input.type === 'linear' || input.type === 'radial')
}
function signedArea(ring) {
    let sum = 0
    for (let i = 0; i < ring.length - 1; i++) sum += ring[i].x * ring[i + 1].y - ring[i + 1].x * ring[i].y
    return sum
}

/**
 * Turns contours into a stroke outline with round joins and caps. Every piece
 * winds the same way so the nonzero fill merges the overlaps.
 */
function strokeContours(contours, width) {
    const r = width / 2
    const out = []
    const add = ring => {
        ring.push(ring[0])
        if (signedArea(ring) < 0) ring.reverse()
        out.push(ring)
    }
    const sides = Math.max(8, Math.min(32, Math.ceil(r * 4)))
    for (const ring of contours) {
        for (let i = 0; i < ring.length; i++) {
            const a = ring[i], b = ring[i + 1]
            add(Array.from({ length: sides }, (_, k) => {
                const t = (k / sides) * Math.PI * 2
                return { x: a.x + r * Math.cos(t), y: a.y + r * Math.sin(t) }
            }))
            if (!b) continue
            const len = Math.hypot(b.x - a.x, b.y - a.y)
            if (!len) continue
            const nx = -(b.y - a.y) / len * r, ny = (b.x - a.x) / len * r
            add([
                { x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny },
                { x: b.x - nx, y: b.y - ny }, { x: a.x - nx, y: a.y - ny }
            ])
        }
    }
    return out
}

function isOpaque(fill) {
    if (!fill) return false
    if (isGradientDescriptor(fill)) return normalizeStops(fill.stops || []).every(s => s.a >= 1)
    return parseColor(fill).a >= 1
}

const graphemes = new Intl.Segmenter()

class Canvas {
    constructor(width, height, { background } = {}) {
        this.width = width
        this.height = height
        this.data = new Uint8Array(width * height * 4)
        if (background) {
            const color = parseColor(background)
            for (let i = 0; i < this.data.length; i += 4) {
                this.data[i] = color.r
                this.data[i + 1] = color.g
                this.data[i + 2] = color.b
                this.data[i + 3] = Math.round(color.a * 255)
            }
        }
    }

    // fill: a color, or a gradient { type: 'linear' | 'radial', from, to, stops }
    _fillContours(contours, fillInput) {
        if (isGradientDescriptor(fillInput)) {
            const sampler = makeGradientSampler(fillInput, this.width, this.height)
            fillContours(this.data, this.width, this.height, contours, sampler)
        } else {
            const color = parseColor(fillInput)
            fillContours(this.data, this.width, this.height, contours, color)
        }
    }

    /** Fill with the stroke entirely outside the shape. */
    _outlineShape(inner, outer, fill, stroke) {
        if (stroke) {
            // With an opaque fill just paint the outer shape underneath (no seam).
            // Otherwise cut out the inside so only the ring gets painted.
            const ring = isOpaque(fill) ? outer : [...outer, ...inner.map(c => [...c].reverse())]
            this._fillContours(ring, stroke)
        }
        if (fill) this._fillContours(inner, fill)
    }

    /** Fill with the stroke centred on the path, painted underneath. */
    _strokeAndFill(contours, fill, stroke, strokeWidth) {
        if (stroke && strokeWidth > 0) this._fillContours(strokeContours(contours, strokeWidth), stroke)
        if (fill) this._fillContours(contours, fill)
    }

    rect({ x, y, width, height, radius = 0, fill, stroke, strokeWidth = 1 }) {
        const contours = commandsToContours(rectCommands(x, y, width, height, radius))
        const outer = stroke ? commandsToContours(rectCommands(x - strokeWidth, y - strokeWidth, width + strokeWidth * 2, height + strokeWidth * 2, radius + strokeWidth)) : []
        this._outlineShape(contours, outer, fill, stroke)
        return this
    }

    circle({ x, y, radius, fill, stroke, strokeWidth = 1 }) {
        return this.ellipse({ x, y, rx: radius, ry: radius, fill, stroke, strokeWidth })
    }

    ellipse({ x, y, rx, ry, fill, stroke, strokeWidth = 1 }) {
        const contours = commandsToContours(ellipseCommands(x, y, rx, ry))
        const outer = stroke ? commandsToContours(ellipseCommands(x, y, rx + strokeWidth, ry + strokeWidth)) : []
        this._outlineShape(contours, outer, fill, stroke)
        return this
    }

    /**
     * text(str, { x, y, size, color, font, align, strokeColor, strokeWidth, emojiFont, colorFont })
     *
     * x, y is the baseline origin. font is a .ttf/.otf path (needs opentype.js).
     * Text breaks at \n, and wraps at maxWidth (px) if given. lineHeight is a
     * multiple of size.
     *
     * Emoji come from one of two font formats:
     *   colorFont - COLR/CPAL vector font, tried first. No default.
     *   emojiFont - CBDT/CBLC bitmap font. Defaults to the bundled one.
     * An emoji neither font covers is skipped with a console.warn.
     */
    async text(str, { x, y, size = 24, color = '#000000', font, align = 'left', strokeColor, strokeWidth = 0, emojiFont = BUNDLED_EMOJI_FONT, colorFont, maxWidth, lineHeight = 1.2 } = {}) {
        if (!font) throw new Error('canvas.text() requires a font file path via { font }')
        const lines = await this._wrap(str, { size, font, emojiFont, colorFont, maxWidth, lineHeight })
        const style = { size, color, font, align, strokeColor, strokeWidth, emojiFont, colorFont }
        for (let i = 0; i < lines.length; i++) {
            await this._drawLine(lines[i], { ...style, x, y: y + i * size * lineHeight })
        }
        return this
    }

    async _wrap(str, { maxWidth, lineHeight, ...fontOpts }) {
        if (maxWidth !== undefined && !(maxWidth > 0)) throw new Error(`canvas.text(): maxWidth must be a positive number, got ${maxWidth}`)
        if (!(lineHeight > 0)) throw new Error(`canvas.text(): lineHeight must be a positive number, got ${lineHeight}`)
        const paragraphs = String(str).split(/\r?\n/)
        if (maxWidth === undefined) return paragraphs

        const fits = async s => (await this._layout(s, fontOpts)).totalWidth <= maxWidth
        const lines = []
        for (const paragraph of paragraphs) {
            let line = ''
            for (const word of paragraph.split(' ').filter(Boolean)) {
                const joined = line ? `${line} ${word}` : word
                if (await fits(joined)) { line = joined; continue }
                if (line) lines.push(line)
                if (await fits(word)) { line = word; continue }
                // one word wider than the box: break it, keeping emoji sequences whole
                line = ''
                for (const { segment } of graphemes.segment(word)) {
                    if (line && !(await fits(line + segment))) {
                        lines.push(line)
                        line = ''
                    }
                    line += segment
                }
            }
            lines.push(line)
        }
        return lines
    }

    async _drawLine(str, { x, y, size, color, font, align, strokeColor, strokeWidth, emojiFont, colorFont }) {
        const { loadedFont, colorFontObj, runs, totalWidth } = await this._layout(str, { size, font, emojiFont, colorFont })

        let cursorX = x
        if (align === 'center') cursorX = x - totalWidth / 2
        else if (align === 'right') cursorX = x - totalWidth

        for (const run of runs) {
            if (run.type === 'text') {
                const path = loadedFont.getPath(run.str, cursorX, y, size)
                const contours = commandsToContours(path.commands)
                this._strokeAndFill(contours, color, strokeColor, strokeWidth)
                cursorX += loadedFont.getAdvanceWidth(run.str, size)
            } else if (run.type === 'colr') {
                const paths = colorFontObj.getPaths(run.char, cursorX, y, size, { fill: color })
                for (const path of paths) {
                    this._fillContours(commandsToContours(path.commands), path.fill || color)
                }
                cursorX += colorFontObj.getAdvanceWidth(run.char, size)
            } else {
                cursorX += await this._drawEmojiGlyph(run.glyph, cursorX, y, size)
            }
        }
    }

    async _layout(str, { size, font, emojiFont, colorFont }) {
        const loadedFont = await loadFont(font)
        const colorFontObj = colorFont ? await loadFont(colorFont) : null
        const bitmapFont = emojiFont ? loadColorBitmapFont(emojiFont) : null

        // Digits, # and * only exist in emoji fonts as keycap bases, so on their own
        // they're drawn as normal text.
        const KEYCAP_BASES = new Set([0x23, 0x2A, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39])

        // Split into runs: plain text is batched (keeps kerning), each emoji is its own run.
        const runs = []
        let currentText = ''
        const chars = Array.from(str)
        for (let i = 0; i < chars.length; i++) {
            const ch = chars[i]
            // variation selectors have no glyph of their own
            if (ch === '\uFE0F' || ch === '\uFE0E') continue
            const sequence = bitmapFont?.matchSequence(chars, i)
            if (sequence) {
                if (currentText) { runs.push({ type: 'text', str: currentText }); currentText = '' }
                runs.push({ type: 'emoji', glyph: sequence.glyph })
                i += sequence.length - 1
                continue
            }
            const codepoint = ch.codePointAt(0)
            const isKeycapBase = KEYCAP_BASES.has(codepoint)
            const colorGlyph = (!isKeycapBase && colorFontObj) ? colorFontObj.charToGlyph(ch) : null
            const bitmapGlyph = (!isKeycapBase && !colorGlyph && bitmapFont) ? bitmapFont.getGlyphImage(codepoint) : null

            if (colorGlyph && colorGlyph.index > 0) {
                if (currentText) { runs.push({ type: 'text', str: currentText }); currentText = '' }
                runs.push({ type: 'colr', char: ch })
            } else if (bitmapGlyph) {
                if (currentText) { runs.push({ type: 'text', str: currentText }); currentText = '' }
                runs.push({ type: 'emoji', glyph: bitmapGlyph })
            } else {
                if (codepoint > 0xFFFF && !colorFontObj && !bitmapFont) {
                    console.warn(`canvas.text(): "${ch}" (U+${codepoint.toString(16).toUpperCase()}) has no glyph in a typical text font and no colorFont/emojiFont was provided — it will not render.`)
                }
                currentText += ch
            }
        }
        if (currentText) runs.push({ type: 'text', str: currentText })

        let totalWidth = 0
        for (const run of runs) {
            if (run.type === 'text') totalWidth += loadedFont.getAdvanceWidth(run.str, size)
            else if (run.type === 'colr') totalWidth += colorFontObj.getAdvanceWidth(run.char, size)
            else totalWidth += (run.glyph.advance / run.glyph.ppemY) * size
        }
        return { loadedFont, colorFontObj, runs, totalWidth }
    }

    /** Draw one bitmap emoji and return its scaled advance width. */
    async _drawEmojiGlyph(glyph, cursorX, y, size) {
        const scale = size / glyph.ppemY

        let sizeCache = emojiBitmapCache.get(glyph)
        if (!sizeCache) { sizeCache = new Map(); emojiBitmapCache.set(glyph, sizeCache) }

        let resized = sizeCache.get(size)
        if (!resized) {
            const { decode } = await import('./decode.js') // imported lazily so shape-only use doesn't load the image codecs
            const decoded = await decode(Buffer.from(glyph.pngBuffer))
            const scaledW = Math.max(1, Math.round(decoded.width * scale))
            const scaledH = Math.max(1, Math.round(decoded.height * scale))
            resized = (scaledW === decoded.width && scaledH === decoded.height)
                ? decoded
                : resizeSmooth(decoded, scaledW, scaledH)
            sizeCache.set(size, resized)
        }

        const left = Math.round(cursorX + glyph.bearingX * scale)
        const top = Math.round(y - glyph.bearingY * scale)
        const result = composite({ data: this.data, width: this.width, height: this.height }, resized, { left, top })
        this.data.set(result.data) // in place, so toImage()/fromCanvas() stay live

        return glyph.advance * scale
    }

    gradient({ type = 'linear', from = { x: 0, y: 0 }, to, stops = [] } = {}) {
        const sampler = makeGradientSampler({ type, from, to, stops }, this.width, this.height)
        for (let y = 0; y < this.height; y++) {
            for (let x = 0; x < this.width; x++) {
                const color = sampler(x, y)
                const idx = (y * this.width + x) * 4
                this.data[idx] = color.r
                this.data[idx + 1] = color.g
                this.data[idx + 2] = color.b
                this.data[idx + 3] = Math.round(color.a * 255)
            }
        }
        return this
    }

    line({ x1, y1, x2, y2, color, width = 1 }) {
        const dx = x2 - x1, dy = y2 - y1
        const len = Math.hypot(dx, dy)
        const half = width / 2
        const nx = len > 0 ? (-dy / len) * half : half
        const ny = len > 0 ? (dx / len) * half : 0
        const commands = [
            { type: 'M', x: x1 + nx, y: y1 + ny },
            { type: 'L', x: x2 + nx, y: y2 + ny },
            { type: 'L', x: x2 - nx, y: y2 - ny },
            { type: 'L', x: x1 - nx, y: y1 - ny },
            { type: 'Z' }
        ]
        this._fillContours(commandsToContours(commands), color)
        return this
    }

    path({ commands, fill, stroke, strokeWidth = 1 }) {
        const contours = commandsToContours(commands)
        this._strokeAndFill(contours, fill, stroke, strokeWidth)
        return this
    }

    arc({ x, y, radius, startAngle = 0, endAngle = Math.PI * 2, fill, stroke, strokeWidth = 1 }) {
        const sweep = Math.abs(endAngle - startAngle)
        const isFullCircle = sweep >= Math.PI * 2 - 1e-9
        const segments = Math.max(8, Math.floor(sweep * 16))
        const commands = []

        // partial arcs fill as a pie wedge, full circles skip the centre point
        if (!isFullCircle) {
            commands.push({ type: 'M', x, y })
            commands.push({ type: 'L', x: x + radius * Math.cos(startAngle), y: y + radius * Math.sin(startAngle) })
        } else {
            commands.push({ type: 'M', x: x + radius * Math.cos(startAngle), y: y + radius * Math.sin(startAngle) })
        }

        for (let i = 1; i <= segments; i++) {
            const angle = startAngle + (endAngle - startAngle) * (i / segments)
            commands.push({ type: 'L', x: x + radius * Math.cos(angle), y: y + radius * Math.sin(angle) })
        }

        commands.push({ type: 'Z' })

        const contours = commandsToContours(commands)
        this._strokeAndFill(contours, fill, stroke, strokeWidth)
        return this
    }

    polygon({ points, fill, stroke, strokeWidth = 1 }) {
        if (!points || points.length < 3) return this
        const commands = [
            { type: 'M', x: points[0].x, y: points[0].y },
            ...points.slice(1).map(p => ({ type: 'L', x: p.x, y: p.y })),
            { type: 'Z' }
        ]
        const contours = commandsToContours(commands)
        this._strokeAndFill(contours, fill, stroke, strokeWidth)
        return this
    }

    triangle({ x1, y1, x2, y2, x3, y3, fill, stroke, strokeWidth = 1 }) {
        return this.polygon({
            points: [{ x: x1, y: y1 }, { x: x2, y: y2 }, { x: x3, y: y3 }],
            fill,
            stroke,
            strokeWidth
        })
    }

    star({ x, y, points = 5, outerRadius, innerRadius = outerRadius * 0.5, fill, stroke, strokeWidth = 1 }) {
        const vertices = []
        for (let i = 0; i < points * 2; i++) {
            const angle = (i * Math.PI) / points
            const radius = i % 2 === 0 ? outerRadius : innerRadius
            vertices.push({
                x: x + radius * Math.cos(angle),
                y: y + radius * Math.sin(angle)
            })
        }
        return this.polygon({ points: vertices, fill, stroke, strokeWidth })
    }

    async textBg(str, { bg = 'rgba(0,0,0,0.5)', bgPadding = 10, borderRadius = 6, ...opts } = {}) {
        const { x, y, size = 24, font, align = 'left', emojiFont = BUNDLED_EMOJI_FONT, colorFont, maxWidth, lineHeight = 1.2 } = opts
        if (!font) throw new Error('canvas.textBg() requires a font file path via { font }')
        const fontOpts = { size, font, emojiFont, colorFont }
        const lines = await this._wrap(str, { ...fontOpts, maxWidth, lineHeight })
        const widths = []
        for (const line of lines) widths.push((await this._layout(line, fontOpts)).totalWidth)
        const width = Math.max(...widths)

        let left = x
        if (align === 'center') left = x - width / 2
        else if (align === 'right') left = x - width

        this.rect({
            x: left - bgPadding,
            y: y - size - bgPadding,
            width: width + bgPadding * 2,
            height: size + (lines.length - 1) * size * lineHeight + bgPadding * 2,
            radius: borderRadius,
            fill: bg
        })

        await this.text(str, opts)
        return this
    }

    _setPixel(x, y, color) {
        if (x < 0 || x >= this.width || y < 0 || y >= this.height) return
        const idx = (y * this.width + x) * 4
        const a = color.a
        if (a >= 1) {
            this.data[idx] = color.r
            this.data[idx + 1] = color.g
            this.data[idx + 2] = color.b
            this.data[idx + 3] = 255
        } else {
            const dstA = this.data[idx + 3] / 255
            const outA = a + dstA * (1 - a)
            if (outA === 0) {
                this.data[idx] = this.data[idx + 1] = this.data[idx + 2] = 0
            } else {
                this.data[idx] = Math.round((color.r * a + this.data[idx] * dstA * (1 - a)) / outA)
                this.data[idx + 1] = Math.round((color.g * a + this.data[idx + 1] * dstA * (1 - a)) / outA)
                this.data[idx + 2] = Math.round((color.b * a + this.data[idx + 2] * dstA * (1 - a)) / outA)
            }
            this.data[idx + 3] = Math.round(outA * 255)
        }
    }

    toImage() {
        return {
            data: this.data,
            width: this.width,
            height: this.height,
            format: 'raw',
            originalSize: this.data.length
        }
    }
}

function createCanvas(width, height, opts = {}) {
    if (![width, height].every(v => Number.isInteger(v) && v > 0)) {
        throw new Error(`createCanvas: width and height must be positive integers, got ${width}x${height}`)
    }
    return new Canvas(width, height, opts)
}

export { createCanvas, Canvas }
