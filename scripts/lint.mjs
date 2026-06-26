import { builtinModules, createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { ESLint } from 'eslint'

const require = createRequire(import.meta.url)
const semver = require('semver')
const ts = require('typescript')

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageJsonPath = path.join(rootDir, 'package.json')
const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8'))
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

await runCheck('package imports resolve from declared dependencies', async () => {
  const sourceFiles = [
    ...(await findFiles(path.join(rootDir, 'eslints'), (filePath) =>
      filePath.endsWith('.mjs'),
    )),
    ...(await findFiles(path.join(rootDir, '.declarations'), (filePath) =>
      filePath.endsWith('.ts'),
    )),
  ]

  for (const filePath of sourceFiles) {
    const sourceText = await fs.readFile(filePath, 'utf8')
    const imports = collectImports(filePath, sourceText)
    const fileRequire = createRequire(pathToFileURL(filePath))

    for (const specifier of imports) {
      if (isLocalSpecifier(specifier) || builtinPackageNames.has(specifier)) {
        continue
      }

      const packageName = getPackageName(specifier)
      if (packageName === packageJson.name) {
        continue
      }

      if (!declaredPackages.has(packageName)) {
        fail(
          filePath,
          `"${specifier}" is imported but "${packageName}" is not declared in package.json`,
        )
        continue
      }

      try {
        fileRequire.resolve(specifier)
      } catch (error) {
        fail(filePath, `"${specifier}" is declared but does not resolve: ${error.message}`)
      }
    }
  }
})

await runCheck('declared package peer dependencies are compatible', async () => {
  for (const packageName of Object.keys(dependencySpecs).sort()) {
    const installedPackage = await readInstalledPackage(packageName)
    if (!installedPackage) {
      continue
    }

    const peerDependencies = installedPackage.manifest.peerDependencies ?? {}
    const peerDependenciesMeta = installedPackage.manifest.peerDependenciesMeta ?? {}

    for (const [peerName, peerRange] of Object.entries(peerDependencies).sort()) {
      const peerIsOptional = peerDependenciesMeta[peerName]?.optional === true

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

      if (!semver.satisfies(peerVersion, peerRange, { includePrerelease: true })) {
        fail(
          packageJsonPath,
          `${formatPackage(installedPackage.manifest)} requires peer ${peerName}@${peerRange}, but ${formatPackage(installedPeer.manifest)} is installed`,
        )
      }
    }
  }
})

await runCheck('tsconfigs parse and point at existing configs', async () => {
  const configFiles = await findFiles(path.join(rootDir, 'tsconfigs'), (filePath) =>
    path.basename(filePath).startsWith('tsconfig') && filePath.endsWith('.json'),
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

await runCheck('eslint configs load through ESLint', async () => {
  const configFiles = await findFiles(path.join(rootDir, 'eslints'), (filePath) =>
    filePath.endsWith('.mjs'),
  )
  const fixtureDir = await createEslintFixtureDir()

  try {
    for (const configPath of configFiles) {
      const moduleUrl = pathToFileURL(configPath).href
      const importedConfig = await import(moduleUrl)

      if (importedConfig.default == null) {
        fail(configPath, 'config must have a default export')
        continue
      }

      const config = importedConfig.default
      if (!Array.isArray(config) && typeof config !== 'object') {
        fail(configPath, 'default export must be an ESLint flat config object or array')
        continue
      }

      const fixture = getLintFixture(configPath, fixtureDir)
      const eslint = new ESLint({
        cwd: fixtureDir,
        overrideConfigFile: configPath,
        overrideConfig: getFixtureOverrideConfig(fixtureDir),
      })

      await eslint.calculateConfigForFile(fixture.filePath)
      const results = await eslint.lintText(fixture.sourceText, {
        filePath: fixture.filePath,
      })
      const messages = results.flatMap((result) => result.messages)

      if (messages.length > 0) {
        fail(
          configPath,
          `fixture lint failed for ${relativePath(fixture.filePath, fixtureDir)}: ${messages.map(formatLintMessage).join('; ')}`,
        )
      }
    }
  } finally {
    await fs.rm(fixtureDir, { recursive: true, force: true })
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

async function createEslintFixtureDir() {
  const fixtureDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wtf-devconfigs-lint-'))
  const srcDir = path.join(fixtureDir, 'src')
  const reactDir = path.join(fixtureDir, 'node_modules/react')
  await fs.mkdir(srcDir, { recursive: true })
  await fs.mkdir(reactDir, { recursive: true })
  await fs.writeFile(
    path.join(reactDir, 'package.json'),
    JSON.stringify({ name: 'react', version: '19.0.0', main: 'index.js' }, null, 2),
  )
  await fs.writeFile(path.join(reactDir, 'index.js'), "module.exports = { version: '19.0.0' }\n")

  await fs.writeFile(
    path.join(fixtureDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          allowJs: true,
          jsx: 'react-jsx',
          module: 'ESNext',
          moduleResolution: 'bundler',
          noEmit: true,
          strict: true,
          target: 'ES2020',
        },
        include: ['src/**/*'],
      },
      null,
      2,
    ),
  )
  await fs.writeFile(
    path.join(fixtureDir, 'tsconfig.node.json'),
    JSON.stringify(
      {
        compilerOptions: {
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          noEmit: true,
          strict: true,
          target: 'ES2020',
        },
        include: ['src/**/*'],
      },
      null,
      2,
    ),
  )
  await fs.writeFile(
    path.join(srcDir, 'react-shim.d.ts'),
    [
      'declare namespace JSX {',
      '  type Element = { readonly __jsxElement?: unique symbol }',
      '  interface IntrinsicElements {',
      '    main: { children?: unknown }',
      '  }',
      '}',
      "declare module 'react/jsx-runtime' {",
      '  export function jsx(type: unknown, props: unknown, key?: unknown): JSX.Element',
      '  export function jsxs(type: unknown, props: unknown, key?: unknown): JSX.Element',
      '  export const Fragment: unique symbol',
      '}',
      '',
    ].join('\n'),
  )

  for (const fixture of Object.values(getLintFixtures(fixtureDir))) {
    await fs.writeFile(fixture.filePath, fixture.sourceText)
  }

  return fixtureDir
}

function collectImports(filePath, sourceText) {
  const scriptKind = filePath.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  )
  const imports = new Set()

  visit(sourceFile)
  return imports

  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      imports.add(node.moduleSpecifier.text)
    }

    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      imports.add(node.argument.literal.text)
    }

    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      imports.add(node.arguments[0].text)
    }

    ts.forEachChild(node, visit)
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
    fail(packageJsonPath, `could not read installed package "${packageName}": ${error.message}`)
    packageManifestCache.set(packageName, null)
    return null
  }
}

