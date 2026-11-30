import { readFile } from 'node:fs/promises'

const assetFiles = [
  ['/', 'index.html', 'text/html'],
  ['/dashboard.css', 'dashboard.css', 'text/css'],
  ...['dashboard', 'format', 'orders', 'shifts', 'pricing', 'pricing-view'].map(name =>
    [`/${name}.js`, `${name}.js`, 'text/javascript'] as const
  )
] as const
export const assets = new Map<string, { body: Buffer; type: string }>(await Promise.all(
  assetFiles.map(async ([path, file, type]) => [
    path, { body: await readFile(new URL(`../../src/dashboard/${file}`, import.meta.url)), type }
  ] as const)
))
