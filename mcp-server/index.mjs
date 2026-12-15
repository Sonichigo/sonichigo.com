#!/usr/bin/env node
// Default: Streamable HTTP at /mcp (bearer auth). Use --stdio for stdio.
// MCP server scoped to blog posts only (data/posts/*.md).
// Tools: list_posts, read_post, write_post. No delete, no access outside the posts dir.
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import matter from "gray-matter";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import http from "node:http";
import crypto from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const POSTS_DIR = path.resolve(
  process.env.BLOG_POSTS_DIR || path.join(__dirname, "..", "data", "posts")
);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const slugSchema = z
  .string()
  .regex(SLUG_RE, "slug must be lowercase letters, digits and hyphens (e.g. my-new-post)");

function postPath(slug) {
  const p = path.resolve(POSTS_DIR, `${slug}.md`);
  if (path.dirname(p) !== POSTS_DIR) throw new Error("Invalid slug");
  return p;
}

const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError && { isError }) });
const exists = (p) => fs.access(p).then(() => true, () => false);
const dateStr = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? ""));

function createServer() {
const server = new McpServer({ name: "sonichigo-blog", version: "1.0.0" });

server.registerTool(
  "list_posts",
  {
    description: "List all blog posts (slug, title, date, excerpt, tags), newest first.",
    inputSchema: {},
  },
  async () => {
    await fs.mkdir(POSTS_DIR, { recursive: true });
    const files = (await fs.readdir(POSTS_DIR)).filter((f) => f.endsWith(".md"));
    const posts = await Promise.all(
      files.map(async (f) => {
        const { data } = matter(await fs.readFile(path.join(POSTS_DIR, f), "utf-8"));
        return {
          slug: f.replace(/\.md$/, ""),
          title: data.title ?? "Untitled",
          date: dateStr(data.date),
          excerpt: data.excerpt ?? "",
          tags: data.tags ?? [],
        };
      })
    );
    posts.sort((a, b) => (b.date > a.date ? 1 : -1));
    return text(JSON.stringify(posts, null, 2));
  }
);

server.registerTool(
  "read_post",
  {
    description: "Read a blog post by slug. Returns parsed frontmatter and the markdown body.",
    inputSchema: { slug: slugSchema },
  },
  async ({ slug }) => {
    const p = postPath(slug);
    if (!(await exists(p))) return text(`Post not found: ${slug}`, true);
    const { data, content } = matter(await fs.readFile(p, "utf-8"));
    return text(JSON.stringify({ slug, frontmatter: { ...data, date: dateStr(data.date) }, content }, null, 2));
  }
);

server.registerTool(
  "write_post",
  {
    description:
      "Create or update a blog post at data/posts/<slug>.md. Fails if the post exists unless overwrite=true. " +
      "Does not commit or publish.",
    inputSchema: {
      slug: slugSchema,
      title: z.string().min(1),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
      excerpt: z.string().min(1),
      tags: z.array(z.string()).default([]),
      content: z.string().min(1).describe("Markdown body (no frontmatter)"),
      extra_frontmatter: z
        .record(z.any())
        .optional()
        .describe("Other frontmatter fields, e.g. tldr (string[]), image_url, is_featured"),
      overwrite: z.boolean().default(false),
    },
  },
  async ({ slug, title, date, excerpt, tags, content, extra_frontmatter, overwrite }) => {
    const p = postPath(slug);
    const already = await exists(p);
    if (already && !overwrite) return text(`Post "${slug}" already exists. Pass overwrite=true to replace it.`, true);
    const { title: _t, date: _d, excerpt: _e, tags: _g, ...extra } = extra_frontmatter ?? {};
    const file = matter.stringify(content.endsWith("\n") ? content : content + "\n", {
      title, date, excerpt, tags, ...extra,
    });
    await fs.mkdir(POSTS_DIR, { recursive: true });
    await fs.writeFile(p, file, "utf-8");
    return text(`${already ? "Updated" : "Created"} data/posts/${slug}.md`);
  }
);

return server;
}

// ---- transports ----
if (process.argv.includes("--stdio")) {
  await createServer().connect(new StdioServerTransport());
} else {
  const TOKEN = process.env.MCP_AUTH_TOKEN;
  if (!TOKEN || TOKEN.length < 16) {
    console.error("MCP_AUTH_TOKEN (min 16 chars) is required: this server can write files.");
    process.exit(1);
  }
  const PORT = Number(process.env.PORT || 3333);
  const HOST = process.env.HOST || "127.0.0.1";
  const expected = crypto.createHash("sha256").update(`Bearer ${TOKEN}`).digest();
  const authorized = (header = "") =>
    crypto.timingSafeEqual(crypto.createHash("sha256").update(header).digest(), expected);

  const send = (res, code, body) => {
    res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  };
  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > 5_000_000) { reject(new Error("Body too large")); req.destroy(); }
        else chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
      req.on("error", reject);
    });

  http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/health") return send(res, 200, { ok: true });
    if (url.pathname !== "/mcp") return send(res, 404, { error: "Not found" });
    if (!authorized(req.headers.authorization)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      return send(res, 401, { error: "Unauthorized" });
    }
    if (req.method !== "POST") {
      // Stateless mode: no server-initiated streams or sessions to GET/DELETE.
      res.setHeader("Allow", "POST");
      return send(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
    }
    try {
      const body = JSON.parse(await readBody(req));
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) send(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: String(e.message) }, id: null });
    }
  }).listen(PORT, HOST, () => console.error(`sonichigo-blog MCP on http://${HOST}:${PORT}/mcp`));
}
