import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { PLUGIN_NAME, PLUGIN_VERSION } from '../src/version.js';

it('reports the name and version in package.json', () => {
  const { name, version } = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { name: string; version: string };
  expect([PLUGIN_NAME, PLUGIN_VERSION]).toEqual([name, version]);
});
