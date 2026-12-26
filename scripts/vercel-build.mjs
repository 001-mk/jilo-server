import { rename } from 'node:fs/promises';

// Only change the deployment's installed packages. Replace manifests atomically
// because Bun can hard-link files from its package cache.
async function bundlePackage(name, options) {
  const dir = `node_modules/${name}`;
  const manifest = `${dir}/package.json`;
  const pkg = await Bun.file(manifest).json();
  const result = await Bun.build({ target: 'node', format: 'esm', ...options });
  await Bun.write(`${dir}/vercel.mjs`, result.outputs[0]);
  await Bun.write(`${manifest}.tmp`, JSON.stringify({ ...pkg, main: 'vercel.mjs' }));
  await rename(`${manifest}.tmp`, manifest);
}

// Vercel's Node runtime can disable require(ESM). Keep Nest external so
// Throttler uses the same injection tokens and classes as the application.
await bundlePackage('@nestjs/throttler', {
  entrypoints: ['throttler-entry.mjs'],
  files: {
    'throttler-entry.mjs': `
      import throttler from './node_modules/@nestjs/throttler/dist/index.js';
      export const { Throttle, SkipThrottle, ThrottlerGuard, ThrottlerModule, ThrottlerStorageService } = throttler;
    `,
  },
  packages: 'external',
  plugins: [
    {
      name: 'throttler-esm',
      setup(builder) {
        builder.onLoad({ filter: /\.js$/ }, async ({ path }) => ({
          loader: 'js',
          contents: (await Bun.file(path).text()).replace(
            /const (\w+) = require\("(@nestjs\/(?:common|core))"\);/g,
            'import * as $1 from "$2";',
          ),
        }));
      },
    },
  ],
});

// sanitize-html also requires an ES module (htmlparser2). Bundle its parser.
await bundlePackage('sanitize-html', { entrypoints: ['node_modules/sanitize-html/index.js'] });
