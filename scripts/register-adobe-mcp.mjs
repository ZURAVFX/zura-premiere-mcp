import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installAdobeMcp } from './install-adobe-mcp.mjs';

const [entrypoint, mode] = process.argv.slice(2);
if (!entrypoint || !['standalone', 'reels'].includes(mode)) throw new Error('Provide the installed HTTP entrypoint and setup mode.');
const win = process.platform === 'win32';
const directory = win
  ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Adobe', 'ZuraPremiereReelsMCP', 'bridge')
  : join(homedir(), 'Library', 'Application Support', 'Adobe', 'ZuraPremiereMCP', 'mcp');
const bridgeModule = pathToFileURL(join(dirname(entrypoint), 'bridge', 'file-bridge.js'));
const { ensurePrivateBridgeDirectory } = await import(bridgeModule.href);
const registration = await installAdobeMcp({
  name: 'zura-premiere-mcp', directory, entrypoint, port: 32752,
  ensurePrivateDirectory: ensurePrivateBridgeDirectory, reels: mode === 'reels',
});
console.log('Codex registration verified for the Premiere-owned server:', registration.url);
