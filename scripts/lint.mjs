import { builtinModules, createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const semver = require('semver')
const ts = require('typescript')

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageJsonPath = path.join(rootDir, 'package.json')
const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8'))
const oxlintBin = path.join(rootDir, 'node_modules/.bin/oxlint')
const checks = []
const failures = []

const dependencySpecs = {
  ...packageJson.dependencies,
  ...packageJson.devDependencies,
  ...packageJson.peerDependencies,
  ...packageJson.optionalDependencies,
}
const declaredPackages = new Set(Object.keys(dependencySpecs))
const packageManifestCache = new Map()

const builtinPackageNames = new Set([
  ...builtinModules,
  ...builtinModules.map((moduleName) => `node:${moduleName}`),
])

const presetPaths = await findFiles(path.join(rootDir, 'oxlints'), (filePath) =>
  filePath.endsWith('.json'),
)
const presets = []
for (const presetPath of presetPaths) {
  try {
    presets.push({
      path: presetPath,
      name: path.basename(presetPath, '.json'),
      config: JSON.parse(await fs.readFile(presetPath, 'utf8')),
    })
  } catch (error) {
    fail(presetPath, `preset is not valid JSON: ${error.message}`)
  }
}

// eslint-plugin-n only imports `eslint` for types, and oxlint runs jsPlugins
// without ESLint, so a jsPlugin's eslint peer does not need to be installed.
const jsPluginPackages = new Set(
  presets.flatMap((preset) =>
    (preset.config.jsPlugins ?? []).map(jsPluginSpecifier),
  ),
)
const peersNotNeededForJsPlugins = new Set(['eslint'])

await runCheck('preset jsPlugins are runtime dependencies', async () => {
  for (const preset of presets) {
    for (const plugin of preset.config.jsPlugins ?? []) {
      const specifier = jsPluginSpecifier(plugin)
      if (isLocalSpecifier(specifier) || builtinPackageNames.has(specifier)) {
        continue
      }

      // oxlint resolves jsPlugins from the preset file, so consumers never
      // declare them: they must ship as dependencies of this package.
      const packageName = getPackageName(specifier)
      if (!packageJson.dependencies?.[packageName]) {
        fail(
          preset.path,
          `jsPlugin "${specifier}" must be declared in "dependencies" of package.json`,
        )
        continue
      }

      try {
        createRequire(preset.path).resolve(specifier)
      } catch (error) {
        fail(
          preset.path,
          `jsPlugin "${specifier}" does not resolve: ${error.message}`,
        )
      }
    }
  }
})

await runCheck(
  'declared package peer dependencies are compatible',
  async () => {
    for (const packageName of Object.keys(dependencySpecs).sort()) {
      const installedPackage = await readInstalledPackage(packageName)
      if (!installedPackage) {
        continue
      }

      const peerDependencies = installedPackage.manifest.peerDependencies ?? {}
      const peerDependenciesMeta =
        installedPackage.manifest.peerDependenciesMeta ?? {}

      for (const [peerName, peerRange] of Object.entries(
        peerDependencies,
      ).sort()) {
        const peerIsOptional = peerDependenciesMeta[peerName]?.optional === true
        if (
          jsPluginPackages.has(packageName) &&
          peersNotNeededForJsPlugins.has(peerName)
        ) {
          continue
        }

        if (!declaredPackages.has(peerName)) {
          if (!peerIsOptional) {
            fail(
              packageJsonPath,
              `${formatPackage(installedPackage.manifest)} requires peer ${peerName}@${peerRange}, but "${peerName}" is not declared`,
            )
          }
          continue
        }

        const installedPeer = await readInstalledPackage(peerName)
        if (!installedPeer) {
          continue
        }

        const peerVersion = installedPeer.manifest.version
        if (!semver.valid(peerVersion)) {
          fail(
            installedPeer.packageJsonPath,
            `${peerName} has a non-semver version "${peerVersion}"`,
          )
          continue
        }

        if (
          !semver.satisfies(peerVersion, peerRange, { includePrerelease: true })
        ) {
          fail(
            packageJsonPath,
            `${formatPackage(installedPackage.manifest)} requires peer ${peerName}@${peerRange}, but ${formatPackage(installedPeer.manifest)} is installed`,
          )
        }
      }
    }
  },
)

await runCheck('tsconfigs parse and point at existing configs', async () => {
  const configFiles = await findFiles(
    path.join(rootDir, 'tsconfigs'),
    (filePath) =>
      path.basename(filePath).startsWith('tsconfig') &&
      filePath.endsWith('.json'),
  )

  for (const configPath of configFiles) {
    const configText = await fs.readFile(configPath, 'utf8')
    const parsedJson = ts.parseConfigFileTextToJson(configPath, configText)

    if (parsedJson.error) {
      fail(configPath, formatDiagnostic(parsedJson.error))
      continue
    }

    const config = parsedJson.config
    const compilerOptions = ts.convertCompilerOptionsFromJson(
      config.compilerOptions ?? {},
      path.dirname(configPath),
      configPath,
    )

    for (const diagnostic of compilerOptions.errors) {
      fail(configPath, formatDiagnostic(diagnostic))
    }

    checkExtends(configPath, config.extends)
    checkReferences(configPath, config.references)
  }
})

await runCheck('oxlint presets lint fixture projects', async () => {
  if (presets.length === 0) {
    fail(rootDir, 'no presets found in oxlints/')
  }

  for (const preset of presets) {
    const fixture = getFixture(preset.name)
    const fixtureDir = await createFixtureProject(preset, fixture)

    try {
      const clean = runOxlint(fixtureDir, fixture.cleanFiles)
      if (clean.error) {
        fail(preset.path, `clean fixture: ${clean.error}`)
      } else if (clean.diagnostics.length > 0) {
        fail(
          preset.path,
          `clean fixture should pass but reported: ${clean.diagnostics.map(formatDiagnosticEntry).join('; ')}`,
        )
      }

      const bad = runOxlint(fixtureDir, [fixture.badFile])
      if (bad.error) {
        fail(preset.path, `bad fixture: ${bad.error}`)
        continue
      }

      const reported = new Set(
        bad.diagnostics.map((diagnostic) => diagnostic.code),
      )
      for (const code of fixture.expectedBadCodes) {
        if (!reported.has(code)) {
          fail(
            preset.path,
            `bad fixture did not report ${code}; got: ${[...reported].sort().join(', ') || 'nothing'}`,
          )
        }
      }
      if (bad.status === 0) {
        fail(preset.path, 'bad fixture should make oxlint exit non-zero')
      }
    } finally {
      await fs.rm(fixtureDir, { recursive: true, force: true })
    }
  }
})

if (failures.length > 0) {
  console.error('Config lint failed:')
  for (const failure of failures) {
    console.error(`- ${relativePath(failure.filePath)}: ${failure.message}`)
  }
  process.exitCode = 1
} else {
  console.log(`Config lint passed (${checks.length} checks).`)
}

async function runCheck(name, check) {
  checks.push(name)
  try {
    await check()
  } catch (error) {
    fail(rootDir, `${name}: ${error.stack ?? error.message}`)
  }
}

async function findFiles(dirPath, predicate) {
  if (!existsSync(dirPath)) {
    return []
  }

  const found = []
  const entries = await fs.readdir(dirPath, { withFileTypes: true })

  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      found.push(...(await findFiles(entryPath, predicate)))
    } else if (entry.isFile() && predicate(entryPath)) {
      found.push(entryPath)
    }
  }

  return found.sort()
}