async function readPackageJson(packageName) {
  const resolvedPackageJsonPath = await resolvePackageJsonPath(packageName)
  const manifest = JSON.parse(await fs.readFile(resolvedPackageJsonPath, 'utf8'))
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

  const extendedConfigs = Array.isArray(extendsValue) ? extendsValue : [extendsValue]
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
    return createRequire(pathToFileURL(fromPath)).resolve(specifier)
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

function fail(filePath, message) {
  failures.push({ filePath, message })
}

function formatPackage(manifest) {
  return `${manifest.name}@${manifest.version}`
}

function formatLintMessage(message) {
  const ruleId = message.ruleId ?? 'fatal'
  const location =
    message.line != null && message.column != null
      ? `${message.line}:${message.column}`
      : 'unknown location'
  return `${ruleId} at ${location}: ${message.message}`
}

function getFixtureOverrideConfig(fixtureDir) {
  return {
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.json', './tsconfig.node.json'],
        tsconfigRootDir: fixtureDir,
      },
    },
  }
}

function getLintFixture(configPath, fixtureDir) {
  const fixtures = getLintFixtures(fixtureDir)
  return path.basename(configPath).includes('vite') ? fixtures.viteReact : fixtures.typescript
}

function getLintFixtures(fixtureDir) {
  return {
    typescript: {
      filePath: path.join(fixtureDir, 'src/index.ts'),
      sourceText: 'export const value = 1\n',
    },
    viteReact: {
      filePath: path.join(fixtureDir, 'src/App.tsx'),
      sourceText: 'export function App() { return <main>Hello</main> }\n',
    },
  }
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
