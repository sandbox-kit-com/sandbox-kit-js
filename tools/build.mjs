// Builds dist/: ES modules with types (tsc), and one file per kit for <script> (esbuild), which
// defines the global SandboxKit.
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
rmSync('dist', { recursive: true, force: true });
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc'], { stdio: 'inherit' });
await build({
  entryPoints: ['src/iot/index.ts'], outfile: 'dist/sandbox-kit-iot.js', bundle: true, format: 'iife', globalName: 'SandboxKit',
  target: 'es2018', banner: { js: `// sandbox-kit ${version} (iot) | MIT | https://github.com/sandbox-kit-com/sandbox-kit-js` },
});
