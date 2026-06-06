import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  // `rxjs` is always present transitively via `@nestjs/common`; keeping it bundled inlined ~430 KB into dist
  // and risks dual-instance issues when the app's rxjs and ours drift (operators duck-type Observable, but
  // any `instanceof` check downstream would split). Declared as a peer in package.json to match.
  external: ['rxjs', '@nestjs/core'],
});
