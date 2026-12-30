import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Language, Parser, type Node } from 'web-tree-sitter'

export const MODULE = '<module>'

export type Reference =
  | { kind: 'name'; name: string; member?: string; shadowed: boolean }
  | { kind: 'dynamic-import'; specifier: string }

export type SymbolFacts = {
  kind: 'symbol' | 'endpoint' | 'module'
  fingerprint: string
  references: Reference[]
  within?: string
}

export type ImportedName = { specifier: string; imported: string }
export type ExportTarget = { local: string } | ImportedName

export type ModuleFacts = {
  symbols: Map<string, SymbolFacts>
  imports: Map<string, ImportedName>
  exports: Map<string, ExportTarget>
  starExports: string[]
  sideEffectImports: string[]
  specifiers: Set<string>
  parsed: 'fully' | 'partly' | 'failed'
}

type Draft = {
  kind: SymbolFacts['kind']
  tokens: string[]
  names: { name: string; member?: string }[]
  dynamicImports: string[]
  locals: Set<string>
  parent?: { name: string; draft: Draft }
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all'])
const ROUTER_NAME = /(app|router|server|fastify)$/i
const ROUTER_FACTORY = /(^|\.)(\w*Router|express|fastify|Fastify|Hono|OpenAPIHono)$/
const FUNCTIONS = new Set(['arrow_function', 'function_expression'])
const NAMES = new Set(['identifier', 'type_identifier', 'shorthand_property_identifier'])

const grammar = (name: string) =>
  Language.load(fileURLToPath(import.meta.resolve(`tree-sitter-typescript/tree-sitter-${name}.wasm`)))

const emptyModule = (): ModuleFacts => ({
  symbols: new Map(),
  imports: new Map(),
  exports: new Map(),
  starExports: [],
  sideEffectImports: [],
  specifiers: new Set(),
  parsed: 'failed',
})

export async function createParser(): Promise<(path: string, source: string) => ModuleFacts> {
  await Parser.init()
  const [typescript, tsx] = await Promise.all([grammar('typescript'), grammar('tsx')])
  const parser = new Parser()
  return (path, source) => {
    parser.setLanguage(/\.[cm]?ts$/.test(path) ? typescript : tsx)
    const tree = parser.parse(source)
    if (!tree) throw new Error(`Tree-sitter returned no tree for ${path}`)
    try {
      return readModule(tree.rootNode)
    } catch (err) {
      // A generated file can nest deeper than the call stack allows.
      if (err instanceof RangeError) return emptyModule()
      throw err
    } finally {
      tree.delete()
    }
  }
}

const isHtmlTag = (node: Node): boolean =>
  /^jsx_(opening|closing|self_closing)_element$/.test(node.parent?.type ?? '') && /^[a-z]/.test(node.text)

// JSX drops the line breaks and the indentation around text.
const renderedJsxText = (text: string): string =>
  text
    .split('\n')
    .map((line, i, lines) => {
      const start = i > 0 ? line.trimStart() : line
      return i < lines.length - 1 ? start.trimEnd() : start
    })
    .filter(Boolean)
    .join(' ')

const children = (node: Node): Node[] => node.children.filter((child) => child !== null)
const stringValue = (node: Node | null | undefined): string | undefined =>
  node?.type === 'string' ? node.text.slice(1, -1) : undefined

function readModule(root: Node): ModuleFacts {
  const facts: ModuleFacts = { ...emptyModule(), parsed: root.hasError ? 'partly' : 'fully' }
  const drafts = new Map<string, Draft>()
  const routers = new Set<string>()

  const draftFor = (name: string, kind: Draft['kind'], parent?: Draft['parent']): Draft => {
    let draft = drafts.get(name)
    if (!draft) {
      draft = { kind, tokens: [], names: [], dynamicImports: [], locals: new Set(), ...(parent && { parent }) }
      drafts.set(name, draft)
    }
    return draft
  }

  function walk(node: Node, owner: string, draft: Draft): void {
    if (node.type === 'comment') return
    switch (node.type) {
      case 'call_expression': {
        const route = endpointName(node, routers)
        if (route) {
          const taken = drafts.get(route)
          const endpoint = taken && taken.parent?.name !== owner ? `${route} (${owner})` : route
          const nested = draftFor(endpoint, 'endpoint', { name: owner, draft })
          walk(node.childForFieldName('function')!, owner, draft)
          for (const field of ['type_arguments', 'arguments']) {
            const part = node.childForFieldName(field)
            if (part) walk(part, endpoint, nested)
          }
          return
        }
        const callee = node.childForFieldName('function')
        const specifier = stringValue(node.childForFieldName('arguments')?.namedChild(0))
        if (specifier !== undefined && (callee?.type === 'import' || callee?.text === 'require')) {
          facts.specifiers.add(specifier)
          draft.dynamicImports.push(specifier)
        }
        break
      }
      case 'member_expression':
      case 'nested_type_identifier':
      case 'nested_identifier': {
        const object = node.childForFieldName('object') ?? node.childForFieldName('module')
        const member = node.childForFieldName('property') ?? node.childForFieldName('name')
        if (object?.type === 'identifier' && member) {
          draft.names.push({ name: object.text, member: member.text })
          draft.tokens.push(...children(node).map((child) => child.text))
          return
        }
        break
      }
      case 'variable_declarator': {
        const value = node.childForFieldName('value')
        const factory = value?.childForFieldName('function') ?? value?.childForFieldName('constructor')
        if (factory && ROUTER_FACTORY.test(factory.text)) routers.add(node.childForFieldName('name')!.text)
        return walkBinding(node, 'name', owner, draft)
      }
      case 'function_declaration':
      case 'function_expression':
      case 'generator_function':
      case 'generator_function_declaration':
      case 'function_signature':
      case 'class':
      case 'class_declaration':
      case 'abstract_class_declaration':
      case 'interface_declaration':
      case 'type_alias_declaration':
      case 'enum_declaration':
      case 'type_parameter':
      case 'index_signature':
      case 'mapped_type_clause':
        return walkBinding(node, 'name', owner, draft)
      case 'required_parameter':
      case 'optional_parameter':
        if (!node.childForFieldName('pattern')) return walkBinding(node, 'name', owner, draft)
        return walkBinding(node, 'pattern', owner, draft)
      case 'arrow_function':
      case 'catch_clause':
        return walkBinding(node, 'parameter', owner, draft)
      case 'for_in_statement':
        return walkBinding(node, 'left', owner, draft)
    }
    if (NAMES.has(node.type) && !isHtmlTag(node)) draft.names.push({ name: node.text })
    if (node.childCount === 0) {
      const text = node.type === 'jsx_text' ? renderedJsxText(node.text) : node.text
      if (text) draft.tokens.push(text)
      return
    }
    for (const child of children(node)) walk(child, owner, draft)
  }

  function walkBinding(node: Node, field: string, owner: string, draft: Draft): void {
    const binding = node.childForFieldName(field)
    for (const child of children(node)) {
      if (binding && child.id === binding.id) walkPattern(child, owner, draft)
      else walk(child, owner, draft)
    }
  }

  function walkPattern(node: Node, owner: string, draft: Draft): void {
    if (/^(identifier|type_identifier|shorthand_property_identifier_pattern)$/.test(node.type)) {
      draft.locals.add(node.text)
      draft.tokens.push(node.text)
      return
    }
    const plainField = { pair_pattern: 'key', assignment_pattern: 'right', object_assignment_pattern: 'right' }[node.type]
    const plain = plainField && node.childForFieldName(plainField)
    if (node.childCount === 0) draft.tokens.push(node.text)
    for (const child of children(node)) {
      if (plain && child.id === plain.id) walk(child, owner, draft)
      else walkPattern(child, owner, draft)
    }
  }

  function declare(node: Node): string[] {
    switch (node.type) {
      case 'lexical_declaration':
      case 'variable_declaration': {
        const keyword = node.child(0)!.text
        return node.namedChildren.flatMap((declarator) => {
          if (declarator?.type !== 'variable_declarator' || readRequire(declarator)) return []
          const names = boundNames(declarator.childForFieldName('name')!)
          for (const name of names) {
            const draft = draftFor(name, 'symbol')
            draft.tokens.push(keyword)
            walk(declarator, name, draft)
          }
          return names
        })
      }
      case 'ambient_declaration':
        return children(node).flatMap((child) => (child.isNamed ? declare(child) : []))
      case 'expression_statement': {
        const inner = node.namedChild(0)
        if (inner?.type === 'internal_module') return declare(inner)
        // `app.use(x)` changes what importers of `app` get, so it belongs to `app`.
        const receiver = inner && receiverName(inner)
        const owner = receiver && drafts.get(receiver)
        if (!owner) break
        walk(node, receiver, owner)
        return []
      }
    }
    const name = node.childForFieldName('name')
    if (name && /(_declaration|_signature|^internal_module)$/.test(node.type)) {
      walk(node, name.text, draftFor(name.text, 'symbol'))
      return [name.text]
    }
    walk(node, MODULE, draftFor(MODULE, 'module'))
    return []
  }

  function readRequire(declarator: Node): boolean {
    const call = declarator.childForFieldName('value')
    if (call?.type !== 'call_expression' || call.childForFieldName('function')?.text !== 'require') return false
    const specifier = stringValue(call.childForFieldName('arguments')?.namedChild(0))
    const pattern = declarator.childForFieldName('name')!
    if (specifier === undefined) return false
    facts.specifiers.add(specifier)
    if (pattern.type === 'identifier') facts.imports.set(pattern.text, { specifier, imported: '*' })
    else {
      for (const part of pattern.namedChildren) {
        const local = part?.childForFieldName('value')?.text ?? part?.text
        const imported = part?.childForFieldName('key')?.text ?? local
        if (local && imported) facts.imports.set(local, { specifier, imported })
      }
    }
    return true
  }

  function readImport(node: Node): void {
    const specifier = stringValue(node.childForFieldName('source'))
    const clause = node.namedChildren.find((child) => child?.type === 'import_clause')
    if (specifier === undefined) return
    facts.specifiers.add(specifier)
    if (!clause) facts.sideEffectImports.push(specifier)
    for (const part of clause?.namedChildren ?? []) {
      if (part?.type === 'identifier') facts.imports.set(part.text, { specifier, imported: 'default' })
      if (part?.type === 'namespace_import') facts.imports.set(part.namedChild(0)!.text, { specifier, imported: '*' })
      if (part?.type !== 'named_imports') continue
      for (const [imported, local] of specifierPairs(part)) facts.imports.set(local, { specifier, imported })
    }
  }

  function readExport(node: Node): void {
    const specifier = stringValue(node.childForFieldName('source'))
    const clause = node.namedChildren.find((child) => child?.type === 'export_clause')
    if (specifier !== undefined) {
      facts.specifiers.add(specifier)
      const namespace = node.namedChildren.find((child) => child?.type === 'namespace_export')
      if (namespace) facts.exports.set(namespace.namedChild(0)!.text, { specifier, imported: '*' })
      else if (!clause) facts.starExports.push(specifier)
    }
    if (clause) {
      for (const [name, exported] of specifierPairs(clause)) {
        facts.exports.set(exported, specifier === undefined ? { local: name } : { specifier, imported: name })
      }
      return
    }
    const isDefault = children(node).some((child) => child.type === 'default')
    const declaration = node.childForFieldName('declaration')
    if (declaration) {
      const decorators = children(node).filter((child) => child.type === 'decorator')
      for (const name of declare(declaration)) {
        for (const decorator of decorators) walk(decorator, name, draftFor(name, 'symbol'))
        facts.exports.set(isDefault ? 'default' : name, { local: name })
      }
      return
    }
    const value = node.childForFieldName('value')
    if (!value) return
    if (value.type === 'identifier') {
      facts.exports.set('default', { local: value.text })
      return
    }
    walk(value, 'default', draftFor('default', 'symbol'))
    facts.exports.set('default', { local: 'default' })
  }

  for (const node of root.namedChildren) {
    if (!node || node.type === 'comment') continue
    if (node.type === 'import_statement') readImport(node)
    else if (node.type === 'export_statement') readExport(node)
    else declare(node)
  }

  for (const [name, draft] of drafts) {
    facts.symbols.set(name, {
      kind: draft.kind,
      fingerprint: createHash('sha256').update(draft.tokens.join('\0')).digest('hex'),
      references: [
        ...draft.names.map((ref): Reference => ({ kind: 'name', ...ref, shadowed: isLocal(draft, ref.name) })),
        ...draft.dynamicImports.map((specifier): Reference => ({ kind: 'dynamic-import', specifier })),
      ],
      ...(draft.parent && { within: draft.parent.name }),
    })
  }
  return facts
}

function isLocal(draft: Draft, name: string): boolean {
  return draft.locals.has(name) || (draft.parent !== undefined && isLocal(draft.parent.draft, name))
}

function boundNames(pattern: Node): string[] {
  if (/^(identifier|shorthand_property_identifier_pattern)$/.test(pattern.type)) return [pattern.text]
  if (pattern.type === 'pair_pattern') return boundNames(pattern.childForFieldName('value')!)
  if (/assignment_pattern$/.test(pattern.type)) return boundNames(pattern.childForFieldName('left')!)
  return pattern.namedChildren.flatMap((child) => (child ? boundNames(child) : []))
}

function specifierPairs(clause: Node): [name: string, alias: string][] {
  return clause.namedChildren.flatMap((part) => {
    const name = part?.childForFieldName('name')?.text
    return name === undefined ? [] : [[name, part?.childForFieldName('alias')?.text ?? name]]
  })
}

function receiverName(statement: Node): string | undefined {
  for (let node: Node | null = statement; node; ) {
    const object = node.childForFieldName('object')
    if (object?.type === 'identifier') return object.text
    node = node.type === 'await_expression' ? node.namedChild(0) : (object ?? node.childForFieldName('function') ?? node.childForFieldName('left'))
  }
  return undefined
}

function endpointName(call: Node, routers: ReadonlySet<string>): string | undefined {
  const callee = call.childForFieldName('function')
  const method = callee?.childForFieldName('property')?.text
  if (callee?.type !== 'member_expression' || !method || !HTTP_METHODS.has(method)) return undefined
  const args = call.childForFieldName('arguments')?.namedChildren.filter((arg) => arg && arg.type !== 'comment') ?? []
  const route = stringValue(args[0])
  if (!route?.startsWith('/') || args.length < 2) return undefined
  const receiver = callee.childForFieldName('object')?.text ?? ''
  if (!FUNCTIONS.has(args.at(-1)!.type) && !ROUTER_NAME.test(receiver) && !routers.has(receiver)) return undefined
  return `${method.toUpperCase()} ${route}`
}
