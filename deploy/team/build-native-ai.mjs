import { stat } from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import { basename, resolve } from 'node:path'

const [, , sourceDirectory, outputFile, ...extra] = process.argv
if (!sourceDirectory || !outputFile || basename(outputFile) !== 'native-ai-runtime.mjs' || extra.length) {
  throw new Error('Usage: node build-native-ai.mjs <pulls.review checkout> <path/to/native-ai-runtime.mjs>')
}

const source = resolve(sourceDirectory)
const output = resolve(outputFile)
const require = createRequire(resolve(source, 'package.json'))
const { build } = require('esbuild')
const result = await build({
  absWorkingDir: source,
  entryPoints: ['packages/core/src/team-ai-runtime.ts'],
  outfile: output,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  minify: true,
  // pi-ai lazily initializes provider modules. Preserve those initializers even
  // when package side-effect annotations would otherwise discard them.
  ignoreAnnotations: true,
  metafile: true,
  legalComments: 'inline',
  logLevel: 'warning',
  banner: {
    js: 'import { createRequire as __nativeRequire } from "node:module"; const require = __nativeRequire(import.meta.url);',
  },
})

const outputs = Object.values(result.metafile.outputs)
if (outputs.length !== 1 || outputs[0].imports.some(entry => !entry.external || !isBuiltin(entry.path)))
  throw new Error('Native AI runtime must be a standalone bundle with only Node built-in imports')

const bundledModules = Object.keys(result.metafile.inputs).length
const { size } = await stat(output)
process.stdout.write(`native-ai-runtime.mjs: ${size} bytes, ${bundledModules} bundled modules\n`)
