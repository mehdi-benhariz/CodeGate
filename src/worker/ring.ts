import { createHash } from 'node:crypto'

const POINTS_PER_NODE = 160

const place = (text: string): number => createHash('md5').update(text).digest().readUIntBE(0, 6)

// Each node sits on the ring at many points, and a key belongs to the next point clockwise.
// So a node that joins or leaves moves only the keys next to its own points.
export function createRing(nodes: Iterable<string>): (key: string) => string | undefined {
  const points = [...new Set(nodes)]
    .flatMap((node) => Array.from({ length: POINTS_PER_NODE }, (_, i) => ({ at: place(`${node}#${i}`), node })))
    .sort((a, b) => a.at - b.at || (a.node < b.node ? -1 : 1))
  return (key) => {
    const at = place(key)
    let low = 0
    let high = points.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (points[middle]!.at < at) low = middle + 1
      else high = middle
    }
    return points[low % points.length]?.node
  }
}
