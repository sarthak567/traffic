import { useRef, useState } from 'react'
import clsx from 'clsx'
import { FileUp, X } from 'lucide-react'
import { fmtBytes } from '../lib/format'

/**
 * Drag-and-drop file picker.
 * accept: input accept string; extensions: ['.mp4', ...] for drop validation.
 */
export default function DropZone({ file, onFile, accept, extensions, disabled, title, hint, icon: Icon = FileUp, compact = false, id }) {
  const inputRef = useRef(null)
  const [drag, setDrag] = useState(false)
  const [error, setError] = useState(null)

  const pick = (f) => {
    if (!f) return
    if (extensions?.length) {
      const name = f.name.toLowerCase()
      if (!extensions.some((e) => name.endsWith(e))) {
        setError(`Unsupported file type. Use ${extensions.join(', ')}.`)
        return
      }
    }
    setError(null)
    onFile(f)
  }

  return (
    <div>
      <div
        id={id}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-disabled={disabled}
        onClick={() => !disabled && inputRef.current?.click()}
        onKeyDown={(e) => {
          if (!disabled && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault()
            inputRef.current?.click()
          }
        }}
        onDragOver={(e) => {
          e.preventDefault()
          if (!disabled) setDrag(true)
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDrag(false)
          if (!disabled) pick(e.dataTransfer.files?.[0])
        }}
        className={clsx(
          'focus-ring relative flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed text-center transition-[background-color,border-color,color] duration-100',
          compact ? 'px-4 py-5' : 'px-6 py-9',
          drag ? 'border-accent bg-accent/10' : 'border-line-strong bg-slate-950/30 hover:border-slate-400/50 hover:bg-slate-900/40',
          disabled && 'pointer-events-none opacity-50',
        )}
      >
        <Icon size={compact ? 22 : 28} className={drag ? 'text-accent' : 'text-muted'} aria-hidden strokeWidth={1.7} />
        <div className="mt-2 text-[0.92rem] font-medium text-ink">{title || 'Drop a file here, or click to browse'}</div>
        {hint && <div className="mt-1 text-[0.8rem] text-faint">{hint}</div>}
        <input
          ref={inputRef}
          type="file"
          accept={accept}
          className="hidden"
          onChange={(e) => {
            pick(e.target.files?.[0])
            e.target.value = ''
          }}
        />
      </div>
      {error && <p className="mt-2 text-[0.8rem] text-red-300">{error}</p>}
      {file && (
        <div className="mt-3 flex items-center gap-3 rounded-lg border border-line bg-slate-900/60 px-3 py-2 text-[0.86rem]">
          <FileUp size={16} className="shrink-0 text-muted" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-ink" title={file.name}>
            {file.name}
          </span>
          <span className="shrink-0 text-faint tnum">{fmtBytes(file.size)}</span>
          {!disabled && (
            <button
              type="button"
              className="focus-ring rounded p-0.5 text-muted transition-colors duration-100 hover:text-ink"
              onClick={() => onFile(null)}
              aria-label="Remove file"
            >
              <X size={15} />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
