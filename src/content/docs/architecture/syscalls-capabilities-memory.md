---
title: "Syscalls, Capabilities & Memory"
description: "Deep internals: gVisor syscall filtering matrix, Linux capabilities, seccomp status, and the process_api memory layout."
sidebar:
  order: 3
lastUpdated: 2026-04-20
---
**Date:** April 20, 2026
**Method:** Direct socket probing, syscall testing, `/proc` inspection, binary string analysis
**Environment:** Claude code execution sandbox (gVisor, codename "Wiggle")

---

## 1. The WebSocket Protocol on Port 2024

Port 2024 is the **sole communication channel** between the Claude model orchestrator and the sandbox. Every tool call — every `bash_tool`, `create_file`, `view`, `str_replace` — arrives as a WebSocket message on this port and returns its result the same way.

### 1.1 Connection Topology

```mermaid
graph LR
    subgraph "Claude Model Layer"
        ORCH["Orchestrator<br/>10.4.55.195:37078"]
    end

    subgraph "Sandbox Container (21.4.1.4)"
        PA["process_api<br/>:2024 (LISTEN)"]
        CHILD["bash -c '...'<br/>(child process)"]
    end

    ORCH <-->|"WebSocket<br/>ESTABLISHED"| PA
    PA -->|"fork/exec<br/>pipe stdio"| CHILD

    style PA fill:#3498db,color:#fff
    style ORCH fill:#8e44ad,color:#fff
```

**Observed live connection** (from `/proc/net/tcp`):

| Local (Container) | Remote (Orchestrator) | State |
|---|---|---|
| 21.4.1.4:2024 | 10.4.55.195:37078 | ESTABLISHED |

The container IP `21.4.1.4` is in the `21.0.0.0/8` range — a non-standard private range, likely assigned by gVisor's internal network stack or the orchestration platform.

### 1.2 Security: Local Connections Rejected

Attempting to connect to port 2024 from inside the container:

```
$ python3 -c "import socket; s=socket.socket(); s.connect(('127.0.0.1', 2024))"
ConnectionResetError: [Errno 104] Connection reset by peer
```

The TCP three-way handshake completes (SYN → SYN-ACK → ACK), but the `process_api` immediately sends RST after reading the source IP. The binary contains the string:

```
[SECURITY] Rejected WebSocket connection from local IP
```

This is a **defense-in-depth measure** — even though `--block-local-connections` prevents outbound connections to localhost, this is a separate check preventing inbound local connections to the control port. It ensures that only the external orchestrator can send commands.

### 1.3 Protocol Reconstruction

The WebSocket protocol was reconstructed from binary string analysis of `/process_api`. The protocol is JSON-based with binary frames for stdio streaming.

#### Handshake Sequence

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant P as process_api

    O->>P: HTTP Upgrade (WebSocket)
    P->>O: 101 Switching Protocols

    Note over O,P: Authentication Phase

    O->>P: Text frame: JWT token
    P->>P: Verify JWT signature<br/>(or accept without verification<br/>if no auth key loaded)
    P->>O: ConnectionCapabilities

    Note over O,P: Process Creation Phase

    O->>P: Text frame: CreateProcess (JSON)
    P->>P: fork/exec child process
    P->>O: ProcessCreated

    Note over O,P: I/O Streaming Phase

    O->>P: Binary frame: StdIn data
    P->>O: Binary frame: StdOut data
    P->>O: Binary frame: StdErr data
    P->>O: ExpectStdOut / StdOutEOF
    P->>O: ExpectStdErr / StdErrEOF

    Note over O,P: Termination

    P->>O: ProcessExited (exit code)
    Note over O,P: or ProcessTimedOut<br/>or ProcessOutOfMemory<br/>or ContainerOutOfMemory
