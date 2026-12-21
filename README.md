# Self-Hosted Mail Server on AWS EC2

Runs on an EC2 instance, receives mail directly and sends it through Amazon SES. Send and receive email for your own domains (and talk to Gmail, Yahoo, Outlook and any other mail provider), with every message stored in **local PostgreSQL** and every raw message and attachment stored in an **S3 bucket**.

---

## 1. Architecture

```
                         INBOUND
 Gmail / Yahoo / Outlook / any MTA
              │  SMTP :25 (STARTTLS)
              ▼
   ┌─────────────────────┐   milter   ┌───────────┐
   │ Postfix             │◄──────────►│ Rspamd    │  spam scoring, SPF/DKIM/DMARC
   │ (MTA + mail queue)  │            │ + Redis   │  check, DKIM signing (outbound)
   └─────────┬───────────┘            └───────────┘
             │ LMTP 127.0.0.1:2424
             ▼
   ┌─────────────────────┐   raw .eml + attachments   ┌──────────────┐
   │ Mail app (Node/TS)  │───────────────────────────►│ S3 bucket    │
   │  - LMTP receiver    │                            └──────────────┘
   │  - REST API         │   metadata, bodies, search ┌──────────────┐
   │  - outbound sender  │───────────────────────────►│ PostgreSQL   │
   └─────────┬───────────┘                            └──────────────┘
             │ SMTP 127.0.0.1:25 (outbound hand-off)
             ▼
          Postfix queue ──► retries, TLS, DKIM (Rspamd) ──► Amazon SES :587 ──► remote MTAs
                         OUTBOUND
```

**Why this design**

| Concern | Handled by |
|---|---|
| Talking to every provider (Gmail, Yahoo, Outlook, custom) | Postfix. It is the standard MTA; all providers speak SMTP to it. |
| Queueing, retries, bounces, TLS | Postfix |
| Spam filtering, SPF/DKIM/DMARC verification, DKIM signing | Rspamd |
| Storing mail in Postgres, files in S3, API | Your Node.js app |
| Managing domains and mailboxes | Postgres tables (Postfix reads them directly) |

You do **not** write an SMTP server from scratch for the internet-facing side. That is where deliverability and security bugs live. Your code only receives already-filtered mail over local LMTP and hands outbound mail to Postfix.

