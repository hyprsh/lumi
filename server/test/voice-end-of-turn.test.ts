import { expect, test } from "bun:test";
import { reply } from "./fake-llm.ts";
import { server, annaToken, until, sent, transcript, states, confirming, setupVoice } from "./voice-harness.ts";

setupVoice();

// --- Review round 2 ---

test("the end-of-turn fallback follows the estimated end of playback, also after a long question", async () => {
  const { d, w, ready, response } = await confirming(annaToken, reply("Nein."));
  w.frame(response, 2400); // "Gern.", 100 ms
  w.send({ type: "segment.done", response, segment: 0, durationMs: 100 });
  w.frame(response, 2400); // the question, 100 ms
  w.send({ type: "segment.done", response, segment: 1, durationMs: 100 });
  await until(() => d.log.filter((m) => m.type === "audio").length === 2);
  await Bun.sleep(1300); // the user thinks it over
  w.send({ type: "speech.started" });
  transcript(w, "Nein.");
  await until(() => sent(w, "speak.end").length === 1);
  w.frame(response, 2400); // the closing sentence
  w.frame(response, 2400);
  w.send({ type: "segment.done", response, segment: 2, durationMs: 200 });
  w.send({ type: "speak.done", response });
  await d.next("response.end");
  const end = performance.now() + 200; // the closing sentence plays until then
  await Bun.sleep(50);
  expect(states(d).at(-1)).toBe("speaking");
  const typed = await fetch(new URL("/api/chat", server.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${annaToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ conversationId: ready.conversationId, clientMessageId: "t2", text: "Hi" }),
  });
  expect(typed.status).toBe(409);
  await until(() => states(d).at(-1) === "listening");
  expect(performance.now() - end).toBeGreaterThan(900);
});
