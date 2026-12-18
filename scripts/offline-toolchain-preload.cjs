/**
 * Anti-Astra Mosaic offline / sandboxed toolchain adapter.
 *
 * Vite and Vitest normally launch optional helper processes (esbuild's native
 * service for config bundling / TS transpilation, and `net use` on Windows to
 * probe mapped drives). Some hardened or sandboxed environments block child
 * processes or pipe creation entirely.
 *
 * npm loads this file automatically through `.npmrc` (`node-options`). It
 * probes whether piped child processes are available:
 *   - Normal environment: it does nothing; Vite / Vitest use their stock path.
 *   - Restricted environment: it answers Vite's `net use` probe locally and
 *     routes the tiny esbuild surface Vite needs to the already-installed
 *     TypeScript compiler (`typescript` is a devDependency). No network, no
 *     native binaries and no runtime dependency are added.
 */
'use strict';

const { spawnSync } = require('node:child_process');

function pipedSpawnWorks() {
  try {
    const result = spawnSync(process.execPath, ['-e', '0'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
    return result.status === 0 && !result.error;
  } catch {
    return false;
  }
}

if (!pipedSpawnWorks()) {
  const fs = require('node:fs');
  const path = require('node:path');
  const Module = require('node:module');
  const childProcess = require('node:child_process');

  // -------------------------------------------------------------------------
  // 1. Vite's Windows safe-realpath probe: `exec("net use", cb)`.
  //    Emulate an empty drive map instead of spawning a shell.
  // -------------------------------------------------------------------------
  const originalExec = childProcess.exec;
  if (typeof originalExec === 'function') {
    childProcess.exec = function offlineExec(command, options, callback) {
      if (typeof command === 'string' && command.trim().toLowerCase() === 'net use') {
        const cb = typeof options === 'function' ? options : callback;
        if (typeof cb === 'function') {
          process.nextTick(() => cb(null, '', ''));
        }
        return {
          pid: 0,
          kill() {
            return false;
          },
          on() {
            return this;
          },
          once() {
            return this;
          },
          unref() {
            return this;
          },
          ref() {
            return this;
          },
        };
      }
      return originalExec.apply(this, arguments);
    };
    if (typeof Module.syncBuiltinESMExports === 'function') {
      Module.syncBuiltinESMExports();
    }
  }

  // -------------------------------------------------------------------------
  // 2. Minimal in-process esbuild facade backed by the TypeScript compiler.
  //    Covers Vite's config bundling (build) and TS/JS transforms (transform).
  // -------------------------------------------------------------------------
  let cachedTs = null;
  const loadTypeScript = () => {
    if (!cachedTs) cachedTs = require('typescript');
    return cachedTs;
  };

  const transpile = (code, fileName, format) => {
    const ts = loadTypeScript();
    const result = ts.transpileModule(String(code), {
      fileName,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: format === 'cjs' ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        esModuleInterop: true,
        useDefineForClassFields: true,
        isolatedModules: true,
        sourceMap: false,
        inlineSourceMap: false,
      },
    });
    return result.outputText;
  };

  const loaderOf = (fileName) => {
    const ext = path.extname(fileName).toLowerCase();
    if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'ts';
    if (ext === '.tsx') return 'tsx';
    if (ext === '.jsx') return 'jsx';
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'js';
    return ext.replace('.', '') || 'js';
  };

  const isTypeScriptLike = (loader) =>
    loader === 'ts' || loader === 'tsx' || loader === 'js' || loader === 'jsx';

  const runBuild = (options) => {
    const rawEntries = options && options.entryPoints;
    const entry = Array.isArray(rawEntries)
      ? typeof rawEntries[0] === 'string'
        ? rawEntries[0]
        : rawEntries[0] && rawEntries[0].in
      : rawEntries;
    if (typeof entry !== 'string') {
      throw new Error('anti-astra-mosaic esbuild shim: missing entryPoints');
    }
    const entryPath = path.resolve(entry);
    const source = fs.readFileSync(entryPath, 'utf8');
    const format = options && options.format === 'cjs' ? 'cjs' : 'esm';
    const output = transpile(source, entryPath, format);
    return Promise.resolve({
      outputFiles: [{ path: entryPath, text: output }],
      warnings: [],
      errors: [],
      metafile: {
        inputs: {
          [entryPath]: { bytes: Buffer.byteLength(source), imports: [] },
        },
        outputs: {},
      },
    });
  };

  const runTransform = (input, options) => {
    const fileName = (options && options.sourcefile) || 'input.ts';
    const loader = (options && options.loader) || loaderOf(fileName);
    const code =
      typeof input === 'string'
        ? input
        : Buffer.from(input).toString('utf8');
    if (!isTypeScriptLike(loader)) {
      return { code, map: '', warnings: [] };
    }
    return { code: transpile(code, fileName, 'esm'), map: '', warnings: [] };
  };

  const esbuildShim = {
    version: '0.0.0-anti-astra-mosaic-offline-shim',
    build: async (options) => runBuild(options),
    context: async (options) => ({
      rebuild: async () => runBuild(options),
      watch: async () => undefined,
      serve: async () => ({ host: '127.0.0.1', port: 0 }),
      cancel: async () => undefined,
      dispose: async () => undefined,
    }),
    buildSync: (options) => {
      throw new Error(
        'anti-astra-mosaic esbuild shim: buildSync is not supported (use async build).',
      );
    },
    transform: async (input, options) => runTransform(input, options),
    transformSync: (input, options) => runTransform(input, options),
    formatMessages: async () => [],
    formatMessagesSync: () => [],
    analyzeMetafile: async () => '',
    analyzeMetafileSync: () => '',
    stop: async () => undefined,
  };

  const originalLoad = Module._load;
  Module._load = function offlineLoad(request, parent, isMain) {
    if (request === 'esbuild') return esbuildShim;
    return originalLoad.apply(this, arguments);
  };

  // ESM `import ... from 'esbuild'` bypasses Module._load in some Node
  // versions, so also plant the facade in the CJS module cache before Vite
  // imports it. Named exports are read from this exports object.
  const installFacade = (resolvedPath) => {
    try {
      const fake = new Module(resolvedPath);
      fake.filename = resolvedPath;
      fake.path = path.dirname(resolvedPath);
      fake.loaded = true;
      fake.exports = esbuildShim;
      require.cache[resolvedPath] = fake;
    } catch {
      /* best effort: Module._load hook still covers require() callers */
    }
  };
  const projectRoot = process.cwd();
  const candidates = [
    path.join(projectRoot, 'node_modules', 'esbuild', 'lib', 'main.js'),
    path.join(projectRoot, 'node_modules', 'vitest', 'node_modules', 'esbuild', 'lib', 'main.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) installFacade(candidate);
  }
}
