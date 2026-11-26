# CLAUDE.md — Development Machine Profile

This file records the **verified development machine** on which this project is being developed. Use these constraints when planning, coding, installing dependencies, running models, rendering media, and testing.

## 1. Machine identity

| Property | Verified value |
|---|---|
| Computer name | HYATT-ADMIN |
| Manufacturer | HP |
| Model | HP ProBook 440 G8 Notebook PC |
| Operating system | Windows 11 Pro |
| OS build | 10.0.26200 |
| CPU | 11th Gen Intel Core i5-1135G7 @ 2.40 GHz |
| Physical CPU cores | 4 |
| Logical processors | 8 |
| Installed RAM | 15.7 GB (approximately 16 GB) |
| GPU | Intel Iris Xe Graphics (integrated) |
| Dedicated GPU | No dedicated GPU was detected in the hardware inventory |
| System architecture | Windows x64 |

Do not assume this machine has an NVIDIA GPU, CUDA, dedicated VRAM, or workstation-class compute. Intel Iris Xe uses shared system memory. GPU acceleration must be capability-detected; provide reliable CPU fallbacks.

## 2. Storage

| Drive | Total capacity | Free at last inspection |
|---|---:|---:|
| C: | 378 GB | 117.4 GB |
| D: | 96.4 GB | 41.7 GB |

The project workspace is on D:. Free-space figures are a snapshot, not a guarantee; re-check before large downloads, model installation, caching, or rendering.

**Storage rules**
- Avoid downloading large model collections by default.
- Do not duplicate large media/model files unnecessarily.
- Prefer configurable model and cache locations.
- Check available disk space before downloads and exports.
- Clean only known application-generated temporary files; never delete user assets or project data automatically.
- Keep large generated artifacts out of source control.

## 3. Verified developer tools

| Tool | Detected version / location |
|---|---|
| Claude Code | 2.1.329 |
| Node.js | v22.12.0 |
| npm | 10.9.0 |
| Python | 3.13.7 |
| FFmpeg | 9.0.2 full build |
| Ollama | 0.40.16 |
| Git | 2.51.2.windows.1 |

Detected executables:
- Claude: `C:\Users\GOD\.local\bin\claude.exe`
- Node: managed through fnm; the active executable is in an fnm multishell directory. Do not hardcode the temporary multishell path.
- Python: `C:\Python313\python.exe`
- Python launcher: `C:\WINDOWS\py.exe`
- FFmpeg: installed through WinGet under the user's LocalAppData WinGet Packages directory.
- Ollama: `C:\Users\GOD\AppData\Local\Programs\Ollama\ollama.exe`
- Git: `C:\Program Files\Git\cmd\git.exe`

Executable paths and versions can change. Resolve tools from PATH and verify versions at runtime instead of assuming these exact paths remain valid.

## 4. Project locations

- EDIT: `D:\spideyy\Automation and Agents\EDIT`
- EDIT2: `D:\spideyy\Automation and Agents\EDIT2`

Treat these as separate projects. Do not modify the sibling project while working in the current project unless explicitly instructed.

## 5. Engineering constraints for this machine

### Performance and resource management
- Design for approximately 16 GB system RAM and a 4-core / 8-thread mobile CPU.
- Prefer streaming and chunked media processing over loading entire videos into memory.
- Bound worker concurrency; do not saturate all CPU cores by default.
- Monitor RAM, CPU, GPU and disk usage during model inference and rendering.
- Use hardware encoding only after detecting that the relevant encoder is supported and stable.
- Provide CPU encoding and processing fallbacks.
- Avoid assuming local image/video generation will be fast or even feasible on this integrated GPU.
- Prefer hybrid workflows: lightweight local models for suitable tasks and cloud inference/generation when configured.
- Make model selection aware of RAM, shared GPU memory, disk capacity and actual runtime support.

### Windows compatibility
- Use Windows-compatible paths and process handling.
- Handle spaces in paths correctly; project paths contain spaces.
- Avoid Unix-only shell assumptions.
- Prefer PowerShell-compatible setup and diagnostic scripts.
- Handle process cancellation, child processes and cleanup reliably.
- Do not assume Linux binaries, Bash, WSL, Docker, CUDA or a discrete GPU are installed.

### Media production
- FFmpeg is installed and should be detected and validated at startup.
- Probe available FFmpeg encoders, decoders and filters instead of assuming a specific codec or hardware encoder.
- Use temporary directories with predictable cleanup.
- Check free disk space before generating intermediate files.
- Keep source media immutable; write outputs to dedicated project output directories.
- Validate rendered files with FFprobe/FFmpeg rather than trusting process exit status alone.

### Claude Code
- Claude Code is installed and available on PATH on the inspected machine.
- Check `claude --version` and verify authentication using supported Claude Code flows.
- Do not extract browser credentials, private tokens, or undocumented subscription credentials.
- Do not assume a Claude session is authenticated just because the executable exists.
- Prefer project-local instructions and explicit tool permissions.

## 6. Required behavior before expensive work

Before installing models, generating media, or running a large render:

1. Detect current hardware and available memory.
2. Check free disk space on the target volume.
3. Detect required tools and versions.
4. Verify provider configuration and authentication without exposing secrets.
5. Estimate resource requirements where possible.
6. Select a compatible local, hybrid, or cloud execution path.
7. Explain blockers rather than silently falling back to fake or placeholder output.

Never download multi-gigabyte models or large asset packs without checking disk space and confirming that the machine can run them.

## 7. Accuracy and maintenance

This profile was captured from the actual HYATT-ADMIN machine on 2026-11-20. Hardware identity is expected to remain stable, but software versions, executable paths, free storage, installed models, and provider authentication can change.

When a decision depends on current machine state, run a fresh detection command. Treat this document as a hardware baseline, not live telemetry.

Do not invent additional hardware, installed models, API keys, subscriptions, or capabilities that have not been verified.
