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