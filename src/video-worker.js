import { parentPort, workerData } from 'worker_threads'
import { frameInThread, clipInThread } from './video.js'

const { task, input, options } = workerData
try {
    const image = await (task === 'frame' ? frameInThread : clipInThread)(input, options)
    const buffers = new Set([image, ...(image.frames || [])].map(f => f.data.buffer))
    parentPort.postMessage({ image }, [...buffers])
} catch (error) {
    parentPort.postMessage({ error: error.message })
}
