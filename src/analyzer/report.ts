import type { Impact, ImpactReport } from './impact.ts'
import { MODULE } from './parse.ts'
import type { FileHistory } from '../rework/change.ts'
import type { PastRework } from '../rework/past-rework.ts'

export const REPORT_MARKER = '<!-- codegate:impact -->'

export type BranchCost =
  | { kind: 'known'; cost_usd: number; requests: number; unpriced: number }
  | { kind: 'unavailable'; reason: string }

const LIMIT = 25
const code = (text: string): string => {
  const fence = '`'.repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length)) + 1)
  return fence.length === 1 ? `\`${text}\`` : `${fence} ${text} ${fence}`
}
const label = (name: string): string => (name === MODULE ? 'top-level code' : code(name))
const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`

function section(title: string, lines: string[]): string[] {
  if (lines.length === 0) return []
  const hidden = lines.length - LIMIT
  return ['', `### ${title}`, '', ...lines.slice(0, LIMIT), ...(hidden > 0 ? [`- and ${hidden} more in the JSON report`] : [])]
}

function impactLine({ kind, name, path, confidence, via }: Impact): string {
  const steps = via.length > 4 ? [...via.slice(0, 2), '...', via.at(-1)!] : via
  const where = kind === 'test' ? '' : ` in ${code(path)}`
  const reason = steps.length > 0 ? `, through ${steps.map((step) => (step === '...' ? step : label(step))).join(' → ')}` : ''
  return `- **${confidence}** ${label(name)}${where}${reason}`
}

function historyLine({ path, changes, lines_added, lines_rewritten, reverted }: FileHistory): string {
  return `- ${code(path)}: ${lines_rewritten} of ${plural(lines_added, 'added line')} rewritten within 14 days, over ${plural(changes, 'change')}` +
    (reverted > 0 ? `, ${reverted} reverted` : '')
}

function costLines(cost: BranchCost | undefined): string[] {
  if (!cost) return []
  if (cost.kind === 'unavailable') return ['', `AI cost for this branch: not available (${cost.reason.split('\n')[0]}).`]
  const unpriced = cost.unpriced > 0 ? ` ${plural(cost.unpriced, 'request')} had no known price.` : ''
  return ['', `AI cost for this branch: $${cost.cost_usd.toFixed(4)} over ${plural(cost.requests, 'request')}, proxied traffic only.${unpriced}`]
}

export function renderMarkdown(report: ImpactReport, cost: BranchCost | undefined, past: PastRework): string {
  const reworked = past.kind === 'known' ? past.files.filter((file) => file.lines_rewritten > 0 || file.reverted > 0) : []
  const of = (kind: Impact['kind']) => report.impacted.filter((impact) => impact.kind === kind)
  const [endpoints, pages, tests, other] = [of('endpoint'), of('page'), of('test'), of('code')]
  const files = new Set(other.map((impact) => impact.path))

  return [
    REPORT_MARKER,
    '## CodeGate impact report',
    '',
    `Compared ${code(report.base_sha.slice(0, 8))} with ${code(report.head_sha.slice(0, 8))}. ` +
      `${plural(report.changed_symbols.length, 'symbol')} changed in ${plural(report.changed_files.length, 'code file')}.`,
    '',
    `May affect ${plural(endpoints.length, 'endpoint')}, ${plural(pages.length, 'page')}, ` +
      `${plural(tests.length, 'test file')} and ${plural(other.length, 'other symbol')} in ${plural(files.size, 'file')}.`,
    ...costLines(cost),
    '',
    past.kind === 'unavailable'
      ? `Past rework of the changed files: not available (${past.reason.split('\n')[0]}).`
      : `Past rework: ${reworked.length} of ${plural(report.changed_files.length, 'changed code file')} had lines rewritten or reverted soon after landing.`,
    ...section('Past rework of the changed files', reworked.map(historyLine)),
    ...section('Broken import rules', report.rule_violations.map((found) => `- ${code(found.path)} imports ${code(found.imports)}. Rule: ${found.rule}`)),
    ...section('New imports that do not resolve', report.unresolved_imports.map((found) => `- ${code(found.specifier)} in ${code(found.path)}`)),
    ...section('Files the parser could not fully read', report.partly_parsed.map((path) => `- ${code(path)}`)),
    ...section('Endpoints', endpoints.map(impactLine)),
    ...section('Pages', pages.map(impactLine)),
    ...section('Tests to run', tests.map(impactLine)),
    ...section('Other affected code', other.map(impactLine)),
    ...section('Changed symbols', report.changed_symbols.map((symbol) => `- ${symbol.change} ${label(symbol.name)} in ${code(symbol.path)}`)),
    '',
    '"Relinked" means the code is unchanged but a name it uses now leads elsewhere. "Likely" means every step from the change is a direct reference. "Possible" means at least one step is a guess. ' +
      'Calls through interfaces, callbacks and computed properties can be missed.',
    '',
  ].join('\n')
}
