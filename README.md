# Nebron Admin API

Open-source backend API powering the **Nebron Admin Dashboard** (`admin.nebron.live`).

## Features
- **Zenuxs OAuth (PKCE)** authentication with strict admin RBAC (`isAdmin` flag, `ADMIN_USER_IDS`, or `ADMIN_EMAILS` allowlist) and HMAC-SHA256 signed `HttpOnly` session cookies.
- **Platform Overview & KPIs**: Users, verified, banned, spaces, open communities, channels, posts, reels, stories, bots, messages today, and live voice room counts.
- **Deep Analytics** (`7d` / `30d` / `90d`): Daily signup & content growth time series, engagement totals (likes, comments, views, shares), visibility & channel type distributions, top creators & top spaces leaderboards, and verification/privacy funnel metrics.
- **User Management**: Search, filter, verify/unverify, ban/unban with reason, grant/revoke admin privileges.
- **Space Management**: Search, filter by visibility (`open`, `public`, `unlisted`, `private`), inline visibility changes, verify/unverify, safe deletion.
- **Content Moderation**: Browse, soft-delete, and restore posts and reels.
- **Bots Directory**: Inspect bots, owners, verify/unverify, and enable/disable bots.
- **Live Voice Monitor**: Real-time active voice rooms & participants across all spaces.
- **System Health Matrix**: Parallel health probes with response latency (ms) for all Nebron microservices plus Redis stats.
- **Immutable Audit Logs & CSV Exports**: Every admin mutation is recorded in `admin_audit_logs`, with one-click CSV export for `users`, `spaces`, and `audit-logs`.

## Quick Start
```bash
cp .env.example .env
npm install
npm run dev
```

## Production Build
```bash
npm run build
npm start
```

## License
MIT © Nebron / Zenuxs
