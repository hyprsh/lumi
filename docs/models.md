# Models and libraries

Checked 2026-12-18. Vendor and community numbers below are not our measurements.

## Starting set

| Role | Model | Size | License | Runs on |
|---|---|---|---|---|
| LLM | [mlx-community/gemma-4-26B-A4B-it-heretic-4bit](https://huggingface.co/mlx-community/gemma-4-26B-A4B-it-heretic-4bit) | 15.6 GB | Apache 2.0 | GPU |
| STT | [mlx-community/nemotron-3.5-asr-streaming-0.6b](https://huggingface.co/mlx-community/nemotron-3.5-asr-streaming-0.6b) | 1.3 GB | OpenMDW 1.1 upstream | GPU |
| VAD | [mlx-community/silero-vad](https://huggingface.co/mlx-community/silero-vad) | tiny | MIT | GPU or CPU |
| End of turn | [mlx-community/smart-turn-v3](https://huggingface.co/mlx-community/smart-turn-v3) | tiny | BSD 2-Clause | GPU or CPU |
| TTS | [kyutai/pocket-tts-without-voice-cloning](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning), `german` and `english` | 100M parameters each | CC BY 4.0 | CPU |
| Embeddings | [mlx-community/embeddinggemma-2-8bit](https://huggingface.co/mlx-community/embeddinggemma-2-8bit) | 1.3 GB | Apache 2.0 | GPU |

Total is about 20 GB before caches, so memory is not the limit on this host. Bandwidth is (307 GB/s), so plan for 4-bit models.

## LLM

[Gemma 4 26B-A4B](https://huggingface.co/google/gemma-4-26B-A4B-it): mixture of experts, 256K context, text and image input, tool calling, optional thinking.

**Heretic build:** the owner's choice for every user. Made by [coder3101](https://huggingface.co/coder3101/gemma-4-26B-A4B-it-heretic). It refused 11 of 100 test prompts, against 100 of 100 for the original, with a KL divergence of 0.05. Treat it as having no reliable built-in safety. Lumi's own rules in [tools.md](tools.md#untrusted-content) matter more because of it.

**Builds compared** on the host, 2026-12-17, with 30 tool-choice requests in German and English:

| Build | Right tool | Note |
|---|---|---|
| **heretic 4-bit** (`mlx-community`, chosen) | 30/30 | 67 tok/s, 26 GB peak |
| heretic 6-bit, own conversion of the bf16 weights | 29/30 | 57 tok/s, 30 GB peak. Fewer broken German words, but in the same one-hour test the first sentence came after 0.58–0.69 s median, against 0.49–0.55 s for 4-bit |
| heretic, QAT-aligned v2 | 20/30 | |
| oQ4e, oMLX's own quantization | 21–24/30 | |
| Google's standard QAT 4-bit, not heretic | 17/30 | |

**Sampling:** `temperature 1.0, top_p 0.8, top_k 20`. Google recommends `top_p 0.95, top_k 64`. The stricter values halve the broken German words and keep tool choice at 30/30.

**Known weakness:** about one German word in 2,000 comes out broken, such as "lacsen" for "lachen" or "Zuerant" for "zuerst" (one in 1,000 with Google's sampling values). The same words break in Google's standard build and on every server, so it comes from the model, not from the quantization. Temperature shows no clear effect.

**Speed on the host:** 65–70 tok/s output, 58 at 32k context. Reading a prompt that is not cached runs at about 2,100 tok/s: 16k tokens take 7 s, 32k take 17 s. **Prompt caching decides whether voice feels fast.**

**Thinking**
- `enable_thinking` in the request switches it. The model's template then differs, so a turn with thinking reads the whole prompt again (4 of 829 tokens came from the cache). The next turn without thinking hits the cache again.
- The server delivers thinking apart from the answer, in `reasoning_content`. Lumi drops it. In 1,159 answers with thinking off, no stray marker reached the answer text.
- Keep past thinking out of the history.

## LLM server

**[mlx-serve](https://github.com/ddalcu/mlx-serve) 26.12.4**, MIT, OpenAI-compatible. Chosen because a second user barely waits while it reads someone else's long prompt.

First sentence in seconds, fresh servers, heretic 4-bit:

| Server | Alone | Another user chats | Another user sends 16k uncached tokens |
|---|---|---|---|
| **mlx-serve 26.12.4** | 0.49 | 0.42 | **1.02** |
| [`mlx_lm.server`](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md) 0.32.2 | 0.50 | 0.54 | 9.1 |
| Rapid-MLX 1.2.0 | 0.53 | 0.62 | 6.8 |
| vMLX 1.6.98 | 0.61 | 0.65 | 6.1 |

Dropped earlier: vllm-mlx 0.6.0 (no cache reuse: a 16k conversation costs 7.7 s every turn), oMLX 0.8.5 (6.6 s behind another user's prompt), vllm-metal 0.35.0 (sometimes loses the cache on long prompts, 8–23 s), MTPLX 3.1.0 (no cache reuse when batching, 22/30 tools). Rapid-MLX, vMLX and MTPLX answer one request at a time by default; the figures above are with batching switched on.

**Start it with:**

```
mlx-serve --serve --host 127.0.0.1 --port 8081 --model <model dir> \
  --no-drafter --no-plugins \
  --no-pld --prefill-chunk 1024 --prefill-decode-share 0.5 --max-concurrent 4 \
  --prefix-cache-disk 100GB
```

| Flag | Why |
|---|---|
| `--host 127.0.0.1` | It binds `0.0.0.0` by default. It is not a hardened server: never expose it |
| `--no-drafter`, `--no-plugins` | Google's drafter gave no gain with the heretic model. Plugins are not needed |
| `--no-pld --prefill-chunk 1024 --prefill-decode-share 0.5 --max-concurrent 4` | Together they share the GPU between reading one user's prompt and writing another's answer. On a busy server with a 16k prompt arriving: first sentence 0.67 s instead of 1.15 s, longest pause in an answer 0.5 s instead of 1.9 s. `--prefill-chunk 1024` alone only shortens the pauses, and `--no-pld` alone makes both worse |
| `--prefix-cache-disk 100GB` | Keeps caches across restarts: after a restart, a 15.5k-token conversation answered in 0.16 s instead of 7.4 s. It lives in `~/.mlx-serve/kv-cache`, fills to the cap within half an hour of heavy use, and holds model state computed from private prompts. The cap counts per model, so a second model adds its own 100 GB. Delete the folder to clear it |

Always set `max_tokens`.

**One hour under load** (final settings, several simulated users, about 190 answers per 10 minutes, most of them voice turns): 1,159 answers, none empty or with stray markers. Voice turns: first word 0.20–0.26 s median, first sentence 0.49–0.55 s median and 0.87–1.23 s p95, longest pause in an answer 0.77 s. Server memory 20–22 GB. The 6-bit build passed the same hour with 1,127 answers and none faulty, at 19–27 GB.

**The 1,000-token rule:** a request gets in beside someone else's long prompt only if its own uncached part is small. With 150–1,000 uncached tokens the first sentence came after 0.33–1.0 s, with 1,500 or more after 7–8 s. So a voice turn must add little to a cached prefix: warm the cache after a trim and when a voice session opens. See [memory.md](memory.md#context).

### Prompt cache

Gemma 4 uses a 1,024-token sliding window in most layers, so its cache cannot be rewound further than that. mlx-serve keeps checkpoints instead. In a 10-turn conversation with a tool call it read a median of 210 new tokens per turn, and the first word came after 0.16 s.

**Risks:** mostly one maintainer, and a young project. **Fallback:** `mlx_lm.server` 0.32.2 speaks the same API and is as fast for one user. It has no embeddings, and its known issues are a reported hang on 22–26k-token streaming requests ([#1493](https://github.com/ml-explore/mlx-lm/issues/1493)), a generation thread that can die while the port still answers ([#1909](https://github.com/ml-explore/mlx-lm/issues/1909)), and a tool-call parser that fails on some whitespace ([#2179](https://github.com/ml-explore/mlx-lm/issues/2179)).

## Speech to text

[Nemotron 3.5 ASR](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b): true streaming, punctuation, 40 language-locales, automatic language detection.
- Word error rate on FLEURS at 1.12 s chunks: German 8.31 %, English 7.91 %. Smaller chunks trade accuracy for latency.
- Streaming delays in `mlx-audio`: 80, 320, 560 or 1120 ms. Start with 320.
- Automatic detection may be unreliable on very short utterances. Test "ja", "stop" and "okay".

**Alternatives:** Nemotron Unified 0.6B (25 European languages), Parakeet TDT 0.6B v3, Whisper Large v3 Turbo. Whisper is not a streaming model.

### Apple SpeechTranscriber

The [on-device transcriber](https://developer.apple.com/documentation/speech/speechtranscriber) built into macOS and iOS 26 or later. A candidate to measure against Nemotron. Checked 2026-12-18.

- **For:** streaming, with tentative results that are corrected until final. Nothing to host and no model license: Apple downloads and updates the models. On the host it is available for `de-DE`, `de-AT`, `de-CH` and nine English locales. German needs a one-time download.
- **No language detection:** one locale per transcriber. Lumi would run a German and an English transcriber on the same audio and choose by confidence, or use the user's language as a fixed setting. German with English words is the case to test.
- **Swift only:** the Python worker can't call it. The host needs a small Swift helper that takes PCM and returns transcripts. It also runs on the iPhone, but VAD, Smart Turn and barge-in need the audio on the server anyway.
- **Not pinned:** the model changes with OS updates, so results can change without a commit.
- **Accuracy (community, English only):** 14.0 % word errors on earnings calls, between Whisper base.en (15.2) and small.en (12.8), measured by [Argmax](https://www.argmaxinc.com/blog/apple-and-argmax), a competitor. On one podcast, 5–10 % against about 1 % for Whisper Large v3 Turbo ([9to5Mac](https://9to5mac.com/2025/07/03/how-accurate-is-apples-new-transcription-ai-we-tested-it-against-whisper-and-parakeet/)). No German figures found.
- **Unknown:** whether it competes with the LLM for the GPU, and how soon the final result arrives after speech ends. Measure both.

## Text to speech

[Pocket TTS](https://github.com/kyutai-labs/pocket-tts) 4.0.1
- Vendor figures: about 200 ms to first audio and 6× real time on a MacBook Air M4 CPU, using two cores.
- Output is 24 kHz.
- **One model per language**: load `german` and `english`, choose per sentence. `german_24l` is slower and better.
- `mlx-community/pocket-tts` is English only. Use Kyutai's own Python package for German.
- Voices have [individual licenses](https://huggingface.co/kyutai/tts-voices).

**Alternatives**
- [Chatterbox Multilingual v3](https://huggingface.co/mlx-community/chatterbox-multilingual-v3): MIT, 23 languages, 2.7 GB. It uses the GPU, so it competes with the LLM.
- Gradium Phonon 40M German: gated and **non-commercial** (CC BY-NC).

## Embeddings

EmbeddingGemma 2 gives 768 normalized dimensions, which can be cut to 512, 256 or 128. Queries and documents need different prefixes:

```
task: search result | query: <text>
title: none | text: <text>
```

Store the model name with each vector. Changing the model or dimension means re-embedding everything.

## Platform libraries

| Library | Note |
|---|---|
| `bun:sqlite` | Uses Apple's SQLite on macOS: FTS5 yes, extensions no |
| [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) v2 | Client package is `@modelcontextprotocol/client` |
| [`mlx-audio`](https://github.com/Blaizzy/mlx-audio) 0.6.12 | Its `/v1/realtime` endpoint does VAD and streaming STT, but no Smart Turn or TTS. Good reference for the worker |

MLX work is bound to one thread. In the voice worker, run every MLX call on the same thread, or it fails with "no Stream(gpu, N) in current thread".
