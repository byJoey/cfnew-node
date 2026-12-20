// Cloudflare Tunnel (Argo) 管理：默认启临时隧道，填 ARGO_AUTH 自动切固定隧道。
// 环境变量：
//   ARGO          默认开启临时隧道；填 0 / false / no / off 关闭隧道
//   ARGO_AUTH     固定隧道凭据：Cloudflare Tunnel Token（eyJ...）或 JSON 凭据
//   ARGO_DOMAIN   固定隧道绑定的域名，用于生成订阅和节点 Host/SNI
//   ARGO_PROTOCOL 隧道传输协议，默认 http2（兼容禁出站 UDP 的免费平台），可选 quic / auto
//   ARGO_BIN      可选，指定已有 cloudflared 路径
//   ARGO_DIR      可选，cloudflared 下载与临时配置目录，默认系统临时目录下的 cfnew-node-argo
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const RELEASE_BASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download';
const QUICK_HOST_RE = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i;

const state = {
  enabled: false,
  mode: 'off', // off | quick | token | json
  domain: '',
  ready: false,
  error: '',
};

let child = null;
let stopping = false;
let retryTimer = null;

function readEnv(...names) {
  for (const n of names) {
    const v = process.env[n];
    if (v !== undefined && v.trim() !== '') return v.trim();
  }
  return '';
}

function parseArgoConfig() {
  const auth = readEnv('ARGO_AUTH');
  const domain = readEnv('ARGO_DOMAIN').replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const rawToggle = readEnv('ARGO').toLowerCase();
  const protocolRaw = readEnv('ARGO_PROTOCOL').toLowerCase();
  const protocol = ['http2', 'quic', 'auto'].includes(protocolRaw) ? protocolRaw : 'http2';
  const bin = readEnv('ARGO_BIN');
  const dir = readEnv('ARGO_DIR') || path.join(os.tmpdir(), 'cfnew-node-argo');

  if (rawToggle && ['0', 'false', 'no', 'off'].includes(rawToggle)) {
    return { enabled: false, mode: 'off', auth: '', domain: '', protocol, bin, dir };
  }
  if (auth) {
    const mode = auth.startsWith('{') ? 'json' : 'token';
    return { enabled: true, mode, auth, domain, protocol, bin, dir };
  }
  return { enabled: true, mode: 'quick', auth: '', domain: '', protocol, bin, dir };
}

function getArgoState() {
  return { ...state };
}

function resolveDownloadAsset(platform = process.platform, arch = process.arch) {
  if (platform === 'linux') {
    const map = { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' };
    const a = map[arch];
    if (!a) throw new Error(`不支持的 Linux 架构: ${arch}`);
    return { url: `${RELEASE_BASE}/cloudflared-linux-${a}`, archive: false };
  }
  if (platform === 'darwin') {
    const map = { x64: 'amd64', arm64: 'arm64' };
    const a = map[arch];
    if (!a) throw new Error(`不支持的 macOS 架构: ${arch}`);
    return { url: `${RELEASE_BASE}/cloudflared-darwin-${a}.tgz`, archive: true };
  }
  throw new Error(`当前系统不支持自动下载 cloudflared (${platform}/${arch})，请手动安装并设 ARGO_BIN`);
}

function findInPath() {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = path.join(d, 'cloudflared');
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return '';
}

async function ensureBinary(cfg) {
  if (cfg.bin) {
    fs.accessSync(cfg.bin, fs.constants.X_OK);
    return cfg.bin;
  }
  const existing = findInPath();
  if (existing) return existing;

  fs.mkdirSync(cfg.dir, { recursive: true });
  const target = path.join(cfg.dir, 'cloudflared');
  try {
    fs.accessSync(target, fs.constants.X_OK);
    return target;
  } catch {}

  const asset = resolveDownloadAsset();
  console.log(`[argo] downloading cloudflared from ${asset.url}`);
  const res = await fetch(asset.url, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
  if (!res.ok || !res.body) throw new Error(`下载 cloudflared 失败: HTTP ${res.status}`);

  if (!asset.archive) {
    const tmp = `${target}.tmp-${process.pid}`;
    try {
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp, { mode: 0o755 }));
      fs.chmodSync(tmp, 0o755);
      fs.renameSync(tmp, target);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    return target;
  }

  const tgz = path.join(cfg.dir, `cloudflared-${process.pid}.tgz`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tgz));
  try {
    execFileSync('tar', ['-xzf', tgz, '-C', cfg.dir], { stdio: 'ignore' });
  } finally {
    fs.rmSync(tgz, { force: true });
  }
  fs.chmodSync(target, 0o755);
  return target;
}