> **Scope note:** This guide gives you SMTP in/out, storage, and a REST API. It does **not** include IMAP/POP3, so Outlook/Thunderbird/phone mail apps cannot connect yet. See [Section 15](#15-optional-extensions) to add Dovecot, or build a web UI on the API.

---

## 2. Before you start

1. **EC2 blocks outbound port 25 to public addresses by default.** This guide sends through Amazon SES on port 587 instead (Section 14). Inbound port 25 only needs a security group rule.
2. **SES starts in a sandbox:** 200 messages per 24 hours, 1 per second, and only to verified recipients. Request production access early.
3. **SPF, DKIM and DMARC should all be set up.** Gmail and Yahoo require them for bulk senders.
4. **Watch bounce and complaint rates.** SES can pause sending if they are high.
5. **You are responsible for security.** Never run an open relay.

---

## 3. Prerequisites

| Item | Requirement |
|---|---|
| EC2 | Ubuntu 24.04, `t3.small` (2 GB RAM) minimum, 30 GB encrypted gp3 volume |
| IP | An Elastic IP attached to the instance |
| Domain | One you control, with access to its DNS. Examples use `example.com` |
| Mail hostname | `mail.example.com` (A record to the Elastic IP) |
| AWS services | S3, SES and an IAM role, ideally in one region |

Replace these placeholders everywhere:

- `example.com`: your mail domain
- `mail.example.com`: the mail server hostname
- `YOUR_ELASTIC_IP`: the Elastic IP
- `REGION`: your AWS region, for example `ap-south-1`
- `CHANGE_ME_*`: passwords/secrets you generate

---

## 4. Step 1: Launch and harden the EC2 instance

### 4.1 Launch

1. Launch an Ubuntu 24.04 instance with your SSH key pair. Require IMDSv2.
2. Allocate an **Elastic IP** (EC2 → Elastic IPs) and associate it with the instance.
3. Create the S3 bucket and IAM role (Section 7) and attach the role to the instance.

### 4.2 Security group (inbound)

| Port | Source | Purpose |
|---|---|---|
| 22 | Your IP only | SSH |
| 25 | 0.0.0.0/0 | Inbound mail |
| 80 | 0.0.0.0/0 | Let's Encrypt and redirect |
| 443 | 0.0.0.0/0 | API |

Keep the default allow-all outbound rule. **Never expose 5432, 2424, 3000 or 11332.**

### 4.3 Basic setup

```bash
ssh -i your-key.pem ubuntu@YOUR_ELASTIC_IP
sudo -i        # run the server commands in this guide as root

hostnamectl set-hostname mail.example.com
echo "preserve_hostname: true" > /etc/cloud/cloud.cfg.d/99-hostname.cfg
echo "127.0.1.1 mail.example.com mail" >> /etc/hosts

apt update && apt -y upgrade
apt -y install ufw fail2ban unattended-upgrades curl git dnsutils swaks ca-certificates gnupg netcat-openbsd

# Non-root admin user
adduser deploy
usermod -aG sudo deploy
mkdir -p /home/deploy/.ssh && cp /home/ubuntu/.ssh/authorized_keys /home/deploy/.ssh/
chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh
```

Confirm `ssh deploy@YOUR_ELASTIC_IP` works in a second terminal. Then disable root and password logins:

```bash
printf 'PermitRootLogin no\nPasswordAuthentication no\n' > /etc/ssh/sshd_config.d/00-hardening.conf
systemctl restart ssh
```

### 4.4 Host firewall

```bash
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp
ufw allow 25/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
systemctl enable --now fail2ban unattended-upgrades
```

### 4.5 Test the SES connection

```bash
nc -vz -w 8 email-smtp.REGION.amazonaws.com 587
```

---

## 5. Step 2: DNS records

Create these in Route 53 or your DNS provider.

| Type | Name | Value | Notes |
|---|---|---|---|
| A | `mail` | `YOUR_ELASTIC_IP` | Mail host |
| MX | `@` | `mail.example.com` (priority `10`) | Inbound mail |
| TXT | `@` | `v=spf1 include:amazonses.com ~all` | SPF |
| CNAME | 3 records given by SES | shown in the SES console | SES Easy DKIM |
| TXT | `mail._domainkey` | generated in Step 8 | Rspamd DKIM key |
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:dmarc@example.com; fo=1` | DMARC |

### Reverse DNS

After the A record resolves, go to EC2 → Elastic IPs → Actions → **Update reverse DNS** and enter `mail.example.com`. This matters most if you later send directly on port 25.

```bash
dig +short mail.example.com        # YOUR_ELASTIC_IP
dig -x YOUR_ELASTIC_IP +short      # mail.example.com.
```

---

## 6. Step 3: PostgreSQL

```bash
apt -y install postgresql postgresql-contrib
systemctl enable --now postgresql
```

Postgres listens on localhost only by default. Keep it that way.

### 6.1 Create database and users

```bash
sudo -u postgres psql <<'SQL'
CREATE USER mailapp WITH PASSWORD 'CHANGE_ME_APP_DB_PASSWORD';
CREATE USER postfix_ro WITH PASSWORD 'CHANGE_ME_POSTFIX_DB_PASSWORD';
CREATE DATABASE mailserver OWNER mailapp;
SQL
```

### 6.2 Schema

Save as `sql/schema.sql` in your project (Step 5) and apply it:

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE IF NOT EXISTS domains (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  domain        citext NOT NULL UNIQUE,
  dkim_selector text   NOT NULL DEFAULT 'mail',
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mailboxes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id    uuid NOT NULL REFERENCES domains(id) ON DELETE CASCADE,
  address      citext NOT NULL UNIQUE,
  display_name text,
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox_id    uuid NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  direction     text NOT NULL CHECK (direction IN ('inbound','outbound')),
  folder        text NOT NULL DEFAULT 'inbox',     -- inbox | sent | spam | trash
  status        text NOT NULL DEFAULT 'received',  -- received | queued | failed
  message_id    text,
  in_reply_to   text,
  refs          text[] NOT NULL DEFAULT '{}',
  from_addr     text,
  from_name     text,
  to_addrs      jsonb NOT NULL DEFAULT '[]',
  cc_addrs      jsonb NOT NULL DEFAULT '[]',
  subject       text,
  text_body     text,
  html_body     text,
  snippet       text,
  raw_s3_key    text NOT NULL,
  size_bytes    integer NOT NULL,
  spam          boolean NOT NULL DEFAULT false,
  is_read       boolean NOT NULL DEFAULT false,
  sent_at       timestamptz,
  received_at   timestamptz NOT NULL DEFAULT now(),
  search        tsvector GENERATED ALWAYS AS (
                  to_tsvector('simple',
                    coalesce(subject,'') || ' ' || coalesce(from_addr,'') || ' ' || coalesce(text_body,''))
                ) STORED
);

CREATE UNIQUE INDEX IF NOT EXISTS messages_dedupe
  ON messages (mailbox_id, folder, message_id);
CREATE INDEX IF NOT EXISTS messages_list
  ON messages (mailbox_id, folder, received_at DESC);
CREATE INDEX IF NOT EXISTS messages_search
  ON messages USING gin (search);

CREATE TABLE IF NOT EXISTS attachments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id   uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename     text NOT NULL,
  content_type text,
  size_bytes   integer,
  content_id   text,
  s3_key       text NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_msg ON attachments (message_id);

-- Read-only access for Postfix lookups
GRANT SELECT ON domains, mailboxes TO postfix_ro;
```

Apply:

```bash
sudo -u postgres psql -d mailserver -f sql/schema.sql
sudo -u postgres psql -d mailserver -c "GRANT ALL ON ALL TABLES IN SCHEMA public TO mailapp;"
```

> Because `schema.sql` is run as `postgres`, tables are owned by `postgres`. The `GRANT ALL` above gives your app what it needs. Alternatively run the schema as `mailapp`.

---

## 7. Step 4: S3 bucket and IAM role

1. Create a bucket, for example `example-mail-storage`, with **Block all public access** on.
2. Enable default encryption (SSE-S3) and versioning.
3. Create an IAM role with **EC2** as the trusted service and this inline policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::example-mail-storage/*"
    }
  ]
}
```

4. Attach the role to the instance (EC2 → Actions → Security → Modify IAM role).

The AWS SDK reads the role's temporary credentials automatically, so **no access keys are stored on the server**.

Object layout:

```
raw/YYYY/MM/<uuid>.eml
attachments/YYYY/MM/<uuid>/<filename>
backups/db/
```

---

## 8. Step 5: The application (Node.js + TypeScript)

### 8.1 Install Node.js 22

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt -y install nodejs
node -v
```

### 8.2 Create the project

```bash
useradd --system --create-home --shell /usr/sbin/nologin mailapp
mkdir -p /opt/mailserver && chown deploy:deploy /opt/mailserver
cd /opt/mailserver

npm init -y
npm i fastify@4 zod pg dotenv smtp-server mailparser nodemailer \
      @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
npm i -D typescript tsx @types/node @types/pg @types/smtp-server \
         @types/mailparser @types/nodemailer
mkdir -p src sql scripts
```

`package.json` scripts section:

```json
"scripts": {
  "build": "tsc",
  "start": "node dist/index.js",
  "dev": "tsx watch src/index.ts"
}
```

`tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "commonjs",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true
  },
  "include": ["src"]
}
```

### 8.3 Environment file

`/opt/mailserver/.env` (never commit this file):

```ini
DATABASE_URL=postgres://mailapp:CHANGE_ME_APP_DB_PASSWORD@127.0.0.1:5432/mailserver

S3_BUCKET=example-mail-storage
S3_REGION=REGION
# S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com   # only for non-AWS
S3_FORCE_PATH_STYLE=false
# No AWS keys: the instance IAM role supplies credentials

# Generate with: openssl rand -hex 32
API_TOKEN=CHANGE_ME_64_HEX_CHARS
API_PORT=3000
LMTP_PORT=2424
SMTP_RELAY_HOST=127.0.0.1
SMTP_RELAY_PORT=25
MAX_MESSAGE_MB=25
```

```bash
chmod 600 .env
```

### 8.4 `src/config.ts`

```ts
import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_REGION: z.string().default("us-east-1"),
  S3_ENDPOINT: z.string().optional(),
  S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("false"),
  API_TOKEN: z.string().min(32),
  API_PORT: z.coerce.number().default(3000),
  LMTP_PORT: z.coerce.number().default(2424),
  SMTP_RELAY_HOST: z.string().default("127.0.0.1"),
  SMTP_RELAY_PORT: z.coerce.number().default(25),
  MAX_MESSAGE_MB: z.coerce.number().default(25),
});

export const config = schema.parse(process.env);
```

### 8.5 `src/db.ts`

```ts
import { Pool } from "pg";
import { config } from "./config";

export const pool = new Pool({ connectionString: config.DATABASE_URL, max: 10 });

// An idle connection dropping must not crash the process
pool.on("error", (err) => console.error("postgres pool error", err));
```

### 8.6 `src/s3.ts`

```ts
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { config } from "./config";

export const s3 = new S3Client({
  region: config.S3_REGION,
  endpoint: config.S3_ENDPOINT,
  forcePathStyle: config.S3_FORCE_PATH_STYLE === "true",
});

export async function putObject(key: string, body: Buffer, contentType?: string) {
  await s3.send(
    new PutObjectCommand({
      Bucket: config.S3_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType || "application/octet-stream",
    })
  );
}

export function presign(key: string, filename?: string, expiresIn = 300) {
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: config.S3_BUCKET,
      Key: key,
      ResponseContentDisposition: filename
        ? `attachment; filename="${filename.replace(/"/g, "")}"`
        : undefined,
    }),
    { expiresIn }
  );
}
```

### 8.7 `src/inbound.ts` (receives mail from Postfix over LMTP)

```ts
import { SMTPServer } from "smtp-server";
import { simpleParser, AddressObject } from "mailparser";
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
```

### 8.8 `src/outbound.ts` (sends via Postfix)

```ts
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
  return { id: saved[0].id, messageId, status: "queued" };
}
```

> `queued` means Postfix accepted the message. Final delivery happens asynchronously, with retries for up to 5 days by default. Failed deliveries come back as a bounce (DSN) email to the sender's mailbox, which lands in the inbox through the inbound path.

### 8.9 `src/api.ts`

```ts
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
    if (status >= 500) app.log.error(err);
    reply.code(status).send({ error: status >= 500 ? "internal error" : err.message });
  });

  // ---- Mailboxes ----
  app.post("/v1/mailboxes", async (req, reply) => {
    const body = z
      .object({ address: z.string().email(), displayName: z.string().optional() })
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
        from: z.string().email(),
        to: z.array(z.string().email()).min(1).max(50),
        cc: z.array(z.string().email()).max(50).optional(),
        bcc: z.array(z.string().email()).max(50).optional(),
        subject: z.string().max(998),
        text: z.string().optional(),
        html: z.string().optional(),
        inReplyTo: z.string().optional(),
        references: z.array(z.string()).optional(),
        attachments: z
          .array(
            z.object({
              filename: z.string(),
              contentBase64: z.string(),
              contentType: z.string().optional(),
            })
          )
          .max(10)
          .optional(),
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
        before: z.string().datetime().optional(),
        search: z.string().optional(),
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
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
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
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({ isRead: z.boolean().optional(), folder: z.enum(["inbox", "sent", "spam", "trash"]).optional() })
      .parse(req.body);
    const { rowCount } = await pool.query(
      `UPDATE messages SET is_read = COALESCE($2, is_read), folder = COALESCE($3, folder) WHERE id = $1`,
      [id, body.isRead ?? null, body.folder ?? null]
    );
    return rowCount ? { ok: true } : reply.code(404).send({ error: "not found" });
  });

  await app.listen({ port: config.API_PORT, host: "127.0.0.1" });
}
```

> **Rendering safety:** `html_body` is untrusted content from the internet. If you build a UI, sanitize it (DOMPurify) and render it in a sandboxed iframe with remote images blocked by default.

### 8.10 `src/index.ts`

```ts
import { startLmtp } from "./inbound";
import { startApi } from "./api";

startLmtp();
startApi().catch((e) => {
  console.error(e);
  process.exit(1);
});
```

### 8.11 Build and apply the schema

```bash
cd /opt/mailserver
# put the SQL from section 6.2 into sql/schema.sql first
sudo -u postgres psql -d mailserver -f sql/schema.sql
sudo -u postgres psql -d mailserver -c "GRANT ALL ON ALL TABLES IN SCHEMA public TO mailapp;"

npm run build
```

---

## 9. Step 6: TLS certificates and reverse proxy

Nginx serves the API over HTTPS; the same Let's Encrypt certificate is used by Postfix.

```bash
apt -y install nginx certbot python3-certbot-nginx
```

`/etc/nginx/sites-available/mail.example.com`:

```nginx
server {
    listen 80;
    server_name mail.example.com;

    client_max_body_size 40m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

```bash
ln -s /etc/nginx/sites-available/mail.example.com /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx

certbot --nginx -d mail.example.com --agree-tos -m you@example.com --redirect
```

Reload Postfix automatically when the cert renews:

```bash
cat >/etc/letsencrypt/renewal-hooks/deploy/postfix.sh <<'EOF'
#!/bin/sh
systemctl reload postfix
EOF
chmod +x /etc/letsencrypt/renewal-hooks/deploy/postfix.sh
```

---

## 10. Step 7: Postfix (the mail transfer agent)

```bash
DEBIAN_FRONTEND=noninteractive apt -y install postfix postfix-pgsql
```

### 10.1 Database lookups

```bash
mkdir -p /etc/postfix/pgsql

cat >/etc/postfix/pgsql/domains.cf <<'EOF'
user = postfix_ro
password = CHANGE_ME_POSTFIX_DB_PASSWORD
hosts = 127.0.0.1
dbname = mailserver
query = SELECT 1 FROM domains WHERE domain = '%s' AND active
EOF

cat >/etc/postfix/pgsql/mailboxes.cf <<'EOF'
user = postfix_ro
password = CHANGE_ME_POSTFIX_DB_PASSWORD
hosts = 127.0.0.1
dbname = mailserver
query = SELECT 1 FROM mailboxes WHERE address = '%s' AND active
EOF

chown root:postfix /etc/postfix/pgsql/*.cf
chmod 640 /etc/postfix/pgsql/*.cf
```

### 10.2 Main configuration

```bash
postconf -e "myhostname = mail.example.com"
postconf -e "myorigin = mail.example.com"
postconf -e "mydestination = localhost"
postconf -e "inet_interfaces = all"
postconf -e "inet_protocols = ipv4"
postconf -e "mynetworks = 127.0.0.0/8"
postconf -e "relayhost ="

# Virtual domains and mailboxes come from Postgres; delivery goes to the Node app via LMTP
postconf -e "virtual_mailbox_domains = pgsql:/etc/postfix/pgsql/domains.cf"
postconf -e "virtual_mailbox_maps = pgsql:/etc/postfix/pgsql/mailboxes.cf"
postconf -e "virtual_transport = lmtp:inet:127.0.0.1:2424"
postconf -e "lmtp_destination_recipient_limit = 1"

# Size limit: 25 MB (keep in sync with MAX_MESSAGE_MB)
postconf -e "message_size_limit = 26214400"
postconf -e "mailbox_size_limit = 0"

# TLS (inbound and outbound), opportunistic like Gmail/Outlook expect
postconf -e "smtpd_tls_cert_file = /etc/letsencrypt/live/mail.example.com/fullchain.pem"
postconf -e "smtpd_tls_key_file = /etc/letsencrypt/live/mail.example.com/privkey.pem"
postconf -e "smtpd_tls_security_level = may"
postconf -e "smtp_tls_security_level = may"
postconf -e "smtpd_tls_protocols = >=TLSv1.2"
postconf -e "smtp_tls_protocols = >=TLSv1.2"
postconf -e "smtpd_tls_loglevel = 1"
postconf -e "smtp_tls_loglevel = 1"
postconf -e "smtp_tls_CAfile = /etc/ssl/certs/ca-certificates.crt"

# Abuse protection: NEVER be an open relay
postconf -e "smtpd_helo_required = yes"
postconf -e "disable_vrfy_command = yes"
postconf -e "smtpd_relay_restrictions = permit_mynetworks, reject_unauth_destination"
postconf -e "smtpd_recipient_restrictions = permit_mynetworks, reject_unauth_destination, reject_non_fqdn_recipient, reject_unknown_recipient_domain"
postconf -e "smtpd_helo_restrictions = permit_mynetworks, reject_invalid_helo_hostname, reject_non_fqdn_helo_hostname"
postconf -e "smtpd_sender_restrictions = permit_mynetworks, reject_non_fqdn_sender, reject_unknown_sender_domain"

# Rspamd milter (spam filter, SPF/DKIM/DMARC checks, DKIM signing)
postconf -e "milter_protocol = 6"
postconf -e "milter_default_action = accept"
postconf -e "smtpd_milters = inet:127.0.0.1:11332"
postconf -e "non_smtpd_milters = inet:127.0.0.1:11332"
postconf -e "milter_mail_macros = i {mail_addr} {client_addr} {client_name} {auth_authen}"
```

Because `mynetworks` is loopback only, **only your own app on this server can send through Postfix**. The internet can only deliver mail *to* your domains.

```bash
systemctl enable postfix
```

(Do not restart yet; Rspamd comes next.)

---

## 11. Step 8: Rspamd (spam filtering + DKIM signing)

```bash
apt -y install rspamd redis-server
systemctl enable --now redis-server
```

### 11.1 Configuration

```bash
# Redis backend for statistics/history
cat >/etc/rspamd/local.d/redis.conf <<'EOF'
servers = "127.0.0.1";
EOF

# Run as a milter on 127.0.0.1:11332 for Postfix
cat >/etc/rspamd/local.d/worker-proxy.inc <<'EOF'
milter = yes;
timeout = 120s;
upstream "local" {
  default = yes;
  self_scan = yes;
}
bind_socket = "127.0.0.1:11332";
EOF

# Add useful headers to inbound mail (the app reads X-Spam-Status)
cat >/etc/rspamd/local.d/milter_headers.conf <<'EOF'
use = ["x-spam-status", "x-spam-level", "authentication-results"];
authenticated_headers = ["authentication-results"];
EOF

# DKIM-sign outgoing mail for every domain that has a key file
cat >/etc/rspamd/local.d/dkim_signing.conf <<'EOF'
enabled = true;
selector = "mail";
path = "/var/lib/rspamd/dkim/$domain.$selector.key";
use_domain = "header";
allow_username_mismatch = true;
sign_local = true;
sign_authenticated = true;
EOF

# Spam thresholds (tune later): add header at 6, reject at 15
cat >/etc/rspamd/local.d/actions.conf <<'EOF'
reject = 15;
add_header = 6;
greylist = 4;
EOF
```

Optionally set a password for the Rspamd web UI (kept on localhost; reach it with an SSH tunnel):

```bash
rspamadm pw   # paste the hash into /etc/rspamd/local.d/worker-controller.inc as: password = "$2$...";
```

### 11.2 Script to add a domain (generates DKIM key + registers the domain)

`scripts/add-domain.sh`:

```bash
#!/usr/bin/env bash
# Usage: sudo ./scripts/add-domain.sh example.com [selector]
set -euo pipefail

DOMAIN="${1:?usage: add-domain.sh example.com [selector]}"
SELECTOR="${2:-mail}"
KEYDIR=/var/lib/rspamd/dkim
KEY="$KEYDIR/$DOMAIN.$SELECTOR.key"

mkdir -p "$KEYDIR"
if [ ! -f "$KEY" ]; then
  rspamadm dkim_keygen -s "$SELECTOR" -d "$DOMAIN" -b 2048 -k "$KEY" | tee "$KEYDIR/$DOMAIN.$SELECTOR.dns.txt"
  chown _rspamd:_rspamd "$KEY"
  chmod 640 "$KEY"
else
  echo "Key already exists; existing DNS record:"
  cat "$KEYDIR/$DOMAIN.$SELECTOR.dns.txt"
fi

sudo -u postgres psql -d mailserver -v d="$DOMAIN" -v s="$SELECTOR" <<'SQL'
INSERT INTO domains (domain, dkim_selector) VALUES (:'d', :'s') ON CONFLICT (domain) DO NOTHING;
SQL

systemctl reload rspamd
echo
echo "Add the TXT record above to DNS as: ${SELECTOR}._domainkey.${DOMAIN}"
```

```bash
chmod +x scripts/add-domain.sh
sudo ./scripts/add-domain.sh example.com mail
```

Copy the printed `v=DKIM1; k=rsa; p=...` value into the DNS TXT record `mail._domainkey` from Step 2. (The value may be split in quoted chunks; DNS panels usually want it joined into one string.)

### 11.3 Start everything

```bash
systemctl restart rspamd
systemctl restart postfix
systemctl status rspamd postfix --no-pager
```

---

## 12. Step 9: Run the app as a service

`/etc/systemd/system/mailserver.service`:

```ini
[Unit]
Description=Mail app (LMTP receiver + API)
After=network.target postgresql.service postfix.service
Wants=postgresql.service

[Service]
Type=simple
User=mailapp
WorkingDirectory=/opt/mailserver
EnvironmentFile=/opt/mailserver/.env
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
chown -R mailapp:mailapp /opt/mailserver
systemctl daemon-reload
systemctl enable --now mailserver
journalctl -u mailserver -f
```

Smoke-test the API:

```bash
curl -s http://127.0.0.1:3000/healthz
```

---

## 13. Step 10: Create mailboxes and test end to end

### 13.1 Create a mailbox

```bash
export TOKEN=$(sudo grep ^API_TOKEN /opt/mailserver/.env | cut -d= -f2)

curl -s -X POST https://mail.example.com/v1/mailboxes \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"address":"hello@example.com","displayName":"Hello Team"}'
```

### 13.2 Verify DNS

```bash
dig +short MX example.com
dig +short TXT example.com                    # SPF
dig +short TXT mail._domainkey.example.com    # DKIM
dig +short TXT _dmarc.example.com             # DMARC
dig -x YOUR_ELASTIC_IP +short                     # PTR
```

### 13.3 Test sending (to Gmail, Yahoo and Outlook)

```bash
curl -s -X POST https://mail.example.com/v1/send \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{
    "from": "hello@example.com",
    "to": ["your.name@gmail.com"],
    "subject": "Test from my own mail server",
    "text": "It works.",
    "html": "<p>It <b>works</b>.</p>"
  }'
```

Complete Section 14 before this test. Repeat with a Yahoo and an Outlook/Hotmail address. In Gmail, open the message → **Show original** and confirm:

```
SPF:   PASS
DKIM:  PASS
DMARC: PASS
```

Also send a message to the free test address from https://www.mail-tester.com. Aim for 9/10 or higher.

### 13.4 Test receiving

Reply to your own test message from Gmail, or send any mail to `hello@example.com`, then:

```bash
curl -s "https://mail.example.com/v1/mailboxes/hello@example.com/messages?folder=inbox" \
  -H "Authorization: Bearer $TOKEN"
```

Confirm the row exists in Postgres and the object exists in S3:

```bash
sudo -u postgres psql -d mailserver -c "SELECT id, from_addr, subject, raw_s3_key FROM messages ORDER BY received_at DESC LIMIT 5;"
```

### 13.5 Confirm you are not an open relay

From a different machine (not the EC2 instance):

```bash
swaks --server mail.example.com --port 25 \
      --from someone@gmail.com --to victim@yahoo.com
```

This **must** fail with `Relay access denied`.

### 13.6 Where to look when something breaks

```bash
journalctl -u postfix -n 100 --no-pager     # or: tail -f /var/log/mail.log
journalctl -u mailserver -n 100 --no-pager
journalctl -u rspamd -n 100 --no-pager
postqueue -p                                 # what is stuck in the queue
postqueue -f                                 # retry the queue now
```

---

## 14. Outbound mail through Amazon SES (required)

Complete this before sending any test mail.

1. In SES (same region), **create a domain identity** for `example.com` with Easy DKIM and publish the 3 CNAME records.
2. **Request production access.** Until approved, you can only send to verified addresses.
3. In SES → **SMTP settings**, create SMTP credentials. These are not the same as IAM access keys.
4. Configure Postfix:

```bash
apt -y install libsasl2-modules
echo "[email-smtp.REGION.amazonaws.com]:587 SMTP_USER:SMTP_PASSWORD" > /etc/postfix/sasl_passwd
chmod 600 /etc/postfix/sasl_passwd && postmap /etc/postfix/sasl_passwd

postconf -e "relayhost = [email-smtp.REGION.amazonaws.com]:587"
postconf -e "smtp_sasl_auth_enable = yes"
postconf -e "smtp_sasl_password_maps = hash:/etc/postfix/sasl_passwd"
postconf -e "smtp_sasl_security_options = noanonymous"
postconf -e "smtp_tls_security_level = encrypt"
systemctl restart postfix
```

Notes:

- SES replaces the `Message-ID` header, so the ID saved by the app differs from the one recipients see. Do not rely on it to match replies.
- Optional: set a custom MAIL FROM domain such as `bounce.example.com` in SES and publish the records it shows.
- Every extra domain needs its own SES identity.

### Alternative: send directly on port 25

Submit AWS's **Request to remove email sending limitations** form (approval is not guaranteed). Then skip the Postfix settings above, add `ip4:YOUR_ELASTIC_IP` to SPF, set reverse DNS, and warm up the IP gradually.

---

## 15. Optional extensions

| Need | Approach |
|---|---|
| Use Outlook, Thunderbird, iPhone Mail with these mailboxes | Add **Dovecot** for IMAP (993) and SASL auth for SMTP submission (587). You would add a `password_hash` column to `mailboxes`, point Dovecot's `passdb` at Postgres, and expose 587/993 in the firewall. |
| Web UI | Build a Next.js client against the REST API. Sanitize HTML and block remote images. |
| Aliases / forwarding | Add an `aliases` table and a `virtual_alias_maps = pgsql:...` lookup in Postfix. |
| Catch-all | Add a wildcard lookup in `virtual_alias_maps`. |
| Virus scanning | `apt install clamav-daemon` and enable Rspamd's `antivirus` module. |
| Larger attachments on send | Add an endpoint that issues S3 presigned upload URLs; the app composes the message from the uploaded object. |
| MTA-STS / TLS-RPT | Publish `_mta-sts` and `_smtp._tls` TXT records plus a policy file at `https://mta-sts.example.com/.well-known/mta-sts.txt`. |

---

## 16. Deliverability and warm-up checklist

- [ ] SES production access approved and domain identity verified
- [ ] SES bounce and complaint alerts configured
- [ ] SPF, DKIM, and DMARC all pass in Gmail's "Show original"
- [ ] TLS works on port 25 (check: `openssl s_client -starttls smtp -connect mail.example.com:25`)
- [ ] IP not on major blocklists (MXToolbox)
- [ ] `abuse@` and `postmaster@` mailboxes exist for the domain
- [ ] **Warm up:** increase volume gradually, sending only to real, engaged recipients
- [ ] Never send cold or purchased lists
- [ ] Bulk or marketing mail has an unsubscribe link plus `List-Unsubscribe` and `List-Unsubscribe-Post` headers (required by Gmail/Yahoo for senders above 5,000 messages/day)
- [ ] Register with **Google Postmaster Tools** and Microsoft **SNDS / JMRP** to watch reputation
- [ ] Raise DMARC from `p=none` to `quarantine` to `reject` only after reports look clean
- [ ] Tighten SPF from `~all` to `-all` once stable

**Provider notes**

| Provider | What to expect |
|---|---|
| Gmail | Strict about authentication and complaint rate. Passing SPF/DKIM/DMARC with a good PTR is usually enough. |
| Yahoo | Same sender rules as Gmail. Complaint feedback loop available through their sender hub. |
| Outlook / Hotmail / Microsoft 365 | Strictest with new IPs. Expect initial junk-foldering. Register in SNDS, warm up slowly, or check SES reputation metrics. |
| Custom domains | Behave according to their own MTA. Authentication and PTR cover most cases. |

---

## 17. Backups and operations

### Nightly Postgres backup to S3

`/usr/local/bin/backup-mail-db.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail
STAMP=$(date -u +%F)
sudo -u postgres pg_dump -Fc mailserver > /tmp/mailserver-$STAMP.dump
/snap/bin/aws s3 cp /tmp/mailserver-$STAMP.dump s3://example-mail-storage/backups/db/mailserver-$STAMP.dump
rm /tmp/mailserver-$STAMP.dump
```

```bash
snap install aws-cli --classic
chmod +x /usr/local/bin/backup-mail-db.sh
echo "30 2 * * * root /usr/local/bin/backup-mail-db.sh" > /etc/cron.d/mail-db-backup
```

(The instance role already covers the `backups/` prefix. Also take EBS snapshots with AWS Backup or Data Lifecycle Manager, and back up `/var/lib/rspamd/dkim/` and `/etc/postfix/` somewhere safe. Losing the DKIM keys means regenerating and republishing DNS.)

### Deploying updates

```bash
cd /opt/mailserver
git pull                     # or rsync your build
npm ci && npm run build
sudo systemctl restart mailserver
```

Postfix retries on a 451 response, so a brief app restart does not lose inbound mail.

### Monitoring

- `postqueue -p | tail -1` for queue size (alert if it keeps growing)
- `journalctl -u mailserver -p err` for application errors
- `GET /healthz` behind an uptime monitor
- Disk usage on the instance (Postfix queue, logs) and S3 bucket size

---

## 18. Troubleshooting

| Symptom | Likely cause and fix |
|---|---|
| `Connection timed out` sending to Gmail | Port 25 is blocked on EC2. Configure the SES relay (Section 14). |
| Gmail: "550-5.7.25 PTR record" | Reverse DNS is missing or wrong. Fix PTR to `mail.example.com`. |
| SPF / DKIM / DMARC fail | Check the DNS records with `dig`. DKIM: confirm `/var/lib/rspamd/dkim/example.com.mail.key` exists, is readable by `_rspamd`, and the selector matches (`mail`). |
| Mail lands in spam at Outlook | Check SPF, DKIM, DMARC, content and SES reputation metrics. |
| Inbound mail never arrives | Check MX record, port 25 open in both `ufw` and the security group, and `postqueue -p`. Confirm the mailbox exists and is `active`. |
| `Recipient address rejected: User unknown` | Mailbox/domain missing in Postgres or the `postfix_ro` user lacks `SELECT`. |
| Messages stuck in queue with `451 Temporary storage failure` | The app could not reach S3 or Postgres. Check `journalctl -u mailserver` and the instance IAM role. |
| `Relay access denied` when the app sends | `mynetworks` must include `127.0.0.0/8`. Check `postconf mynetworks`. |
| Rspamd not signing | Check `journalctl -u rspamd`, key permissions, and that the From domain matches a key file name. |

---

## 19. Security checklist

- [ ] SSH: restricted to your IP, key-only, root login disabled, fail2ban active
- [ ] Only ports 22, 25, 80, 443 reachable from the internet (add 587/993 only if you add Dovecot)
- [ ] Postgres bound to localhost; separate read-only user for Postfix
- [ ] `.env` is `chmod 600`; the API token is 32+ random bytes; rotate periodically
- [ ] S3 bucket private, encrypted, versioned; instance role scoped to that bucket only; IMDSv2 required
- [ ] API served only over HTTPS (consider restricting it by IP in nginx or putting it behind a VPN)
- [ ] Open-relay test passes (Section 13.5)
- [ ] `unattended-upgrades` enabled for security patches
- [ ] HTML email is sanitized before it is rendered anywhere

---

## 20. Hardening and error recovery

No setup prevents every attack or error. These steps reduce the risk and help you recover quickly. Run them as root after Step 10.

### 20.1 API rate limiting (Nginx)

```bash
echo 'limit_req_zone $binary_remote_addr zone=api:10m rate=10r/s;' > /etc/nginx/conf.d/ratelimit.conf
sed -i '/proxy_pass http:\/\/127.0.0.1:3000;/i\        limit_req zone=api burst=30 nodelay;\n        limit_req_status 429;' /etc/nginx/sites-available/mail.example.com
nginx -t && systemctl reload nginx
```

Run the `sed` command only once. Your app should retry after a `429`.

### 20.2 Postfix connection limits

```bash
postconf -e "smtpd_client_connection_count_limit = 20"
postconf -e "smtpd_client_connection_rate_limit = 60"
postconf -e "smtpd_client_message_rate_limit = 100"
postconf -e "smtpd_helo_required = yes"
postconf -e "disable_vrfy_command = yes"
systemctl reload postfix
```

Rates are per client per minute. Localhost is exempt by default.

### 20.3 Swap space (helps avoid out-of-memory crashes)

```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

### 20.4 Health check with automatic restart

```bash
cat >/usr/local/bin/mail-health.sh <<'EOF'
#!/bin/sh
for s in postgresql redis-server rspamd nginx mailserver; do
  systemctl list-unit-files "$s.service" | grep -q "$s" || continue
  systemctl is-active --quiet "$s" || { logger -p user.err "mail-health: restarting $s"; systemctl restart "$s"; }
done
postfix status >/dev/null 2>&1 || { logger -p user.err "mail-health: restarting postfix"; systemctl restart postfix; }
[ "$(df --output=pcent / | tail -1 | tr -dc 0-9)" -lt 85 ] || logger -p user.err "mail-health: disk above 85%"
[ "$(postqueue -j | wc -l)" -lt 100 ] || logger -p user.err "mail-health: mail queue above 100"
EOF
chmod 755 /usr/local/bin/mail-health.sh
echo '*/5 * * * * root /usr/local/bin/mail-health.sh' > /etc/cron.d/mail-health
```

This writes warnings to the system log only. For notifications, add the alarms below.

### 20.5 AWS alarms

- CloudWatch alarm on `StatusCheckFailed_System` with the **recover** action.
- CloudWatch alarms for CPU credit balance, and for SES bounce and complaint rates, sending email through SNS.
- An AWS Budgets alert for unexpected cost.
- MFA on every AWS login, and GuardDuty if the budget allows.

### 20.6 Attachment virus scanning (optional)

ClamAV needs more memory, so use at least a `t3.medium` (4 GB).

```bash
apt -y install clamav-daemon
systemctl enable --now clamav-freshclam clamav-daemon
cat >/etc/rspamd/local.d/antivirus.conf <<'EOF'
clamav {
  type = "clamav";
  servers = "/var/run/clamav/clamd.ctl";
  symbol = "CLAM_VIRUS";
  action = "reject";
}
EOF
systemctl restart rspamd
```

### 20.7 Still needed before real users

- Per-user logins and per-domain permissions. One API token currently opens every mailbox.
- HTML sanitising in your user interface (see Section 8.9).
- Bounce and complaint handling from SES.
- A tested restore of your database backup.

---

## Quick command reference

```bash
# Add a domain
sudo ./scripts/add-domain.sh example.com mail

# Services
systemctl status postfix rspamd redis-server postgresql mailserver nginx

# Queue
postqueue -p        # list
postqueue -f        # flush/retry
postsuper -d ALL    # delete everything (careful)

# Config check
postconf -n
rspamadm configtest
nginx -t
```