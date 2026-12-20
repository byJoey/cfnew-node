// Hysteria2 直连节点管理：基于官方 sing-box，兼容无 systemd 容器与普通 VPS。
// 环境变量：
//   HY2           默认仅在检测到 SERVER_PORT+公网 SERVER_IP 或显式填 1/true/yes 或填 HY2_PORT 时启用；填 no/0 关闭
//   HY2_PORT      监听 UDP 端口，未填时优先用 SERVER_PORT，否则随机高位端口并持久化
//   HY2_HOST      客户端连接的公网 IP 或域名，未填时优先用 SERVER_IP，否则自动查公网 IP
//   HY2_SNI       自签证书和客户端 SNI，默认 HY2_HOST 为域名时用它，否则 www.bing.com
//   HY2_PASS      Hysteria2 密码，未填时默认复用节点 UUID
//   HY2_MASQ      伪装站地址，默认 https://www.bing.com
//   HY2_NAME      订阅里的节点名称，默认 Hysteria2-直连
//   HY2_BIN       可选，指定已有 sing-box 路径
//   ARGO_DIR      复用工作目录存放 sing-box、证书和配置文件
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const FALLBACK_SB_VER = '1.14.10';

const state = {
  enabled: false,
  ready: false,
  host: '',
  port: 0,
  sni: '',
  password: '',
  name: 'Hysteria2-直连',
  uri: '',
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

function isPublicAddr(a) {
  if (!a) return false;
  const s = a.trim().toLowerCase();
  if (['0.0.0.0', '::', 'localhost'].includes(s)) return false;
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(s)) return false;
  return true;
}

function parseHy2Config(defaultPass = '') {
  const rawToggle = readEnv('HY2', 'HY2_ENABLE').toLowerCase();
  const portRaw = readEnv('HY2_PORT');
  const serverPort = readEnv('SERVER_PORT');
  const hostRaw = readEnv('HY2_HOST').replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const serverIp = readEnv('SERVER_IP');
  const sni = readEnv('HY2_SNI', 'SNI');
  const password = readEnv('HY2_PASS', 'HY2_PASSWORD') || defaultPass;
  const masquerade = readEnv('HY2_MASQ') || 'https://www.bing.com';
  const name = readEnv('HY2_NAME') || 'Hysteria2-直连';
  const bin = readEnv('HY2_BIN', 'SING_BOX_BIN');
  const dir = readEnv('ARGO_DIR') || path.join(os.tmpdir(), 'cfnew-node-argo');
  const upMbps = Number(readEnv('HY2_UP_MBPS', 'UP_MBPS') || 0) || 0;
  const downMbps = Number(readEnv('HY2_DOWN_MBPS', 'DOWN_MBPS') || 0) || 0;

  if (rawToggle && ['0', 'false', 'no', 'off'].includes(rawToggle)) {
    return { enabled: false };
  }

  const explicitlyOn = Boolean(rawToggle) || Boolean(portRaw) || Boolean(readEnv('HY2_PASS', 'HY2_PASSWORD'));
  const containerAuto = Boolean(serverPort) && isPublicAddr(serverIp);
  if (!explicitlyOn && !containerAuto) {
    return { enabled: false };
  }

  const port = Number(portRaw || serverPort || 0) || 0;
  const host = hostRaw || (isPublicAddr(serverIp) ? serverIp : '');

  return {
    enabled: true,
    port,
    host,
    sni,
    password,
    masquerade,
    name,
    bin,
    dir,
    upMbps,
    downMbps,
  };
}

function getHy2State() {
  return { ...state };
}

function resolveSingBoxArch(platform = process.platform, arch = process.arch) {
  if (platform === 'linux') {
    const map = { x64: 'amd64', arm64: 'arm64', arm: 'armv7' };
    if (!map[arch]) throw new Error(`不支持的 Linux 架构: ${arch}`);
    return { osName: 'linux', archName: map[arch] };
  }
  if (platform === 'darwin') {
    const map = { x64: 'amd64', arm64: 'arm64' };
    if (!map[arch]) throw new Error(`不支持的 macOS 架构: ${arch}`);
    return { osName: 'darwin', archName: map[arch] };
  }
  throw new Error(`当前系统不支持自动下载 sing-box (${platform}/${arch})，请手动安装并设 HY2_BIN`);
}

