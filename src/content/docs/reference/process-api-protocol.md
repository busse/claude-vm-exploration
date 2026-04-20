---
title: "process_api WebSocket Protocol"
description: "Complete reverse-engineered reference for the WebSocket protocol on port 2024 — authentication, messages, I/O streaming, process lifecycle."
sidebar:
  order: 1
lastUpdated: 2026-04-20
---
> **Developer Documentation — Reverse-Engineered**
>
> This document describes the WebSocket protocol used by `process_api`, the init process (PID 1) running inside Claude's code execution sandbox. The protocol was reconstructed through binary string analysis, `/proc` inspection, and live connection observation. No source code was accessed.
>
> **Binary:** `/process_api` v0.1.0 (build `process_api_2026-04-08-19-44`)
> **Language:** Rust (tokio + hyper + tungstenite)
> **Port:** 2024 (TCP, WebSocket)

---

## Table of Contents

1. [Overview](#1-overview)
2. [Connection Lifecycle](#2-connection-lifecycle)
3. [Authentication](#3-authentication)
4. [Messages: Client → Server](#4-messages-client--server)
5. [Messages: Server → Client](#5-messages-server--client)
6. [I/O Streaming](#6-io-streaming)
7. [Process Lifecycle](#7-process-lifecycle)
8. [Reattachment](#8-reattachment)
9. [OOM Handling](#9-oom-handling)
10. [Trace Events](#10-trace-events)
11. [Security](#11-security)
12. [Configuration](#12-configuration)
13. [Error Handling](#13-error-handling)
14. [Wire Format Examples](#14-wire-format-examples)
15. [Architecture Diagrams](#15-architecture-diagrams)

---

## 1. Overview

`process_api` is a lightweight process execution server. It accepts a single WebSocket connection from an external orchestrator, authenticates via JWT, spawns child processes on demand, and streams their stdio over the WebSocket. It acts as the bridge between the Claude model's tool-use system and the sandboxed Linux environment.

### Key Characteristics

| Property | Value |
|---|---|
| Transport | WebSocket (RFC 6455) over TCP |
| Listen address | `0.0.0.0:2024` |
| Concurrency | Single orchestrator connection at a time |
| Message encoding | JSON (text frames) + raw bytes (binary frames) |
| Authentication | JWT (RS256/ES256), optional |
| Max WebSocket buffer | 32,768 bytes (32 KB) |
| Process model | fork/exec with pipe-bridged stdio |
| Memory enforcement | Custom OOM killer, per-process and container-wide |

### Observed Live Connection

```
Container:    21.4.1.4:2024     (LISTEN + ESTABLISHED)
Orchestrator: 10.4.55.195:37078 (ESTABLISHED)
```

---

## 2. Connection Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Listening: process_api starts
    Listening --> HTTPUpgrade: Orchestrator connects
    HTTPUpgrade --> Authenticating: 101 Switching Protocols
    Authenticating --> Authenticated: JWT verified (or skipped)
    Authenticated --> Ready: ConnectionCapabilities sent
    Ready --> ProcessRunning: CreateProcess received
    ProcessRunning --> Ready: Process exits
    Ready --> ProcessRunning: New CreateProcess
    ProcessRunning --> ProcessRunning: SendSignal
    Ready --> Closing: Orchestrator disconnects
    Closing --> Listening: Connection cleaned up
    
    ProcessRunning --> Ready: ProcessExited
    ProcessRunning --> Ready: ProcessTimedOut
    ProcessRunning --> Ready: ProcessOutOfMemory
```

### Connection Establishment

```
Client                          Server (process_api)
  |                                |
  |  GET / HTTP/1.1                |
  |  Upgrade: websocket            |
  |  Connection: Upgrade           |
  |  Sec-WebSocket-Key: ...        |
  |  Sec-WebSocket-Version: 13     |
  |------------------------------->|
  |                                |
  |  HTTP/1.1 101 Switching Proto  |
  |  Upgrade: websocket            |
  |  Connection: Upgrade           |
  |  Sec-WebSocket-Accept: ...     |
  |<-------------------------------|
  |                                |
  |  [WebSocket connection open]   |
```

---

## 3. Authentication

Authentication uses JWT tokens and occurs immediately after the WebSocket upgrade. The first text frame from the client determines the auth flow.

### Auth Flow Decision

The server inspects the first byte of the first text frame:

| First byte | Interpretation | Flow |
|---|---|---|
| `{` | JSON `ProcessConnection` object (no JWT) | Skip auth, proceed to process creation |
| `e` | Base64-encoded JWT token (JWTs start with `eyJ...`) | Verify JWT, then expect `CreateProcess` |

### JWT Verification

When a JWT is received:

1. Server logs: `[DEBUG] Received JWT token, verifying...`
2. If `auth_public_key` is loaded: verify signature (RS256 or ES256)
3. If no public key loaded: `[DEBUG] No auth public key loaded, accepting JWT without verification`
4. On success: `[DEBUG] JWT verified successfully: sub='...'`
5. On failure: `JWT authentication failed:` + disconnect

### JWT Claims (`TokenClaims`)

```json
{
  "sub": "string",    // Subject — must match expected value
  "iss": "string",    // Issuer
  "aud": "string",    // Audience  
  "exp": 1234567890,  // Expiration (Unix timestamp)
  "nbf": 1234567890   // Not Before (Unix timestamp)
}
```

**Validation rules:**
- `exp` must be in the future (rejects with `"JWT token has expired"`)
- `sub` must match expected value (rejects with `"sub mismatch: expected '...'"`)
- Signature verified against `auth_public_key` if loaded

### Two-Phase Auth Handshake

```
Client                          Server
  |                                |
  |  TEXT: "eyJhbGci..." (JWT)     |
  |------------------------------->|
  |                                | [Verify JWT]
  |  TEXT: ConnectionCapabilities  |
  |<-------------------------------|
  |                                |
  |  TEXT: CreateProcess (JSON)    |
  |------------------------------->|
  |                                | [Spawn process]
  |  TEXT: ProcessCreated (JSON)   |
  |<-------------------------------|
```

**Without JWT:**

```
Client                          Server
  |                                |
  |  TEXT: ProcessConnection (JSON)|
  |------------------------------->|
  |                                | [Accept without auth]
  |  TEXT: ConnectionCapabilities  |
  |<-------------------------------|
  |                                |
  |  TEXT: CreateProcess (JSON)    |
  |------------------------------->|
```

---

## 4. Messages: Client → Server

### 4.1 `CreateProcess`

Spawns a new child process in the sandbox.

**Format:** JSON text frame

```json
{
  "type": "CreateProcess",
  "process_id": "exec_abc123",
  "expected_container_name": "container_01A6EvPZfKpY3RneiuFbDV5E--wiggle--fd0295",
  "clear_env": false,
  "uid": 0,
  "gid": 0,
  "allow_process_id_reuse": false,
  "want_trace_events": false,
  "memory_limit_bytes": 4294967296
}
```

**Fields (10 total):**

| Field | Type | Required | Description |
|---|---|---|---|
| `process_id` | string | ✓ | Unique identifier for this execution. Must not be empty. Cannot contain control characters or the trace marker (`##TRACE##`). |
| `expected_container_name` | string | ✓ | Must match the container's actual name from `/container_info.json`. Security validation to prevent cross-container message routing errors. |
| `clear_env` | bool | ✓ | If `true`, child process starts with empty environment. If `false`, inherits process_api's environment. |
| `uid` | u32 | ✓ | User ID for the child process (typically 0 for root). |
| `gid` | u32 | ✓ | Group ID for the child process (typically 0 for root). |
| `allow_process_id_reuse` | bool | ✓ | If `true`, allows reusing a `process_id` from a previously completed process. If `false`, reuse returns `ProcessAlreadyAttached`. |
| `want_trace_events` | bool | ✓ | If `true`, server will send `TraceEvent` messages with Chrome Trace-format timing data. |
| `memory_limit_bytes` | u64 | ✓ | Per-process memory limit. The OOM killer monitors and enforces this independently of cgroup limits. |
| *(command)* | *inferred* | ✓ | *Command and arguments to execute (exact field name not confirmed).* |
| *(working_dir or env)* | *inferred* | ? | *Working directory or additional environment variables (exact field name not confirmed).* |

**Validation:**
- `process_id` cannot be empty → `"process_id cannot be empty"`
- `process_id` length limited → `"process_id too long (...)"`
- `process_id` cannot contain control chars → `"process_id cannot contain control characters"`
- `expected_container_name` must match → `"[DEBUG] Container name mismatch: expected '...'"`

### 4.2 `SendSignal`

Sends a Unix signal to a running process.

**Format:** JSON text frame

```json
{
  "type": "SendSignal",
  "process_id": "exec_abc123",
  "signal": 15
}
```

| Field | Type | Description |
|---|---|---|
| `process_id` | string | Target process identifier |
| `signal` | i32 | Unix signal number (e.g., 9=SIGKILL, 15=SIGTERM) |

### 4.3 StdIn

Raw data piped to the child process's stdin.

**Format:** Binary WebSocket frame

The payload is written directly to the child's stdin pipe. No framing or headers — the entire binary frame payload is stdin data.

### 4.4 `ExpectStdIn` (inferred)

Signals that stdin data will follow. May configure stdin pipe behavior.

---

## 5. Messages: Server → Client

### 5.1 Connection Phase

#### `ConnectionCapabilities`

Sent after successful authentication. Describes server capabilities.

```json
{
  "type": "ConnectionCapabilities",
  "supports_trace": true
}
```

| Field | Type | Description |
|---|---|---|
| `supports_trace` | bool | Whether the server can emit `TraceEvent` messages |

### 5.2 Process Creation Responses

#### `ProcessCreated`

Process successfully spawned.

```json
{
  "type": "ProcessCreated",
  "process_id": "exec_abc123"
}
```

#### `AttachedToProcess` / `AttachedToProcessV2`

Client has been attached to an already-running process (reattachment scenario). V2 includes additional metadata.

#### `ProcessNotRunning`

The requested process_id does not correspond to any running process.

#### `ProcessAlreadyAttached`

Another WebSocket connection is already attached to this process.

#### `FailedToStartProcessWithSameIdRunning`

A process with this `process_id` is already running and `allow_process_id_reuse` was `false`.

### 5.3 I/O Lifecycle

#### `ExpectStdOut`

Signals that stdout binary frames will follow.

#### `StdOutEOF`

Stdout pipe has been closed by the child process. No more stdout data will arrive.

#### `ExpectStdErr`

Signals that stderr binary frames will follow.

#### `StdErrEOF`

Stderr pipe has been closed by the child process. No more stderr data will arrive.

### 5.4 Process Termination

#### `ProcessExited`

Process exited normally.

```json
{
  "type": "ProcessExited",
  "process_id": "exec_abc123",
  "exit_code": 0
}
```

#### `ProcessTimedOut`

Process was killed because it exceeded its time limit.

```json
{
  "type": "ProcessTimedOut",
  "process_id": "exec_abc123"
}
```

#### `ProcessOutOfMemory`

Process was killed by the per-process OOM killer.

```json
{
  "type": "ProcessOutOfMemory",
  "process_id": "exec_abc123"
}
```

#### `ContainerOutOfMemory`

Container-wide memory limit exceeded. All processes may be affected.

### 5.5 Signal Responses

#### `SignalSent`

Signal was successfully delivered to the process.

#### `InvalidSignal`

The signal number was not recognized.

#### `FailedToSendSignal`

Signal delivery failed (process may have already exited).

### 5.6 Server Events

#### `ShuttingDown`

The container is shutting down. All processes will be terminated.

#### `InfraError`

An internal infrastructure error occurred.

#### `TraceEvent`

Chrome Trace Format timing event (only if `want_trace_events` was `true`).

```json
{
  "type": "TraceEvent",
  "ph": "X",
  "cat": "process",
  "dur_us": 15234,
  "name": "exec_command",
  "ts": 1776712345678
}
```

---

## 6. I/O Streaming

Child process stdio is bridged over the WebSocket using binary frames for data and JSON text frames for lifecycle events.

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant P as process_api
    participant C as Child Process

    O->>P: TEXT: CreateProcess
    P->>C: fork() + exec()
    P->>O: TEXT: ProcessCreated

    P->>O: TEXT: ExpectStdOut
    P->>O: TEXT: ExpectStdErr

    O->>P: BINARY: stdin data
    P->>C: write(stdin_pipe, data)

    C->>P: write(stdout, "output\n")
    P->>O: BINARY: "output\n"

    C->>P: write(stderr, "warning\n")
    P->>O: BINARY: "warning\n"

    C->>P: exit(0)
    P->>O: TEXT: StdOutEOF
    P->>O: TEXT: StdErrEOF
    P->>O: TEXT: ProcessExited {exit_code: 0}
```

### Frame Type Conventions

| WebSocket Opcode | Content | Direction |
|---|---|---|
| `0x01` (Text) | JSON messages (all message types above) | Both |
| `0x02` (Binary) | Raw stdio data (stdin/stdout/stderr) | Both |
| `0x09` (Ping) | WebSocket keepalive | Both |
| `0x0A` (Pong) | WebSocket keepalive response | Both |
| `0x08` (Close) | Connection teardown | Both |

### Distinguishing stdout from stderr in Binary Frames

The server sends `ExpectStdOut` and `ExpectStdErr` text frames to signal which stream subsequent binary frames belong to. The interleaving pattern is:

```
TEXT:   ExpectStdOut          ← "binary frames are now stdout"
BINARY: <stdout data>
BINARY: <more stdout data>
TEXT:   ExpectStdErr          ← "binary frames are now stderr"  
BINARY: <stderr data>
TEXT:   ExpectStdOut          ← "back to stdout"
BINARY: <stdout data>
TEXT:   StdOutEOF             ← "stdout closed"
TEXT:   StdErrEOF             ← "stderr closed"
```

This multiplexing scheme avoids needing a framing header in binary frames — the most recent `ExpectStdOut`/`ExpectStdErr` text frame determines the current stream.

---

## 7. Process Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Creating: CreateProcess received
    Creating --> Running: fork/exec success
    Creating --> Failed: exec failed (InfraError)
    
    Running --> Exited: exit(code)
    Running --> TimedOut: Timeout exceeded
    Running --> OOMKilled: Memory limit hit
    Running --> Signaled: SendSignal received
    
    Signaled --> Running: Signal delivered
    Signaled --> Exited: Signal caused exit
    
    Exited --> Detached: Client disconnects
    TimedOut --> [*]: ProcessTimedOut sent
    OOMKilled --> [*]: ProcessOutOfMemory sent
    
    Detached --> Reattached: New client, same process_id
    Detached --> Cleaned: Timeout or container shutdown
    Reattached --> Running: AttachedToProcess sent
```

### Process Map

`process_api` maintains an internal process map keyed by `process_id`:

```
process_map: HashMap<String, ProcessState>

ProcessState {
    child_pid: u32,
    stdin_pipe: Option<PipeFd>,
    stdout_pipe: Option<PipeFd>,
    stderr_pipe: Option<PipeFd>,
    ws_sender: Option<WsSender>,
    exit_status: Option<i32>,
    reattachable: bool,
}
```

Debug logging:
- `[DEBUG] Adding process ...`
- `[DEBUG] Process not found: ...`
- `[DEBUG] Current process map: ...`
- `[DEBUG] Detaching process: ...`
- `[DEBUG] Found orphan process ...`

---

## 8. Reattachment

If a WebSocket connection drops while a process is still running, the process continues executing. A new connection can reattach to it.

```mermaid
sequenceDiagram
    participant O1 as Orchestrator (conn 1)
    participant P as process_api
    participant C as Child Process
    participant O2 as Orchestrator (conn 2)

    O1->>P: CreateProcess {id: "abc"}
    P->>C: fork/exec
    P->>O1: ProcessCreated

    Note over O1,P: Connection drops

    O1--xP: [TCP disconnect]
    P->>P: Mark "abc" as detached<br/>(reattachable)

    Note over C: Process keeps running

    O2->>P: CreateProcess {id: "abc",<br/>allow_process_id_reuse: true}
    P->>O2: AttachedToProcessV2
    
    Note over O2,C: I/O streaming resumes

    C->>P: stdout data
    P->>O2: BINARY: stdout data
```

**Reattachment rules:**
- Process must still be running
- `process_id` must match
- `allow_process_id_reuse` should be `true` on the new `CreateProcess`
- Non-reattachable processes are killed when the connection drops: `[DEBUG] Non-reattachable process, killing and removing from map: ...`

---

## 9. OOM Handling

### Per-Process OOM

The OOM killer polls every 100ms (configurable via `--oom-polling-period-ms`):

```
[DEBUG] container_oom_monitor: Reading fresh memory usage for ALL processes...
[DEBUG] container_oom_monitor: Container memory usage ... exceeded limit ...
[DEBUG] container_oom_monitor: Killing process ...
[OOM_KILL] process_id=...
```

**Kill sequence:**
1. Phase 1: Send SIGKILL to the process
2. Wait for process to exit (up to 30s)
3. Phase 2: If timeout, force cleanup
4. Verify memory reclaimed: `[DEBUG] container_oom_monitor: Memory reclaimed to ...`
5. Send `ProcessOutOfMemory` to client
6. Notify via process_id channel: `[DEBUG] Failed to send OOM notification for process_id ...`

### Container-Wide OOM

If the total container memory exceeds `--memory-limit-bytes` (4 GB), the OOM killer identifies and kills the largest process. The client receives `ContainerOutOfMemory`.

### Cgroup Integration

`process_api` manages its own cgroup for memory tracking:

```
/sys/fs/cgroup/memory/process_api/
```

It reads memory usage from cgroup counters:
- cgroup v1: `memory.usage_in_bytes`
- cgroup v2: `memory.current`

---

## 10. Trace Events

When `want_trace_events` is `true` in `CreateProcess`, the server emits trace events in Chrome Trace Format.

### TraceEventMsg (5 fields)

```json
{
  "ph": "X",
  "cat": "process",
  "dur_us": 15234,
  "name": "...",
  "ts": 1776712345678
}
```

| Field | Type | Description |
|---|---|---|
| `ph` | char | Phase: `B` (begin), `E` (end), `X` (complete), `I` (instant) |
| `cat` | string | Category (e.g., "process", "io") |
| `dur_us` | u64 | Duration in microseconds (for `X` phase) |
| `name` | string | Event name |
| `ts` | u64 | Timestamp (microseconds since epoch, or `realtime_unix_nanos` converted) |

Trace marker in process_id validation: `##TRACE##` is reserved and cannot appear in process_id values.

---

## 11. Security

### 11.1 Local Connection Rejection

```rust
// Pseudo-code from binary analysis
if source_ip.is_loopback() || source_ip == container_ip {
    log!("[SECURITY] Rejected WebSocket connection from local IP");
    connection.reset();
    return;
}
```

Only connections from external IPs (the orchestrator network) are accepted. This prevents code running inside the sandbox from sending commands to `process_api`.

**Verified behavior:** TCP SYN to `127.0.0.1:2024` is accepted (SYN-ACK), but RST is sent immediately after the source IP check. The rejection happens at the application layer, not the network layer.

### 11.2 Container Name Validation

Every `CreateProcess` message includes `expected_container_name`, which must match the container's actual name from `/container_info.json`. This prevents a message intended for container A from accidentally being executed in container B due to orchestrator routing errors.

```
[DEBUG] Container name mismatch: expected '...'
```

### 11.3 Environment Scrubbing

The init sequence scrubs sensitive data from configuration and environment:

```
[INIT] Auth tokens scrubbed from config(s)
```

Environment variables matching patterns like `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_API_KEY` are filtered from child process environments when `clear_env` is `false`.

### 11.4 Process ID Validation

```
process_id cannot be empty
process_id too long (...)
process_id cannot contain control characters
process_id cannot contain the trace marker
```

---

## 12. Configuration

### Command-Line Arguments

```
/process_api \
  --addr 0.0.0.0:2024 \
  --max-ws-buffer-size 32768 \
  --cpu-shares 1024 \
  --oom-polling-period-ms 100 \
  --memory-limit-bytes 4294967296 \
  --block-local-connections
```

| Flag | Type | Default | Description |
|---|---|---|---|
| `--addr` | string | *(required)* | Listen address for WebSocket server |
| `--max-ws-buffer-size` | usize | 32768 | Maximum WebSocket message buffer size |
| `--cpu-shares` | u64 | 1024 | Linux CFS CPU shares for cgroup |
| `--oom-polling-period-ms` | u64 | 100 | How often the OOM killer checks memory usage |
| `--memory-limit-bytes` | u64 | *(required)* | Hard memory limit for container |
| `--block-local-connections` | bool | *(required)* | Block outbound connections to localhost/self |
| `--control-server-addr` | string | *(optional)* | Address for control server (graceful shutdown, name updates) |
| `--control-vsock-port` | u32 | *(optional)* | vsock port for control server (Firecracker mode) |
| `--listen-vsock-port` | u32 | *(optional)* | vsock port for WebSocket listener (Firecracker mode) |
| `--listen-uds` | string | *(optional)* | Unix domain socket path for WebSocket listener |
| `--dial-uds` | string | *(optional)* | Dial out to a host-side UDS bridge (gVisor `--host-uds=open` mode) |
| `--firecracker-init` | bool | false | Run as Firecracker VM init (PID 1) |
| `--cgroupv2` | bool | false | Use cgroup v2 memory controller |

### Transport Modes

| Mode | Flag | Use Case |
|---|---|---|
| TCP | `--addr` | Default. Orchestrator connects via TCP. |
| Unix Domain Socket | `--listen-uds` | Local socket (alternative to TCP). |
| UDS Dial-Out | `--dial-uds` | gVisor host-UDS bridge. process_api dials out to host instead of binding. |
| vsock | `--listen-vsock-port` | Firecracker microVM. Communication via VM sockets. |

When using `--dial-uds`, the documentation in the binary explains:
> *"Dial out to a host-side UDS bridge instead of binding a listener. Used with gVisor `--host-uds=open`, where `bind()` on gofer-backed paths falls back to a sentry-synthetic dentry the host cannot reach. Each dialed connection is handed to the WS server handshake."*

---

## 13. Error Handling

### Connection-Level Errors

| Error | Behavior |
|---|---|
| WebSocket handshake failure | `"Error during websocket handshake:"` — connection dropped |
| Local IP rejected | `"[SECURITY] Rejected WebSocket connection from local IP"` — RST |
| JWT verification failed | `"JWT authentication failed:"` — connection dropped |
| Container name mismatch | Error response + connection continues |
| WebSocket protocol error | `"WebSocket protocol error:"` — connection dropped |

### Process-Level Errors

| Error | Message to Client |
|---|---|
| Process exec failed | `InfraError` |
| Process not found | `ProcessNotRunning` |
| Process already attached | `ProcessAlreadyAttached` |
| Duplicate process_id (running) | `FailedToStartProcessWithSameIdRunning` |
| Invalid signal number | `InvalidSignal` |
| Signal delivery failure | `FailedToSendSignal` |

### Shutdown Behavior

When the control server receives a shutdown signal:

1. `[CONTROL] Shutdown signal sent successfully`
2. All connected clients receive `ShuttingDown`
3. Running processes are signaled
4. `"All connections and monitors closed..."`
5. Process exits

---

## 14. Wire Format Examples

### Full Session Transcript (Reconstructed)

```
# Connection
→ HTTP GET / (WebSocket upgrade)
← HTTP 101 Switching Protocols

# Authentication  
→ TEXT: "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOi..."
← TEXT: {"type":"ConnectionCapabilities","supports_trace":true}

# Process Creation
→ TEXT: {
    "type": "CreateProcess",
    "process_id": "exec_001",
    "expected_container_name": "container_01A6EvPZfKpY3RneiuFbDV5E--wiggle--fd0295",
    "clear_env": false,
    "uid": 0,
    "gid": 0,
    "allow_process_id_reuse": false,
    "want_trace_events": false,
    "memory_limit_bytes": 4294967296
  }
← TEXT: {"type":"ProcessCreated","process_id":"exec_001"}

# I/O Phase
← TEXT: {"type":"ExpectStdOut"}
← TEXT: {"type":"ExpectStdErr"}

→ BINARY: [stdin data for the command]

← TEXT: {"type":"ExpectStdOut"}
← BINARY: [stdout output bytes]
← BINARY: [more stdout bytes]

← TEXT: {"type":"ExpectStdErr"}  
← BINARY: [stderr output bytes]

← TEXT: {"type":"StdOutEOF"}
← TEXT: {"type":"StdErrEOF"}
← TEXT: {"type":"ProcessExited","process_id":"exec_001","exit_code":0}

# Signal (if needed mid-execution)
→ TEXT: {"type":"SendSignal","process_id":"exec_001","signal":15}
← TEXT: {"type":"SignalSent"}

# Shutdown
← TEXT: {"type":"ShuttingDown"}
[Connection closed]
```

---

## 15. Architecture Diagrams

### System Context

```mermaid
graph TB
    subgraph "Claude Platform"
        MODEL["Claude Model<br/>(generates tool_use blocks)"]
        ORCH["Tool Execution Orchestrator<br/>10.4.55.195"]
    end

    subgraph "Sandbox Container (21.4.1.4)"
        PA["process_api<br/>:2024<br/>━━━━━━━━━━━━<br/>• WebSocket server<br/>• JWT auth<br/>• Process manager<br/>• OOM killer<br/>• Stdio bridge"]
        
        subgraph "Child Processes"
            C1["bash -c 'echo hello'"]
            C2["python3 script.py"]
            C3["node gen.js"]
        end
    end

    MODEL -->|"tool_use JSON"| ORCH
    ORCH <-->|"WebSocket<br/>:2024"| PA
    PA -->|"fork/exec<br/>pipe stdio"| C1
    PA -->|"fork/exec<br/>pipe stdio"| C2
    PA -->|"fork/exec<br/>pipe stdio"| C3
    C1 -->|"exit(0)"| PA
    ORCH -->|"tool_result JSON"| MODEL

    style PA fill:#3498db,color:#fff
    style ORCH fill:#8e44ad,color:#fff
    style MODEL fill:#e74c3c,color:#fff
```

### Internal Process Architecture

```mermaid
graph TD
    subgraph "process_api (PID 1)"
        WS["WebSocket Handler<br/>(tungstenite)"]
        AUTH["JWT Authenticator<br/>(jsonwebtoken + ring)"]
        PM["Process Manager<br/>(fork/exec/wait)"]
        OOM["OOM Monitor<br/>(100ms polling)"]
        CTRL["Control Server<br/>(shutdown, name updates)"]
        ADOPT["Orphan Adopter<br/>(reparenting)"]
        
        subgraph "Tokio Runtime (4 threads)"
            T1["Worker 1"]
            T2["Worker 2"]
            T3["Worker 3"]
            T4["Worker 4"]
        end
    end

    WS --> AUTH
    AUTH --> PM
    PM --> OOM
    WS --> T1
    OOM --> T2
    CTRL --> T3
    ADOPT --> T4

    style WS fill:#3498db,color:#fff
    style OOM fill:#e74c3c,color:#fff
    style AUTH fill:#f39c12,color:#fff
```

### Stdio Bridge Detail

```mermaid
graph LR
    subgraph "Orchestrator"
        TX["WS Text: CreateProcess"]
        STDIN_WS["WS Binary: stdin"]
        STDOUT_WS["WS Binary: stdout"]
        STDERR_WS["WS Binary: stderr"]
    end

    subgraph "process_api"
        WS_IN["WebSocket<br/>Receiver"]
        WS_OUT["WebSocket<br/>Sender"]
        PIPE_W["stdin pipe<br/>fd 12"]
        PIPE_R1["stdout pipe<br/>fd 13"]
        PIPE_R2["stderr pipe<br/>fd 15"]
    end

    subgraph "Child Process"
        FD0["fd 0 (stdin)"]
        FD1["fd 1 (stdout)"]
        FD2["fd 2 (stderr)"]
    end

    TX --> WS_IN
    STDIN_WS --> WS_IN
    WS_IN --> PIPE_W
    PIPE_W --> FD0

    FD1 --> PIPE_R1
    PIPE_R1 --> WS_OUT
    WS_OUT --> STDOUT_WS

    FD2 --> PIPE_R2
    PIPE_R2 --> WS_OUT
    WS_OUT --> STDERR_WS

    style PIPE_W fill:#27ae60,color:#fff
    style PIPE_R1 fill:#3498db,color:#fff
    style PIPE_R2 fill:#e67e22,color:#fff
```

---

## Appendix A: Message Type Quick Reference

| Message | Direction | Frame Type | Phase |
|---|---|---|---|
| JWT Token | C→S | Text | Auth |
| `ProcessConnection` | C→S | Text | Auth (no JWT) |
| `ConnectionCapabilities` | S→C | Text | Auth |
| `CreateProcess` | C→S | Text | Setup |
| `ProcessCreated` | S→C | Text | Setup |
| `AttachedToProcess` | S→C | Text | Setup (reattach) |
| `AttachedToProcessV2` | S→C | Text | Setup (reattach) |
| `ProcessNotRunning` | S→C | Text | Error |
| `ProcessAlreadyAttached` | S→C | Text | Error |
| `FailedToStart...` | S→C | Text | Error |
| `InfraError` | S→C | Text | Error |
| `ExpectStdOut` | S→C | Text | I/O |
| `ExpectStdErr` | S→C | Text | I/O |
| `ExpectStdIn` | S→C | Text | I/O |
| StdIn data | C→S | Binary | I/O |
| StdOut data | S→C | Binary | I/O |
| StdErr data | S→C | Binary | I/O |
| `StdOutEOF` | S→C | Text | I/O |
| `StdErrEOF` | S→C | Text | I/O |
| `SendSignal` | C→S | Text | Control |
| `SignalSent` | S→C | Text | Control |
| `InvalidSignal` | S→C | Text | Error |
| `FailedToSendSignal` | S→C | Text | Error |
| `ProcessExited` | S→C | Text | Termination |
| `ProcessTimedOut` | S→C | Text | Termination |
| `ProcessOutOfMemory` | S→C | Text | Termination |
| `ContainerOutOfMemory` | S→C | Text | Termination |
| `TraceEvent` | S→C | Text | Observability |
| `ShuttingDown` | S→C | Text | Lifecycle |

## Appendix B: Build Identification

```
Release:  process_api_2026-04-08-19-44
Version:  0.1.0
Compiler: rustc f6a07efc81e4b5a9166884f50c2cb1686009c3fd
Binary:   3.3 MB, static-pie linked, stripped
```

---

*This protocol documentation was reverse-engineered from binary string analysis of `/process_api` and runtime observation of live WebSocket connections via `/proc/net/tcp`. No source code was accessed. Field names marked "inferred" are best-effort reconstructions where binary strings were ambiguous. Actual implementations may differ in detail.*
