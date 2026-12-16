import { useEffect, useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { Check, ChevronDown, Copy, LoaderCircle, X } from 'lucide-react'

export function Brand() {
  return <span className="brand"><img src="/repro.svg" width="34" height="34" alt="" />Repro</span>
}

export function McpIcon({ size = 18 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8">
    <path d="M3 12.1 11.6 3.5a3.55 3.55 0 0 1 5.02 5.02l-7.4 7.4m-2.63-2.6 7.4-7.4M21 11.9l-8.6 8.6a3.55 3.55 0 1 1-5.02-5.02l7.4-7.4m2.63 2.6-7.4 7.4" />
    <path d="M12.37 20.5 14.9 23M16.62 8.52l.95-.95a3.16 3.16 0 0 1 4.47 4.47l-1.65 1.65" />
  </svg>
}

export function IconButton({ label, className = '', children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return <button type="button" className={'icon-button ' + className} aria-label={label} title={label} {...props}>{children}</button>
}

export function Spinner() { return <LoaderCircle className="spin" aria-hidden="true" size={17} /> }

export function Modal({ title, children, close, className = '', icon }: {
  title: string; children: ReactNode; close: () => void; className?: string; icon?: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const heading = useId()
  const pointer = useRef(false)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    const active = dialog.querySelector<HTMLElement>('[data-autofocus]')
    active?.focus()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} aria-labelledby={heading} className={className}
    onCancel={event => { event.preventDefault(); close() }}
    onPointerDown={event => { pointer.current = event.target === ref.current }}
    onClick={event => { if (pointer.current && event.target === ref.current) close() }}>
    <div className="modal-inner">
      <header className="modal-head">
        <h2 id={heading}>{icon}{title}</h2>
        <IconButton label="Close" onClick={close}><X size={19} /></IconButton>
      </header>
      {children}
    </div>
  </dialog>
}

export function Menu({ label, title, value, children, className = '', align = 'left', disabled = false, arrow = true, onOpen }: {
  label: ReactNode; title: string; children: (close: () => void) => ReactNode; className?: string
  value?: string
  align?: 'left' | 'right'; disabled?: boolean; arrow?: boolean; onOpen?: () => void
}) {
  const [open, setOpen] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  const close = () => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }
  useEffect(() => {
    if (!open) return
    function outside(event: Event) {
      if (!container.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [open])
  useLayoutEffect(() => {
    if (!open || !panel.current) return
    const element = panel.current
    const bounds = element.getBoundingClientRect()
    if (bounds.right > innerWidth - 12) element.style.translate = (innerWidth - 12 - bounds.right) + 'px'
    if (bounds.left < 12) element.style.translate = (12 - bounds.left) + 'px'
    if (bounds.bottom > innerHeight - 10 && bounds.top - bounds.height > 60) element.classList.add('above')
    element.querySelector<HTMLElement>('button:enabled, input')?.focus({ preventScroll: true })
  }, [open])
  return <div className={'menu ' + className} ref={container} onKeyDown={event => {
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    if (!open || !['ArrowDown', 'ArrowUp'].includes(event.key) || event.target instanceof HTMLInputElement) return
    event.preventDefault()
    const items = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:enabled, input') ?? [])
    const index = items.indexOf(document.activeElement as HTMLElement)
    items.at((index + (event.key === 'ArrowDown' ? 1 : -1)) % items.length)?.focus()
  }}>
    <button ref={trigger} type="button" className="menu-trigger" aria-label={value ? title + ' · ' + value : title} aria-controls={open ? id : undefined}
      aria-expanded={open} disabled={disabled}
      onClick={() => { if (!open) onOpen?.(); setOpen(!open) }}>
      {label}{arrow && <ChevronDown className="chevron" size={14} aria-hidden="true" />}
    </button>
    {open && <div id={id} ref={panel} role="group" aria-label={title} className={'menu-panel ' + align}>{children(close)}</div>}
  </div>
}

export function Option({ icon, children, detail, selected, onClick, danger, disabled }: {
  icon?: ReactNode; children: ReactNode; detail?: ReactNode; selected?: boolean; onClick: () => void
  danger?: boolean; disabled?: boolean
}) {
  return <button type="button" className={'option' + (danger ? ' danger-text' : '')} onClick={onClick} disabled={disabled}
    aria-pressed={selected}>
    {icon}<span>{children}{detail && <small>{detail}</small>}</span>{selected && <Check size={16} className="check" />}
  </button>
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (value: boolean) => void; label: string; disabled?: boolean }) {
  return <button type="button" role="switch" aria-checked={checked} disabled={disabled} className="toggle" aria-label={label} onClick={() => onChange(!checked)}><span /></button>
}

export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState(false)
  return <IconButton label={copied ? 'Copied' : error ? 'Unable to copy. Select the text instead.' : label}
    className={copied ? 'copied' : ''} onClick={async () => {
      try {
        await navigator.clipboard.writeText(value)
        setCopied(true)
        setTimeout(() => setCopied(false), 1800)
      } catch { setError(true) }
    }}>{copied ? <Check size={16} /> : <Copy size={16} />}</IconButton>
}

export function Confirmation({ title, children, confirm, close, action, icon, danger = true }: {
  title: string; children: ReactNode; confirm: () => void | Promise<void>; close: () => void; action: string; icon?: ReactNode; danger?: boolean
}) {
  const [busy, setBusy] = useState(false)
  return <Modal title={title} close={close} icon={icon} className="compact">
    <div className="confirmation-text">{children}</div>
    <div className="actions">
      <button type="button" className="secondary" data-autofocus onClick={close}>Cancel</button>
      <button type="button" disabled={busy} className={danger ? 'destructive' : 'primary'} onClick={async () => {
        setBusy(true)
        try { await confirm() } finally { setBusy(false) }
      }}>{busy && <Spinner />}{action}</button>
    </div>
  </Modal>
}