```

Key protocol strings from the binary:
- `"First message should be text json CreateProcess"`
- `"Client closed connection after JWT"`
- `"New WebSocket connection:"`
- `"[DEBUG] JWT verified successfully: sub='"`
- `"[DEBUG] No auth public key loaded, accepting JWT without verification"`

#### Message Types

**Client → Server (Orchestrator → process_api):**

| Message | Format | Purpose |
|---|---|---|
| JWT Token | Text frame | Authentication (first message) |
| `CreateProcess` | JSON text frame | Spawn a child process |
| `SendSignal` | JSON text frame | Send signal to running process |
| StdIn | Binary frame | Pipe data to child's stdin |

**Server → Client (process_api → Orchestrator):**

| Message | Format | Purpose |
|---|---|---|
| `ConnectionCapabilities` | JSON | Server capabilities after auth |
| `ProcessCreated` | JSON | Child process spawned successfully |
| `AttachedToProcess` / `V2` | JSON | Reattached to existing process |
| `ProcessNotRunning` | JSON | Requested process doesn't exist |
| `ProcessAlreadyAttached` | JSON | Process already has a connection |
| `ExpectStdOut` / `StdOutEOF` | JSON | Stdout stream lifecycle |
| `ExpectStdErr` / `StdErrEOF` | JSON | Stderr stream lifecycle |
| `ProcessExited` | JSON | Normal process termination |
| `ProcessTimedOut` | JSON | Process exceeded time limit |
| `ProcessOutOfMemory` | JSON | Process exceeded memory limit |
| `ContainerOutOfMemory` | JSON | Container-wide OOM |
| `SignalSent` | JSON | Signal delivered successfully |
| `InvalidSignal` | JSON | Bad signal number |
| `FailedToSendSignal` | JSON | Signal delivery failed |
| `ShuttingDown` | JSON | Container shutting down |
| `InfraError` | JSON | Internal infrastructure error |
| StdOut / StdErr | Binary frames | Child process output streams |

#### CreateProcess Fields (10 fields)

```
CreateProcess {
    process_id:              String,   // Unique identifier for this process
    expected_container_name: String,   // Must match container's name (security check)
    clear_env:               bool,     // Clear environment before exec
    uid:                     u32,      // User ID for child process
    gid:                     u32,      // Group ID for child process
    allow_process_id_reuse:  bool,     // Allow reusing a process_id
    want_trace_events:       bool,     // Enable trace event streaming
    memory_limit_bytes:      u64,      // Per-process memory limit
    // + 2 more fields (command/args likely)
}
```

The `expected_container_name` field is a security feature — it must match the container's actual name. This prevents a WebSocket message intended for one container from being executed in another (defense against routing errors in the orchestration layer).

### 1.4 PID 1 File Descriptors

| FD | Target | Purpose |
|---|---|---|
| 0 | `host:[1]` | stdin (from gVisor host) |
| 1 | `host:[2]` | stdout (to gVisor host) |
| 2 | `host:[3]` | stderr (to gVisor host) |
| 3 | `anon_inode:[eventpoll]` | epoll instance (tokio async runtime) |
| 4 | `anon_inode:[eventfd]` | Event notification (tokio waker) |
| 5 | `anon_inode:[eventpoll]` | Second epoll (likely for signal handling) |
| 6 | `socket:[1]` | Listening socket (:2024) |
| 7 | `socket:[2]` | Unix domain socket |
| 8 | `socket:[1]` | Accepted connection (to orchestrator) |
| 9 | `socket:[4]` | Listening socket (secondary?) |
| 10 | `socket:[6]` | Active WebSocket connection |
| 12 | `pipe:[1]` | Pipe to child process (stdin) |
| 13 | `pipe:[2]` | Pipe from child process (stdout) |
| 15 | `pipe:[3]` | Pipe from child process (stderr) |

The pipe FDs (12, 13, 15) are how `process_api` bridges WebSocket binary frames to/from child process stdio. The tokio async runtime (epoll + eventfd) manages the multiplexing.

---

## 2. gVisor Syscall Filtering

gVisor implements syscalls in user-space, giving it fine-grained control over what each syscall does. We tested a comprehensive set of security-sensitive syscalls to map the boundary.

### 2.1 Results Matrix

```mermaid
graph TD
    subgraph "✅ ALLOWED Syscalls"
        style ALLOWED fill:#d4edda
        ALLOWED["fork / exec / wait<br/>ptrace (TRACEME)<br/>mount (tmpfs)<br/>chroot<br/>setuid / setgid<br/>raw sockets (ICMP)<br/>AF_PACKET raw sockets<br/>TCP / UDP sockets<br/>ioctl (basic)<br/>unshare (user namespace)"]
    end

    subgraph "❌ BLOCKED Syscalls"
        style BLOCKED fill:#f8d7da
        BLOCKED["sethostname<br/>reboot<br/>clock_settime<br/>init_module / finit_module<br/>bpf<br/>perf_event_open<br/>unshare (mount/PID/net ns)<br/>/proc/sys writes"]
    end

    subgraph "🚫 NOT IMPLEMENTED"
        style NOTIMPL fill:#fff3cd
        NOTIMPL["keyctl (ENOSYS)"]
    end
