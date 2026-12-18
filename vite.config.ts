import { defineConfig } from 'vitest/config';
import ts from 'typescript';

/**
 * TypeScript-only transform plugin. It lets the project build with Vite's own
 * esbuild integration disabled, which keeps the toolchain 100% pure-JS and
 * usable in offline / sandboxed environments where spawning native binaries
 * is restricted.
 */
function typescriptOnlyTransform() {
  return {
    name: 'anti-astra-mosaic-typescript-transform',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      const cleanId = id.split('?')[0] ?? id;
      if (!cleanId.endsWith('.ts') || cleanId.includes('node_modules')) {
        return null;
      }
      const output = ts.transpileModule(code, {
        fileName: cleanId,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          useDefineForClassFields: true,
          isolatedModules: true,
          sourceMap: false,
        },
      });
      return { code: output.outputText, map: null };
    },
  };
}

// Zero-dependency Vite configuration. `base: './'` keeps the production build
// deployable from any static sub-path (GitHub Pages, an air-gapped share, etc.).
export default defineConfig({
  base: './',
  esbuild: false,
  optimizeDeps: {
    noDiscovery: true,
    include: [],
  },
  plugins: [typescriptOnlyTransform()],
  resolve: {
    preserveSymlinks: true,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.spec.ts'],
    pool: 'threads',
    poolOptions: {
      threads: {
        singleThread: true,
      },
    },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
    minify: false,
    cssMinify: false,
  },
});
