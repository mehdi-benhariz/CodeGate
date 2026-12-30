export const MAX_CHUNK = 1_500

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

// Cuts at headings, and otherwise packs whole paragraphs up to the limit.
export function chunk(content: string): string[] {
  const chunks: string[] = []
  let current = ''
  for (const block of content.replaceAll('\r\n', '\n').split(/\n\s*\n|\n(?=#{1,6} )/).flatMap((part) => splitLong(part.trim()))) {
    const fits = current.length + block.length + 2 <= MAX_CHUNK
    if (current && fits && !/^#{1,6} /.test(block)) current += `\n\n${block}`
    else {
      if (current) chunks.push(current)
      current = block
    }
  }
  return current ? [...chunks, current] : chunks
}
