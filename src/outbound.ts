import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import { randomUUID } from "node:crypto";
import { config } from "./config";
import { pool } from "./db";
import { putObject } from "./s3";

const transport = nodemailer.createTransport({
  host: config.SMTP_RELAY_HOST,
  port: config.SMTP_RELAY_PORT,
  secure: false,
  ignoreTLS: true, // loopback to local Postfix; Postfix does TLS to the internet
});

export interface SendInput {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: { filename: string; contentBase64: string; contentType?: string }[];
}

export async function sendMail(input: SendInput) {
  const from = input.from.toLowerCase();
  const { rows } = await pool.query<{ id: string; display_name: string | null }>(
    "SELECT id, display_name FROM mailboxes WHERE address = $1 AND active",
    [from]
  );
  if (!rows[0]) throw Object.assign(new Error("Unknown sender mailbox"), { statusCode: 404 });
  const mailbox = rows[0];

  const domain = from.split("@")[1];
  const messageId = `<${randomUUID()}@${domain}>`;

  const raw = await new MailComposer({
    from: mailbox.display_name ? { name: mailbox.display_name, address: from } : from,
    to: input.to,
    cc: input.cc,
    subject: input.subject,
    text: input.text,
    html: input.html,
    messageId,
    inReplyTo: input.inReplyTo,
    references: input.references,
    attachments: input.attachments?.map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.contentBase64, "base64"),
      contentType: a.contentType,
    })),
  })
    .compile()
    .build(); // Bcc is intentionally not written into the headers

  const rawKey = `raw/sent/${new Date().toISOString().slice(0, 7).replace("-", "/")}/${randomUUID()}.eml`;
  await putObject(rawKey, raw, "message/rfc822");

  const recipients = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])];
  try {
    await transport.sendMail({ envelope: { from, to: recipients }, raw });
  } catch (e) {
    throw Object.assign(new Error("Mail relay rejected the message: " + (e as Error).message), {
      statusCode: 502,
    });
  }

  const text = input.text ?? "";
  const { rows: saved } = await pool.query<{ id: string }>(
    `INSERT INTO messages
       (mailbox_id, direction, folder, status, message_id, in_reply_to, refs, from_addr,
        from_name, to_addrs, cc_addrs, subject, text_body, html_body, snippet,
        raw_s3_key, size_bytes, is_read, sent_at)
     VALUES ($1,'outbound','sent','queued',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,true,now())
     RETURNING id`,
    [
      mailbox.id,
      messageId,
      input.inReplyTo ?? null,
      input.references ?? [],
      from,
      mailbox.display_name,
      JSON.stringify(input.to.map((address) => ({ name: "", address }))),
      JSON.stringify((input.cc ?? []).map((address) => ({ name: "", address }))),
      input.subject,
      text,
      input.html ?? null,
      text.replace(/\s+/g, " ").trim().slice(0, 200),
      rawKey,
      raw.length,
    ]
  );
  return { id: saved[0]?.id, messageId, status: "queued" };
}