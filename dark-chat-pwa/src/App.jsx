import { useEffect, useMemo, useRef, useState } from 'react'
import './App.css'

const MODEL_NAME = 'gemma4-chat'

const createConversation = () => ({
  id: crypto.randomUUID(),
  title: 'New conversation',
  messages: [],
})

const formatTime = (value = new Date()) =>
  value.toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  })

function App() {
  const [conversations, setConversations] = useState([createConversation()])
  const [activeConversationId, setActiveConversationId] = useState(() => conversations[0]?.id ?? null)
  const [draft, setDraft] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [isStartingOllama, setIsStartingOllama] = useState(false)
  const [isLoadingModel, setIsLoadingModel] = useState(false)
  const [isStoppingModel, setIsStoppingModel] = useState(false)
  const [error, setError] = useState('')
  const [ollamaStatus, setOllamaStatus] = useState({
    loading: true,
    running: false,
    modelAvailable: false,
    modelLoaded: false,
  })
  const textareaRef = useRef(null)

  const activeConversation = useMemo(
    () => conversations.find((conversation) => conversation.id === activeConversationId) ?? conversations[0],
    [activeConversationId, conversations],
  )

  const activeMessages = activeConversation?.messages ?? []

  const refreshOllamaStatus = async () => {
    setOllamaStatus((current) => ({ ...current, loading: true }))

    try {
      const response = await fetch('/api/ollama/status')
      const data = await response.json()
      setOllamaStatus({
        loading: false,
        running: Boolean(data.running),
        modelAvailable: Boolean(data.modelAvailable),
        modelLoaded: Boolean(data.modelLoaded),
      })
    } catch {
      setOllamaStatus({
        loading: false,
        running: false,
        modelAvailable: false,
        modelLoaded: false,
      })
    }
  }

  useEffect(() => {
    refreshOllamaStatus()

    const timer = setInterval(() => {
      refreshOllamaStatus()
    }, 4000)

    return () => clearInterval(timer)
  }, [])

  const updateConversation = (conversationId, updater) => {
    setConversations((current) =>
      current.map((conversation) =>
        conversation.id === conversationId
          ? typeof updater === 'function'
            ? updater(conversation)
            : { ...conversation, ...updater }
          : conversation,
      ),
    )
  }

  const handleNewConversation = () => {
    const conversation = createConversation()
    setConversations((current) => [conversation, ...current])
    setActiveConversationId(conversation.id)
    setDraft('')
    setError('')
    textareaRef.current?.focus()
  }

  const handleStartOllama = async () => {
    setIsStartingOllama(true)
    setError('')

    try {
      const response = await fetch('/api/ollama/start', { method: 'POST' })
      const data = await response.json()

      if (!response.ok) throw new Error(data.error || 'Failed to start Ollama.')
      await refreshOllamaStatus()
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : 'Failed to start Ollama.')
    } finally {
      setIsStartingOllama(false)
    }
  }

  const handleLoadModel = async () => {
    setIsLoadingModel(true)
    setError('')

    try {
      const response = await fetch('/api/ollama/load-model', { method: 'POST' })
      const data = await response.json()

      if (!response.ok) throw new Error(data.error || `Failed to load ${MODEL_NAME}.`)
      await refreshOllamaStatus()
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : `Failed to load ${MODEL_NAME}.`)
    } finally {
      setIsLoadingModel(false)
    }
  }

  const handleLoadModelAndSend = async () => {
    if (!draft.trim()) return

    await handleLoadModel()

    const latestStatus = await fetch('/api/ollama/status').then((response) => response.json()).catch(() => null)
    if (latestStatus?.modelLoaded) {
      const syntheticEvent = { preventDefault() {} }
      await handleSubmit(syntheticEvent)
    }
  }

  const handleStopModel = async () => {
    setIsStoppingModel(true)
    setError('')

    try {
      const response = await fetch('/api/ollama/stop-model', { method: 'POST' })
      const data = await response.json()

      if (!response.ok) throw new Error(data.error || `Failed to stop ${MODEL_NAME}.`)
      await refreshOllamaStatus()
    } catch (stopError) {
      setError(stopError instanceof Error ? stopError.message : `Failed to stop ${MODEL_NAME}.`)
    } finally {
      setIsStoppingModel(false)
    }
  }

  const handleSubmit = async (event) => {
    event.preventDefault()

    const trimmedDraft = draft.trim()
    if (!trimmedDraft || !activeConversation || isLoading) return

    if (!ollamaStatus.running) {
      setError('Ollama is not running. Start it first.')
      return
    }

    if (!ollamaStatus.modelAvailable) {
      setError(`Model ${MODEL_NAME} is not available in Ollama.`)
      return
    }

    if (!ollamaStatus.modelLoaded) {
      setError(`Model ${MODEL_NAME} is not loaded. Click "Load model" first.`)
      return
    }

    const userMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content: trimmedDraft,
      time: formatTime(),
    }

    const assistantMessageId = crypto.randomUUID()
    const assistantPlaceholder = {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
      time: '',
      stats: null,
      isStreaming: true,
    }

    const conversationId = activeConversation.id
    const historyWithUser = [...activeConversation.messages, userMessage]

    updateConversation(conversationId, {
      title: activeConversation.messages.length === 0 ? trimmedDraft.slice(0, 32) : activeConversation.title,
      messages: [...historyWithUser, assistantPlaceholder],
    })

    setDraft('')
    setIsLoading(true)
    setError('')

    try {
      const startedAt = performance.now()
      const response = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messages: historyWithUser.map((message) => ({
            role: message.role,
            content: message.content,
          })),
        }),
      })

      if (!response.ok) {
        const details = await response.json().catch(() => ({}))
        throw new Error(details.error || 'Unable to reach Ollama.')
      }

      const reader = response.body?.getReader()
      if (!reader) throw new Error('Streaming is not supported in this browser.')

      const decoder = new TextDecoder()
      let buffer = ''
      let assembledText = ''
      let evalCount = 0
      let evalDurationNs = 0

      const applyAssistantUpdate = (partialContent, done = false, stats = null) => {
        updateConversation(conversationId, (conversation) => ({
          ...conversation,
          messages: conversation.messages.map((message) =>
            message.id === assistantMessageId
              ? {
                  ...message,
                  content: partialContent,
                  isStreaming: !done,
                  time: done ? formatTime() : message.time,
                  stats: done ? stats : message.stats,
                }
              : message,
          ),
        }))
      }

      while (true) {
        const { done, value } = await reader.read()

        if (done) {
          buffer += decoder.decode()
        } else {
          buffer += decoder.decode(value, { stream: true })
        }

        let newlineIndex = buffer.indexOf('\n')
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex).trim()
          buffer = buffer.slice(newlineIndex + 1)

          if (line) {
            const chunk = JSON.parse(line)
            const token = chunk?.message?.content ?? ''

            if (token) {
              assembledText += token
              applyAssistantUpdate(assembledText, false)
            }

            if (chunk.done) {
              evalCount = Number(chunk.eval_count ?? evalCount)
              evalDurationNs = Number(chunk.eval_duration ?? evalDurationNs)
            }
          }

          newlineIndex = buffer.indexOf('\n')
        }

        if (done) break
      }

      if (buffer.trim()) {
        const chunk = JSON.parse(buffer.trim())
        const token = chunk?.message?.content ?? ''

        if (token) {
          assembledText += token
        }

        if (chunk.done) {
          evalCount = Number(chunk.eval_count ?? evalCount)
          evalDurationNs = Number(chunk.eval_duration ?? evalDurationNs)
        }
      }

      if (!assembledText.trim()) throw new Error('Ollama returned an empty response.')

      const elapsedSeconds = Number(((performance.now() - startedAt) / 1000).toFixed(2))
      const tokensPerSecond =
        evalCount > 0 && evalDurationNs > 0
          ? Number((evalCount / (evalDurationNs / 1_000_000_000)).toFixed(2))
          : null

      applyAssistantUpdate(assembledText, true, {
        latencySeconds: elapsedSeconds,
        tokensPerSecond,
      })

      await refreshOllamaStatus()
    } catch (requestError) {
      setError(
        requestError instanceof Error ? requestError.message : 'Failed to send message to Ollama.',
      )

      updateConversation(conversationId, (conversation) => ({
        ...conversation,
        messages: conversation.messages.filter((message) => message.id !== assistantMessageId),
      }))
    } finally {
      setIsLoading(false)
    }
  }

  const handleComposerKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    }
  }

  const isStatusBusy = ollamaStatus.loading || isStartingOllama || isLoadingModel || isStoppingModel
  const canSend =
    !isLoading &&
    Boolean(draft.trim()) &&
    ollamaStatus.running &&
    ollamaStatus.modelAvailable &&
    ollamaStatus.modelLoaded

  const requiresModelLoad =
    ollamaStatus.running && ollamaStatus.modelAvailable && !ollamaStatus.modelLoaded

  const statusText = isStatusBusy
    ? 'Loading model…'
    : !ollamaStatus.running
      ? 'Ollama stopped'
      : !ollamaStatus.modelAvailable
        ? 'Model missing in Ollama'
        : ollamaStatus.modelLoaded
          ? 'Model loaded'
          : 'Model available, click Load model'

  const statusDotClass = isStatusBusy
    ? 'is-loading'
    : ollamaStatus.modelLoaded
      ? 'is-ready'
      : 'is-stopped'

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-block">
          <div className="brand-mark">N</div>
          <div>
            <p className="eyebrow">Ollama local chat</p>
            <h1>Night Chat</h1>
          </div>
        </div>

        <button className="primary-action" onClick={handleNewConversation}>
          New conversation
        </button>

        <div className="model-card">
          <div className="status-row">
            <div>
              <span className="model-label">Model</span>
              <strong>{MODEL_NAME}</strong>
            </div>
            <span className={`status-dot ${statusDotClass}`} aria-hidden="true" />
          </div>

          <span className="model-hint">{statusText}</span>
          <span className="model-hint">127.0.0.1:11434</span>

          <div className="model-actions">
            <button
              className="secondary-action"
              onClick={handleStartOllama}
              disabled={isStartingOllama || ollamaStatus.running}
            >
              {isStartingOllama ? 'Starting…' : ollamaStatus.running ? 'Running' : 'Start Ollama'}
            </button>
            <button className="ghost-action" onClick={refreshOllamaStatus} disabled={isStatusBusy}>
              Refresh
            </button>
          </div>

          <div className="model-actions model-actions-bottom">
            <button
              className="secondary-action"
              onClick={handleLoadModel}
              disabled={isLoadingModel || !ollamaStatus.running || !ollamaStatus.modelAvailable || ollamaStatus.modelLoaded}
            >
              {isLoadingModel ? 'Loading model…' : ollamaStatus.modelLoaded ? 'Model loaded' : 'Load model'}
            </button>
            <button
              className="danger-action"
              onClick={handleStopModel}
              disabled={isStoppingModel || !ollamaStatus.running || !ollamaStatus.modelAvailable}
            >
              {isStoppingModel ? 'Stopping…' : `Stop ${MODEL_NAME}`}
            </button>
          </div>
        </div>

        <nav className="conversation-list" aria-label="Conversations">
          {conversations.map((conversation) => {
            const preview = conversation.messages.at(-1)?.content ?? 'No messages yet'
            const isActive = conversation.id === activeConversation?.id

            return (
              <button
                key={conversation.id}
                className={`conversation-card ${isActive ? 'active' : ''}`}
                onClick={() => {
                  setActiveConversationId(conversation.id)
                  setError('')
                }}
              >
                <span className="conversation-name">{conversation.title}</span>
                <span className="conversation-preview">{preview}</span>
              </button>
            )
          })}
        </nav>
      </aside>

      <main className="chat-panel">
        <header className="chat-header">
          <div>
            <p className="eyebrow">Active thread</p>
            <h2>{activeConversation?.title ?? 'New conversation'}</h2>
          </div>
          <div className="status-pill">{isLoading ? 'Generating reply…' : statusText}</div>
        </header>

        <section className="message-list" aria-label="Messages">
          {activeMessages.length === 0 ? (
            <div className="empty-state">
              <p className="empty-title">Start chatting with Ollama</p>
              <p className="empty-copy">Start Ollama, then load the model before sending messages.</p>
            </div>
          ) : (
            activeMessages.map((message) => (
              <article
                key={message.id}
                className={`message-row ${message.role === 'user' ? 'is-user' : ''}`}
              >
                <div className="message-meta">
                  <span>{message.role === 'user' ? 'You' : MODEL_NAME}</span>
                  <span>{message.time}</span>
                </div>
                <div className={`message-bubble ${message.isStreaming ? 'is-streaming' : ''}`}>
                  {message.content || (message.isStreaming ? '…' : '')}
                </div>
                {message.role === 'assistant' && message.stats ? (
                  <div className="message-stats">
                    <span>{message.stats.latencySeconds.toFixed(2)}s</span>
                    <span>•</span>
                    <span>
                      {message.stats.tokensPerSecond !== null
                        ? `${message.stats.tokensPerSecond.toFixed(2)} tok/s`
                        : 'tok/s n/a'}
                    </span>
                  </div>
                ) : null}
              </article>
            ))
          )}

          {error ? <div className="error-banner">{error}</div> : null}
        </section>

        <form className="composer" onSubmit={handleSubmit}>
          <label className="composer-label" htmlFor="message-input">Message</label>

          {requiresModelLoad ? (
            <div className="composer-hint" role="status" aria-live="polite">
              <span>First load model. Sending a message will not auto-start it.</span>
              <div className="composer-hint-actions">
                <button type="button" className="mini-action" onClick={handleLoadModel} disabled={isLoadingModel}>
                  {isLoadingModel ? 'Loading…' : 'Load model'}
                </button>
                <button
                  type="button"
                  className="mini-action"
                  onClick={handleLoadModelAndSend}
                  disabled={isLoadingModel || !draft.trim()}
                >
                  Load model & send
                </button>
              </div>
            </div>
          ) : null}

          <div className="composer-row">
            <textarea
              ref={textareaRef}
              id="message-input"
              rows="1"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder={
                !ollamaStatus.running
                  ? 'Start Ollama to begin chatting...'
                  : !ollamaStatus.modelAvailable
                    ? 'Model missing in Ollama...'
                    : !ollamaStatus.modelLoaded
                      ? 'Load model first...'
                      : 'Type your message...'
              }
              disabled={isLoading || !ollamaStatus.running || !ollamaStatus.modelAvailable}
            />
            <button type="submit" className="send-button" disabled={!canSend}>
              {isLoading ? 'Sending...' : 'Send'}
            </button>
          </div>
        </form>
      </main>
    </div>
  )
}

export default App
