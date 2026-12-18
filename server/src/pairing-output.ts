import { renderUnicodeCompact } from "uqr";
import { pairingUrl } from "./auth.ts";

/** What the admin commands print for a new pairing code: the headline, the user's locale, the database, code, URL and QR. */
export function printPairing(
  headline: string,
  serverUrl: string,
  code: string,
  { locale, database }: { locale: string; database: string },
) {
  const url = pairingUrl(serverUrl, code);
  console.log(headline);
  // The absolute path shows a command run in the wrong folder, which creates or uses another database.
  console.log(`Locale: ${locale}\nDatabase: ${database}`);
  console.log(`Code: ${code}\nURL:  ${url}\n`);
  console.log(renderUnicodeCompact(url));
}
