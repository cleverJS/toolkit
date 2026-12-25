#!/usr/bin/env node
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { name: packageName, exports: entries } = require('../package.json')

const specifiers = Object.keys(entries)
  .filter((subpath) => !subpath.endsWith('.json'))
  .map((subpath) => packageName + subpath.slice(1))

const failures = specifiers.length > 0 ? [] : ['package.json lists no JS entries']

for (const specifier of specifiers) {
  const required = Object.keys(require(specifier))
  const imported = new Set(Object.keys(await import(specifier)))
  const missing = required.filter((name) => !imported.has(name))

  if (required.length === 0) {
    failures.push(`${specifier}: require() gives no names`)
  }
  if (missing.length > 0) {
    failures.push(`${specifier}: ${missing.length} of ${required.length} names cannot be imported from ESM: ${missing.join(', ')}`)
  }

  const mark = required.length > 0 && missing.length === 0 ? '✓' : '✖'
  console.log(`  ${mark} ${specifier.padEnd(28)} ${required.length - missing.length}/${required.length} names`)
}

if (failures.length > 0) {
  console.error('\n✖ Named imports from ESM are broken:\n')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}

console.log('\n✓ Every name that require() gives can be imported from ESM.')
