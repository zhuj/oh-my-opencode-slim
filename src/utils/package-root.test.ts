import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTmpDir, removeTmpDir } from '../test-utils';
import { findOwnedPackageJson } from './package-root';

let tempDir: string;

beforeEach(() => {
  tempDir = createTmpDir('omos-package-root-');
});

afterEach(() => {
  removeTmpDir(tempDir);
});

function writeManifest(content: string): string {
  const manifestPath = path.join(tempDir, 'package.json');
  fs.writeFileSync(manifestPath, content);
  fs.mkdirSync(path.join(tempDir, 'dist'), { recursive: true });
  return manifestPath;
}

describe('findOwnedPackageJson', () => {
  test('finds the owned manifest above the running file', () => {
    const manifestPath = writeManifest(
      JSON.stringify({ name: 'oh-my-opencode-slim', version: '1.2.3' }),
    );

    expect(
      findOwnedPackageJson(
        path.join(tempDir, 'dist', 'index.js'),
        'oh-my-opencode-slim',
      ),
    ).toEqual({ path: manifestPath, version: '1.2.3' });
  });

  test('finds the owned manifest when it starts with a UTF-8 BOM', () => {
    const manifestPath = writeManifest(
      `\uFEFF${JSON.stringify({
        name: 'oh-my-opencode-slim',
        version: '1.2.3',
      })}`,
    );

    expect(
      findOwnedPackageJson(
        path.join(tempDir, 'dist', 'index.js'),
        'oh-my-opencode-slim',
      ),
    ).toEqual({ path: manifestPath, version: '1.2.3' });
  });

  test('steps over a manifest belonging to another package', () => {
    const manifestPath = writeManifest(
      JSON.stringify({ name: 'oh-my-opencode-slim', version: '1.2.3' }),
    );
    fs.writeFileSync(
      path.join(tempDir, 'dist', 'package.json'),
      JSON.stringify({ name: 'someone-else', version: '9.9.9' }),
    );

    expect(
      findOwnedPackageJson(
        path.join(tempDir, 'dist', 'index.js'),
        'oh-my-opencode-slim',
      ),
    ).toEqual({ path: manifestPath, version: '1.2.3' });
  });
});
