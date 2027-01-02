/// <reference types="node" />

export interface RGBA { r: number; g: number; b: number; a?: number }
/** CSS color string (hex, rgb(), hsl(), basic names) or an {r, g, b, a} object with a in 0-1. */
export type Color = string | RGBA
/** A color, or [r, g, b, a] with every channel in 0-255. */
export type Background = Color | number[]

export type Input = Buffer | Uint8Array | ArrayBuffer

export interface RawImage {
    data: Uint8Array
    width: number
    height: number
}

export interface Frame extends RawImage {
    /** milliseconds */
    duration?: number
}

export interface Metadata {
    format: 'png' | 'jpeg' | 'gif' | 'webp' | 'mp4' | 'raw' | undefined
    width: number
    height: number
    channels: 4
    hasAlpha: boolean
    size: number | undefined
    space: 'srgb'
    animated: boolean
    /** only on animations */
    pages?: number
    /** only on animations, 0 = forever */
    loop?: number
}

export interface Stats {
    /** r, g, b, a */
    channels: { min: number; max: number; mean: number }[]
}

export interface ResizeOptions {
    /** default 'fill' */
    fit?: 'fill' | 'cover' | 'contain'
    /** padding color for 'contain' */
    background?: Background
}

export interface Region { left?: number; top?: number; width?: number; height?: number }

export interface ExtendOptions {
    top?: number
    bottom?: number
    left?: number
    right?: number
    background?: Background
}

export interface TrimOptions { threshold?: number; background?: Background }

export interface Layer {
    /** an encoded image, or raw pixels such as canvas.toImage() */
    input: Input | RawImage
    left?: number
    top?: number
}

export interface StickerExif {
    packId?: string
    packname?: string
    author?: string
    /** emoji */
    categories?: string[]
}

export interface EncodeOptions {
    /** 0-100, default 80. Ignored for PNG. */
    quality?: number
}

export interface WebpOptions extends EncodeOptions {
    exif?: StickerExif
}

export interface OutputOptions extends WebpOptions {
    /** default 'jpeg' */
    format?: 'jpeg' | 'png' | 'webp'
}

export interface VideoOptions {
    /** longest side in pixels, 0 for full size */
    maxSize?: number
    /** ms, default 30000 */
    timeout?: number
}

export interface ReadOptions extends VideoOptions {
    /** MP4: where the clip starts, in seconds */
    start?: number
    /** MP4: seconds to take, default 10 */
    duration?: number
    /** MP4: default 10, max 120 */
    fps?: number
    /** animated GIF/WebP: limit across all frames */
    maxPixels?: number
}

export interface FrameOptions extends VideoOptions {
    /** seconds */
    at?: number
}

export interface VideoInfo {
    format: 'mp4'
    codec: 'h264' | 'hevc'
    width: number
    height: number
    rotation: number
    duration: number
    frames: number
    fps: number
}

export interface AnimationOptions extends EncodeOptions {
    /** 0 = forever */
    loop?: number
    background?: Background
}

export class PixCore {
    constructor(image: RawImage)
    static fromCanvas(canvas: Canvas): PixCore

    /** set on instances returned by frames() */
    duration?: number
    /** set on instances returned by frames() */
    loop?: number

    metadata(): Metadata
    isAnimated(): boolean
    /** Throws unless the source is animated. */
    frames(): PixCore[]
    stats(): Promise<Stats>

    resize(width?: number | null, height?: number | null, options?: ResizeOptions): this
    extract(region?: Region): this
    extend(options: ExtendOptions): this
    trim(options?: TrimOptions): this
    composite(layers?: Layer[]): Promise<this>

    grayscale(): this
    greyscale(): this
    negate(): this
    normalize(): this
    normalise(): this
    tint(color: Background): this
    blur(radius?: number): this
    sharpen(amount?: number): this
    ensureAlpha(): this
    removeAlpha(): this
    flip(): this
    flop(): this
    /** multiples of 90 only */
    rotate(degrees?: number): this

    roundCorners(radius?: number): this
    /** centre square, cut to a circle */
    circle(): this

    jpeg(options?: EncodeOptions): this
    jpg(options?: EncodeOptions): this
    png(options?: EncodeOptions): this
    webp(options?: WebpOptions): this
    toBuffer(options?: OutputOptions): Promise<Buffer>
}

export interface Point { x: number; y: number }

export interface Gradient {
    type?: 'linear' | 'radial'
    from?: Point
    to?: Point
    stops?: { offset: number; color: Color }[]
}

export interface Paint {
    fill?: Color | Gradient
    stroke?: Color
    strokeWidth?: number
}

export type PathCommand =
    | { type: 'M' | 'L'; x: number; y: number }
    | { type: 'Q'; x1: number; y1: number; x: number; y: number }
    | { type: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
    | { type: 'Z' }

export interface TextOptions {
    /** baseline origin */
    x: number
    y: number
    /** path to a .ttf/.otf file */
    font: string
    size?: number
    color?: Color
    align?: 'left' | 'center' | 'right'
    strokeColor?: Color
    strokeWidth?: number
    /** wrap at this width in pixels */
    maxWidth?: number
    /** multiple of size, default 1.2 */
    lineHeight?: number
    /** CBDT/CBLC font, defaults to the bundled one */
    emojiFont?: string
    /** COLR/CPAL font, tried first */
    colorFont?: string
}

export interface TextBgOptions extends TextOptions {
    bg?: Color
    bgPadding?: number
    borderRadius?: number
}

export interface Canvas extends RawImage {
    rect(options: Point & Paint & { width: number; height: number; radius?: number }): this
    circle(options: Point & Paint & { radius: number }): this
    ellipse(options: Point & Paint & { rx: number; ry: number }): this
    arc(options: Point & Paint & { radius: number; startAngle?: number; endAngle?: number }): this
    line(options: { x1: number; y1: number; x2: number; y2: number; color: Color; width?: number }): this
    path(options: Paint & { commands: PathCommand[] }): this
    polygon(options: Paint & { points: Point[] }): this
    triangle(options: Paint & { x1: number; y1: number; x2: number; y2: number; x3: number; y3: number }): this
    star(options: Point & Paint & { outerRadius: number; innerRadius?: number; points?: number }): this
    gradient(options?: Gradient): this
    text(text: string, options: TextOptions): Promise<this>
    textBg(text: string, options: TextBgOptions): Promise<this>
    toImage(): RawImage
}

export function read(input: Input, options?: ReadOptions): Promise<PixCore>
export function extractFrame(input: Input, options?: FrameOptions): Promise<PixCore>
export function videoInfo(input: Input): VideoInfo
export function createCanvas(width: number, height: number, options?: { background?: Color }): Canvas
export function fromCanvas(canvas: Canvas): PixCore
export function writeAnimated(frames: (PixCore | Frame)[], options?: AnimationOptions): Promise<Buffer>

declare const pixcore: {
    read: typeof read
    extractFrame: typeof extractFrame
    videoInfo: typeof videoInfo
    PixCore: typeof PixCore
    createCanvas: typeof createCanvas
    fromCanvas: typeof fromCanvas
    writeAnimated: typeof writeAnimated
}
export default pixcore
