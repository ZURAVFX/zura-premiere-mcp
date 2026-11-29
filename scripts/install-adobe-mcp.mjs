import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';
import { createInterface } from 'node:readline';

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function headerCommand(file) {
  if (process.platform !== 'win32') {
    const script = "const settings = JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')); " +
      "process.stdout.write(JSON.stringify({Authorization:'Bearer '+settings.token}));";
    return shellQuote(process.execPath) + ' -e ' + shellQuote(script) + ' ' + shellQuote(file);
  }
  const quoted = "'" + file.replaceAll("'", "''") + "'";
  const script = "$config=[IO.File]::ReadAllText(" + quoted + ") | ConvertFrom-Json; " +
    "[Console]::Write((@{Authorization=('Bearer '+$config.token)} | ConvertTo-Json -Compress))";
  return 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64');
}

function launchCodex(cli, args, options) {
  if (cli) return spawn(process.execPath, [cli, ...args], options);
  if (process.platform !== 'win32') return spawn('codex', args, options);
  const values = args.map(value => "'" + value.replaceAll("'", "''") + "'").join(',');
  const script = "$ErrorActionPreference='Stop'; $cli=Get-Command codex.cmd -ErrorAction SilentlyContinue; " +
    "if(!$cli){$cli=Get-Command codex -ErrorAction Stop}; & $cli.Source @(" + values + "); exit $LASTEXITCODE";
  return spawn('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], options);
}

async function withCodex(cli, codexHome, run) {
  const child = launchCodex(cli, ['app-server'], {
    env: { ...process.env, CODEX_HOME: codexHome },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let rejectPending;
  child.on('error', () => rejectPending?.(new Error('Codex CLI could not start. Install or update Codex and rerun setup.')));
  child.on('exit', () => rejectPending?.(new Error('Codex CLI closed before it could verify setup.')));
  child.stdin.on('error', () => rejectPending?.(new Error('Codex CLI closed its input before setup completed.')));
  let id = 0;

  const send = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    rejectPending = reject;
    const receive = line => {
      let reply;
      try { reply = JSON.parse(line); } catch { return; }
      if (reply.id !== requestId) return;
      clearTimeout(timeout);
      lines.off('line', receive);
      if (reply.error) reject(new Error('Codex rejected ' + method + '. Update Codex or check its user config, then rerun setup.'));
      else resolve(reply.result);
    };
    const timeout = setTimeout(() => reject(new Error('Codex timed out during ' + method + '.')), 20000);
    timeout.unref();
    lines.on('line', receive);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
  });

  try {
    await send('initialize', { clientInfo: { name: 'zura_adobe_mcp_setup', version: '1.0.0' } });
    child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
    return await run(send);
  } finally {
    rejectPending = undefined;
    lines.close();
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 2000);
    timer.unref();
    child.once('close', () => clearTimeout(timer));
  }
}

const transportKeys = ['command', 'args', 'env', 'env_vars', 'cwd', 'url',
  'bearer_token_env_var', 'http_headers', 'env_http_headers', 'http_headers_helper',
  'auth', 'oauth', 'oauth_resource', 'scopes', 'environment_id'];

async function readSettings(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('The local Zura MCP settings could not be read.');
  }
}

async function writePrivateJson(file, value) {
  const pending = file + '.' + randomBytes(12).toString('hex') + '.tmp';
  try {
    await writeFile(pending, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(pending, file);
  } finally {
    await rm(pending, { force: true });
  }
}

export async function installAdobeMcp({
  name, directory, entrypoint, port, ensurePrivateDirectory, cli, reels = false,
  codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'),
}) {
  if (!isAbsolute(entrypoint) || !isAbsolute(codexHome)) throw new Error('Zura setup requires absolute runtime and Codex paths.');
  await access(entrypoint);
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  ensurePrivateDirectory(directory);
  const settingsPath = join(directory, 'local-mcp.json');
  const settings = await readSettings(settingsPath);
  const token = /^[a-f0-9]{64}$/.test(settings.token ?? '') ? settings.token : randomBytes(32).toString('hex');
  const url = 'http://127.0.0.1:' + port + '/mcp';
  const helper = headerCommand(settingsPath);

  return await withCodex(cli, codexHome, async send => {
    const before = await send('config/read', { includeLayers: true });
    const user = before.layers?.find(layer => layer.name.type === 'user');
    const old = user?.config?.mcp_servers?.[name] ?? {};
    const next = { ...old, url, http_headers_helper: helper, startup_timeout_sec: old.startup_timeout_sec ?? 3 };
    for (const key of transportKeys) {
      if (key !== 'url' && key !== 'http_headers_helper') delete next[key];
    }
    const env = { ...settings.env, ...old.env };
    const edits = [{ keyPath: 'mcp_servers.' + name, value: next, mergeStrategy: 'replace' }];
    if (name === 'zura-premiere-mcp') {
      if (reels) env.PREMIERE_MCP_TOOL_PACKS = 'reels';
      const plugin = 'zura-premiere-reels@zura-vfx-reels';
      edits.push({ keyPath: 'plugins."' + plugin + '".mcp_servers.zura-premiere-mcp.enabled', value: false, mergeStrategy: 'replace' });
      for (const alias of ['zura-premiere-reels', 'premiere-reels', 'premiere-pro-leancoderkavy', 'premiere-pro-mcp']) {
        if (user?.config?.mcp_servers?.[alias]) {
          edits.push({ keyPath: 'mcp_servers.' + alias + '.enabled', value: false, mergeStrategy: 'replace' });
        }
      }
    }
    await writePrivateJson(settingsPath, { node: process.execPath, entrypoint: normalize(entrypoint), port, token, env });
    await send('config/batchWrite', { expectedVersion: user?.version, edits });
    const saved = (await send('config/read', {})).config.mcp_servers?.[name];
    if (saved?.url !== url || saved?.http_headers_helper !== helper || saved.command) {
      throw new Error('Codex did not resolve the Adobe-owned Zura endpoint. Check for an overriding configuration.');
    }
    return { url, enabled: saved.enabled !== false };
  });
}
