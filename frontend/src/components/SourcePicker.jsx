import { Cctv, FileSpreadsheet } from 'lucide-react'
import { Field, Segmented, Select } from './ui'
import { fmtShortDateTime, humanize } from '../lib/format'
import { scenarioName, sessionName } from '../lib/data'

/** Usable sources: completed sessions and non-invalid scenarios. */
export function usableSessions(sessions = []) {
  return sessions.filter((s) => !s.status || s.status === 'completed')
}
export function usableScenarios(scenarios = []) {
  return scenarios.filter((s) => s.status !== 'invalid')
}

export function sourceLabel(kind, item) {
  if (!item) return ''
  if (kind === 'session') {
    const dir = item.mode === 'single_approach' && item.direction ? `, ${item.direction}` : ''
    return `${sessionName(item)} (${fmtShortDateTime(item.created_at)}${dir})`
  }
  const n = item.record_count !== undefined ? `, ${item.record_count} records` : ''
  return `${scenarioName(item)} (${humanize(item.source_type || 'scenario')}${n})`
}

/**
 * value: {kind:'session'|'scenario', id}
 * onChange(nextValue)
 */
export default function SourcePicker({ sessions = [], scenarios = [], value, onChange, label = 'Source', allowEmpty = false, emptyLabel = 'Choose…', idPrefix = 'src' }) {
  const kind = value?.kind || 'scenario'
  const list = kind === 'session' ? usableSessions(sessions) : usableScenarios(scenarios)
  const idKey = kind === 'session' ? 'session_id' : 'scenario_id'
  return (
    <div className="space-y-3">
      <Segmented
        ariaLabel={`${label} type`}
        value={kind}
        onChange={(k) => {
          const l = k === 'session' ? usableSessions(sessions) : usableScenarios(scenarios)
          const key = k === 'session' ? 'session_id' : 'scenario_id'
          onChange({ kind: k, id: allowEmpty ? '' : l[0]?.[key] || '' })
        }}
        options={[
          { value: 'scenario', label: 'Scenario file', icon: FileSpreadsheet },
          { value: 'session', label: 'Video session', icon: Cctv },
        ]}
      />
      <Field label={label} htmlFor={`${idPrefix}-select`}>
        <Select
          id={`${idPrefix}-select`}
          value={value?.id || ''}
          onChange={(e) => onChange({ kind, id: e.target.value })}
          disabled={!list.length}
        >
          {(allowEmpty || !value?.id) && <option value="">{list.length ? emptyLabel : `No ${kind === 'session' ? 'completed video sessions' : 'valid scenarios'} yet`}</option>}
          {list.map((it) => (
            <option key={it[idKey]} value={it[idKey]}>
              {sourceLabel(kind, it)}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  )
}
