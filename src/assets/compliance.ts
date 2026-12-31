import { z } from 'zod'

export const Finding = z.object({
  rule: z.enum(['secret', 'hidden-text', 'html-comment', 'email-address']),
  blocks: z.boolean().describe('True when an asset with this problem cannot be saved.'),
  line: z.number().int().positive(),
  message: z.string().describe('Never contains the secret itself.'),
})
export type Finding = z.infer<typeof Finding>

type Rule = { rule: Finding['rule']; blocks: boolean; message: string; pattern: RegExp }

const RULES: Rule[] = [
  { rule: 'secret', blocks: true, message: 'a private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { rule: 'secret', blocks: true, message: 'an Anthropic or OpenAI API key', pattern: /\bsk-(?:ant|proj)-[\w-]{20,}/g },
  { rule: 'secret', blocks: true, message: 'a GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{40,})/g },
  { rule: 'secret', blocks: true, message: 'an AWS access key id', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { rule: 'secret', blocks: true, message: 'a Slack token', pattern: /\bxox[abeoprs]-[\w-]{10,}/g },
  { rule: 'secret', blocks: true, message: 'a CodeGate token', pattern: /\bcg_[\w-]{43}(?![\w-])/g },
  {
    rule: 'hidden-text',
    blocks: true,
    message: 'invisible characters, which can hide instructions from a reader',
    // Joiners (200C, 200D) are normal in emoji and some scripts, and tag characters are normal in flag emoji.
    pattern: /[\u{200B}\u{2060}\u{FEFF}\u{202A}-\u{202E}\u{2066}-\u{2069}]+|(?<!\u{1F3F4}[\u{E0020}-\u{E007F}]*)[\u{E0000}-\u{E007F}]+/gu,
  },
  { rule: 'html-comment', blocks: false, message: 'an HTML comment, which a rendered page does not show', pattern: /<!--/g },
  { rule: 'email-address', blocks: false, message: 'an email address', pattern: /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi },
]

export function checkCompliance(content: string): Finding[] {
  return RULES.flatMap(({ pattern, ...rule }) =>
    [...content.matchAll(pattern)].map(({ index }) => ({ ...rule, line: content.slice(0, index).split('\n').length })),
  ).sort((a, b) => a.line - b.line)
}
