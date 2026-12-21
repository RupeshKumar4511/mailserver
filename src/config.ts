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