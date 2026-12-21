import { useCallback, useEffect, useRef, useState } from 'react'
import { GhostButton, PageHead, Plate, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

export default function Chat() {
  const [conversations, setConversations] = useState([])
  const [activeId, setActiveId] = useState(null)
  const [messages, setMessages] = useState([])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [sources, setSources] = useState([])
  const logRef = useRef(null)

  const loadConversations = useCallback(async () => {
    try {
      const data = await api.chatConversations()
      setConversations(data.conversations ?? [])
    } catch (cause) {
      setError(errorText(cause, 'Conversations could not be loaded.'))
    }
  }, [])

  useEffect(() => {
    loadConversations()
  }, [loadConversations])

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [messages])

  const open = async (id) => {
    setActiveId(id)
    setError(null)
    try {
      const data = await api.chatConversation(id)
      setMessages(data.messages ?? [])
      setSources(data.messages?.at(-1)?.data_sources ?? [])
    } catch (cause) {
      setError(errorText(cause, 'Conversation could not be loaded.'))
    }
  }

  const send = async () => {
    const text = draft.trim()
    if (!text) return
    setBusy(true)
    setError(null)
    setDraft('')
    setMessages((current) => [...current, { id: `local-${Date.now()}`, role: 'user', content: text }])
    try {
      const result = await api.sendChat(text, activeId)
      setActiveId(result.conversation_id)
      setSources(result.data_sources ?? [])
      const data = await api.chatConversation(result.conversation_id)
      setMessages(data.messages ?? [])
      await loadConversations()
    } catch (cause) {
      setError(errorText(cause, 'The local model did not answer.'))
      setMessages((current) => current.filter((item) => !String(item.id).startsWith('local-')))
      setDraft(text)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page-block">
      <PageHead
        eyebrow="AI CHAT · AC-12"
        title="K.A.R.N.A. ASSISTANT"
        sub="Local Ollama inference over your own PostgreSQL data. Read-only: the assistant cannot place, modify or cancel an order, and it is told to say when data is unavailable."
        actions={
          <>
            <StatusTag status="configured" text="LOCAL MODEL" />
            <GhostButton onClick={() => { setActiveId(null); setMessages([]); setSources([]) }}>
              NEW CHAT
            </GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}

      <div className="two-col">
        <Plate title="CONVERSATIONS" code={`${conversations.length}`}>
          {conversations.length === 0 ? (
            <p className="plate-note">No conversations yet.</p>
          ) : (
            <div className="list-rail">
              {conversations.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={`list-item ${activeId === item.id ? 'active' : ''}`}
                  onClick={() => open(item.id)}
                >
                  <span>
                    <strong>{item.title}</strong>
                    <small>{item.messages} MESSAGE(S)</small>
                  </span>
                </button>
              ))}
            </div>
          )}
        </Plate>

        <Plate title={activeId ? 'CONVERSATION' : 'NEW CONVERSATION'} code="READ ONLY">
          <div className="chat-log" ref={logRef}>
            {messages.length === 0 && (
              <p className="plate-note">
                Ask about the paper account, open positions, strategies, stored data or how a rule
                is evaluated. Answers are generated locally and cite the data they used.
              </p>
            )}
            {messages.map((item) => (
              <div className={`chat-msg ${item.role}`} key={item.id}>
                <small>{item.role === 'user' ? 'OPERATOR' : 'K.A.R.N.A.'}</small>
                <p>{item.content}</p>
                {item.data_sources?.length > 0 && (
                  <div className="chat-sources">DATA: {item.data_sources.join(' · ')}</div>
                )}
              </div>
            ))}
            {busy && <div className="chat-msg assistant"><small>K.A.R.N.A.</small><p>Thinking locally…</p></div>}
          </div>

          <div className="chat-compose">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  send()
                }
              }}
              placeholder="How did today's paper trades perform, and which strategy produced them?"
              maxLength={4000}
            />
            <GhostButton onClick={send} disabled={busy || !draft.trim()}>
              {busy ? 'SENDING' : 'SEND'}
            </GhostButton>
          </div>
          {sources.length > 0 && (
            <p className="chat-sources">LAST CONTEXT: {sources.join(' · ')}</p>
          )}
          <p className="muted-note">
            Paper figures the assistant quotes are simulated. No order can be placed from this page.
          </p>
        </Plate>
      </div>
    </div>
  )
}
