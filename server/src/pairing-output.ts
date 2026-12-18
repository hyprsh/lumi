import { renderUnicodeCompact } from "uqr";
import { pairingUrl } from "./auth.ts";

/** What the admin commands print for a new pairing code: the headline, code, URL and QR. */
export function printPairing(headline: string, serverUrl: string, code: string) {
  const url = pairingUrl(serverUrl, code);
  console.log(headline);
  console.log(`Code: ${code}\nURL:  ${url}\n`);
  console.log(renderUnicodeCompact(url));
}
