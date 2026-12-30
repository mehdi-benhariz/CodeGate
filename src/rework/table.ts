import type { ScoredChange } from './routes.ts'

const HEADER = ['landed', 'commit', 'window', 'rewritten', 'AI cost', 'AI', 'branch', 'title']

function row({ sha, title, branch, landed_at, ai_assisted, rework, ai_cost }: ScoredChange): string[] {
  const share = rework.lines_added === 0 ? '' : ` (${Math.round((100 * rework.lines_rewritten) / rework.lines_added)}%)`
  return [
    landed_at.slice(0, 10),
    sha.slice(0, 8),
    rework.reverted_by ? 'reverted' : rework.state,
    `${rework.lines_rewritten}/${rework.lines_added}${share}`,
    ai_cost ? `$${ai_cost.usd.toFixed(4)}${ai_cost.unpriced > 0 ? '+' : ''}` : '-',
    ai_assisted ? 'yes' : '-',
    branch ?? '-',
    title,
  ]
}

export function changesTable(changes: ScoredChange[]): string {
  const rows = [HEADER, ...changes.map(row)]
  const widths = HEADER.map((_, column) => Math.max(...rows.map((cells) => cells[column]!.length)))
  return rows.map((cells) => cells.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd()).join('\n')
}
