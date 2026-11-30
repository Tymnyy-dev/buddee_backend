import { readFile } from 'node:fs/promises'

const assetFiles = [
  ['/', 'index.html', 'text/html'],
  ['/dashboard.css', 'dashboard.css', 'text/css'],
  ...['dashboard', 'format', 'orders', 'order-analytics', 'shifts', 'pricing', 'pricing-view', 'llm-tools'].map(name =>
    [`/${name}.js`, `${name}.js`, 'text/javascript'] as const
  )
] as const
const compiledAssets = ['analytics', 'zone-layout'].map(name =>
  [`/${name}.js`, new URL(`../dashboard/${name}.js`, import.meta.url), 'text/javascript'] as const
)
const assetsWithLocation = [
  ...assetFiles.map(([path, file, type]) =>
    [path, new URL(`../../src/dashboard/${file}`, import.meta.url), type] as const
  ),
  ...compiledAssets
]
export const assets = new Map<string, { body: Buffer; type: string }>(await Promise.all(
  assetsWithLocation.map(async ([path, file, type]) => [
    path, { body: await readFile(file), type }
  ] as const)
))
