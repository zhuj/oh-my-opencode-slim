import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { parseJsonConfigText } from '../config/jsonc';
import * as marketplaceLease from '../marketplace/lease';
import { withTmpDir } from '../test-utils';
import { checkOpenCodeInstalled, install } from './install';
import * as system from './system';

test('installer accepts unknown preview versions but rejects old releases', () => {
  const host = { path: '/isolated/opencode' };
  expect(checkOpenCodeInstalled({ ...host, version: 'opencode vlocal' })).toBe(
    true,
  );
  expect(checkOpenCodeInstalled({ ...host, version: 'opencode v2.5.9' })).toBe(
    false,
  );
  expect(checkOpenCodeInstalled({ ...host, version: 'opencode v2.6.0' })).toBe(
    true,
  );
});

async function withInstallFixture(
  run: (dir: string, output: () => string) => Promise<void>,
): Promise<void> {
  await withTmpDir(async (dir) => {
    const previousDir = process.env.OPENCODE_CONFIG_DIR;
    const previousEntry = process.argv[1];
    process.env.OPENCODE_CONFIG_DIR = dir;
    process.argv[1] = '';
    const host = spyOn(system, 'findOpenCode').mockReturnValue({
      path: '/isolated/opencode',
      version: 'opencode v2.6.0',
    });
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await run(dir, () =>
        log.mock.calls.map((args) => args.join(' ')).join('\n'),
      );
    } finally {
      log.mockRestore();
      host.mockRestore();
      process.argv[1] = previousEntry;
      if (previousDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = previousDir;
    }
  });
}

const readText = (path: string) => fs.readFileSync(path, 'utf8');

test('installer recovery identifies alternate dedup failure and retries without reset', async () => {
  await withInstallFixture(async (dir, output) => {
    const primary = join(dir, 'opencode.jsonc');
    const alternate = join(dir, 'opencode.json');
    const slim = join(dir, 'oh-my-opencode-slim.json');
    const primaryOriginal =
      '{\n  // Keep host comment\n  "permission": "ask"\n}\n';
    const alternateOriginal =
      '{"plugins":["oh-my-opencode-slim","other"],"lsp":false,"theme":"custom"}';
    const slimOriginal = '{"preset":"my-custom-preset"}';
    fs.writeFileSync(primary, primaryOriginal);
    fs.writeFileSync(alternate, alternateOriginal);
    fs.writeFileSync(slim, slimOriginal);
    const writeAtomic = marketplaceLease.writeAtomic;
    const publication = spyOn(
      marketplaceLease,
      'writeAtomic',
    ).mockImplementation((path, content) => {
      if (path === alternate)
        throw new Error('fixture alternate publication failure');
      return writeAtomic(path, content);
    });
    try {
      expect(await install({ tui: false })).toBe(1);
    } finally {
      publication.mockRestore();
    }
    const registered = readText(primary);
    expect(parseJsonConfigText(registered)).toEqual({
      permission: 'ask',
      plugins: ['oh-my-opencode-slim'],
    });
    expect(registered).toContain('// Keep host comment');
    expect(readText(alternate)).toBe(alternateOriginal);
    expect(readText(slim)).toBe(slimOriginal);
    expect(readText(`${primary}.bak`)).toBe(primaryOriginal);
    const failed = output();
    expect(failed).toContain(
      `Completed: OpenCode plugin registration at ${primary}`,
    );
    expect(failed).toContain(
      `Failed: OpenCode duplicate cleanup at ${alternate}`,
    );
    expect(failed).toContain('fixture alternate publication failure');
    expect(failed).toContain('rerun install without --reset');
    expect(failed).not.toContain('Writing oh-my-opencode-slim configuration');

    expect(await install({ tui: false })).toBe(0);
    expect(readText(primary)).toBe(registered);
    expect(parseJsonConfigText(readText(alternate))).toEqual({
      plugins: ['other'],
      lsp: false,
      theme: 'custom',
    });
    expect(readText(slim)).toBe(slimOriginal);
    expect(readText(`${primary}.bak`)).toBe(primaryOriginal);
    expect(readText(`${alternate}.bak`)).toBe(alternateOriginal);
    expect(output()).toContain('Plugin added');
    expect(output()).toContain('Configuration already exists');
    expect(output()).toContain('Configuration updated!');
  });
});