function runOxlint(fixtureDir, files) {
  const result = spawnSync(
    oxlintBin,
    ['--type-aware', '--type-check', '--format', 'json', ...files],
    { cwd: fixtureDir, encoding: 'utf8', timeout: 120_000 },
  )

  if (result.error) {
    return { error: result.error.message }
  }
  if (result.signal) {
    return {
      error: `oxlint was killed by ${result.signal}: ${result.stderr.trim()}`,
    }
  }

  const jsonStart = result.stdout.indexOf('{')
  try {
    const output = JSON.parse(result.stdout.slice(jsonStart))
    return { status: result.status, diagnostics: output.diagnostics }
  } catch {
    return {
      error: `oxlint exited ${result.status} without JSON output: ${(result.stderr || result.stdout).trim()}`,
    }
  }
}

// Builds a project laid out the way a pnpm consumer's is: a real node_modules
// directory with one link per package, the preset reached through
// node_modules/wtf-devconfigs. Do not replace node_modules with a single
// symlink to this repo's node_modules: tsgolint 7.0.2009 then grows without
// bound (16GB+) even on a one-file project.
async function createFixtureProject(preset, fixture) {
  const fixtureDir = await fs.mkdtemp(
    path.join(os.tmpdir(), `wtf-devconfigs-${preset.name}-`),
  )
  const nodeModules = path.join(fixtureDir, 'node_modules')
  await fs.mkdir(path.join(nodeModules, '.bin'), { recursive: true })

  await fs.symlink(rootDir, path.join(nodeModules, 'wtf-devconfigs'), 'dir')
  await linkPackage(nodeModules, 'oxlint-tsgolint')
  await fs.symlink(
    await fs.realpath(path.join(rootDir, 'node_modules/.bin/tsgolint')),
    path.join(nodeModules, '.bin/tsgolint'),
  )
  for (const packageName of fixture.linkedPackages) {
    await linkPackage(nodeModules, packageName)
  }

  const files = {
    '.gitignore': 'node_modules\n',
    '.oxlintrc.json': JSON.stringify(
      {
        extends: [`./node_modules/wtf-devconfigs/oxlints/${preset.name}.json`],
      },
      null,
      2,
    ),
    'package.json': JSON.stringify(
      {
        name: `fixture-${preset.name}`,
        version: '0.0.0',
        private: true,
        type: 'module',
        engines: { node: '>=24' },
        dependencies: fixture.dependencies,
      },
      null,
      2,
    ),
    'tsconfig.json': JSON.stringify(fixture.tsconfig, null, 2),
    ...fixture.files,
  }

  for (const [relativeFile, content] of Object.entries(files)) {
    const filePath = path.join(fixtureDir, relativeFile)
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(
      filePath,
      content.endsWith('\n') ? content : `${content}\n`,
    )
  }

  return fixtureDir
}

