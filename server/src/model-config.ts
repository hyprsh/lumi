// Resolve only the model the caller needs. The memory evaluation needs embeddings alone.
const defaultUrls = { LLM: "http://127.0.0.1:8081/v1", EMBED: "http://127.0.0.1:8082/v1" };

export function modelConfig(kind: keyof typeof defaultUrls) {
  const key = `LUMI_${kind}_MODEL`;
  const model = process.env[key];
  if (!model) throw new Error(`${key} is not set`);
  return { url: process.env[`LUMI_${kind}_URL`] ?? defaultUrls[kind], model };
}
