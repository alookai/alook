import { parentPort, workerData } from 'node:worker_threads'
import { scanProjectInventory } from './inventory.mjs'

const result = scanProjectInventory(workerData)
parentPort.postMessage(result)
