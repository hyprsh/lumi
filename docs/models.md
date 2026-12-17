# Models and libraries

Checked 2026-12-17. Vendor and community numbers below are not our measurements.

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

[Gemma 4 26B-A4B](https://huggingface.co/google/gemma-4-26B-A4B-it): mixture of experts, 256K context, text and image input, tool calling, optional thinking. Recommended sampling is `temperature 1.0, top_p 0.95, top_k 64`.

**Heretic build:** the owner's choice for every user. Made by [coder3101](https://huggingface.co/coder3101/gemma-4-26B-A4B-it-heretic). It refused 11 of 100 test prompts, against 100 of 100 for the original, with a KL divergence of 0.05. Treat it as having no reliable built-in safety. Lumi's own rules in [tools.md](tools.md#untrusted-content) matter more because of it.

**Alternatives to compare**
- `mlx-community/gemma-4-26B-A4B-it-qat-4bit`: the standard model, trained for 4-bit. Use it as the quality baseline.
- `zecanard/gemma-4-26B-A4B-it-uncensored-heretic-ara-MLX-8bit-int8-affine`: 29.6 GB. Its chat template forces thinking on, which must be changed for voice.

**Speed on M5 Pro (community, oMLX):** 70 tok/s output with [1,339 tok/s](https://omlx.ai/benchmarks/euzh3v4s) to [1,908 tok/s](https://omlx.ai/benchmarks/n3ij52bj) prompt processing, depending on context and machine. Reading 16k uncached tokens therefore takes roughly 8–12 s. **Prompt caching decides whether voice feels fast.**

**Thinking**
- A `<|think|>` token at the start of the system prompt turns it on. Switching it changes the prompt prefix, so the next turn misses the cache.
- With thinking off, this model may still emit an empty thought block. Strip it before display and TTS.
- Keep past thinking out of the history, except during tool-call turns.

## LLM server

| | [`mlx_lm.server`](https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md) 0.32.2 | [`mlx_vlm.server`](https://github.com/Blaizzy/mlx-vlm) 0.8.5 |
|---|---|---|
| Chat, streaming, tools | Yes | Yes |
| Embeddings | No | Yes, `--embedding-model` |
| Prompt cache | In memory, on by default | **Off by default**, see below |
| Gemma 4 speculative decoding | [Open PR](https://github.com/ml-explore/mlx-lm/pull/1276) | Yes, `--draft-kind mtp` |
| JSON schema output | [Open request](https://github.com/ml-explore/mlx-lm/issues/1007) | Yes, but not together with speculative decoding |
| Default bind | localhost | **0.0.0.0**. Always pass `--host 127.0.0.1` |

Both projects say or imply these are not hardened servers. Never expose them.

### Prompt cache

Checked in the source of both servers and the model's chat template:

- Gemma 4 uses a 1,024-token sliding window in most layers. Its cache **cannot be rewound** further than that. If a prompt differs from the cached one, the server falls back to an earlier saved checkpoint, not to the point where they differ.
- With thinking off, the template adds an empty thought block before a reply but not in the history. So the state after a reply never matches the next prompt exactly, and everything depends on those checkpoints.
- `mlx_lm.server` saves one before the reply only if the last message is from the user. After a tool call, the tool results are read again on the next turn.
- `mlx_vlm.server` needs `APC_ENABLED=1`. It then **also writes prompts to disk** by default. Set `APC_DISK_ENABLED=0`, or private and deleted memories stay in cache files. Raise `APC_CHECKPOINT_ENTRIES` from 2, since several people share the cache.

Benchmark a 10-turn conversation including a tool call, and check the cached token count each turn.

**Known `mlx_lm.server` issues**

| Issue | Effect |
|---|---|
| [#1493](https://github.com/ml-explore/mlx-lm/issues/1493) | Reported hang on 22–26k-token streaming requests with this model family, on 0.31.3 |
| [#2179](https://github.com/ml-explore/mlx-lm/issues/2179) | Gemma 4 tool-call parser fails on some whitespace |
| [#1909](https://github.com/ml-explore/mlx-lm/issues/1909) | Generation thread can die while the port still answers |
| [#1803](https://github.com/ml-explore/mlx-lm/issues/1803) | Per-request `chat_template_kwargs` may bypass the prompt cache. Others could not reproduce it |
| [#2173](https://github.com/ml-explore/mlx-lm/issues/2173) | A wrong model name unloads the running model |

`max_tokens` defaults to 512 in `mlx_lm.server`. Always set it.

The speculative decoding speedup published for 26B-A4B (3.94×) is for four parallel requests with greedy sampling. The benefit for one user at temperature 1.0, with a heretic target and a standard drafter, is unknown. Measure it.

## Speech to text

[Nemotron 3.5 ASR](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b): true streaming, punctuation, 40 language-locales, automatic language detection.
- Word error rate on FLEURS at 1.12 s chunks: German 8.31 %, English 7.91 %. Smaller chunks trade accuracy for latency.
- Streaming delays in `mlx-audio`: 80, 320, 560 or 1120 ms. Start with 320.
- Automatic detection may be unreliable on very short utterances. Test "ja", "stop" and "okay".

**Alternatives:** Nemotron Unified 0.6B (25 European languages), Parakeet TDT 0.6B v3, Whisper Large v3 Turbo. Whisper is not a streaming model.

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
