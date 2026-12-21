import { SMTPServer } from "smtp-server";
import { simpleParser, type AddressObject } from "mailparser";
import { randomUUID } from "node:crypto";
import { config } from "./config";
import { pool } from "./db";
import { putObject } from "./s3";

const flat = (a?: AddressObject | AddressObject[]) =>
  (Array.isArray(a) ? a : a ? [a] : [])
    .flatMap((x) => x.value)
    .map((v) => ({ name: v.name || "", address: (v.address || "").toLowerCase() }));

const safeName = (n: string) => n.replace(/[^\w.\-]+/g, "_").slice(0, 150) || "file";

export async function storeInbound(raw: Buffer, rcpts: string[]) {
  const parsed = await simpleParser(raw);

  const { rows: boxes } = await pool.query<{ id: string }>(
    "SELECT id FROM mailboxes WHERE address = ANY($1::citext[]) AND active",
    [rcpts]
  );
  if (!boxes.length) return; // recipient vanished between Postfix lookup and now

  const now = new Date();
  const prefix = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

  // 1. Files first: if S3 fails we throw, Postfix gets a 451 and retries later.
  const rawKey = `raw/${prefix}/${randomUUID()}.eml`;
  await putObject(rawKey, raw, "message/rfc822");

  const atts: { key: string; filename: string; type: string; size: number; cid: string | null }[] = [];
  for (const a of parsed.attachments) {
    const filename = a.filename || "attachment";
    const key = `attachments/${prefix}/${randomUUID()}/${safeName(filename)}`;
    await putObject(key, a.content, a.contentType);
    atts.push({ key, filename, type: a.contentType, size: a.size, cid: a.cid ?? null });
  }

  // 2. Metadata in Postgres (one transaction for all recipients)
  const from = flat(parsed.from)[0];
  const spam = /^yes/i.test(String(parsed.headers.get("x-spam-status") ?? ""));
  const text = parsed.text ?? "";
  const html = typeof parsed.html === "string" ? parsed.html : null;
  const refs = ([] as string[]).concat(parsed.references ?? []);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const box of boxes) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO messages
           (mailbox_id, direction, folder, status, message_id, in_reply_to, refs,
            from_addr, from_name, to_addrs, cc_addrs, subject, text_body, html_body,
            snippet, raw_s3_key, size_bytes, spam, sent_at)
         VALUES ($1,'inbound',$2,'received',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [
          box.id,
          spam ? "spam" : "inbox",
          parsed.messageId ?? null,
          parsed.inReplyTo ?? null,
          refs,
          from?.address ?? null,
          from?.name ?? null,
          JSON.stringify(flat(parsed.to)),
          JSON.stringify(flat(parsed.cc)),
          parsed.subject ?? null,
          text,
          html,
          text.replace(/\s+/g, " ").trim().slice(0, 200),
          rawKey,
          raw.length,
          spam,
          parsed.date ?? null,
        ]
      );
      if (!rows[0]) continue; // duplicate delivery
      for (const a of atts) {
        await client.query(
          `INSERT INTO attachments (message_id, filename, content_type, size_bytes, content_id, s3_key)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [rows[0].id, a.filename, a.type, a.size, a.cid, a.key]
        );
      }
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export function startLmtp() {
  const server = new SMTPServer({
    lmtp: true,
    secure: false,
    authOptional: true,
    disabledCommands: ["AUTH", "STARTTLS"],
    size: config.MAX_MESSAGE_MB * 1024 * 1024,
    logger: false,
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", async () => {
        if ((stream as any).sizeExceeded) {
          return cb(Object.assign(new Error("Message too large"), { responseCode: 552 }));
        }
        try {
          const rcpts = session.envelope.rcptTo.map((r) => r.address.toLowerCase());
          await storeInbound(Buffer.concat(chunks), rcpts);
          cb();
        } catch (err) {
          console.error("inbound store failed", err);
          // 451 = temporary: Postfix keeps the message queued and retries
          cb(Object.assign(new Error("Temporary storage failure"), { responseCode: 451 }));
        }
      });
    },
  });
  server.on("error", (e) => console.error("LMTP error", e));
  server.listen(config.LMTP_PORT, "127.0.0.1", () =>
    console.log(`LMTP listening on 127.0.0.1:${config.LMTP_PORT}`)
  );
}