function buildSpawnArgs(cfg, port) {
  const base = ['tunnel', '--no-autoupdate', '--edge-ip-version', 'auto', '--protocol', cfg.protocol];

  if (cfg.mode === 'quick') {
    return [...base, '--url', `http://127.0.0.1:${port}`];
  }

  if (cfg.mode === 'token') {
    return [...base, 'run', '--token', cfg.auth];
  }

  if (cfg.mode === 'json') {
    let parsed;
    try {
      parsed = JSON.parse(cfg.auth);
    } catch {
      throw new Error('ARGO_AUTH 不是合法的 JSON');
    }
    const tunnelId = parsed.TunnelID || parsed.tunnel_id;
    if (!tunnelId) throw new Error('ARGO_AUTH JSON 缺少 TunnelID');

    fs.mkdirSync(cfg.dir, { recursive: true });
    const credFile = path.join(cfg.dir, 'argo-cred.json');
    const cfgFile = path.join(cfg.dir, 'argo-config.yml');
    fs.writeFileSync(credFile, JSON.stringify(parsed), { mode: 0o600 });

    const lines = [
      `tunnel: ${tunnelId}`,
      `credentials-file: ${credFile}`,
      'ingress:',
      ...(cfg.domain ? [`  - hostname: ${cfg.domain}`, `    service: http://127.0.0.1:${port}`] : []),
      `  - service: http://127.0.0.1:${port}`,
    ];
    fs.writeFileSync(cfgFile, `${lines.join('\n')}\n`, { mode: 0o600 });
    return [...base, '--config', cfgFile, 'run'];
  }

  throw new Error(`未知 Argo 模式: ${cfg.mode}`);
}

function logSubUrls(domain, uuid) {
  const base = `https://${domain}/${uuid}/sub`;
  console.log(`[argo] ready: https://${domain}`);
  console.log(`[argo] sub (base64):  ${base}`);
  console.log(`[argo] sub (clash):   ${base}?target=clash`);
  console.log(`[argo] sub (singbox): ${base}?target=singbox`);
}

function registerCleanup() {
  const stop = () => {
    stopping = true;
    if (retryTimer) clearTimeout(retryTimer);
    if (child && !child.killed) {
      try { child.kill('SIGTERM'); } catch {}
    }
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

async function startArgo({ port, uuid }) {
  const cfg = parseArgoConfig();
  if (!cfg.enabled) return getArgoState();

  state.enabled = true;
  state.mode = cfg.mode;
  state.domain = cfg.domain;
  state.ready = false;
  state.error = '';

  if (cfg.mode !== 'quick' && !cfg.domain && !process.env.SUB_HOST) {
    console.warn('[argo] 已配置 ARGO_AUTH 但未设置 ARGO_DOMAIN，订阅域名将回退到请求头 Host');
  }

  registerCleanup();

  let binPath;
  try {
    binPath = await ensureBinary(cfg);
  } catch (err) {
    state.error = err.message;
    console.error(`[argo] init failed: ${err.message}`);
    return getArgoState();
  }

  let delayMs = 3000;

  const launch = () => {
    if (stopping) return;
    let args;
    try {
      args = buildSpawnArgs(cfg, port);
    } catch (err) {
      state.error = err.message;
      console.error(`[argo] config error: ${err.message}`);
      return;
    }

    const startedAt = Date.now();
    const proc = spawn(binPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child = proc;
    console.log(`[argo] starting ${cfg.mode} tunnel (protocol=${cfg.protocol})`);

    let announcedFixed = false;
    const attachLines = (stream) => {
      let buf = '';
      stream.on('data', (chunk) => {
        buf += chunk.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (cfg.mode === 'quick') {
            const m = line.match(QUICK_HOST_RE);
            if (m && m[1].toLowerCase() !== state.domain) {
              state.domain = m[1].toLowerCase();
              state.ready = true;
              state.error = '';
              delayMs = 3000;
              logSubUrls(state.domain, uuid);
            }
          } else if (!announcedFixed && /Registered tunnel connection/i.test(line)) {
            announcedFixed = true;
            state.ready = true;
            state.error = '';
            delayMs = 3000;
            if (state.domain) logSubUrls(state.domain, uuid);
            else console.log('[argo] fixed tunnel registered');
          }
          if (/\bERR\b|failed to|error=/i.test(line) && !/receive buffer size/i.test(line)) {
            console.error(`[argo] ${line.trim()}`);
          }
        }
      });
    };

    attachLines(proc.stdout);
    attachLines(proc.stderr);

    proc.on('error', (err) => {
      state.error = err.message;
      console.error(`[argo] spawn error: ${err.message}`);
    });

    proc.on('exit', (code, signal) => {
      child = null;
      state.ready = false;
      if (stopping) return;
      if (Date.now() - startedAt > 60000) delayMs = 3000;
      console.warn(`[argo] exited (code=${code}, signal=${signal}), restarting in ${Math.round(delayMs / 1000)}s`);
      retryTimer = setTimeout(launch, delayMs);
      delayMs = Math.min(delayMs * 2, 30000);
    });
  };

  launch();
  return getArgoState();
}

module.exports = {
  startArgo,
  getArgoState,
  parseArgoConfig,
  resolveDownloadAsset,
  buildSpawnArgs,
};
