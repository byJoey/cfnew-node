# cfnew-node / argo

给没有公网端口、或者平台本身没接 Cloudflare 的机器用的独立版本。这个目录单独拷出去就能跑，不依赖仓库根目录。

启动后由 Node 跑 VLESS + WS，再拉起官方 `cloudflared` 把本地端口转发到 Cloudflare。订阅格式、优选清单和基础环境变量沿用 [根目录版本](../README.md)。

## 一键安装

Linux VPS 和容器沙盒都可以直接用安装脚本，默认走临时隧道、自动生成 UUID，兼容有 systemd 和无 systemd 环境：

```bash
curl -fsSL https://raw.githubusercontent.com/byJoey/cfnew-node/main/argo/install.sh | bash
```

装固定隧道把变量带在 `bash` 前面就行：

```bash
curl -fsSL https://raw.githubusercontent.com/byJoey/cfnew-node/main/argo/install.sh | ARGO_AUTH='你的Token或JSON' ARGO_DOMAIN='node.example.com' bash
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

不填 `ARGO_AUTH` 时默认走临时隧道。进程先在 `PATH` 里找 `cloudflared`，找不到就从 GitHub Releases 下载对应架构的官方二进制到临时目录。隧道建立后，控制台会打印 `*.trycloudflare.com` 域名和订阅地址，具体订阅格式看 [根目录 README](../README.md)。临时隧道每次重启都会分配新域名。

### 固定隧道

只要填了 `ARGO_AUTH` 就会切到固定隧道，再配上 `ARGO_DOMAIN` 作为订阅和节点域名。`ARGO_AUTH` 接受以下格式：

- Tunnel Token，以 `eyJ` 开头：在 Cloudflare Zero Trust 后台配置 Public Hostname，把服务指到 `http://127.0.0.1:<PORT>`，默认端口 3000。
- 旧版 JSON 凭据，含 `AccountTag`、`TunnelSecret`、`TunnelID`：不用去后台配 Public Hostname，启动时会以 600 权限写出临时配置并把请求转到本地端口。

## 新增环境变量

在 [根目录环境变量](../README.md#环境变量) 之外，这一版多了这些：

| 变量 | 作用 |
| --- | --- |
| `ARGO` | 默认开启隧道，填 `no` 或 `0` 关掉 `cloudflared`，只监听本地端口 |
| `ARGO_AUTH` | 固定隧道的 Token 或 JSON 凭据，填了就会切到固定隧道 |
| `ARGO_DOMAIN` | 固定隧道绑定的域名，订阅里的 Host、SNI 和原生地址都用它 |
| `ARGO_PROTOCOL` | 隧道传输协议，默认 `http2`，适合禁出站 UDP 的环境；可选 `quic`、`auto` |
| `ARGO_BIN` | 指定本机已有的 `cloudflared` 路径，设了就不自动下载 |
| `ARGO_DIR` | 存放下载的 `cloudflared` 和 JSON 临时配置，默认放在系统临时目录下 |

订阅域名按 `SUB_HOST`、`ARGO_DOMAIN`、临时隧道域名、请求头 Host 的顺序取。临时隧道还没拿到域名时，`/<UUID>/sub` 返回 503，健康检查接口 `/healthz` 返回 200。

## 实测与局限

2026-12-20 在 Altare 的俄勒冈免费 Ubuntu 24.04 沙盒上用 Node 18.19.1 跑了临时隧道，程序自动拉下 `cloudflared-linux-amd64` 拿到 `trycloudflare.com` 域名。从日本 VPS 用 sing-box 1.14.10 直接通过隧道拉订阅，全部 39 个 TLS 节点测 `generate_204` 全通，落地出口均为沙盒 IP，优选 IP 单线程下载 10MB 跑出 8.04 MB/s。`install.sh` 也在同一台无 systemd 沙盒上测完了自动装 `ws`、生成 UUID、拉订阅、重启和卸载。

还没测过的地方和已知限制：

- 固定隧道的 Token 和 JSON 模式只在本地测了参数拼装与 600 权限文件生成，没接真实 Cloudflare 账号跑流量；`install.sh` 的 systemd 分支只做了语法检查，未在 systemd 机器上实跑；Clash、v2rayN、Shadowrocket 客户端也没实测。
- Enzonic Deploy 等禁止外部二进制或隧道程序的托管平台不能用这版，请用 [根目录版本](../README.md)。
- 隧道进程异常退出后会自动重连，退避 3 到 30 秒；临时隧道重连后域名会变。
- UDP 只转发 53 端口的 DNS。

## 许可

与仓库根目录一致，见 [../LICENSE](../LICENSE)。
