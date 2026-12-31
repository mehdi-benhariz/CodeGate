export const MAX_CHUNK = 1_500

const HEADING = /^#{1,6} /

function splitLong(block: string): string[] {
  const parts: string[] = []
  let rest = block
  while (rest.length > MAX_CHUNK) {
    const space = rest.slice(0, MAX_CHUNK).search(/\s\S*$/)
    let end = space > 0 ? space : MAX_CHUNK
    // Never cut an emoji or another two-unit character in half.
    if (/[\ud800-\udbff]/.test(rest[end - 1]!)) end--
    parts.push(rest.slice(0, end))
    rest = rest.slice(end).trimStart()
  }
  return rest ? [...parts, rest] : parts
}

// Paragraphs and headings each start a block. A fenced code block stays whole, so a "# comment" in it is not a heading.
function blocks(content: string): string[] {
  const found: string[] = []
  let lines: string[] = []
  let fence = ''
  const close = () => {
    found.push(lines.join('\n').trim())
    lines = []
  }
  for (const line of content.split(/\r?\n/)) {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]
    if (!fence && (line.trim() === '' || HEADING.test(line))) close()
    if (mark && !fence) fence = mark
    else if (mark && mark.startsWith(fence) && line.trim() === mark) fence = ''
    lines.push(line)
  }
  close()
  return found.filter(Boolean)
}

// Cuts at headings, and otherwise packs whole blocks up to the limit.
export function chunk(content: string): string[] {
  const chunks: string[] = []
  let current = ''
  for (const block of blocks(content).flatMap(splitLong)) {
    const fits = current.length + block.length + 2 <= MAX_CHUNK
    if (current && fits && !HEADING.test(block)) current += `\n\n${block}`
    else {
      if (current) chunks.push(current)
      current = block
    }
  }
  return current ? [...chunks, current] : chunks
}