test('installer recovery does not assume a failed Slim reset left the file untouched', async () => {
  await withInstallFixture(async (dir, output) => {
    const primary = join(dir, 'opencode.json');
    const slim = join(dir, 'oh-my-opencode-slim.jsonc');
    const slimOriginal =
      '{\n  // Preserve this comment\n  "preset": "original"\n}\n';
    fs.writeFileSync(slim, slimOriginal);
    const unlinkSync = fs.unlinkSync;
    const lockRoot = join(dir, '.oh-my-opencode-slim.jsonc.write-lock');
    let failRelease = true;
    const unlink = spyOn(fs, 'unlinkSync').mockImplementation((path) => {
      if (
        failRelease &&
        String(path).startsWith(lockRoot) &&
        String(path).endsWith('.lease')
      ) {
        failRelease = false;
        throw new Error('fixture Slim lease cleanup failure');
      }
      return unlinkSync(path);
    });
    try {
      expect(await install({ tui: false, reset: true })).toBe(1);
      expect(parseJsonConfigText(readText(primary))).toEqual({
        plugins: ['oh-my-opencode-slim'],
        lsp: true,
      });
      const published = readText(slim);
      expect(parseJsonConfigText(published).preset).toBe('openai');
      expect(published).toContain('// Preserve this comment');
      const failed = output();
      expect(failed).toContain(
        `Completed: OpenCode plugin registration at ${primary}`,
      );
      expect(failed).toContain(`Failed: Slim config reset at ${slim}`);
      expect(failed).toContain('fixture Slim lease cleanup failure');
      expect(failed).toContain(
        'The failed write may already have changed this file',
      );
      expect(failed).toContain('rerun install without --reset');
      expect(failed).not.toContain('Installation complete!');

      expect(await install({ tui: false })).toBe(0);
      expect(readText(slim)).toBe(published);
      expect(readText(`${slim}.bak`)).toBe(slimOriginal);
    } finally {
      unlink.mockRestore();
    }
  });
});

test('installer recovery reports no completed registration after initial publication fails', async () => {
  await withInstallFixture(async (dir, output) => {
    const primary = join(dir, 'opencode.json');
    const slim = join(dir, 'oh-my-opencode-slim.json');
    const original = '{"theme":"custom"}';
    fs.writeFileSync(primary, original);
    const publication = spyOn(
      marketplaceLease,
      'writeAtomic',
    ).mockImplementation(() => {
      throw new Error('fixture initial publication failure');
    });
    try {
      expect(await install({ tui: false })).toBe(1);
    } finally {
      publication.mockRestore();
    }
    expect(readText(primary)).toBe(original);
    expect(fs.existsSync(slim)).toBe(false);
    expect(output()).toContain(
      `Failed: OpenCode plugin registration at ${primary}`,
    );
    expect(output()).not.toContain('Completed:');
    expect(output()).not.toContain('Writing oh-my-opencode-slim configuration');
  });
});

test('installer recovery distinguishes a Slim generation failure from an attempted write', async () => {
  await withInstallFixture(async (dir, output) => {
    const primary = join(dir, 'opencode.jsonc');
    const alternate = join(dir, 'opencode.json');
    const slim = join(dir, 'oh-my-opencode-slim.json');
    const primaryOriginal = '{"plugins":["oh-my-opencode-slim"],"lsp":false}';
    fs.writeFileSync(primary, primaryOriginal);
    fs.writeFileSync(alternate, '{"plugins":["oh-my-opencode-slim","other"]}');
    expect(await install({ tui: false, preset: 'invalid-fixture' })).toBe(1);
    expect(readText(primary)).toBe(primaryOriginal);
    expect(fs.existsSync(`${primary}.bak`)).toBe(false);
    expect(parseJsonConfigText(readText(alternate)).plugins).toEqual(['other']);
    expect(output()).toContain(
      `Completed: OpenCode plugin registration at ${primary} (may have been a no-op).`,
    );
    expect(output()).toContain(
      `Completed: OpenCode duplicate cleanup at ${alternate}`,
    );
    expect(fs.existsSync(slim)).toBe(false);
    expect(output()).toContain(`Failed: Slim config generation at ${slim}`);
    expect(output()).toContain('Unsupported preset "invalid-fixture"');
    expect(output()).not.toContain('The failed write may already have changed');

    expect(await install({ tui: false })).toBe(0);
    expect(parseJsonConfigText(readText(slim)).preset).toBe('openai');
    expect(output()).toContain('Config written');
  });
});

test('installer dry run previews without host checks or config writes', async () => {
  await withInstallFixture(async (dir, output) => {
    const host = join(dir, 'opencode.json');
    const slim = join(dir, 'oh-my-opencode-slim.json');
    fs.writeFileSync(host, '{"theme":"custom"}');
    fs.writeFileSync(slim, '{"preset":"custom"}');
    expect(await install({ tui: false, dryRun: true, reset: true })).toBe(0);
    expect(fs.readdirSync(dir).sort()).toEqual([
      'oh-my-opencode-slim.json',
      'opencode.json',
    ]);
    expect(readText(host)).toBe('{"theme":"custom"}');
    expect(readText(slim)).toBe('{"preset":"custom"}');
    expect(output()).toContain('Dry run mode - skipping OpenCode check');
    expect(output()).toContain(
      'Dry run mode - configuration that would be written',
    );
    expect(output()).not.toContain('Plugin added');
  });
});
