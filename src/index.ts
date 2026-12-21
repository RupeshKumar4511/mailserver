import { startLmtp } from "./inbound";
import { startApi } from "./api";

startLmtp();
startApi().catch((e) => {
  console.error(e);
  process.exit(1);
});