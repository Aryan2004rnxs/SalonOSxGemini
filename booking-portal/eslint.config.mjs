import next from 'eslint-config-next';

/**
 * ESLint 9 flat config.
 *
 * Next 16 removed the `next lint` command, so linting runs through the ESLint CLI
 * (`eslint .`). eslint-config-next v16 already exports a flat config array, so it is
 * spread directly — no FlatCompat shim, which chokes on it.
 */
const config = [
  {
    ignores: [
      '.next/**',
      'node_modules/**',
      // Static HTML prototypes kept for design reference; not application code.
      'design-demos/**',
      'next-env.d.ts',
    ],
  },
  ...next,
];

export default config;
