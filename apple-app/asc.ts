// App Store Connect API (docs/app.md#distribution): `bun asc.ts <method> <path> [json body]`. The key is
// ~/.appstoreconnect/private_keys/AuthKey_<ASC_KEY_ID>.p8; ASC_ISSUER_ID for a team key, none for an individual key.
// Prints the response's JSON; never the token.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const id = process.env.ASC_KEY_ID!;
const issuer = process.env.ASC_ISSUER_ID;
const pem = readFileSync(`${homedir()}/.appstoreconnect/private_keys/AuthKey_${id}.p8`, "utf8");
const der = Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ""), "base64");
const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const claims = { aud: "appstoreconnect-v1", iat: now, exp: now + 600, ...(issuer ? { iss: issuer } : { sub: "user" }) };
const unsigned = `${part({ alg: "ES256", kid: id, typ: "JWT" })}.${part(claims)}`;
const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(unsigned));
const token = `${unsigned}.${Buffer.from(signature).toString("base64url")}`;

const [method = "GET", path = "/v1/apps", body] = process.argv.slice(2);
const response = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
  method,
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body,
});
console.log(response.status, await response.text());
if (!response.ok) process.exit(1);