function findInPath(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const p = path.join(d, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return '';
}

async function fetchLatestSingBoxVer() {
  try {
    const r = await fetch('https://api.github.com/repos/SagerNet/sing-box/releases/latest', {
      signal: AbortSignal.timeout(8000),
      headers: { 'user-agent': 'cfnew-node' },
    });
    if (r.ok) {
      const d = await r.json();
      const v = String(d.tag_name || '').replace(/^v/i, '');
      if (/^\d+\.\d+\.\d+/.test(v)) return v;
    }
  } catch {}
  return FALLBACK_SB_VER;
}

async function ensureSingBox(cfg) {
  if (cfg.bin) {
    fs.accessSync(cfg.bin, fs.constants.X_OK);
    return cfg.bin;
  }
  const existing = findInPath('sing-box');
  if (existing) return existing;

  fs.mkdirSync(cfg.dir, { recursive: true });
  const target = path.join(cfg.dir, 'sing-box');
  try {
    fs.accessSync(target, fs.constants.X_OK);
    return target;
  } catch {}

  const { osName, archName } = resolveSingBoxArch();
  const ver = readEnv('SING_BOX_VER') || await fetchLatestSingBoxVer();
  const folder = `sing-box-${ver}-${osName}-${archName}`;
  const url = `https://github.com/SagerNet/sing-box/releases/download/v${ver}/${folder}.tar.gz`;
  console.log(`[hy2] downloading sing-box v${ver} from ${url}`);

  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
  if (!res.ok || !res.body) throw new Error(`下载 sing-box 失败: HTTP ${res.status}`);

  const tgz = path.join(cfg.dir, `sing-box-${process.pid}.tar.gz`);
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tgz));
    execFileSync('tar', ['-xzf', tgz, '-C', cfg.dir, '--strip-components=1', `${folder}/sing-box`], { stdio: 'ignore' });
  } finally {
    fs.rmSync(tgz, { force: true });
  }
  fs.chmodSync(target, 0o755);
  return target;
}

async function detectPublicIp() {
  const urls = ['https://api.ipify.org', 'https://ifconfig.me', 'https://ipv4.icanhazip.com'];
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) continue;
      const ip = (await r.text()).trim();
      if (isPublicAddr(ip)) return ip;
    } catch {}
  }
  throw new Error('无法自动获取公网 IP，请设置 HY2_HOST');
}

function loadOrCreatePort(cfg) {
  if (cfg.port > 0) return cfg.port;
  fs.mkdirSync(cfg.dir, { recursive: true });
  const portFile = path.join(cfg.dir, 'hy2-port');
  try {
    const saved = Number(fs.readFileSync(portFile, 'utf8').trim());
    if (saved >= 1 && saved <= 65535) return saved;
  } catch {}
  const port = 20000 + crypto.randomInt(40000);
  fs.writeFileSync(portFile, String(port), { mode: 0o600 });
  return port;
}

function ensureCert(binPath, dir, sni) {
  const certPath = path.join(dir, 'hy2-cert.pem');
  const keyPath = path.join(dir, 'hy2-key.pem');
  const sniFile = path.join(dir, 'hy2-cert.sni');
  let prevSni = '';
  try { prevSni = fs.readFileSync(sniFile, 'utf8').trim(); } catch {}

  if (fs.existsSync(certPath) && fs.existsSync(keyPath) && prevSni === sni) {
    return { certPath, keyPath };
  }

  const out = execFileSync(binPath, ['generate', 'tls-keypair', sni, '-m', '120'], { encoding: 'utf8' });
  const keyMatch = out.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/);
  const certMatch = out.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  if (!keyMatch || !certMatch) throw new Error('生成自签证书失败');

  fs.writeFileSync(keyPath, `${keyMatch[0]}\n`, { mode: 0o600 });
  fs.writeFileSync(certPath, `${certMatch[0]}\n`, { mode: 0o644 });
  fs.writeFileSync(sniFile, sni, { mode: 0o600 });
  return { certPath, keyPath };
}

