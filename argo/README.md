# cfnew-node / argo

把 Cloudflare Tunnel 的 VLESS + WS 和直连的 Hysteria2 合在同一个目录里，给普通 Linux VPS、NAT 小鸡和 Altare 这类容器沙盒用。整个目录单独拷出去就能跑，不依赖仓库根目录。

两条线路共用一套入口和订阅：

- VLESS + WS 走官方 `cloudflared` 转发到 Cloudflare，订阅格式、优选清单和基础环境变量沿用 [根目录版本](../README.md)。
- Hysteria2 走官方 `sing-box` 监听机器的公网 UDP 端口，启动时自动用 `sing-box` 内置命令生成自签证书，不需要额外装 `openssl`。
- 同时开启时，Hysteria2 节点会自动并进 base64、Clash 和 sing-box 订阅的最前面，客户端导入一次就能同时拿到 Hysteria2 直连和 CFnew 优选节点。

## 一键安装

默认同时开启 Argo 临时隧道和 Hysteria2，自动生成 UUID，兼容有 systemd 和无 systemd 环境：

```bash 
apt update
apt install curl 

curl -fsSL https://raw.githubusercontent.com/byJoey/cfnew-node/main/argo/install.sh | bash
```

在 Altare 这类 Pterodactyl / Heliactyl 容器沙盒里，脚本会自动读取平台注入的 `SERVER_PORT` 和 `SERVER_IP` 给 Hysteria2 用，TCP 端口仍留给 SSH，UDP 端口跑 Hysteria2 互不冲突。普通 VPS 没传 `HY2_PORT` 时会自动选一个随机高位端口并持久化。

常用组合写法，把变量放在 `bash` 前面即可：

```bash
# Argo 固定隧道 + Hysteria2
curl -fsSL https://raw.githubusercontent.com/byJoey/cfnew-node/main/argo/install.sh | ARGO_AUTH='你的Token或JSON' ARGO_DOMAIN='node.example.com' bash

# 只跑 Argo，不启 Hysteria2（适合没公网 UDP 端口的纯 PaaS）
curl -fsSL https://raw.githubusercontent.com/byJoey/cfnew-node/main/argo/install.sh | HY2=no bash

# 只跑 Hysteria2，不启 Argo
curl -fsSL https://raw.githubusercontent.com/byJoey/cfnew-node/main/argo/install.sh | ARGO=no HY2_PORT=25479 bash
```

没有 `npm` 的精简系统会自动拉纯 JS 的 `ws` 包，不装整套编译工具链。装完后用 `cfnew-argo` 管理：

```bash
cfnew-argo status
cfnew-argo log
cfnew-argo restart
cfnew-argo stop
cfnew-argo uninstall
```

## 手动启动

需要 Node.js 18 以上版本：

```bash
npm install
u=$(uuidgen) npm start
```

手动启动时，默认开启 Argo 临时隧道；Hysteria2 只在检测到 `SERVER_PORT` 与公网 `SERVER_IP`、或显式传入 `HY2=1` / `HY2_PORT` 时开启。

进程启动后会先在 `PATH` 里找 `cloudflared` 和 `sing-box`，找不到就从 GitHub Releases 下载对应架构的官方二进制到工作目录。临时隧道每次重启都会分配新域名。

### 固定隧道

只要填了 `ARGO_AUTH` 就会切到固定隧道，再配上 `ARGO_DOMAIN` 作为订阅和节点域名。`ARGO_AUTH` 接受以下格式：

- Tunnel Token，以 `eyJ` 开头：在 Cloudflare Zero Trust 后台配置 Public Hostname，把服务指到 `http://127.0.0.1:<PORT>`，默认端口 3000。
- 旧版 JSON 凭据，含 `AccountTag`、`TunnelSecret`、`TunnelID`：不用去后台配 Public Hostname，启动时会以 600 权限写出临时配置并把请求转到本地端口。

## 新增环境变量

