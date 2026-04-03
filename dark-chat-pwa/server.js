import express from 'express'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const app = express()
const PORT = 3311
const OLLAMA_URL = 'http://127.0.0.1:11434'
const MODEL_NAME = 'gemma4-chat'

app.use(express.json({ limit: '2mb' }))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function isOllamaRunning() {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/version`)
    return response.ok
  } catch {
    return false
  }
}

async function isModelAvailable() {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/tags`)
    if (!response.ok) return false

    const data = await response.json()
    return (data.models ?? []).some(
      (model) => model.name === `${MODEL_NAME}:latest` || model.name === MODEL_NAME,
    )
  } catch {
    return false
  }
}

async function isModelLoaded() {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/ps`)
    if (!response.ok) return false

    const data = await response.json()
    return (data.models ?? []).some(
      (model) =>
        model.name === `${MODEL_NAME}:latest` ||
        model.name === MODEL_NAME ||
        model.model === `${MODEL_NAME}:latest` ||
        model.model === MODEL_NAME,
    )
  } catch {
    return false
  }
}

async function waitForLoadedState(targetLoaded, attempts = 16, intervalMs = 250) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await sleep(intervalMs)
    const loaded = await isModelLoaded()
    if (loaded === targetLoaded) return true
  }

  return false
}

app.get('/api/health', (_request, response) => {
  response.json({ ok: true })
})

app.get('/api/ollama/status', async (_request, response) => {
  const running = await isOllamaRunning()
  const modelAvailable = running ? await isModelAvailable() : false
  const modelLoaded = running ? await isModelLoaded() : false

  response.json({
    running,
    model: MODEL_NAME,
    modelAvailable,
    modelLoaded,
    host: OLLAMA_URL,
  })
})

app.post('/api/ollama/start', async (_request, response) => {
  if (await isOllamaRunning()) {
    response.json({ running: true, alreadyRunning: true, model: MODEL_NAME })
    return
  }

  spawn('ollama', ['serve'], {
    detached: true,
    stdio: 'ignore',
  }).unref()

  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(1000)
    if (await isOllamaRunning()) {
      response.json({ running: true, alreadyRunning: false, model: MODEL_NAME })
      return
    }
  }

  response.status(500).json({ running: false, error: 'Ollama did not start in time.' })
})

app.post('/api/ollama/load-model', async (_request, response) => {
  try {
    if (!(await isOllamaRunning())) {
      response.status(503).json({ error: 'Ollama is not running.' })
      return
    }

    if (!(await isModelAvailable())) {
      response.status(404).json({ error: `Model ${MODEL_NAME} is not available in Ollama.` })
      return
    }

    if (await isModelLoaded()) {
      response.json({ loaded: true, alreadyLoaded: true })
      return
    }

    const loadResponse = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL_NAME,
        prompt: '.',
        stream: false,
        keep_alive: '10m',
        options: {
          num_predict: 1,
          temperature: 0,
        },
      }),
    })

    if (!loadResponse.ok) {
      const details = await loadResponse.text()
      response.status(loadResponse.status).json({ error: details || 'Failed to load model.' })
      return
    }

    const loaded = await waitForLoadedState(true)
    response.json({ loaded, alreadyLoaded: false })
  } catch (error) {
    response.status(500).json({
      error: error instanceof Error ? error.message : `Failed to load ${MODEL_NAME}.`,
    })
  }
})

app.post('/api/ollama/stop-model', async (_request, response) => {
  try {
    if (!(await isOllamaRunning())) {
      response.json({ running: false, stopped: true, modelLoaded: false })
      return
    }

    if (!(await isModelLoaded())) {
      response.json({ running: true, stopped: true, modelLoaded: false })
      return
    }

    await execFileAsync('ollama', ['stop', MODEL_NAME])

    const stopped = await waitForLoadedState(false)
    if (stopped) {
      response.json({ running: true, stopped: true, modelLoaded: false })
      return
    }

    response.status(409).json({
      running: true,
      stopped: false,
      modelLoaded: true,
      error: `Stop command sent but ${MODEL_NAME} is still loaded.`,
    })
  } catch (error) {
    response.status(500).json({
      error: error instanceof Error ? error.message : `Failed to stop ${MODEL_NAME}.`,
    })
  }
})

app.post('/api/chat/stream', async (request, response) => {
  try {
    const running = await isOllamaRunning()
    if (!running) {
      response.status(503).json({ error: 'Ollama is not running.' })
      return
    }

    const modelAvailable = await isModelAvailable()
    if (!modelAvailable) {
      response.status(404).json({ error: `Model ${MODEL_NAME} is not available in Ollama.` })
      return
    }

    const modelLoaded = await isModelLoaded()
    if (!modelLoaded) {
      response.status(409).json({ error: 'Model is not loaded. Click "Load model" first.' })
      return
    }

    const ollamaResponse = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL_NAME,
        stream: true,
        think: false,
        keep_alive: '10m',
        messages: request.body.messages ?? [],
      }),
    })

    if (!ollamaResponse.ok || !ollamaResponse.body) {
      const details = await ollamaResponse.text()
      response.status(ollamaResponse.status || 500).json({ error: details || 'Streaming failed.' })
      return
    }

    response.status(200)
    response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8')
    response.setHeader('Cache-Control', 'no-cache, no-transform')
    response.setHeader('Connection', 'keep-alive')

    const reader = ollamaResponse.body.getReader()
    const decoder = new TextDecoder()

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      response.write(decoder.decode(value, { stream: true }))
    }

    response.end()
  } catch (error) {
    response.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to stream from Ollama.',
    })
  }
})

app.post('/api/chat', async (request, response) => {
  try {
    const running = await isOllamaRunning()
    if (!running) {
      response.status(503).json({ error: 'Ollama is not running.' })
      return
    }

    const modelAvailable = await isModelAvailable()
    if (!modelAvailable) {
      response.status(404).json({ error: `Model ${MODEL_NAME} is not available in Ollama.` })
      return
    }

    const modelLoaded = await isModelLoaded()
    if (!modelLoaded) {
      response.status(409).json({ error: 'Model is not loaded. Click "Load model" first.' })
      return
    }

    const ollamaResponse = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL_NAME,
        stream: false,
        think: false,
        keep_alive: '10m',
        messages: request.body.messages ?? [],
      }),
    })

    const text = await ollamaResponse.text()
    response.status(ollamaResponse.status)

    try {
      response.json(JSON.parse(text))
    } catch {
      response.send(text)
    }
  } catch (error) {
    response.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to contact Ollama.',
    })
  }
})

app.get('/api/ollama/version', async (_request, response) => {
  try {
    const { stdout } = await execFileAsync('ollama', ['--version'])
    response.json({ version: stdout.trim() })
  } catch {
    response.json({ version: 'unknown' })
  }
})

app.listen(PORT, () => {
  console.log(`API server listening on http://127.0.0.1:${PORT}`)
})
