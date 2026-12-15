# sonichigo-blog MCP server

Stdio MCP server scoped to `data/posts/*.md` only.

| Tool | Purpose |
|---|---|
| `list_posts` | slug, title, date, excerpt, tags (newest first) |
| `read_post` | frontmatter + markdown body for a slug |
| `write_post` | create/update a post (`overwrite=true` required to replace). No delete. |

## Run (Streamable HTTP, default)

```bash
cd mcp-server && npm install
MCP_AUTH_TOKEN=$(openssl rand -hex 32) npm start   # http://127.0.0.1:3333/mcp
```

- `MCP_AUTH_TOKEN` is required (16+ chars). Clients send `Authorization: Bearer <token>`.
- `PORT` (default 3333), `HOST` (default `127.0.0.1`), `BLOG_POSTS_DIR` (override posts folder).
- `GET /health` is unauthenticated. Stateless mode: POST only on `/mcp`.
- To let Cosmos Augment reach it, expose it over HTTPS (reverse proxy, or a tunnel such as `cloudflared tunnel --url http://localhost:3333`) and register `https://<host>/mcp` with the bearer token. Don't bind `HOST=0.0.0.0` without TLS in front.

Stdio is still available: `npm run start:stdio`.

Slugs are validated (`[a-z0-9-]`), so paths can't escape the posts dir. The server doesn't commit or publish; use `publish.sh` for that.