在 [根目录环境变量](../README.md#环境变量) 之外，这一版多了下面这些：

| 变量 | 作用 |
| --- | --- |
| `ARGO` | 默认开启隧道，填 `no` 或 `0` 关掉 `cloudflared` |
| `ARGO_AUTH` | 固定隧道的 Token 或 JSON 凭据，填了就会切到固定隧道 |
| `ARGO_DOMAIN` | 固定隧道绑定的域名，订阅里的 Host、SNI 和原生地址都用它 |
| `ARGO_PROTOCOL` | 隧道传输协议，默认 `http2`，适合禁出站 UDP 的环境；可选 `quic`、`auto` |
| `ARGO_BIN` | 指定本机已有的 `cloudflared` 路径，设了就不自动下载 |
| `ARGO_DIR` | 存放下载的二进制、证书和临时配置，默认在系统临时目录，一键脚本固定在 `/opt/cfnew-argo/bin` |
| `HY2` | 一键脚本默认 `1`，手动启动默认按环境判断；填 `no` 或 `0` 关闭 Hysteria2 |
| `HY2_PORT` | Hysteria2 监听的 UDP 端口，未填时优先用 `SERVER_PORT`，否则随机高位端口 |
| `HY2_HOST` | Hysteria2 连接用的公网 IP 或域名，未填时优先用 `SERVER_IP`，否则自动查询公网 IP |
| `HY2_SNI` | 自签证书和客户端 SNI，默认域名沿用 `HY2_HOST`，IP 时用 `www.bing.com` |
| `HY2_PASS` | Hysteria2 密码，未填时默认复用 `u` |
| `HY2_MASQ` | Hysteria2 伪装站地址，默认 `https://www.bing.com` |
| `HY2_NAME` | 订阅里的 Hysteria2 节点名，默认 `Hysteria2-直连` |
| `HY2_BIN` | 指定本机已有的 `sing-box` 路径，设了就不自动下载 |
| `HY2_UP_MBPS` `HY2_DOWN_MBPS` | 可选，服务端上下行限速，单位 Mbps |

订阅域名按 `SUB_HOST`、`ARGO_DOMAIN`、临时隧道域名、请求头 Host 的顺序取。临时隧道还没拿到域名时，`/<UUID>/sub` 返回 503，健康检查接口 `/healthz` 返回 200。

## 实测与局限

2026-12-20 在 Altare 的俄勒冈免费 Ubuntu 24.04 沙盒上实测了合并后的 `install.sh`。脚本在无 systemd 环境下自动复用 Node 18.19.1、拉下纯 JS `ws`、`cloudflared` 和 `sing-box v1.14.10`，并自动识别 `SERVER_PORT=25479` 同时拉起 Argo 临时隧道和 Hysteria2。

从日本 VPS 拉取合并后的 sing-box 订阅，确认包含 1 个 Hysteria2 节点和 39 个 VLESS 节点，Clash 订阅同样包含两类节点。用 sing-box 1.14.10 分别实测订阅里的 Hysteria2 直连、Argo 原生节点和 CFnew 优选 IP 节点，`generate_204` 全通，落地出口均为沙盒 IP；早先单测全部 39 个 Argo TLS 节点也全部通过，优选 IP 单线程下载 10MB 跑出 8.04 MB/s。最后测试 `cfnew-argo uninstall` 完整清理了进程、目录和 `~/.profile` 钩子。

还没测过的地方和已知限制：

- Hysteria2 走直连公网 UDP，不经过 Cloudflare Tunnel；没有公网 UDP 端口的平台需要设 `HY2=no`。
- 固定隧道的 Token 和 JSON 模式只在本地测了参数拼装与 600 权限文件生成，没接真实 Cloudflare 账号跑流量；`install.sh` 的 systemd 分支只做了语法检查，未在 systemd 机器上实跑；Clash、v2rayN、Shadowrocket 客户端也没实测。
- Enzonic Deploy 等禁止外部二进制或隧道程序的托管平台不能用这版，请用 [根目录版本](../README.md)。
- 隧道和 `sing-box` 进程异常退出后都会自动重连，退避 3 到 30 秒；临时隧道重连后域名会变。
- VLESS 里的 UDP 仍只转发 53 端口的 DNS，需要完整 UDP 转发用 Hysteria2 节点。

## 许可

与仓库根目录一致，见 [../LICENSE](../LICENSE)。
