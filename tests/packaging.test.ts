import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkManifestRoster, checkPackaging, checkReleaseFiles, listRegisteredTools,
  restoreEnvAfterEach, versionSyncTest,
} from '@chrischall/mcp-utils/test';
import { registerAllTools } from './_registry.js';

const root = join(import.meta.dirname, '..');

describe('packaging and release files (the mcp-utils /test kit)', () => {
  restoreEnvAfterEach(['OFW_WRITE_MODE', 'OFW_EXPENSE_ONLY', 'OFW_EXPENSE_UPLOAD_ONLY']);
  beforeEach(() => {
    // The manifest describes the full surface, so compare in the mode that
    // registers everything — or the check would "pass" by hiding the writes.
    process.env.OFW_WRITE_MODE = 'all';
    delete process.env.OFW_EXPENSE_ONLY;
    delete process.env.OFW_EXPENSE_UPLOAD_ONLY;
  });

  it('package.json, plugin.json (mcpServers), .mcp.json, server.json and manifest.json are publishable', () => {
    expect(checkPackaging({ root })).toEqual([]);
  });

  it('every version-bearing file agrees with package.json and is registered with release-please', () => {
    expect(checkReleaseFiles({ root, versionFiles: ['src/version.ts'] })).toEqual([]);
  });

  it('every `x-release-please-version` literal in src/ matches package.json', () => {
    expect(versionSyncTest({ srcDir: join(root, 'src'), pkgPath: join(root, 'package.json') })).toEqual([]);
  });

  it('manifest.json and the README name exactly the registered tools', async () => {
    // ofw_check_freshness and ofw_status once drifted out of the manifest:
    // callable by name, invisible in an .mcpb host's UI.
    const registered = await listRegisteredTools((server) => registerAllTools(server));
    expect(registered.length).toBeGreaterThan(25);
    expect(checkManifestRoster({ root, registered, readme: true })).toEqual([]);
  });

  it('manifest.json, plugin.json and marketplace.json name the same author', () => {
    // #466 renamed the author in .claude-plugin/ but left manifest.json behind.
    const read = (rel: string) => JSON.parse(readFileSync(join(root, rel), 'utf8'));
    const plugin = read('.claude-plugin/plugin.json').author.name;
    const marketplace = read('.claude-plugin/marketplace.json');
    expect(read('manifest.json').author.name).toBe(plugin);
    expect(marketplace.owner.name).toBe(plugin);
    for (const entry of marketplace.plugins) expect(entry.author.name).toBe(plugin);
  });
});
