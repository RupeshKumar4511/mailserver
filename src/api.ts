import Fastify from "fastify";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import { config } from "./config";
import { pool } from "./db";
import { presign } from "./s3";
import { sendMail } from "./outbound";

export async function startApi() {
  const app = Fastify({ logger: true, bodyLimit: 40 * 1024 * 1024 });

  app.get("/healthz", async () => ({ ok: true }));

  // Bearer-token auth for everything under /v1
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/v1")) return;
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(config.API_TOKEN);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  app.setErrorHandler((err: any, _req, reply) => {
    const status = err.statusCode ?? (err.name === "ZodError" ? 400 : 500);
    reply.code(status).send({ error: err.message });
  });

  // ---- Mailboxes ----
  app.post("/v1/mailboxes", async (req, reply) => {
    const body = z
      .object({ address: z.email(), displayName: z.string().exactOptional() })
      .parse(req.body);
    const address = body.address.toLowerCase();
    const { rows } = await pool.query(
      `INSERT INTO mailboxes (domain_id, address, display_name)
       SELECT id, $1, $2 FROM domains WHERE domain = split_part($1,'@',2) AND active
       ON CONFLICT (address) DO NOTHING
       RETURNING id, address`,
      [address, body.displayName ?? null]
    );
    if (!rows[0]) return reply.code(409).send({ error: "domain not found or mailbox exists" });
    return reply.code(201).send(rows[0]);
  });

  // ---- Send ----
  app.post("/v1/send", async (req) => {
    const body = z
      .object({
        from: z.email(),
        to: z.array(z.email()).min(1).max(50),
        cc: z.array(z.email()).max(50).exactOptional(),
        bcc: z.array(z.email()).max(50).exactOptional(),
        subject: z.string().max(998),
        text: z.string().exactOptional(),
        html: z.string().exactOptional(),
        inReplyTo: z.string().exactOptional(),
        references: z.array(z.string()).exactOptional(),
        attachments: z
          .array(
            z.object({
              filename: z.string(),
              contentBase64: z.string(),
              contentType: z.string().exactOptional(),
            })
          )
          .max(10)
          .exactOptional(),
      })
      .refine((b) => b.text || b.html, "text or html required")
      .parse(req.body);
    return sendMail(body);
  });

  // ---- List / search ----
  app.get("/v1/mailboxes/:address/messages", async (req) => {
    const { address } = req.params as { address: string };
    const q = z
      .object({
        folder: z.string().default("inbox"),
        limit: z.coerce.number().min(1).max(100).default(50),
        before: z.iso.datetime().exactOptional(),
        search: z.string().exactOptional(),
      })
      .parse(req.query);

    const { rows } = await pool.query(
      `SELECT m.id, m.folder, m.from_addr, m.from_name, m.to_addrs, m.subject,
              m.snippet, m.is_read, m.spam, m.received_at, m.status,
              EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id) AS has_attachments
       FROM messages m
       JOIN mailboxes b ON b.id = m.mailbox_id
       WHERE b.address = $1 AND m.folder = $2
         AND ($3::timestamptz IS NULL OR m.received_at < $3)
         AND ($4::text IS NULL OR m.search @@ plainto_tsquery('simple', $4))
       ORDER BY m.received_at DESC
       LIMIT $5`,
      [address.toLowerCase(), q.folder, q.before ?? null, q.search ?? null, q.limit]
    );
    return { messages: rows, nextBefore: rows.length ? rows[rows.length - 1].received_at : null };
  });

  // ---- Read one message (with short-lived S3 download links) ----
  app.get("/v1/messages/:id", async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { rows } = await pool.query("SELECT * FROM messages WHERE id = $1", [id]);
    if (!rows[0]) return reply.code(404).send({ error: "not found" });
    const msg = rows[0];
    const { rows: atts } = await pool.query(
      "SELECT id, filename, content_type, size_bytes, content_id, s3_key FROM attachments WHERE message_id = $1",
      [id]
    );
    const attachments = await Promise.all(
      atts.map(async ({ s3_key, ...a }) => ({ ...a, downloadUrl: await presign(s3_key, a.filename) }))
    );
    delete msg.search;
    return { ...msg, rawUrl: await presign(msg.raw_s3_key, `${id}.eml`), attachments };
  });

  // ---- Update flags / move ----
  app.patch("/v1/messages/:id", async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const body = z
      .object({ isRead: z.boolean().exactOptional(), folder: z.enum(["inbox", "sent", "spam", "trash"]).exactOptional() })
      .parse(req.body);
    const { rowCount } = await pool.query(
      `UPDATE messages SET is_read = COALESCE($2, is_read), folder = COALESCE($3, folder) WHERE id = $1`,
      [id, body.isRead ?? null, body.folder ?? null]
    );
    return rowCount ? { ok: true } : reply.code(404).send({ error: "not found" });
  });

  await app.listen({ port: config.API_PORT, host: "127.0.0.1" });
}