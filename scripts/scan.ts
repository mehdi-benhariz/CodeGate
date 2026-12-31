import { execFileSync, spawn } from 'node:child_process'
import { z } from 'zod'

// Trivy 0.69.4 to 0.69.6 were malicious (March 2026). Before changing this digest, check its signature as docs/plan.md describes.
const TRIVY = 'aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36'
const OWN = 'codegate:local'
const DATABASE = 'codegate-trivy:/root/.cache/trivy'

const Report = z.object({
  Results: z
    .array(
      z.object({
        Target: z.string(),
        Vulnerabilities: z
          .array(z.object({ VulnerabilityID: z.string(), PkgName: z.string(), InstalledVersion: z.string(), FixedVersion: z.string().optional(), Severity: z.string() }))
          .optional(),
        Secrets: z.array(z.object({ RuleID: z.string(), Severity: z.string(), StartLine: z.number() })).optional(),
      }),
    )
    .optional(),
})
type Finding = { severity: string; fixable: boolean; text: string }

// The scanner reads each image from a pipe. It gets no Docker socket, no network and no files of this computer.
function scan(image: string): Promise<Finding[]> {
  const command = `docker save "$1" | docker run --rm -i --network none --cap-drop ALL --security-opt no-new-privileges -v ${DATABASE}:ro --entrypoint sh ${TRIVY} -c \
    'cat > /tmp/image.tar && trivy image --input /tmp/image.tar --cache-backend memory --skip-db-update --skip-java-db-update --offline-scan --skip-version-check --scanners vuln,secret --severity HIGH,CRITICAL --format json --quiet'`
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-o', 'pipefail', '-c', command, 'scan', image], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (err += chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`could not scan ${image}: ${err.trim()}`))
      const results = Report.parse(JSON.parse(out)).Results ?? []
      resolve(
        results.flatMap(({ Target, Vulnerabilities = [], Secrets = [] }) => [
          ...Vulnerabilities.map((v) => ({ severity: v.Severity, fixable: !!v.FixedVersion, text: `${v.VulnerabilityID} ${v.PkgName} ${v.InstalledVersion}, fixed in ${v.FixedVersion || 'no version yet'}` })),
          ...Secrets.map((s) => ({ severity: s.Severity, fixable: true, text: `secret (${s.RuleID}) in ${Target}:${s.StartLine}` })),
        ]),
      )
    })
  })
}

const summary = (found: Finding[]): string =>
  ['CRITICAL', 'HIGH'].map((severity) => {
    const all = found.filter((finding) => finding.severity === severity)
    return `${all.length} ${severity.toLowerCase()} (${all.filter((finding) => finding.fixable).length} fixable)`
  }).join(', ')

console.error('Updating the vulnerability database, about 150 MB when it is out of date.')
execFileSync('docker', ['run', '--rm', '-v', DATABASE, TRIVY, 'image', '--download-db-only', '--timeout', '60m', '--quiet'], { stdio: 'inherit' })

if (process.argv.includes('--others')) {
  const images = new Set(execFileSync('docker', ['compose', 'config', '--images'], { encoding: 'utf8' }).trim().split('\n'))
  images.delete(OWN)
  for (const image of images) console.log(`${image.split('@')[0]}: ${await scan(image).then(summary, (err: Error) => err.message)}`)
} else {
  const found = await scan(OWN)
  console.log(`${OWN}: ${summary(found)}`)
  const fixable = found.filter((finding) => finding.fixable)
  for (const { severity, text } of fixable) console.error(`${severity} ${text}`)
  if (fixable.length > 0) process.exitCode = 1
}
