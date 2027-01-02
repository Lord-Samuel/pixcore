// HDR (PQ/HLG, BT.2020) -> sRGB, in place

const SDR_WHITE = 203 // nits that map to white (BT.2408)
const KNEE = 0.8      // roll off highlights above this instead of clipping

const pq = e => {
    const p = Math.pow(e, 1 / 78.84375)
    return 10000 * Math.pow(Math.max(p - 0.8359375, 0) / (18.8515625 - 18.6875 * p), 1 / 0.1593017578125)
}
const hlg = e => e <= 0.5 ? e * e / 3 : (Math.exp((e - 0.55991073) / 0.17883277) + 0.28466892) / 12

const srgb = new Uint8Array(4097)
for (let i = 0; i <= 4096; i++) {
    const v = i / 4096
    srgb[i] = Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055))
}

function hdrToSdr(data, transfer) {
    const isHlg = transfer === 18
    const lut = Float64Array.from({ length: 256 }, (_, i) => isHlg ? hlg(i / 255) : pq(i / 255) / SDR_WHITE)

    for (let i = 0; i < data.length; i += 4) {
        let r = lut[data[i]], g = lut[data[i + 1]], b = lut[data[i + 2]]
        if (isHlg) {
            // scene light -> 1000 nit display (gamma 1.2)
            const gain = 1000 / SDR_WHITE * Math.pow(0.2627 * r + 0.678 * g + 0.0593 * b, 0.2)
            r *= gain; g *= gain; b *= gain
        }
        // BT.2020 -> BT.709
        let R = 1.6605 * r - 0.5876 * g - 0.0728 * b
        let G = -0.1246 * r + 1.1329 * g - 0.0083 * b
        let B = -0.0182 * r - 0.1006 * g + 1.1187 * b
        const peak = Math.max(R, G, B)
        let scale = 1
        if (peak > KNEE) scale = (KNEE + (1 - KNEE) * (1 - Math.exp(-(peak - KNEE) / (1 - KNEE)))) / peak
        data[i] = srgb[Math.round(Math.min(1, Math.max(0, R * scale)) * 4096)]
        data[i + 1] = srgb[Math.round(Math.min(1, Math.max(0, G * scale)) * 4096)]
        data[i + 2] = srgb[Math.round(Math.min(1, Math.max(0, B * scale)) * 4096)]
    }
}

export { hdrToSdr }