async function linkPackage(nodeModules, packageName) {
  const target = path.join(nodeModules, packageName)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.symlink(
    await fs.realpath(path.join(rootDir, 'node_modules', packageName)),
    target,
    'dir',
  )
}

function getFixture(presetName) {
  if (presetName === 'vite-react') {
    return {
      linkedPackages: [],
      dependencies: { react: '19.0.0' },
      tsconfig: {
        compilerOptions: {
          jsx: 'react-jsx',
          lib: ['ES2022', 'DOM'],
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          strict: true,
          target: 'ES2022',
          types: [],
        },
        include: ['src'],
      },
      files: {
        'node_modules/react/package.json': JSON.stringify({
          name: 'react',
          version: '19.0.0',
          types: 'index.d.ts',
        }),
        'node_modules/react/index.d.ts': [
          'export function useState<T>(initial: T): [T, (next: T) => void]',
          'export function useEffect(effect: () => void, deps?: unknown[]): void',
        ].join('\n'),
        'node_modules/react/jsx-runtime.d.ts': [
          'export namespace JSX {',
          '  type Element = { readonly __jsxElement?: unique symbol }',
          '  interface IntrinsicElements {',
          '    main: { children?: unknown }',
          '  }',
          '}',
          'export function jsx(type: unknown, props: unknown, key?: unknown): JSX.Element',
          'export function jsxs(type: unknown, props: unknown, key?: unknown): JSX.Element',
          'export const Fragment: unique symbol',
        ].join('\n'),
        'src/App.tsx': [
          "import { useState } from 'react'",
          '',
          'export function App() {',
          '  const [count] = useState(0)',
          "  const title: HTMLElement | null = document.querySelector('h1')",
          '  return (',
          '    <main>',
          '      {count}',
          '      {title?.id}',
          '    </main>',
          '  )',
          '}',
        ].join('\n'),
        'src/Bad.tsx': [
          "import { useState } from 'react'",
          '',
          'async function save(): Promise<void> {',
          '  await Promise.resolve()',
          '}',
          '',
          'export function Bad({ flag, value }: { flag: boolean; value: any }) {',
          '  if (flag) {',
          '    useState(0)',
          '  }',
          '  save()',
          '  return <main>{String(value)}</main>',
          '}',
        ].join('\n'),
      },
      cleanFiles: ['src/App.tsx'],
      badFile: 'src/Bad.tsx',
      expectedBadCodes: [
        'typescript(no-floating-promises)',
        'typescript(no-explicit-any)',
        'react-hooks(rules-of-hooks)',
      ],
    }
  }

  return {
    linkedPackages: ['@types/node'],
    dependencies: {},
    tsconfig: {
      compilerOptions: {
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        noEmit: true,
        strict: true,
        target: 'ES2024',
        types: ['node'],
      },
      include: ['src'],
    },
    files: {
      // Present in node_modules (as shamefullyHoist would leave it) but not
      // declared in package.json: only n/no-extraneous-import catches this.
      'node_modules/hoisted-only/package.json': JSON.stringify({
        name: 'hoisted-only',
        version: '1.0.0',
        type: 'module',
        exports: { types: './index.d.ts', default: './index.js' },
      }),
      'node_modules/hoisted-only/index.js': 'export const value = 1',
      'node_modules/hoisted-only/index.d.ts':
        'export declare const value: number',
      'src/index.ts': [
        "import { readFile } from 'node:fs/promises'",
        '',
        'export async function load(file: string): Promise<string> {',
        "  return readFile(file, 'utf8')",
        '}',
      ].join('\n'),
      'src/bad.ts': [
        "import { value as hoisted } from 'hoisted-only'",
        '',
        'async function save(): Promise<void> {',
        '  await Promise.resolve()',
        '}',
        '',
        'export function run(input: any): number {',
        '  save()',
        '  return hoisted + Number(input)',
        '}',
      ].join('\n'),
    },
    cleanFiles: ['src/index.ts'],
    badFile: 'src/bad.ts',
    expectedBadCodes: [
      'typescript(no-floating-promises)',
      'typescript(no-explicit-any)',
      'n(no-extraneous-import)',
    ],
  }
}

