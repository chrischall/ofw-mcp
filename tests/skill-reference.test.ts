import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

describe('ofw-fpx shared setup reference', () => {
  it('is a verbatim copy of the one @fetchproxy/cli ships (re-copy it; never edit it)', () => {
    // Not in the package's `exports`, so read it from the install path.
    const shipped = readFileSync(join(root, 'node_modules', '@fetchproxy', 'cli', 'skill-reference', 'SETUP.md'), 'utf8');
    const copy = readFileSync(join(root, 'skills', 'ofw-fpx', 'references', 'fpx-setup.md'), 'utf8');
    expect(copy).toBe(shipped);
  });
});
