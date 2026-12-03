import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { HOST_NAME, macPath, openMacTerminal, registerNativeMac, shQuote, terminalScript } from './bridge/mac.mjs';

assert.equal(shQuote("/Users/a b/it's"), "'/Users/a b/it'\\''s'");
const path = macPath({ path: '/usr/bin:/custom/bin', execPath: '/opt/node/bin/node', home: '/Users/me' });
assert.ok(path.startsWith('/opt/node/bin:/usr/bin:/custom/bin:'), 'node first, the setup PATH kept');
assert.match(path, /\/Users\/me\/\.local\/bin:\/opt\/homebrew\/bin/);
assert.equal(path.split(':').filter(d => d === '/usr/bin').length, 1);

const script = terminalScript('Claude sign-in', "'/a b/claude' auth login", { path, cwd: '/a b' });
assert.match(script, /^#!\/bin\/bash\nexport PATH='/);
assert.match(script, /\ncd '\/a b' \|\| exit 1\n/);
assert.match(script, /\n'\/a b\/claude' auth login\ncode=\$\?\n/);
assert.doesNotMatch(script, /\r|trap/);

const dir = mkdtempSync(`${tmpdir().replace(/\\/g, '/')}/v2s-mac-`);
const { launcher, manifest } = registerNativeMac('abcdefgh', { here: dir, home: dir, execPath: '/opt/node/bin/node', path });
const saved = JSON.parse(readFileSync(manifest, 'utf8'));
assert.ok(manifest.endsWith(`/Library/Application Support/Google/Chrome/NativeMessagingHosts/${HOST_NAME}.json`));
assert.equal(saved.path, launcher);
assert.deepEqual(saved.allowed_origins, ['chrome-extension://abcdefgh/']);
assert.match(readFileSync(launcher, 'utf8'), /^#!\/bin\/bash\nexport PATH='[^\n]*'\nexec '\/opt\/node\/bin\/node' '[^\n]*\/native-host\.mjs'\n$/);

// Waiting for the Terminal window: its exit code decides; a window that never answers times out.
const answer = code => file => { writeFileSync(file.replace(/[^/]+$/, 'status'), `${code}\n`); };
assert.equal(await openMacTerminal('Sign-in', 'true', { wait: true, poll: 5, opener: answer(0) }), true);
assert.equal(await openMacTerminal('Sign-in', 'false', { wait: true, poll: 5, opener: answer(1) }), false);
assert.equal(await openMacTerminal('Sign-in', 'true', { wait: true, poll: 5, timeout: 30, opener: () => {} }), false);
rmSync(dir, { recursive: true, force: true });
console.log('mac bridge ok');
