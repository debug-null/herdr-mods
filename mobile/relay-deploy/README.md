# 自部署 Alma Relay 指南

`herdr-mobile` 直接复用开源 MIT 项目 [`yetone/alma-relay`](https://github.com/yetone/alma-relay)（Protocol 3 + 30s 无感断线续传），不需要 `cloudflared` 或 VPN。

## 方式一：Cloudflare Workers 免费版（推荐，零服务器）

```bash
git clone https://github.com/yetone/alma-relay && cd alma-relay
npm install
# 可选：设置注册密钥，防止陌生人蹭你的中继
npx wrangler secret put RELAY_REGISTRATION_KEY
# 部署（打印 https://alma-relay.<你的子域>.workers.dev）
npx wrangler deploy
```

如果想绑定自己的域名（例如 `relay.weilai.info`），在 `wrangler.jsonc` 里取消注释 `routes` 并填入域名，再执行 `npx wrangler deploy`。

## 方式二：自有 VPS Docker + Caddy（自动 HTTPS）

1. 将域名 DNS A 记录指向你的服务器 IP，放行 `80/443` 端口。
2. 复制本目录的 `.env.example` 为 `.env`，修改 `RELAY_DOMAIN` 和 `RELAY_REGISTRATION_KEY`。
3. 启动：

```bash
cd mobile/relay-deploy
docker compose up -d
```

## 方式三：本机临时测试

```bash
npx github:yetone/alma-relay
# 默认监听 http://127.0.0.1:8787
```

## 验证中继是否可用

```bash
node mobile/relay-deploy/verify-relay.mjs https://relay.example.com [你的注册密钥]
```

看到 `协议版本: 3` 和往返延迟后，把地址和密钥填进 Herdr 桌面端「手机连接」面板保存即可。

> 提示：你原有的 `com.herdr-mobile-relay-hc.service`（`:8377`）不会被修改，新版 `herdr-mobile` 运行在 `:8379`。
