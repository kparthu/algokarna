import { useCallback, useEffect, useState } from 'react'
import { GhostButton, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

const KIND_OPTIONS = ['concept', 'rule', 'claim', 'risk']

export default function Transcripts() {
  const [list, setList] = useState([])
  const [detail, setDetail] = useState(null)
  const [form, setForm] = useState({ title: '', filename: '', text: '' })
  const [entry, setEntry] = useState({ kind: 'rule', content: '', evidence: '' })
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const load = useCallback(async () => {
    try {
      const data = await api.transcripts()
      setList(data.transcripts ?? [])
      setError(null)
    } catch (cause) {
      setError(errorText(cause, 'Transcripts could not be loaded.'))
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const open = async (id) => {
    setError(null)
    try {
      setDetail(await api.transcript(id))
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  const readFile = (event) => {
    const file = event.target.files?.[0]
    if (!file) return
    const reader = new FileReader()
    reader.onload = () => {
      const text = String(reader.result ?? '')
      setForm({
        title: file.name.replace(/\.[^.]+$/, '').slice(0, 120),
        filename: file.name.slice(0, 200),
        text,
      })
    }
    reader.readAsText(file)
  }

  const ingest = async () => {
    setBusy('ingest')
    setError(null)
    setNotice(null)
    try {
      const row = await api.ingestTranscript({
        title: form.title || null,
        text: form.text,
        filename: form.filename || null,
        mime_type: 'text/plain',
      })
      setForm({ title: '', filename: '', text: '' })
      await load()
      await open(row.id)
      setNotice(`Imported "${row.title}" as ${row.chunks} chunk(s).`)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const extract = async () => {
    if (!detail) return
    setBusy('extract')
    setError(null)
    setNotice(null)
    try {
      await api.extractTranscript(detail.id)
      await open(detail.id)
      setNotice('Extraction finished.')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const addKnowledge = async () => {
    if (!detail) return
    setBusy('knowledge')
    setError(null)
    setNotice(null)
    try {
      await api.addKnowledge(detail.id, entry)
      setEntry({ kind: 'rule', content: '', evidence: '' })
      await open(detail.id)
      await load()
      setNotice('Knowledge candidate added.')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const decide = async (id, status) => {
    setBusy(`k-${id}`)
    setError(null)
    try {
      await api.setKnowledgeStatus(id, status)
      if (detail) await open(detail.id)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const remove = async () => {
    if (!detail) return
    if (!window.confirm(`Delete transcript "${detail.title}"? Its chunks and knowledge go with it.`)) return
    setBusy('delete')
    setError(null)
    try {
      await api.deleteTranscript(detail.id)
      setDetail(null)
      await load()
      setNotice('Transcript deleted.')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const search = async () => {
    if (query.trim().length < 2) return
    setBusy('search')
    setError(null)
    try {
      const data = await api.transcriptSearch(query.trim())
      setResults(data.results ?? [])
      setNotice(`${data.results.length} matching chunk(s).`)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="page-block">
      <PageHead
        eyebrow="TRANSCRIPT KNOWLEDGE · TK-06"
        title="TRANSCRIPT KNOWLEDGE"
        sub="Import trading education as text, search it locally and record testable knowledge candidates. Embeddings and automatic extraction require a pulled local Ollama model."
        actions={
          <>
            <StatusTag status={list.length ? 'configured' : 'not_started'} text={`${list.length} DOCUMENTS`} />
            <GhostButton onClick={load}>REFRESH</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}

      <div className="two-col">
        <Plate title="LIBRARY" code="IMPORTED">
          {list.length === 0 ? (
            <p className="plate-note">No transcripts imported yet.</p>
          ) : (
            <div className="list-rail">
              {list.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={`list-item ${detail?.id === item.id ? 'active' : ''}`}
                  onClick={() => open(item.id)}
                >
                  <span>
                    <strong>{item.title}</strong>
                    <small>{item.chunks} CHUNK(S) · {Math.round(item.size_bytes / 1024)} KB</small>
                  </span>
                </button>
              ))}
            </div>
          )}

          <div className="plate-line" />
          <label className="field">
            <span>IMPORT FILE (.TXT / .MD)</span>
            <input type="file" accept=".txt,.md,.markdown,text/plain,text/markdown" onChange={readFile} />
          </label>
          <label className="field">
            <span>TITLE</span>
            <input value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} />
          </label>
          <label className="field">
            <span>TEXT</span>
            <textarea
              value={form.text}
              onChange={(event) => setForm({ ...form, text: event.target.value })}
              placeholder="Paste a transcript or drop a text file above."
              style={{ minHeight: 110 }}
            />
          </label>
          <div className="form-actions">
            <GhostButton onClick={ingest} disabled={busy === 'ingest' || !form.text.trim()}>
              {busy === 'ingest' ? 'IMPORTING' : 'IMPORT TRANSCRIPT'}
            </GhostButton>
          </div>
          <p className="muted-note">
            PDF and DOCX are rejected: convert them to text first so no binary parser is invented here.
          </p>
        </Plate>

        <div>
          <Plate title={detail ? detail.title.toUpperCase() : 'NO DOCUMENT SELECTED'} code={detail ? `${detail.chunks.length} CHUNKS` : '—'}>
            {!detail ? (
              <p className="plate-note">Select a transcript to read its chunks and knowledge.</p>
            ) : (
              <>
                <div className="form-actions">
                  <GhostButton onClick={() => open(detail.id)}>RELOAD</GhostButton>
                  <GhostButton onClick={extract} disabled={busy === 'extract'}>
                    {busy === 'extract' ? 'EXTRACTING' : 'EXTRACT WITH AI'}
                  </GhostButton>
                  <GhostButton onClick={remove} disabled={busy === 'delete'}>DELETE</GhostButton>
                </div>
                <p className="muted-note">
                  {detail.filename} · {Math.round(detail.size_bytes / 1024)} KB · status {detail.status}
                </p>

                <div className="plate-line" />
                <span className="plate-title">KNOWLEDGE</span>
                {detail.knowledge.length === 0 ? (
                  <p className="plate-note">No knowledge candidates recorded for this transcript.</p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {detail.knowledge.map((item) => (
                      <div className="notice" key={item.id}>
                        <strong>{item.kind.toUpperCase()}</strong> · {item.status.toUpperCase()}
                        <div>{item.content}</div>
                        {item.evidence && <div className="muted-note">Evidence: {item.evidence}</div>}
                        <div className="form-actions">
                          <GhostButton onClick={() => decide(item.id, 'approved')} disabled={busy === `k-${item.id}`}>
                            APPROVE
                          </GhostButton>
                          <GhostButton onClick={() => decide(item.id, 'rejected')} disabled={busy === `k-${item.id}`}>
                            REJECT
                          </GhostButton>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="form-grid" style={{ marginTop: 8 }}>
                  <label className="field">
                    <span>KIND</span>
                    <select value={entry.kind} onChange={(event) => setEntry({ ...entry, kind: event.target.value })}>
                      {KIND_OPTIONS.map((item) => (
                        <option key={item} value={item}>{item}</option>
                      ))}
                    </select>
                  </label>
                  <label className="field wide">
                    <span>CONTENT</span>
                    <textarea
                      value={entry.content}
                      maxLength={2000}
                      onChange={(event) => setEntry({ ...entry, content: event.target.value })}
                      placeholder="A testable rule, concept or claim taken from this transcript."
                    />
                  </label>
                  <label className="field wide">
                    <span>EVIDENCE</span>
                    <input
                      value={entry.evidence}
                      onChange={(event) => setEntry({ ...entry, evidence: event.target.value })}
                      placeholder="Quote or timestamp that supports it"
                    />
                  </label>
                </div>
                <div className="form-actions">
                  <GhostButton onClick={addKnowledge} disabled={busy === 'knowledge' || !entry.content.trim()}>
                    {busy === 'knowledge' ? 'SAVING' : 'ADD KNOWLEDGE'}
                  </GhostButton>
                </div>

                <div className="plate-line" />
                <span className="plate-title">CHUNKS · {detail.chunks.length}</span>
                <div style={{ maxHeight: 260, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {detail.chunks.map((chunk) => (
                    <div className="notice" key={chunk.id}>
                      <small className="mono">#{chunk.index} · {chunk.token_count} WORDS</small>
                      <div>{chunk.content}</div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </Plate>

          <Plate title="SEARCH" code="LOCAL">
            <div className="chat-compose">
              <input
                className="market-select"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="EMA, liquidity, option chain…"
                style={{ width: '100%' }}
              />
              <GhostButton onClick={search} disabled={busy === 'search'}>
                {busy === 'search' ? 'SEARCHING' : 'SEARCH'}
              </GhostButton>
            </div>
            {results.length > 0 && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {results.map((row, index) => (
                  <div className="notice" key={`${row.transcript_id}-${row.index}`}>
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => open(row.transcript_id)}
                      style={{ marginBottom: 4 }}
                    >
                      {row.title} · CHUNK {row.index}
                    </button>
                    <div>{row.content.slice(0, 400)}</div>
                  </div>
                ))}
              </div>
            )}
            <div className="metric-row" style={{ marginTop: 8 }}>
              <Readout label="SCANNED" value={list.reduce((total, item) => total + (item.chunks ?? 0), 0)} sub="chunks" />
            </div>
          </Plate>
        </div>
      </div>
    </div>
  )
}
