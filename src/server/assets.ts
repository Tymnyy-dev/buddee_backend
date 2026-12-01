import {readFile} from 'node:fs/promises';

const ASSET_FILES = [
  ['/', 'index.html', 'text/html'],
  ['/dashboard.css', 'dashboard.css', 'text/css'],
] as const;
const compiledAssets = [
  'analytics',
  'dashboard',
  'format',
  'llm-tools',
  'order-analytics',
  'orders',
  'pricing',
  'pricing-view',
  'shifts',
  'zone-layout',
].map(
  (name) =>
    [
      `/${name}.js`,
      new URL(`../dashboard/${name}.js`, import.meta.url),
      'text/javascript',
    ] as const,
);
const assetsWithLocation = [
  ...ASSET_FILES.map(
    ([path, file, type]) =>
      [
        path,
        new URL(`../../src/dashboard/${file}`, import.meta.url),
        type,
      ] as const,
  ),
  ...compiledAssets,
];

/** Dashboard files indexed by their public request path. */
export const assets = new Map<string, {body: Buffer; type: string}>(
  await Promise.all(
    assetsWithLocation.map(
      async ([path, file, type]) =>
        [path, {body: await readFile(file), type}] as const,
    ),
  ),
);
