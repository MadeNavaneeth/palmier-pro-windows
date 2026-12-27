# Palmier Pro - Windows

**An AI-native video editor for Windows, rebuilt from [Palmier Pro](https://github.com/palmier-io/palmier-pro) on Electron, React, TypeScript, Rust/wgpu, FFmpeg, and MCP.**

![Palmier Pro for Windows workspace](assets/palmier-pro-windows.png)

> Status: the core editor is built out — multi-track timeline, GPU compositor, FFmpeg export, AI agent, MCP, captions and titles. Feature parity with the macOS original is tracked item by item in [docs/UPSTREAM_PARITY.md](docs/UPSTREAM_PARITY.md) against upstream commit `67ccd2cf` (2026-12-13): **84 tracked upstream items — 48 implemented, 13 partial, 1 planned, 7 different by design, 15 N/A platform** (Apple-only surfaces).

---

## What it does

- **Multi-track timeline** — ripple editing with per-track sync lock, markers, keyframe lanes, nested timelines, compound clips, trim/split/speed and crossfades, each action undoable (shared undo order across windows and the main process).
- **Preview compositor (Rust + wgpu)** — multi-layer compositing with 12 blend modes, chroma key, colour grade, LUTs, EQ/compressor/noise reduction, edge rounding, opacity and motion keyframes, running off the main thread; canvas and native paths share geometry and timing with export.
- **FFmpeg export** — MP4/MOV/WebM/audio, software H.264 and hardware encoders (NVENC/QSV/AMF), HDR (HEVC Main10 HLG/PQ), range export, caption sidecar, FCPXML import/export.
- **Titles & text** — styled titles with fill modes (solid / footage / inverted), blur, perspective tilt, letter tracking, drop shadow, variable-font axes, animated size, text animation presets (entrance, typewriter, per-word), baked-title export with animated size.
- **Captions & transcripts** — local whisper.cpp or cloud BYOK transcription, caption planning (words/chars/lines, close-gaps, overlap resolution), SRT/VTT import, caption groups, transcript-first Index with dominant-speech documents and transcript cache, `remove_words` sessions.
- **AI agent (BYOK)** — in-app agent over the same validated command surface as the UI (50+ editor tools), Anthropic, OpenAI, OpenRouter, Groq, Together, Gemini, Mistral, Cerebras, Ollama, LM Studio and OpenAI-compatible endpoints; generation providers (image/video) with cost display.
- **MCP** — a loopback HTTP MCP endpoint (no stdio transport on Windows) lets Claude, Codex, Cursor and other MCP clients inspect and edit the timeline; a windowless `--mcp-server` mode runs the same endpoint for CI/batch harnesses.
- **Workspace** — panel layouts (incl. three-stack and nested layouts), detached panels with shared editor sync, light/dark appearance, 28-locale localization foundation (English, العربية, বাংলা, čeština, dansk, Deutsch, español, suomi, français, עברית, हिन्दी, Indonesia, italiano, 日本語, 한국어, norsk bokmål, Nederlands, polski, português (Brasil), português europeu, русский, svenska, ไทย, Türkçe, українська, Tiếng Việt, 简体中文, 繁體中文).
- **Projects** — atomic `.vproj` save with serialized writes; autosave writes a separate crash-recovery snapshot (not the project file itself), applied on recovery.

---

## Performance

Measured on the current `main` build (Windows 11, RTX 3070 Ti Laptop, wgpu 31, release build):

| Workload | Result |
|---|---|
| GPU compositor, 1920×1080 canvas — 1 layer (1280×720) | **median 5.61 ms and 5.79 ms / frame** (two runs) |
| GPU compositor, 1920×1080 canvas — 6 layers (1280×720 each) | **median 13.69 ms and 14.08 ms / frame** (two runs) |
| 60 fps frame budget | 16.7 ms — both fit |

The benchmark composites 1280×720 layers on a 1920×1080 canvas; each layer pass is scissored to its bounds, so these are not full-canvas layer costs. Each number is a run median from the built-in benchmark (which also reports its own per-run p25/p75 over 12 batch medians); the two values per row are two consecutive runs. Compositing runs off the main thread with async readback, so the UI event loop stays free during a composite.

Reproduce the compositor benchmark:

```bash
cd native
cargo test --release measure_whole_frames -- --ignored --nocapture
```

Code quality gates: **4,537 tests across 365 Vitest files** (`npm test`), TypeScript strict `tsc --noEmit`, ESLint, and a Rust test suite plus GPU parity tests in `native/`.

---

## Architecture

| Layer | Technology |
|-------|------------|
| Desktop shell | Electron 43.5 |
| UI | React 19 + TypeScript + Tailwind |
| GPU compositor | Rust + wgpu 31 (napi-rs native addon) |
| Video decode/encode | FFmpeg (external process) |
| AI agent (BYOK) | Provider-agnostic agent layer over the command surface |
| MCP server | @modelcontextprotocol/server + @modelcontextprotocol/node — loopback HTTP endpoint (stateless) |
| State | Zustand (renderer), shared `EditorController` (renderer + main) |
| Persistence | `.vproj` project files (atomic writes); autosave writes a separate recovery snapshot |

### Why Electron + Rust/wgpu

The native compositor gives GPU-accelerated multi-track preview through D3D12 or Vulkan while Electron, React and TypeScript carry the editor interface and the AI/MCP integration layer. FFmpeg handles media inspection, decode and export. Geometry and timing logic are shared between preview and export so both paths produce the same result.

---

## Getting Started

### Prerequisites

- Windows 10/11
- [Node.js](https://nodejs.org) 22.12+ (developed on v24)
- [FFmpeg](https://ffmpeg.org/) 6+ on your `PATH` (developed on 8.x)
- [Rust](https://rustup.rs/) stable, for the native compositor addon

> **FFmpeg 9.1 compatibility:** Stock FFmpeg 9.1 can stall during some exports
> at Palmier's 192 kb/s AAC preset. The [upstream AAC encoder hang fix](https://github.com/FFmpeg/FFmpeg/commit/72844226eb8c7fc76bc71ce81f8343d09332f1a1)
> is separate from Palmier's timeline fade-order fix. If affected, use a
> maintained FFmpeg build containing that fix and include the output of
> `ffmpeg -version` when reporting an export issue. Palmier uses FFmpeg from
> your `PATH`; the CI-pinned build is not bundled.

### Run

```bash
npm install
npm run build:rust
npm start
```

For development with hot reload:

```bash
npm run dev
```

Before nontrivial development, audit the current macOS upstream:

```bash
npm run upstream:audit
```

The sync workflow is documented in [docs/UPSTREAM_PARITY.md](docs/UPSTREAM_PARITY.md); the generated [docs/UPSTREAM_SNAPSHOT.md](docs/UPSTREAM_SNAPSHOT.md) tracks upstream issues and recent merged pull requests.

### Tests and checks

```bash
npm run typecheck
npm run lint
npm test
npm run upstream:audit:check
```

---

## Project Structure

```text
palmier-pro-windows/
|-- native/              # Rust GPU compositor addon (napi-rs + wgpu)
|   |-- src/lib.rs       # napi exports (AsyncTask compositing)
|   |-- src/gpu.rs       # wgpu device init / recovery (D3D12/Vulkan)
|   |-- src/pipeline.rs  # ping-pong GPU compositor + readback
|   |-- src/geometry.rs  # affine transforms + FFmpeg filter generation
|   `-- src/shaders/     # WGSL composite shader
|-- src/
|   |-- main/            # Electron main process (IPC, media, export, AI, MCP)
|   |-- preload/         # Context-isolated bridge (window.palmier)
|   |-- renderer/        # React UI (panels, timeline, preview, stores)
|   `-- shared/          # Pure TS modules (editor controller, captions, titles, FCPXML)
|-- docs/                # Design docs, parity ledgers, roadmap
`-- package.json
```

---

## Contributing

Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening issues or pull requests. Focused, test-backed changes are welcome.

---

## Credit

This is an **independent derivative** of [**Palmier Pro**](https://github.com/palmier-io/palmier-pro), the AI-native video editor for macOS by [Palmier, Inc.](https://palmier.io), released under GPL-3.0. Palmier Pro is a native macOS/Swift app; this project rebuilds the platform-locked parts on cross-platform technology while carrying forward Palmier's "built for AI" design.

Huge thanks to the Palmier team. See `ATTRIBUTION.md` for the full statement.

This project is **not affiliated with or endorsed by Palmier, Inc.**

---

## Security

This project has security-sensitive surfaces including Electron IPC, local API-key storage, MCP commands, FFmpeg process execution, file-path validation, and native Rust bindings. Please read [SECURITY.md](SECURITY.md) before reporting vulnerabilities.

---

## License

[GPL-3.0-or-later](./LICENSE). As a derivative of GPL-3.0 software, this project is and remains GPL-3.0. See `ATTRIBUTION.md` for upstream credit and third-party notices.
