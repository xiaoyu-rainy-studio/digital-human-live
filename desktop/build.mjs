import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const appDir = path.dirname(fileURLToPath(import.meta.url))

await build({
  entryPoints: [path.resolve(appDir, '../server/src/desktop.ts')],
  outfile: path.join(appDir, 'dist-app/server.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  packages: 'external',
  banner: { js: "const moduleUrl = require('node:url').pathToFileURL(__filename).href" },
  define: { 'import.meta.url': 'moduleUrl' },
})
