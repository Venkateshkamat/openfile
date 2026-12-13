// @ts-check
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const mediaDir = path.join(__dirname, 'dist', 'media');

function copyCss() {
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'src', 'webview', 'panel.css'), path.join(mediaDir, 'panel.css'));
}

/** @type {import('esbuild').Plugin} */
const watchLogPlugin = {
  name: 'watch-log',
  setup(build) {
    build.onStart(() => console.log('[watch] build started'));
    build.onEnd((result) => {
      for (const e of result.errors) console.error(`ERROR: ${e.text}`);
      copyCss();
      console.log('[watch] build finished');
    });
  },
};

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
  plugins: watch ? [watchLogPlugin] : [],
};

async function main() {
  // Start from a clean dist/ so stale files (old source maps) never reach the .vsix.
  if (!watch) fs.rmSync(path.join(__dirname, 'dist'), { recursive: true, force: true });
  const extCtx = await esbuild.context({
    ...common,
    entryPoints: ['src/extension.ts'],
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    outfile: 'dist/extension.js',
    external: ['vscode'],
  });
  const webCtx = await esbuild.context({
    ...common,
    entryPoints: ['src/webview/panel.ts'],
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    outfile: 'dist/media/panel.js',
  });
  copyCss();
  if (watch) {
    await Promise.all([extCtx.watch(), webCtx.watch()]);
  } else {
    await Promise.all([extCtx.rebuild(), webCtx.rebuild()]);
    await Promise.all([extCtx.dispose(), webCtx.dispose()]);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
