// Remote MCP server (Streamable HTTP) for blog posts, deployable on Vercel.
// Vercel's filesystem is read-only, so posts are read/written in data/posts/ via the
// GitHub contents API. A write is a commit; the commit triggers a Vercel redeploy.
//
// Env: MCP_AUTH_TOKEN (required, 16+ chars), BLOG_GITHUB_TOKEN (contents:write on the repo),
//      BLOG_REPO (default Sonichigo/sonichigo.com), BLOG_BRANCH (default main)
import crypto from "node:crypto";
import matter from "gray-matter";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DIR = "data/posts";
const REPO = process.env.BLOG_REPO || "Sonichigo/sonichigo.com";
const BRANCH = process.env.BLOG_BRANCH || "main";
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const slugSchema = z.string().regex(SLUG_RE, "slug must be lowercase letters, digits and hyphens");

async function gh(path: string, init: RequestInit = {}) {
  return fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
    ...init,
    cache: "no-store",
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "sonichigo-blog-mcp",
      Authorization: `Bearer ${process.env.BLOG_GITHUB_TOKEN}`,
      ...init.headers,
    },
  });
}

async function getFile(slug: string): Promise<{ raw: string; sha: string } | null> {
  const res = await gh(`${DIR}/${slug}.md?ref=${encodeURIComponent(BRANCH)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub error ${res.status}`);
  const j = await res.json();
  return { raw: Buffer.from(j.content, "base64").toString("utf-8"), sha: j.sha };
}

const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  ...(isError && { isError }),
});
const dateStr = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? ""));

function buildServer() {
  const server = new McpServer({ name: "sonichigo-blog", version: "1.0.0" });

  server.registerTool(
    "list_posts",
    { description: "List all blog posts (slug, title, date, excerpt, tags), newest first.", inputSchema: {} },
    async () => {
      const res = await gh(`${DIR}?ref=${encodeURIComponent(BRANCH)}`);
      if (!res.ok) return text(`GitHub error ${res.status}`, true);
      const entries: { name: string }[] = await res.json();
      const posts = (
        await Promise.all(
          entries
            .filter((e) => e.name.endsWith(".md"))
            .map(async (e) => {
              const slug = e.name.replace(/\.md$/, "");
              const f = await getFile(slug);
              if (!f) return null;
              const { data } = matter(f.raw);
              return {
                slug,
                title: data.title ?? "Untitled",
                date: dateStr(data.date),
                excerpt: data.excerpt ?? "",
                tags: data.tags ?? [],
              };
            })
        )
      ).filter((p): p is NonNullable<typeof p> => p !== null);
      posts.sort((a, b) => (b.date > a.date ? 1 : -1));
      return text(JSON.stringify(posts, null, 2));
    }
  );

  server.registerTool(
    "read_post",
    { description: "Read a blog post by slug: parsed frontmatter and markdown body.", inputSchema: { slug: slugSchema } },
    async ({ slug }) => {
      const f = await getFile(slug);
      if (!f) return text(`Post not found: ${slug}`, true);
      const { data, content } = matter(f.raw);
      return text(JSON.stringify({ slug, frontmatter: { ...data, date: dateStr(data.date) }, content }, null, 2));
    }
  );

  server.registerTool(
    "write_post",
    {
      description:
        `Create or update data/posts/<slug>.md by committing to ${REPO}@${BRANCH}. ` +
        "Fails if the post exists unless overwrite=true. The commit triggers a site redeploy.",
      inputSchema: {
        slug: slugSchema,
        title: z.string().min(1),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
        excerpt: z.string().min(1),
        tags: z.array(z.string()).default([]),
        content: z.string().min(1).describe("Markdown body (no frontmatter)"),
        extra_frontmatter: z.record(z.any()).optional().describe("e.g. tldr (string[]), image_url, is_featured"),
        overwrite: z.boolean().default(false),
      },
    },
    async ({ slug, title, date, excerpt, tags, content, extra_frontmatter, overwrite }) => {
      const existing = await getFile(slug);
      if (existing && !overwrite) return text(`Post "${slug}" already exists. Pass overwrite=true to replace it.`, true);
      const { title: _t, date: _d, excerpt: _e, tags: _g, ...extra } = extra_frontmatter ?? {};
      const file = matter.stringify(content.endsWith("\n") ? content : content + "\n", {
        title, date, excerpt, tags, ...extra,
      });
      const res = await gh(`${DIR}/${slug}.md`, {
        method: "PUT",
        body: JSON.stringify({
          message: `${existing ? "update" : "add"} post: ${slug} (via MCP)`,
          content: Buffer.from(file).toString("base64"),
          branch: BRANCH,
          ...(existing && { sha: existing.sha }),
        }),
      });
      if (!res.ok) return text(`GitHub error ${res.status}: ${(await res.text()).slice(0, 200)}`, true);
      const j = await res.json();
      return text(`${existing ? "Updated" : "Created"} ${DIR}/${slug}.md on ${BRANCH} (commit ${j.commit?.sha?.slice(0, 7)})`);
    }
  );

  return server;
}

function authorized(req: Request) {
  const token = process.env.MCP_AUTH_TOKEN;
  if (!token || token.length < 16) return false;
  const h = (s: string) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(h(req.headers.get("authorization") ?? ""), h(`Bearer ${token}`));
}

export async function POST(req: Request) {
  if (!authorized(req)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" },
    });
  }
  if (!process.env.BLOG_GITHUB_TOKEN) {
    return new Response(JSON.stringify({ error: "BLOG_GITHUB_TOKEN not configured" }), { status: 500 });
  }
  const server = buildServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(req);
}

const notAllowed = () =>
  new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { Allow: "POST" } });
export const GET = notAllowed;
export const DELETE = notAllowed;