function buildHy2Uri({ host, port, password, sni, name }) {
  const srv = net.isIPv6(host) ? `[${host}]` : host;
  const q = new URLSearchParams({ sni, insecure: '1' });
  return `hysteria2://${encodeURIComponent(password)}@${srv}:${port}?${q}#${encodeURIComponent(name)}`;
}

function buildHy2ServerConfig({ port, password, certPath, keyPath, masquerade, upMbps, downMbps }) {
  const inbound = {
    type: 'hysteria2',
    tag: 'hy2-in',
    listen: '::',
    listen_port: port,
    users: [{ password }],
    tls: {
      enabled: true,
      alpn: ['h3'],
      certificate_path: certPath,
      key_path: keyPath,
    },
    masquerade,
  };
  if (upMbps > 0) inbound.up_mbps = upMbps;
  if (downMbps > 0) inbound.down_mbps = downMbps;

  return {
    log: { level: 'warn', timestamp: true },
    inbounds: [inbound],
    outbounds: [{ type: 'direct', tag: 'direct' }],
  };
}

function stopHy2() {
  stopping = true;
  if (retryTimer) clearTimeout(retryTimer);
  if (child && !child.killed) {
    try { child.kill('SIGTERM'); } catch {}
  }
}

async function startHy2({ uuid }) {
  const cfg = parseHy2Config(uuid);
  if (!cfg.enabled) return getHy2State();

  state.enabled = true;
  state.ready = false;
  state.error = '';

  let binPath;
  try {
    binPath = await ensureSingBox(cfg);
    fs.mkdirSync(cfg.dir, { recursive: true });
    const port = loadOrCreatePort(cfg);
    const host = cfg.host || await detectPublicIp();
    const sni = cfg.sni || (net.isIP(host) ? 'www.bing.com' : host);
    const { certPath, keyPath } = ensureCert(binPath, cfg.dir, sni);

    const confPath = path.join(cfg.dir, 'hy2-config.json');
    const conf = buildHy2ServerConfig({
      port,
      password: cfg.password,
      certPath,
      keyPath,
      masquerade: cfg.masquerade,
      upMbps: cfg.upMbps,
      downMbps: cfg.downMbps,
    });
    fs.writeFileSync(confPath, JSON.stringify(conf, null, 2), { mode: 0o600 });
    execFileSync(binPath, ['check', '-c', confPath], { stdio: 'ignore' });

    state.host = host;
    state.port = port;
    state.sni = sni;
    state.password = cfg.password;
    state.name = cfg.name;
    state.uri = buildHy2Uri(state);

    let delayMs = 3000;
    const launch = () => {
      if (stopping) return;
      const startedAt = Date.now();
      const proc = spawn(binPath, ['run', '-c', confPath], { stdio: ['ignore', 'pipe', 'pipe'] });
      child = proc;

      const onData = (chunk) => {
        const text = chunk.toString().trim();
        if (text && !/receive buffer size/i.test(text)) {
          console.error(`[hy2] ${text}`);
        }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);

      // 短暂存活即视为监听就绪
      const readyTimer = setTimeout(() => {
        if (!stopping && child === proc && proc.exitCode === null) {
          state.ready = true;
          state.error = '';
          delayMs = 3000;
          console.log(`[hy2] ready: ${state.uri}`);
        }
      }, 800);

      proc.on('error', (err) => {
        clearTimeout(readyTimer);
        state.error = err.message;
        console.error(`[hy2] spawn error: ${err.message}`);
      });

      proc.on('exit', (code, signal) => {
        clearTimeout(readyTimer);
        child = null;
        state.ready = false;
        if (stopping) return;
        if (Date.now() - startedAt > 60000) delayMs = 3000;
        console.warn(`[hy2] exited (code=${code}, signal=${signal}), restarting in ${Math.round(delayMs / 1000)}s`);
        retryTimer = setTimeout(launch, delayMs);
        delayMs = Math.min(delayMs * 2, 30000);
      });
    };

    launch();
  } catch (err) {
    state.error = err.message;
    console.error(`[hy2] init failed: ${err.message}`);
  }

  return getHy2State();
}

module.exports = {
  startHy2,
  stopHy2,
  getHy2State,
  parseHy2Config,
  resolveSingBoxArch,
  buildHy2Uri,
  buildHy2ServerConfig,
};
