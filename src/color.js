const NAMED_COLORS = {
    black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000',
    blue: '#0000ff', yellow: '#ffff00', orange: '#ffa500', purple: '#800080',
    pink: '#ffc0cb', gray: '#808080', grey: '#808080', cyan: '#00ffff',
    magenta: '#ff00ff', lime: '#00ff00', navy: '#000080', teal: '#008080',
    brown: '#a52a2a', transparent: 'rgba(0,0,0,0)'
}

function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    s = Math.max(0, Math.min(1, s));
    l = Math.max(0, Math.min(1, l));
    
    if (s === 0) {
        const v = Math.round(l * 255);
        return { r: v, g: v, b: v };
    }
    
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    
    const hueToRgb = (t) => {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1/6) return p + (q - p) * 6 * t;
        if (t < 1/2) return q;
        if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
        return p;
    };
    
    return {
        r: Math.round(hueToRgb(h + 1/3) * 255),
        g: Math.round(hueToRgb(h) * 255),
        b: Math.round(hueToRgb(h - 1/3) * 255)
    };
}

/**
 * Parse a CSS-style color string into {r,g,b,a} with r/g/b in 0-255 and a in 0-1.
 * Supports: #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(...), rgba(...), hsl(...), hsla(...),
 * a small set of named colors, and "transparent".
 */
function parseColor(input) {
    if (input && typeof input === 'object' && 'r' in input) {
        return { r: input.r, g: input.g, b: input.b, a: input.a ?? 1 }
    }
    if (typeof input !== 'string') {
        throw new Error(`Invalid color: ${input}`)
    }
    let str = input.trim().toLowerCase()
    if (str in NAMED_COLORS) str = NAMED_COLORS[str]

    if (str.startsWith('#')) {
        const hex = str.slice(1)
        if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(hex)) {
            throw new Error(`Invalid hex color: ${input}`)
        }
        const full = hex.length <= 4 ? [...hex].map(c => c + c).join('') : hex
        const byte = i => parseInt(full.slice(i, i + 2), 16)
        return { r: byte(0), g: byte(2), b: byte(4), a: full.length === 8 ? byte(6) / 255 : 1 }
    }

    // rgb()/rgba()/hsl()/hsla(), with comma or space syntax
    const fn = str.match(/^(rgb|hsl)a?\(([^()]*)\)$/)
    if (fn) {
        const parts = fn[2].trim().split(/\s*[,/]\s*|\s+/)
        const valid = parts.every(p => /^[+-]?(\d+\.?\d*|\.\d+)(%|deg)?$/.test(p))
        if (valid && (parts.length === 3 || parts.length === 4)) {
            const num = parts.map(parseFloat)
            let a = 1
            if (parts.length === 4) a = parts[3].endsWith('%') ? num[3] / 100 : num[3]
            a = Math.max(0, Math.min(1, a))
            if (fn[1] === 'hsl') return { ...hslToRgb(num[0], num[1] / 100, num[2] / 100), a }
            const [r, g, b] = [0, 1, 2].map(i => {
                const v = parts[i].endsWith('%') ? num[i] * 2.55 : num[i]
                return Math.max(0, Math.min(255, Math.round(v)))
            })
            return { r, g, b, a }
        }
    }

    throw new Error(`Unrecognized color format: ${input}`)
}

/** Background option (array, color string or {r,g,b,a}) -> [r,g,b,a], all 0-255. */
function toRgbaArray(input) {
    if (Array.isArray(input) || ArrayBuffer.isView(input)) {
        return [input[0] || 0, input[1] || 0, input[2] || 0, input[3] ?? 255]
    }
    const c = parseColor(input)
    return [c.r, c.g, c.b, Math.round(c.a * 255)]
}

export { parseColor, toRgbaArray }