async function readInstalledPackage(packageName) {
  if (packageManifestCache.has(packageName)) {
    return packageManifestCache.get(packageName)
  }

  try {
    const installedPackage = await readPackageJson(packageName)
    packageManifestCache.set(packageName, installedPackage)
    return installedPackage
  } catch (error) {
    fail(
      packageJsonPath,
      `could not read installed package "${packageName}": ${error.message}`,
    )
    packageManifestCache.set(packageName, null)
    return null
  }
}

async function readPackageJson(packageName) {
  const resolvedPackageJsonPath = await resolvePackageJsonPath(packageName)
  const manifest = JSON.parse(
    await fs.readFile(resolvedPackageJsonPath, 'utf8'),
  )
  return {
    manifest,
    packageJsonPath: resolvedPackageJsonPath,
  }
}

async function resolvePackageJsonPath(packageName) {
  const packageRequire = createRequire(packageJsonPath)

  try {
    return packageRequire.resolve(`${packageName}/package.json`)
  } catch {
    // Some packages do not export package.json. Resolve their entrypoint and
    // walk upward to the owning package manifest instead.
  }

  const entryPath = packageRequire.resolve(packageName)
  const foundPackageJsonPath = await findNearestPackageJson(
    path.dirname(entryPath),
    packageName,
  )

  if (!foundPackageJsonPath) {
    throw new Error(`could not locate package.json from ${entryPath}`)
  }

  return foundPackageJsonPath
}

