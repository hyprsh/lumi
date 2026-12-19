# Models and libraries

Checked 2026-12-18. Vendor and community numbers below are not our measurements.

## Starting set

| Role | Model | Size | License | Runs on |
|---|---|---|---|---|
| LLM | [mlx-community/gemma-4-26B-A4B-it-heretic-4bit](https://huggingface.co/mlx-community/gemma-4-26B-A4B-it-heretic-4bit) | 15.6 GB | Apache 2.0 | GPU |
| STT | [mlx-community/parakeet-tdt-0.6b-v3](https://huggingface.co/mlx-community/parakeet-tdt-0.6b-v3) | 2.5 GB | CC BY 4.0 | GPU |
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
- `enable_thinking` in the request switches it. The model's template then differs, so the first turn with thinking reads the whole prompt again: 0.95 s for Lumi's prompt with tools (2,175 tokens). The server keeps both variants cached: the next turn with thinking took 0.2 s, and turns without thinking stayed at 0.08 s.
- The server delivers thinking apart from the answer, in `reasoning_content`. Lumi drops it. In 1,159 answers with thinking off, no stray marker reached the answer text.
- Keep past thinking out of the history.

**Thinking only when needed** (spike of 2026-12-19, not built yet: #169). Nine questions with a checkable answer (planning, prices, train times, scaling a recipe), three runs per mode, graded blind against a key, 36 points at most:

| Mode | Score | First word, median | Whole answer, median |
|---|---|---|---|
| No thinking | 20.3 | 0.1 s | 3.9 s |
| **Notes of at most 400 tokens, then the answer** | 24.7 | 5.0 s | 8.8 s |
| Notes of at most 700 tokens, then the answer | 24.3 | 8.7 s | 13.2 s |
| Thinking without a limit | 25.3 | 19.5 s | 23.3 s |
| The server's cap at 400 / 800 tokens | 9.7 / 15.7 | 4.9 / 9.6 s | 47 / 14 s |

- **Without a limit** the first word can take 52 s, and one question thought up to the 8,192-token limit in 3 of 3 runs and returned nothing after 105 s.
- **The server's cap** (`reasoning_budget_tokens`) closes the thinking channel, but the model goes on thinking in the answer: 27 of 54 answers were working notes of up to 29,000 characters. Do not use it.
- **A cap that holds** takes two requests. The first has thinking on and `max_tokens` at the cap, and only its `reasoning_content` is kept. The second has thinking off and carries those notes after the user's message, with the instruction to finish silently and give only the answer. No notes reached any of 54 answers.
- **Deciding when to think:** a request of its own that answers yes or no in one word (`max_tokens 2`, `temperature 0`) said yes for 5 of 5 questions that need working and for 0 of 24 everyday messages, in 3 of 3 runs, in 97 ms median. A `think_first` tool in Lumi's tool list was called for only 1 of the 5.

**Other models tried** on the host, 2026-12-19, all 4-bit MLX. Correctness is the blind score on twelve hard questions (48 at most, one run), without / with thinking:

| Model | First sentence | Speed | Memory | Correctness | Note |
|---|---|---|---|---|---|
| **Gemma 4 26B-A4B heretic** (chosen) | 0.32–0.40 s | 78–83 tok/s | 15–16 GB, peak 22 | 26 / 34 | |
| Gemma 4 31B heretic | 1.9 s | 15 tok/s | 16–17 GB, peak 21 | 34 / 38 | Fits beside the 26B (33 GB at rest) |
| Muse Glimmer 1.5 30B (oMLX 0.8.7) | 4.7–5.4 s | 16–17 tok/s | 18 GB, peak 20 | 37, thinking cannot be switched off | Never called the delete tool (0 of 6), 9–12 searches for one missing memory |
| Qwen4 35B-A3B | 0.34 s | 99 tok/s | 30–34 GB | 28 / 31 | Mixed old and new facts in 5 of 10 cases, garbled German in a story. Does not fit beside the 26B |
| Kolibri-1 78B (mlx-lm 0.32.2) | 0.47 s | 68 tok/s | 42 GB, peak 44 | 19 / 32 | Used the current fact in 6 of 10 cases, wrote ß, answered two English questions in German |

While a second model generates, the 26B drops from 78 to 25 tok/s and its first sentence from 0.4 to 0.8–1.0 s. An idle second model costs nothing.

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
  --prefix-cache-disk 100GB --log-file off --log-level warn
```

| Flag | Why |
|---|---|
| `--host 127.0.0.1` | It binds `0.0.0.0` by default. It is not a hardened server: never expose it |
| `--no-drafter`, `--no-plugins` | Google's drafter gave no gain with the heretic model. Plugins are not needed |
| `--no-pld --prefill-chunk 1024 --prefill-decode-share 0.5 --max-concurrent 4` | Together they share the GPU between reading one user's prompt and writing another's answer. On a busy server with a 16k prompt arriving: first sentence 0.67 s instead of 1.15 s, longest pause in an answer 0.5 s instead of 1.9 s. `--prefill-chunk 1024` alone only shortens the pauses, and `--no-pld` alone makes both worse |
| `--log-file off --log-level warn` | The default log (file `~/.mlx-serve/logs/mlx-serve-<port>.log` and stdout at `info`) holds prompts and the memories in them. Set it on the embedding server too |
| `--prefix-cache-disk 100GB` | Keeps caches across restarts: after a restart, a 15.5k-token conversation answered in 0.16 s instead of 7.4 s. It lives in `~/.mlx-serve/kv-cache`, fills to the cap within half an hour of heavy use, and holds model state computed from private prompts. The cap counts per model, so a second model adds its own 100 GB. Delete the folder to clear it |

Always set `max_tokens`.

**One hour under load** (final settings, several simulated users, about 190 answers per 10 minutes, most of them voice turns): 1,159 answers, none empty or with stray markers. Voice turns: first word 0.20–0.26 s median, first sentence 0.49–0.55 s median and 0.87–1.23 s p95, longest pause in an answer 0.77 s. Server memory 20–22 GB. The 6-bit build passed the same hour with 1,127 answers and none faulty, at 19–27 GB.

**The 1,000-token rule:** a request gets in beside someone else's long prompt only if its own uncached part is small. With 150–1,000 uncached tokens the first sentence came after 0.33–1.0 s, with 1,500 or more after 7–8 s. So a voice turn must add little to a cached prefix: warm the cache after a trim and when a voice session opens. See [memory.md](memory.md#context).

**Risks:** mostly one maintainer, and a young project. **Fallback:** `mlx_lm.server` 0.32.2 speaks the same API and is as fast for one user. It has no embeddings, and its known issues are a reported hang on 22–26k-token streaming requests ([#1493](https://github.com/ml-explore/mlx-lm/issues/1493)), a generation thread that can die while the port still answers ([#1909](https://github.com/ml-explore/mlx-lm/issues/1909)), and a tool-call parser that fails on some whitespace ([#2179](https://github.com/ml-explore/mlx-lm/issues/2179)).

### Prompt cache

Gemma 4 uses a 1,024-token sliding window in most layers, so its cache cannot be rewound further than that. mlx-serve keeps checkpoints instead. In a 10-turn conversation with a tool call it read a median of 210 new tokens per turn, and the first word came after 0.16 s.

## Speech to text

Measured on the host on 2026-12-18. Word errors on four sets of invented sentences spoken by TTS voices (German, German with English words, English, short replies such as "ja", "stop", "okay") and on real speech from FLEURS (German 471 words, English 537 words). "Wait" is the time from the end of speech to the final text.

| Recogniser | German | German with English words | English | Short replies | German, real speech | English, real speech | Wait |
|---|---|---|---|---|---|---|---|
| [Parakeet TDT 0.6B v3](https://huggingface.co/mlx-community/parakeet-tdt-0.6b-v3), whole utterance | 12.3 % | 19.6 % | 0.8 % | 4 of 10 wrong | **6.6 %** | **5.8 %** | 23–47 ms |
| Apple SpeechTranscriber, right language set | 11.4 % | 25.5 % | 5.0 % | **0 of 10 wrong** | 7.2 % | 9.1 % | 56–144 ms |
| [Nemotron 3.5 ASR](https://huggingface.co/mlx-community/nemotron-3.5-asr-streaming-0.6b), streaming, 320 ms | 27.2 % | 37.3 % | 11.6 % | 4 of 10 wrong | 15.3 % | 10.4 % | 45 ms |
| Nemotron, streaming, 560 ms | 35.1 % | 39.2 % | 8.3 % | 3 of 10 wrong | 15.5 % | 8.6 % | 46 ms |

- **Parakeet is the most accurate, and streaming buys no time:** it transcribes a whole utterance in under 50 ms, so the text is ready as soon as the end of the turn is known. It detects German and English by itself.
- **Nemotron streaming** makes about twice as many errors in German. Telling it the language did not help (German 30.7 %).
- **Apple** is close to Parakeet and the only one that got every short reply right, but it needs the language up front: with the wrong one, German had 84 % errors and English 39 %. It also needs a Swift helper on the host and changes with OS updates.
- **Short replies are the weak spot** of both open models. Test spoken "ja", "nein" and "stop" in the voice loop before relying on them for confirmations.
- **While the LLM writes:** Nemotron's wait rose from 45 to 57 ms with the same errors, and the LLM slowed from 81 to 74 tokens/s. Apple did not slow the LLM (80.5 tokens/s).

**Decided:** Parakeet at the end of each utterance (owner, 2026-12-18). The plan had named Nemotron streaming, which made about twice the errors in German and was not faster.

**End of turn:** [Smart Turn v3](https://huggingface.co/mlx-community/smart-turn-v3) takes 2 ms. It judged 40 of 44 whole utterances as finished and 25 of 29 cut mid-sentence as unfinished, but only 1 of 4 that were cut in a pause. It needs a silence timeout beside it.

## Text to speech

[Pocket TTS](https://github.com/kyutai-labs/pocket-tts) 4.0.1, measured on the host on 2026-12-18. It runs on the CPU, output is 24 kHz.

| Model | First audio | Speed | First audio while the LLM writes | Speed while the LLM writes |
|---|---|---|---|---|
| `german` | 22 ms | 12.7× real time | 36 ms | 7.4× |
| `german_24l` (slower, better) | 63 ms | 4.7× | 108 ms | 2.5× |
| `english` | 22 ms | 12.8× | 37 ms | 7.2× |
| [Chatterbox Multilingual v3](https://huggingface.co/mlx-community/chatterbox-multilingual-v3) (GPU, for comparison) | 1.40 s | 2.6× | 1.93 s | 1.5× |

- **One model per language:** load `german` or `german_24l`, and `english`, and choose per sentence. Each loads in under 1 s.
- The LLM kept 69 of 81 tokens/s while Pocket TTS spoke. Chatterbox pushed it to 50 and alone uses the whole first-audio budget, so it is out.
- `mlx-community/pocket-tts` is English only. Use Kyutai's own Python package for German. Its voice files are pinned to a revision; download `languages/<model>/embeddings/` of that revision once, then it runs offline.
- Gradium Phonon 40M German is gated and **non-commercial** (CC BY-NC), so it is out.

**Voices:** 27 built-in voices, each usable with every language model. The owner chose `eve` for German (with the `german` model) and English on 2026-12-18; it is the worker's default voice. Users can pick `eve`, `jane` or `mary`; no other voice is offered. Licenses, from [kyutai/tts-voices](https://huggingface.co/kyutai/tts-voices):

| License | Voices |
|---|---|
| CC0 | `javert`, `marius` (voice donations); `bill_boerst`, `caro_davy`, `peter_yearsley`, `stuart_bell` (Voice Zero); `estelle` (Kyutai's own recording) |
| CC BY 4.0 (name the source) | `alba`; `anna`, `azelma`, `charles`, `eponine`, `eve`, `fantine`, `george`, `jane`, `mary`, `michael`, `paul`, `vera` (VCTK) |
| CC BY-NC 4.0 (non-commercial) | `cosette` (Expresso), `jean` (EARS) |
| Not stated there | `juergen`, `rafael`; `giovanni`, `lola` (file names point to Common Voice, which is CC0); `daan` (file name points to CML-TTS, which is CC BY 4.0) |

## Embeddings

EmbeddingGemma 2 gives 768 normalized dimensions, which can be cut to 512, 256 or 128. Queries and documents need different prefixes:

```
task: search result | query: <text>
title: none | text: <text>
```

Store the model name with each vector. Changing the model or dimension means re-embedding everything.

Measured on the host on 2026-12-18 (8-bit build, a second `mlx-serve` process with `--no-plugins --log-file off --log-level warn` on its own port): 863 MB of memory, 6 ms for a query, 32 texts in 0.03 s. Similarities sit in a narrow band, see [memory.md](memory.md) for the cut-off.

## Platform libraries

| Library | Note |
|---|---|
| `bun:sqlite` | Uses Apple's SQLite on macOS: FTS5 yes, extensions no |
| [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) v2 | Client package is `@modelcontextprotocol/client` |
| [`mlx-audio`](https://github.com/Blaizzy/mlx-audio) 0.6.12 | Its `/v1/realtime` endpoint does VAD and streaming STT, but no Smart Turn or TTS. Good reference for the worker |

MLX work is bound to one thread. In the voice worker, run every MLX call on the same thread, or it fails with "no Stream(gpu, N) in current thread".

Silero VAD's streaming state drifts: after louder speech it missed 4 of 5 quieter short words that a fresh state found (TTS voices, 2026-12-18). The voice worker starts a fresh state after each turn and after every 5 s without speech.
