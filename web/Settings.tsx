import { useState } from 'react'
import { Check, Download, KeyRound, Mic, SlidersHorizontal, Smartphone, Terminal, Trash2 } from 'lucide-react'
import type { Workspace } from '../shared/types.ts'
import { api, message } from './api.ts'
import type { Changed } from './Setup.tsx'
import { Modal, Spinner, Toggle } from './ui.tsx'

type Props = {
  workspace: Workspace
  close: () => void
  changed: Changed
  openDevices: () => void
  notify: (text: string) => void
}

export function Settings({ workspace, close, changed, openDevices, notify }: Props) {
  const { transcriptionInfo: info, settings } = workspace
  const local = workspace.localAgent !== 'remote'
  const hasKey = Boolean(settings.openaiKeySource)
  const [apiKey, setApiKey] = useState('')
  const [codexBin, setCodexBin] = useState(settings.codexBin)
  const [busy, setBusy] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState('')

  async function savePatch(patch: Record<string, unknown>, toastText?: string) {
    setBusy(true)
    setError('')
    try {
      await api('settings', 'PATCH', patch)
      await changed()
      if (toastText) notify(toastText)
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  async function saveApiKey() {
    const trimmed = apiKey.trim()
    if (!trimmed) return
    await savePatch({ openaiApiKey: trimmed }, 'OpenAI API key saved')
    setApiKey('')
  }

  async function downloadWhisper() {
    setDownloading(true)
    setError('')
    try {
      await api('settings/whisper', 'POST', {}, AbortSignal.timeout(10 * 60_000))
      await changed()
      notify('Whisper model downloaded')
    } catch (err) {
      setError(message(err))
    } finally {
      setDownloading(false)
    }
  }

  const speechStatus = info.engine === 'whisper'
    ? 'Local Whisper ready (offline)'
    : info.engine === 'openai'
      ? 'OpenAI speech transcription ready'
      : 'Off — narration won’t be transcribed'

  return <Modal title="Settings" close={() => { if (!busy && !downloading) close() }} icon={<SlidersHorizontal size={19} />}>
    <div className="stack settings-modal">
      <section className="settings-section">
        <div className="settings-head">
          <h3><Mic size={15} />Speech transcription</h3>
          <span className={'status ' + (info.available ? 'success' : 'private')}>
            {info.available ? <Check size={13} /> : <i className="dot" />}{speechStatus}
          </span>
        </div>
        {local && info.whisperCli && !info.whisperModel && (
          <div className="settings-action-row">
            <p className="subtle">Whisper CLI is installed. Download the verified 145 MB base model for offline transcription.</p>
            <button type="button" className="primary" disabled={downloading || info.downloadingModel || busy}
              onClick={() => void downloadWhisper()}>
              {downloading || info.downloadingModel ? <><Spinner />Downloading…</> : <><Download size={15} />Download Whisper model</>}
            </button>
          </div>
        )}
        {local && !info.whisperCli && (
          <p className="subtle">For offline speech recognition, run <code>brew install openai-whisper</code>, or enable OpenAI transcription below.</p>
        )}
        {local && (
          <div className="setting-block">
            <div>
              <strong>Transcribe with OpenAI API</strong>
              <p>{hasKey
                ? 'Fallback when local Whisper is unavailable. Sends extracted narration audio to OpenAI.'
                : 'Add an OpenAI API key below to enable cloud speech transcription.'}</p>
            </div>
            <Toggle label="Transcribe with OpenAI API" checked={info.openAiTranscription}
              disabled={busy || !hasKey}
              onChange={value => void savePatch({ openAiTranscription: value }, value ? 'OpenAI transcription enabled' : 'OpenAI transcription disabled')} />
          </div>
        )}
      </section>

      {local && (
        <section className="settings-section">
          <div className="settings-head">
            <h3><KeyRound size={15} />OpenAI API key</h3>
            <span className={'status ' + (hasKey ? 'success' : 'private')}>
              {hasKey ? <Check size={13} /> : <i className="dot" />}
              {settings.openaiKeySource === 'settings' ? 'Saved in workspace' : settings.openaiKeySource === 'env' ? 'From environment' : 'Not set'}
            </span>
          </div>
          <p className="subtle">Enables Astra video review and optional speech transcription immediately—no restart or <code>.env</code> edits required.</p>
          <form className="path-field" onSubmit={event => { event.preventDefault(); void saveApiKey() }}>
            <input type="password" aria-label="OpenAI API key" autoComplete="off" spellCheck={false}
              placeholder={settings.openaiKeySource === 'settings' ? 'Replace saved key (sk-…)' : 'sk-…'}
              value={apiKey} onChange={event => setApiKey(event.target.value)} />
            <span className="inline">
              <button type="submit" className="secondary" disabled={busy || !apiKey.trim()}>Save key</button>
              {settings.openaiKeySource === 'settings' && (
                <button type="button" className="icon-button" aria-label="Clear saved OpenAI key" title="Clear saved key" disabled={busy}
                  onClick={() => void savePatch({ openaiApiKey: null }, 'OpenAI API key cleared')}>
                  <Trash2 size={15} />
                </button>
              )}
            </span>
          </form>
        </section>
      )}

      {local && (
        <section className="settings-section">
          <div className="settings-head">
            <h3><Terminal size={15} />Codex CLI</h3>
            <span className={'status ' + (workspace.localAgent === 'ready' ? 'success' : 'bad')}>
              {workspace.localAgent === 'ready' ? <Check size={13} /> : <i className="dot" />}
              {workspace.localAgent === 'ready' ? 'Ready' : 'Not found'}
            </span>
          </div>
          <form className="path-field" onSubmit={event => {
            event.preventDefault()
            void savePatch({ codexBin: codexBin.trim() || null }, 'Codex path saved')
          }}>
            <input aria-label="Codex CLI path" spellCheck={false} autoComplete="off"
              placeholder="codex (from PATH)" value={codexBin}
              onChange={event => setCodexBin(event.target.value)} />
            <button type="submit" className="secondary" disabled={busy || codexBin.trim() === settings.codexBin}>Save</button>
          </form>
        </section>
      )}

      <section className="settings-section">
        <div className="settings-head">
          <h3><Smartphone size={15} />Mobile pairing (Beta)</h3>
        </div>
        <p className="subtle">Tip: Capture iPhone &amp; Android screens over USB directly from the Mac menu bar—no phone app required.</p>
        <div className="actions settings-devices">
          <button type="button" className="secondary" disabled={busy || downloading} onClick={openDevices}>
            <Smartphone size={15} />Open Wi-Fi phone pairing…
          </button>
        </div>
      </section>

      {error && <p role="alert" className="error-text">{error}</p>}
    </div>
  </Modal>
}