async function findNearestPackageJson(fromDir, packageName) {
  let currentDir = fromDir

  while (true) {
    const candidate = path.join(currentDir, 'package.json')
    if (existsSync(candidate)) {
      const manifest = JSON.parse(await fs.readFile(candidate, 'utf8'))
      if (manifest.name === packageName) {
        return candidate
      }
    }

    const parentDir = path.dirname(currentDir)
    if (parentDir === currentDir) {
      return null
    }
    currentDir = parentDir
  }
}

function checkExtends(configPath, extendsValue) {
  if (extendsValue == null) {
    return
  }

  const extendedConfigs = Array.isArray(extendsValue)
    ? extendsValue
    : [extendsValue]
  for (const extendedConfig of extendedConfigs) {
    if (typeof extendedConfig !== 'string') {
      fail(configPath, '"extends" entries must be strings')
      continue
    }

    if (!isLocalSpecifier(extendedConfig)) {
      const packageName = getPackageName(extendedConfig)
      if (!declaredPackages.has(packageName)) {
        fail(
          configPath,
          `"extends" uses "${extendedConfig}" but "${packageName}" is not declared in package.json`,
        )
      }
    }

    if (!resolveConfigSpecifier(configPath, extendedConfig)) {
      fail(configPath, `"extends" target does not resolve: ${extendedConfig}`)
    }
  }
}

function checkReferences(configPath, references) {
  if (references == null) {
    return
  }

  if (!Array.isArray(references)) {
    fail(configPath, '"references" must be an array when present')
    return
  }

  for (const reference of references) {
    if (typeof reference?.path !== 'string') {
      fail(configPath, 'each project reference must have a string "path"')
      continue
    }

    const resolvedReference = resolveLocalConfigPath(
      path.dirname(configPath),
      reference.path,
    )
    if (!resolvedReference) {
      fail(configPath, `"references" target does not exist: ${reference.path}`)
    }
  }
}

function resolveConfigSpecifier(fromPath, specifier) {
  if (isLocalSpecifier(specifier)) {
    return resolveLocalConfigPath(path.dirname(fromPath), specifier)
  }

  try {
    return createRequire(fromPath).resolve(specifier)
  } catch {
    return null
  }
}

function resolveLocalConfigPath(baseDir, specifier) {
  const resolved = path.resolve(baseDir, specifier)
  const candidates = [
    resolved,
    `${resolved}.json`,
    path.join(resolved, 'tsconfig.json'),
  ]

  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

function formatDiagnostic(diagnostic) {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
}

function formatDiagnosticEntry(diagnostic) {
  const span = diagnostic.labels?.[0]?.span
  const location = span ? `${span.line}:${span.column}` : 'unknown location'
  return `${diagnostic.code} at ${diagnostic.filename}:${location}: ${diagnostic.message}`
}

function fail(filePath, message) {
  failures.push({ filePath, message })
}

function formatPackage(manifest) {
  return `${manifest.name}@${manifest.version}`
}

function jsPluginSpecifier(plugin) {
  return typeof plugin === 'string' ? plugin : plugin.specifier
}

function getPackageName(specifier) {
  const [first, second] = specifier.split('/')
  return first.startsWith('@') ? `${first}/${second}` : first
}

function isLocalSpecifier(specifier) {
  return (
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('file:')
  )
}

function relativePath(filePath, fromDir = rootDir) {
  return path.relative(fromDir, filePath) || '.'
}