```

### 2.2 Detailed Results

| Category | Syscall | Result | Errno | Notes |
|---|---|---|---|---|
| **Process** | `fork()` | ✅ OK | — | Child processes work normally |
| | `ptrace(TRACEME)` | ✅ OK | — | Debugging allowed (surprising!) |
| | `setuid(1000)` | ✅ OK | — | Can drop privileges |
| | `setuid(0)` after drop | ❌ | EPERM | Can't re-escalate (expected) |
| **Filesystem** | `mount(tmpfs)` | ✅ OK | — | Can mount tmpfs (gVisor-managed) |
| | `chroot("/tmp")` | ✅ OK | — | Chroot allowed |
| | `mknod(char device)` | ❌ | ENOENT | Device creation blocked |
| **Namespace** | `unshare(CLONE_NEWUSER)` | ✅ OK | — | User namespaces allowed |
| | `unshare(CLONE_NEWNS)` | ❌ | EPERM | Mount namespace denied |
| | `unshare(CLONE_NEWPID)` | ❌ | EPERM | PID namespace denied |
| | `unshare(CLONE_NEWNET)` | ❌ | EPERM | Network namespace denied |
| **Networking** | TCP socket | ✅ OK | — | Normal TCP |
| | UDP socket | ✅ OK | — | Normal UDP |
| | Raw socket (ICMP) | ✅ OK | — | CAP_NET_RAW present |
| | AF_PACKET raw | ✅ OK | — | Low-level packet access |
| **System** | `sethostname()` | ❌ | EPERM | Cannot change hostname |
| | `reboot()` | ❌ | EPERM | Cannot reboot |
| | `clock_settime()` | ❌ | EPERM | Cannot change system time |
| | `/proc/sys/*` writes | ❌ | EACCES | Sysctl modifications denied |
| **Kernel** | `init_module()` | ❌ | EPERM | Cannot load kernel modules |
| | `bpf()` | ❌ | EPERM | BPF programs denied |
| | `perf_event_open()` | ❌ | ENODEV | Performance monitoring unavailable |
| | `keyctl()` | ❌ | ENOSYS | Not implemented in gVisor |

### 2.3 Analysis

**Surprisingly permissive:**
- **`ptrace`** works — this means a process in the sandbox could debug/trace another process. Normally restricted in containers.
- **`mount(tmpfs)`** works — tmpfs mounts are allowed, but these are within gVisor's virtual filesystem, not the real host.
- **`chroot`** works — but this is within gVisor's virtual root, so it's a chroot-within-a-chroot.
- **`AF_PACKET` raw sockets** work — unusual, but gVisor's network stack is virtualized anyway.

**Expected restrictions:**
- Kernel module loading, BPF, and perf monitoring are blocked (standard container hardening).
- Namespace creation is restricted to user namespaces only (mount/PID/net denied).
- System clock, hostname, and sysctl modifications are blocked.

The key insight: **gVisor makes many "dangerous" syscalls safe by virtualizing them.** `mount()` succeeds but operates on gVisor's virtual filesystem, not the host. `ptrace()` succeeds but can only trace processes within the same gVisor sandbox. `AF_PACKET` raw sockets work but see only gVisor's virtual network. The real security boundary is gVisor's syscall interception layer, not Linux capabilities or seccomp.

---

## 3. Linux Capabilities

### 3.1 Capability Sets

All four capability sets (Inherited, Permitted, Effective, Bounding) are **identical** for both PID 1 (`process_api`) and child processes:

```
Capability bitmask: 0x00000000a82c35fb
```

### 3.2 Granted vs Denied

```mermaid
graph TD
    subgraph "✅ GRANTED (17 capabilities)"
        style G fill:#d4edda
        G["CAP_CHOWN<br/>CAP_DAC_OVERRIDE<br/>CAP_FOWNER<br/>CAP_FSETID<br/>CAP_KILL<br/>CAP_SETGID<br/>CAP_SETUID<br/>CAP_SETPCAP<br/>CAP_NET_BIND_SERVICE<br/>CAP_NET_ADMIN<br/>CAP_NET_RAW<br/>CAP_SYS_CHROOT<br/>CAP_SYS_PTRACE<br/>CAP_SYS_ADMIN<br/>CAP_MKNOD<br/>CAP_AUDIT_WRITE<br/>CAP_SETFCAP"]
    end

    subgraph "❌ DENIED (24 capabilities)"
        style D fill:#f8d7da
        D["CAP_DAC_READ_SEARCH<br/>CAP_LINUX_IMMUTABLE<br/>CAP_NET_BROADCAST<br/>CAP_IPC_LOCK / CAP_IPC_OWNER<br/>CAP_SYS_MODULE<br/>CAP_SYS_RAWIO<br/>CAP_SYS_PACCT<br/>CAP_SYS_BOOT<br/>CAP_SYS_NICE<br/>CAP_SYS_RESOURCE<br/>CAP_SYS_TIME<br/>CAP_SYS_TTY_CONFIG<br/>CAP_LEASE<br/>CAP_AUDIT_CONTROL / CAP_AUDIT_READ<br/>CAP_MAC_OVERRIDE / CAP_MAC_ADMIN<br/>CAP_SYSLOG<br/>CAP_WAKE_ALARM<br/>CAP_BLOCK_SUSPEND<br/>CAP_PERFMON<br/>CAP_BPF<br/>CAP_CHECKPOINT_RESTORE"]
    end
```

### 3.3 Notable Capabilities Explained

| Capability | Status | What It Means in This Context |
|---|---|---|
| `CAP_SYS_ADMIN` | ✅ | The "Swiss army knife" — normally grants mount, namespace, and many other powers. Here, gVisor virtualizes these operations, making the capability less dangerous than on a real kernel. |
| `CAP_SYS_PTRACE` | ✅ | Allows tracing/debugging other processes. Safe because gVisor isolates the sandbox from the host. |
| `CAP_NET_RAW` | ✅ | Allows raw sockets (ICMP, AF_PACKET). Safe because gVisor's network stack is virtual. |
| `CAP_NET_ADMIN` | ✅ | Network configuration. Operations target gVisor's virtual network, not the host. |
| `CAP_SYS_MODULE` | ❌ | Cannot load kernel modules (critical — even gVisor can't safely virtualize this). |
| `CAP_SYS_BOOT` | ❌ | Cannot reboot. |
| `CAP_SYS_TIME` | ❌ | Cannot change system clock. |
| `CAP_BPF` | ❌ | Cannot load BPF programs. |
| `CAP_PERFMON` | ❌ | Cannot use performance monitoring. |
| `CAP_SYS_RESOURCE` | ❌ | Cannot override resource limits. Notably, `process_api` mentions dropping `CAP_SYS_RESOURCE` from the bounding set during init. |
| `CAP_CHECKPOINT_RESTORE` | ❌ | Cannot checkpoint/restore processes (relevant for the SnapStart feature — handled at the host level, not inside the container). |

### 3.4 Seccomp Status

```
Seccomp: 0 (disabled)
```

**No seccomp filter is applied.** This is expected — gVisor replaces seccomp's role. In a traditional container runtime (runc), seccomp filters block dangerous syscalls at the kernel level. In gVisor, the sentry (user-space kernel) simply doesn't implement dangerous syscalls, making seccomp redundant.

### 3.5 Defense Model Comparison

```mermaid
graph TB
    subgraph "Traditional Container (runc)"
        TC1["Linux Kernel"]
        TC2["seccomp filter<br/>(blocks ~100 syscalls)"]
        TC3["Linux capabilities<br/>(drops dangerous caps)"]
        TC4["Container process"]
        TC4 --> TC3 --> TC2 --> TC1
    end

    subgraph "This Sandbox (gVisor)"
        GV1["Host Linux Kernel<br/>(unreachable)"]
        GV2["gVisor Sentry<br/>(user-space kernel)<br/>Only implements safe syscalls"]
        GV3["Linux capabilities<br/>(17 of 41 granted)"]
        GV4["No seccomp<br/>(gVisor replaces it)"]
        GV5["Container process"]
        GV5 --> GV4 --> GV3 --> GV2
        GV2 -.->|"isolated"| GV1
    end

    style TC2 fill:#e74c3c,color:#fff
    style GV2 fill:#27ae60,color:#fff
```

---

## 4. process_api Memory Layout

### 4.1 Virtual Address Space

The `process_api` binary occupies only **20.2 MB** of virtual address space — remarkably compact for a Rust async server.

```mermaid
graph TD
    subgraph "Virtual Address Space (low → high)"
        B1["0x55a5886e4000<br/>Binary: .rodata (r--)<br/>92 KB"]
        B2["0x55a5886fb000<br/>Binary: .text (r-x)<br/>2.45 MB<br/><b>Executable code</b>"]
        B3["0x55a58896f000<br/>Binary: .rodata2 (r--)<br/>396 KB"]
        B4["0x55a5889d5000<br/>Binary: .data/.bss (rw-)<br/>244 KB"]
        HEAP["0x55a588a15000<br/>Heap (rw-)<br/>4 KB (nearly empty!)"]
        ANON["0x7eed27e00000<br/>Anonymous Mappings (rw-)<br/>9 MB total<br/>4x 2MB thread stacks<br/>+ smaller allocations"]
        VVAR["0x7eed28cbe000<br/>vvar/vdso (r--)"]
        STACK["0x7ef85e562000<br/>Stack (rw-)<br/>8 MB"]
        VSYS["0xffffffffff600000<br/>vsyscall (r-x)"]
    end

    B1 --> B2 --> B3 --> B4 --> HEAP --> ANON --> VVAR --> STACK --> VSYS

    style B2 fill:#3498db,color:#fff
    style STACK fill:#e67e22,color:#fff
    style ANON fill:#27ae60,color:#fff
```

### 4.2 Segment Breakdown

| Segment | Address | Permissions | Size | Contents |
|---|---|---|---|---|
| `.rodata` | 0x55a5886e4000 | `r--p` | 92 KB | Read-only data, string literals, ELF headers |
| `.text` | 0x55a5886fb000 | `r-xp` | 2.45 MB | **Executable machine code** (all Rust compiled code) |
| `.rodata` (cont.) | 0x55a58896f000 | `r--p` | 396 KB | More read-only data (jump tables, constants) |
| `.data/.bss` | 0x55a5889d5000 | `rw-p` | 244 KB | Mutable global/static data |
| Guard pages | various | `---p` | 52 KB | Unmapped pages between regions (stack overflow detection) |
| Heap | 0x55a588a15000 | `rw-p` | 4 KB | Nearly empty — tokio uses mmap, not brk |
| Thread stacks | 0x7eed27e02000+ | `rw-p` | 4 × 2 MB | Tokio worker thread stacks (with guard pages) |
| Other anon | various | `rw-p` | ~1 MB | Small allocations, buffers |
| vvar | 0x7eed28cbe000 | `r--p` | 4 KB | Kernel vDSO data page |
| Main stack | 0x7ef85e562000 | `rw-p` | 8 MB | Main thread stack |
| vsyscall | 0xffffffffff600000 | `r-xp` | 4 KB | Legacy vsyscall page |

### 4.3 Security Properties

| Property | Status | Detail |
|---|---|---|
| **PIE (Position Independent Executable)** | ✅ Enabled | Binary loaded at 0x55a5886e4000 (randomized high address) |
| **NX (Non-Executable Stack)** | ✅ Enforced | Stack is `rw-p` (no execute bit) |
| **W^X (Write XOR Execute)** | ✅ Enforced | No memory region is both writable AND executable |
| **Stack Guard Pages** | ✅ Present | `---p` pages between thread stacks detect overflow |
| **ASLR** | ⚠️ Unknown | `/proc/sys/kernel/randomize_va_space` unreadable in gVisor |
| **Seccomp** | Not used | gVisor replaces seccomp's role |
| **Static linking** | ✅ | No shared libraries — entire binary is self-contained |

### 4.4 Thread Stack Architecture

The four 2 MB anonymous regions with guard pages are **tokio async runtime worker threads**:

```
Thread 1: [2KB guard] [2MB stack] [2KB guard] [2MB stack] → Thread 2
Thread 3: [2KB guard] [2MB stack] [2KB guard] [2MB stack] → Thread 4
```

Each thread stack is sandwiched between unmapped guard pages (`---p`). If a thread overflows its 2 MB stack, it hits the guard page and gets a segfault instead of silently corrupting adjacent memory.

### 4.5 Heap Observation

The heap segment is only **4 KB** — essentially empty. This is because Rust's allocator (via `mmap`) and tokio's runtime allocate memory as anonymous mappings rather than extending the traditional heap via `brk()`. All active allocations (buffers, connection state, WebSocket frames) live in the anonymous mapping regions.

### 4.6 Memory Efficiency

| Category | Size | % of Total |
|---|---|---|
| Executable code (`.text`) | 2.45 MB | 12.1% |
| Read-only data | 488 KB | 2.4% |
| Writable data (globals) | 244 KB | 1.2% |
| Thread stacks (4 threads) | 8 MB | 39.6% |
| Main stack | 8 MB | 39.6% |
| Other (heap + misc anon) | ~1 MB | 5.1% |
| **Total virtual** | **20.2 MB** | 100% |

The binary is remarkably lean — 2.45 MB of machine code serves the full WebSocket server, OOM killer, FUSE mount manager, Firecracker init, JWT authentication, and process lifecycle management.

---

## 5. Unified Security Architecture

Combining all findings, here's how the layers interact:

```mermaid
graph TB
    subgraph "Layer 1: gVisor (Primary Defense)"
        GV["User-space kernel<br/>• Implements ~380 of ~450 Linux syscalls<br/>• Dangerous syscalls return EPERM/ENOSYS<br/>• Virtual filesystem (9P-backed)<br/>• Virtual network stack<br/>• Replaces seccomp entirely"]
    end

    subgraph "Layer 2: Capabilities (17 of 41)"
        CAP["Granted: CHOWN, DAC_OVERRIDE, FOWNER,<br/>KILL, SETUID/GID, NET_RAW, NET_ADMIN,<br/>SYS_ADMIN, SYS_PTRACE, SYS_CHROOT,<br/>MKNOD, SETPCAP, SETFCAP, etc.<br/><br/>Denied: SYS_MODULE, SYS_BOOT, SYS_TIME,<br/>BPF, PERFMON, CHECKPOINT_RESTORE, etc."]
    end

    subgraph "Layer 3: process_api (Application)"
        PA["• WebSocket server (:2024)<br/>• JWT authentication<br/>• Container name validation<br/>• Local connection rejection<br/>• OOM killer (4GB limit)<br/>• Process lifecycle management"]
    end

    subgraph "Layer 4: Network (Egress)"
        NET["• TLS inspection proxy<br/>• Domain allowlist (~11 domains)<br/>• Anti-SSRF (--block-local-connections)<br/>• Only TCP 80/443 + UDP 53"]
    end

    GV --> CAP --> PA --> NET

    style GV fill:#27ae60,color:#fff
    style CAP fill:#3498db,color:#fff
    style PA fill:#e67e22,color:#fff
    style NET fill:#e74c3c,color:#fff
```

**What "root" really means in this sandbox:** You have root (UID 0) with 17 capabilities including `CAP_SYS_ADMIN`, but every syscall passes through gVisor's user-space kernel, which virtualizes or blocks dangerous operations. The capabilities are effectively theoretical — gVisor is the actual security boundary, and it renders most capabilities harmless by controlling what the syscalls actually *do*, not just whether they're *permitted*.

---

*All tests in this document were conducted through standard Python and C library calls from within the sandbox. No exploits or privilege escalation techniques were used.*
