---
title: "Sandbox Architecture"
description: "A reverse-engineering teardown of the Claude sandbox: gVisor runtime, process_api init binary, dual-backend design, resource allocation, and security model."
sidebar:
  order: 1
lastUpdated: 2026-04-20
---
**Date:** April 20, 2026
**Method:** Runtime introspection from within a live Claude session
**Environment:** claude.ai consumer chat interface, Code Execution feature

---

## Executive Summary

Each time Claude uses its "computer" tools (bash, file creation, etc.) in a conversation, it operates inside a sandboxed Linux container. Through runtime inspection — examining `/proc`, `dmesg`, environment variables, cgroup configurations, mounted filesystems, and binary analysis of the init process — we can reconstruct a detailed picture of the underlying infrastructure.

The sandbox is a **gVisor-based container** running on **Google Cloud infrastructure** (Intel Granite Rapids CPUs), managed by a custom **Rust-based init process** called `process_api`. The system is architecturally designed to also support **AWS Firecracker microVMs** with snapshot-resume (SnapStart) capability, suggesting a multi-backend or migrating infrastructure strategy.

---

## 1. Runtime Environment: gVisor

The sandbox uses [gVisor](https://gvisor.dev/), Google's user-space kernel for containers. Evidence:

- **`dmesg` output** begins with `Starting gVisor...` followed by characteristic joke boot messages ("Consulting tar man page...", "Reticulating splines...", "DeFUSEing fork bombs...")
- **Hostname** is `runsc` — the literal name of gVisor's runtime binary
- **Kernel version** reports as `4.4.0` — gVisor's emulated/fake kernel version, not the actual host kernel
- **Filesystem mounts** all use the **9P protocol** (`trans=fd`), which is how gVisor proxies filesystem operations through a host-side "gofer" process
- **`/proc/version`** returns `Linux version 4.4.0 #1 SMP Sun Jan 10 15:06:54 PST 2016` — a static fake timestamp

### Why gVisor?

gVisor provides stronger isolation than standard containers (runc) by intercepting all syscalls in user-space rather than passing them directly to the host kernel. This is critical for running untrusted code from arbitrary user prompts. It's the same technology Google uses for Cloud Run and other multi-tenant environments.

```mermaid
graph TB
    subgraph "Host Machine"
        HK[Host Linux Kernel]
        subgraph "gVisor Sandbox"
            SENTRY[Sentry<br/>User-space Kernel]
            GOFER[Gofer<br/>Filesystem Proxy]
            subgraph "Sandboxed Container"
                PA[process_api<br/>PID 1 / Init]
                BASH[bash commands]
                PY[Python 3.12]
                NODE[Node.js 22]
            end
        end
    end

    BASH -->|syscalls| SENTRY
    PY -->|syscalls| SENTRY
    NODE -->|syscalls| SENTRY
    PA -->|syscalls| SENTRY
    SENTRY -->|filtered syscalls| HK
    GOFER -->|9P file ops| SENTRY
    GOFER -->|host filesystem| HK

    style SENTRY fill:#e74c3c,color:#fff
    style GOFER fill:#e67e22,color:#fff
    style PA fill:#3498db,color:#fff
```

---

## 2. The Init Process: `process_api`

PID 1 in the container is `/process_api`, a custom statically-linked Rust binary (~3.3 MB). It serves as both the init process and the communication bridge between the Claude model and the sandbox.

### 2.1 Launch Parameters (observed)

```
/process_api \
  --addr 0.0.0.0:2024 \
  --max-ws-buffer-size 32768 \
  --cpu-shares 1024 \
  --oom-polling-period-ms 100 \
  --memory-limit-bytes 4294967296 \
  --block-local-connections
```

| Parameter | Value | Purpose |
|---|---|---|
| `--addr` | `0.0.0.0:2024` | WebSocket listen address for receiving commands |
| `--max-ws-buffer-size` | 32768 (32 KB) | Max WebSocket message buffer |
| `--cpu-shares` | 1024 | Linux CPU share weight (default priority) |
| `--oom-polling-period-ms` | 100 | Check memory usage every 100ms |
| `--memory-limit-bytes` | 4294967296 (4 GB) | Hard memory limit enforced by custom OOM killer |
| `--block-local-connections` | true | Prevent localhost/self-referential network connections (anti-SSRF) |

### 2.2 Build and Dependencies

The binary was compiled from Anthropic's internal Rust codebase, with dependencies hosted on an internal Artifactory instance at `artifactory.infra.ant.dev`. Key crate dependencies extracted from binary strings:

| Crate | Version | Purpose |
|---|---|---|
| `tokio` | 1.41.0 | Async runtime |
| `hyper` | 1.6.0 | HTTP server |
| `tungstenite` | 0.24.0 | WebSocket protocol |
| `tokio-tungstenite` | 0.24.0 | Async WebSocket |
| `tokio-vsock` | 0.7.2 | VM socket (for Firecracker) |
| `ring` | 0.17.14 | Cryptographic operations |
| `jsonwebtoken` | 9.3.1 | JWT authentication |
| `clap` | 4.5.20 | CLI argument parsing |
| `serde_json` | 1.0.132 | JSON serialization |
| `nix` | 0.29.0 | Unix syscall wrappers |

### 2.3 Key Capabilities

1. **WebSocket Server** — Listens on port 2024 for commands from the orchestration layer. Each bash command or file operation arrives as a WebSocket message and the result is streamed back.

2. **Custom OOM Killer** — Polls memory usage every 100ms. When a process exceeds the 4 GB limit, it kills the offending process in two phases (with a 30-second timeout), then reclaims memory. This operates independently of Linux's native OOM killer.

3. **Container Name Management** — Supports dynamic container name updates via a control server, persisting to `/container_info.json`.

4. **JWT Authentication** — Uses `jsonwebtoken` and `ring` for authenticating incoming connections.

5. **Anti-SSRF** — The `--block-local-connections` flag prevents any process in the container from connecting to localhost or the container's own IP.

```mermaid
graph LR
    subgraph "Claude Model Layer"
        MODEL[Claude Opus 4.6]
    end

    subgraph "Orchestration Layer"
        ORCH[Tool Execution<br/>Orchestrator]
    end

    subgraph "Sandbox Container"
        PA[process_api<br/>:2024 WebSocket]
        OOM[OOM Monitor<br/>100ms polling]
        CTRL[Control Server]
        subgraph "Child Processes"
            CMD1[bash -c 'command']
            CMD2[python3 script.py]
        end
    end

    MODEL -->|tool_use block| ORCH
    ORCH -->|WebSocket| PA
    PA -->|fork/exec| CMD1
    PA -->|fork/exec| CMD2
    CMD1 -->|stdout/stderr| PA
    PA -->|WebSocket result| ORCH
    ORCH -->|tool_result block| MODEL
    OOM -->|kill signal| CMD1
    OOM -->|kill signal| CMD2

    style MODEL fill:#8e44ad,color:#fff
    style PA fill:#3498db,color:#fff
    style OOM fill:#e74c3c,color:#fff
```

---

## 3. Dual-Backend Architecture: gVisor + Firecracker

One of the most interesting findings: `process_api` is built to run on **two different sandbox backends**. Strings extracted from the binary reveal full Firecracker VM init support:

```
Run as Firecracker VM init (PID 1). Mounts /proc, /sys, /dev,
sets up networking, then either reads /mount_config.json (fresh boot)
or waits for POST /mount_root (snapstart). Also enables the /mount_root
endpoint on the control server. Has no effect on gVisor/runc where
the rootfs is already set up by the host
```

### 3.1 Firecracker Mode Features

- **Fresh boot path:** Reads `/mount_config.json` → mounts filesystems → starts services
- **SnapStart path:** Waits for `POST /mount_root` → restores from snapshot → resumes
- **vsock communication:** Uses VM sockets instead of TCP for host-guest communication
- **`SNAPSTART_READY` signal:** Notifies the host that a snapshot can be taken

### 3.2 Architectural Comparison

```mermaid
graph TB
    subgraph "Option A: gVisor (Current Session)"
        direction TB
        A_HOST[Host Kernel]
        A_SENTRY[gVisor Sentry<br/>User-space Kernel]
        A_GOFER[9P Gofer]
        A_PROC[process_api]
        A_HOST --- A_SENTRY
        A_SENTRY --- A_PROC
        A_GOFER --- A_SENTRY
    end

    subgraph "Option B: Firecracker MicroVM"
        direction TB
        B_HOST[Host Kernel + KVM]
        B_VMM[Firecracker VMM]
        B_GUEST[Guest Kernel]
        B_PROC[process_api<br/>as VM init]
        B_VSOCK[vsock]
        B_HOST --- B_VMM
        B_VMM --- B_GUEST
        B_GUEST --- B_PROC
        B_VSOCK --- B_VMM
        B_VSOCK --- B_PROC
    end

    style A_SENTRY fill:#27ae60,color:#fff
    style A_PROC fill:#3498db,color:#fff
    style B_VMM fill:#e74c3c,color:#fff
    style B_PROC fill:#3498db,color:#fff
    style B_GUEST fill:#f39c12,color:#fff
```

### 3.3 SnapStart: Cold Start Optimization

The presence of `SNAPSTART_READY` suggests a Lambda-style snapshot-resume mechanism. This enables Anthropic to:

1. Boot a fresh container with all packages/runtimes loaded
2. Signal `SNAPSTART_READY`
3. Freeze the container state to disk
4. On subsequent requests, restore from snapshot in milliseconds instead of booting from scratch

```mermaid
sequenceDiagram
    participant Host as Host / Orchestrator
    participant VM as Firecracker VM
    participant PA as process_api

    Note over Host,PA: Template Creation (one-time)
    Host->>VM: Launch Firecracker VM
    VM->>PA: Boot as PID 1
    PA->>PA: Mount /proc, /sys, /dev
    PA->>PA: Read /mount_config.json
    PA->>PA: Initialize runtimes
    PA-->>Host: SNAPSTART_READY
    Host->>VM: Snapshot VM state to disk

    Note over Host,PA: Per-Request Resume (fast path)
    Host->>VM: Restore from snapshot
    VM->>PA: Resume execution
    Host->>PA: POST /mount_root (attach user data)
    PA-->>Host: mount_root succeeded
    Host->>PA: WebSocket: execute command
    PA-->>Host: WebSocket: command result
```

---

## 4. Resource Allocation

### 4.1 Compute

| Resource | Value | Notes |
|---|---|---|
| CPU Cores | 2 | Virtual cores |
| CPU Model | Intel Model 207 (Granite Rapids) | Xeon 6th Gen |
| Clock Speed | 2.1 GHz | Base frequency |
| CPU Features | AVX-512, AMX-BF16, AMX-INT8 | AI/ML accelerator instructions available |
| CPU Shares | 1024 | Default Linux CFS weight |

The Intel Granite Rapids with AMX (Advanced Matrix Extensions) instructions suggests this runs on Google Cloud's C4 or newer instance types. AMX provides hardware-accelerated matrix multiplication, though it's unclear if it's used within the sandbox itself.

### 4.2 Memory

| Metric | Value | Notes |
|---|---|---|
| Kernel-reported total | 9 GB | `/proc/meminfo` MemTotal |
| process_api hard limit | 4 GB | `--memory-limit-bytes` |
| cgroup limit | Unlimited (max int64) | No cgroup-level enforcement |
| OOM enforcement | Custom (100ms polling) | process_api kills offenders directly |
| Observed free at idle | ~9.4 GB | Nearly all free before workload |

The discrepancy between 9 GB visible RAM and the 4 GB process limit suggests the sandbox may share a VM or node with other containers, each individually limited by their process_api instance.

### 4.3 Storage

| Mount | Size | Type | Access | Protocol |
|---|---|---|---|---|
| `/` (root) | 9.9 GB | tmpfs/overlay | Read-Write | 9P |
| `/mnt/user-data/uploads` | shared | — | Read-Only | 9P |
| `/mnt/user-data/outputs` | shared | — | Read-Write | 9P |
| `/mnt/user-data/tool_results` | shared | — | Read-Only | 9P |
| `/mnt/skills/*` | shared | — | Read-Only | 9P |
| `/mnt/transcripts` | shared | — | Read-Only | 9P |

The pre-built container image is approximately 8.1 GB, leaving ~1.8 GB of usable workspace on the root filesystem.

---

## 5. Container Identity and Lifecycle

### 5.1 Naming Convention

```
container_01A6EvPZfKpY3RneiuFbDV5E--wiggle--fd0295
│         │                          │        │
│         │                          │        └── Instance hash (6 hex chars)
│         │                          └── Service name ("wiggle")
│         └── Conversation/session ID (Base62-like)
└── Prefix
```

**"Wiggle"** appears to be the internal codename for the code execution sandbox service.

### 5.2 Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Provisioning: User triggers tool use
    Provisioning --> Booting: Container assigned
    Booting --> Ready: process_api starts, port 2024 open
    Ready --> Executing: WebSocket command received
    Executing --> Ready: Command completes, result returned
    Ready --> Executing: Next command
    Executing --> OOMKill: Memory > 4GB
    OOMKill --> Ready: Process killed, memory reclaimed
    Ready --> Shutdown: Conversation ends / timeout
    Shutdown --> [*]: Container destroyed

    note right of Provisioning
        Container name assigned
        Mounts attached (uploads, outputs, skills)
        container_info.json written
    end note

    note right of OOMKill
        100ms polling loop
        Phase 1: SIGKILL target process
        Phase 2: 30s timeout, force cleanup
    end note
```

### 5.3 Observed Container Metadata

```json
{
  "container_name": "container_01A6EvPZfKpY3RneiuFbDV5E--wiggle--fd0295",
  "creation_time": 1776712002.7751813
}
```

Creation timestamp: **2026-04-20T19:06:42.775Z** (seconds before first tool use in this session).

---

## 6. Network Architecture

### 6.1 Interface

A single virtual interface `bcf6b9800d-v` handles all network traffic. No IPv4 address is directly visible; the interface appears to operate through the gVisor network stack.

### 6.2 Egress Proxy

All outbound HTTP/HTTPS traffic passes through an egress proxy that enforces a strict domain allowlist:

```
Allowed Domains:
├── Package registries
│   ├── pypi.org / files.pythonhosted.org
│   ├── registry.npmjs.org / npmjs.com
│   ├── crates.io / static.crates.io
│   └── registry.yarnpkg.com
├── Source code
│   └── github.com
├── OS packages
│   ├── archive.ubuntu.com
│   └── security.ubuntu.com
└── API
    └── api.anthropic.com
```

Blocked requests receive an `x-deny-reason` HTTP header explaining the block. The `--block-local-connections` flag further prevents connections to `127.0.0.1` or the container's own interface IP (SSRF mitigation).

```mermaid
graph LR
    subgraph "Sandbox Container"
        APP[User Code]
    end

    subgraph "Network Layer"
        PROXY[Egress Proxy<br/>Domain Allowlist]
    end

    subgraph "Internet"
        PYPI[pypi.org]
        NPM[npmjs.org]
        GH[github.com]
        API[api.anthropic.com]
        BLOCKED[example.com<br/>❌ Blocked]
    end

    APP -->|HTTPS| PROXY
    PROXY -->|✅ Allowed| PYPI
    PROXY -->|✅ Allowed| NPM
    PROXY -->|✅ Allowed| GH
    PROXY -->|✅ Allowed| API
    PROXY -->|❌ Denied<br/>x-deny-reason| BLOCKED

    style PROXY fill:#e67e22,color:#fff
    style BLOCKED fill:#c0392b,color:#fff
```

---

## 7. Pre-installed Software

The container image comes pre-loaded with a substantial toolkit, purpose-built for document generation, data analysis, and web automation.

### 7.1 Runtimes

| Runtime | Version |
|---|---|
| Python | 3.12.3 |
| Node.js | 22.22.2 |
| Java (OpenJDK) | 21.0.10 |

### 7.2 Key Python Packages (132 total)

| Category | Packages |
|---|---|
| Data & Analysis | pandas, numpy, matplotlib, openpyxl |
| PDF | pdfplumber, pdfminer.six, pikepdf, pypdf, pypdfium2, pdf2image, pdfkit, img2pdf |
| Documents | python-docx, python-pptx |
| Web/HTTP | requests, Flask, beautifulsoup4 |
| Images | Pillow |
| Automation | Playwright |

### 7.3 Key Node.js Packages (global)

| Category | Packages |
|---|---|
| Documents | docx, pptxgenjs, pdf-lib, pdfjs-dist |
| Markdown | marked, markdown-pdf, markdown-toc, markdownlint-cli |
| Diagrams | @mermaid-js, graphviz |
| Images | sharp |
| Frontend | react, react-dom, react-icons, typescript, tsx |

### 7.4 Browser Automation

Playwright is installed with a bundled Chromium (build 1194) and ffmpeg, enabling headless browser automation for screenshots, PDF generation, and web scraping within the sandbox.

---

## 8. Security Model Summary

```mermaid
graph TB
    subgraph "Defense in Depth"
        L1[Layer 1: gVisor<br/>Syscall interception & filtering]
        L2[Layer 2: process_api<br/>Custom OOM killer, memory limits]
        L3[Layer 3: Egress Proxy<br/>Domain allowlist, SSRF prevention]
        L4[Layer 4: Read-only Mounts<br/>Skills, uploads, transcripts immutable]
        L5[Layer 5: Ephemeral Filesystem<br/>Container destroyed after session]
        L6[Layer 6: Network Isolation<br/>No localhost, no self-connections]
    end

    L1 --> L2 --> L3 --> L4 --> L5 --> L6

    style L1 fill:#e74c3c,color:#fff
    style L2 fill:#e67e22,color:#fff
    style L3 fill:#f1c40f,color:#000
    style L4 fill:#27ae60,color:#fff
    style L5 fill:#3498db,color:#fff
    style L6 fill:#8e44ad,color:#fff
```

| Threat | Mitigation |
|---|---|
| Kernel exploit from user code | gVisor intercepts all syscalls in user-space; host kernel never exposed |
| Memory exhaustion / DoS | Custom OOM killer with 4GB hard limit, 100ms polling |
| Network exfiltration | Egress proxy with strict domain allowlist |
| SSRF attacks | `--block-local-connections` prevents localhost/self connections |
| Persistent compromise | Ephemeral container; filesystem resets between tasks |
| Filesystem tampering | Skills, uploads, and transcripts mounted read-only |
| Lateral movement | Container isolation; no visibility into host or other containers |

---

## 9. Open Questions

1. **What orchestrates container provisioning?** Likely Kubernetes (GKE) or a custom scheduler, but no direct evidence was visible from inside the container.

2. **Is Firecracker actively used, or is it a planned migration?** The current session runs on gVisor. Firecracker support may be for different workloads, regions, or a future migration.

3. **How does SnapStart interact with per-conversation state?** The `/mount_root` endpoint suggests user-specific mounts are attached *after* snapshot restore, enabling a shared warm template across users.

4. **What is the container lifecycle tied to?** Is it per-conversation, per-message, or per-tool-invocation? The container was created at the start of tool use in this conversation, suggesting per-conversation provisioning.

5. **What hosts the egress proxy?** Likely a sidecar container or a network-level policy (Cilium, Istio, or a custom proxy).

6. **Why "Wiggle"?** The internal codename for the sandbox service remains unexplained. Anthropic engineers, if you're reading this — we'd love to know.

---

## Appendix A: Raw Evidence Commands

| What | Command | Key Finding |
|---|---|---|
| gVisor confirmation | `dmesg` | "Starting gVisor..." |
| Kernel version | `uname -a` | `4.4.0` (gVisor fake) |
| CPU info | `cat /proc/cpuinfo` | Intel Model 207, 2 cores, AMX |
| Memory | `cat /proc/meminfo` | 9 GB total |
| Init process | `ps aux` | PID 1 = `/process_api` |
| Container ID | `cat /container_info.json` | Name + creation time |
| Cgroups | `cat /proc/1/cgroup` | Per-container cgroup hierarchy |
| Mounts | `cat /proc/mounts` | All 9P protocol mounts |
| Binary analysis | `strings /process_api` | Rust crates, Firecracker/gVisor, Anthropic infra |
| Environment | `env` | `IS_SANDBOX=yes`, runtime paths |
| Network | `cat /proc/net/dev` | Single virtual interface |

---

*This document was generated from within the sandbox it describes. All findings are based on runtime introspection and binary string analysis, not on any privileged or leaked information.*
