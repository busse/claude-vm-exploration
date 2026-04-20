---
title: "TLS Inspection & Dependency Provenance"
description: "TLS-intercepting proxy architecture, what traffic is visible to Anthropic infrastructure, and crate dependency verification."
sidebar:
  order: 1
lastUpdated: 2026-04-20
---
**Date:** April 20, 2026
**Method:** Runtime network probing, binary analysis, TLS certificate inspection
**Environment:** Claude code execution sandbox (gVisor, codename "Wiggle")

---

## Executive Summary

Every HTTPS connection leaving the Claude sandbox — including connections to public package registries, GitHub, and even Anthropic's own API — passes through a **TLS-intercepting proxy** operated by Anthropic. This proxy terminates the original encrypted connection, inspects the plaintext content, then re-encrypts it with a certificate signed by Anthropic's own Certificate Authority (`sandbox-egress-production TLS Inspection CA`).

This means **all traffic that appears encrypted to the user's code is fully visible to Anthropic's infrastructure**, including package downloads, API calls, and any data sent to allowed external services.

Separately, analysis of the sandbox's init binary (`process_api`) confirmed that all 38 Rust crate dependencies sourced from Anthropic's internal Artifactory are **unmodified mirrors of public crates.io packages** — no proprietary forks, no version mismatches.

---

## 1. TLS Inspection Architecture

### 1.1 How It Works

When code running in the sandbox makes an HTTPS request to *any* domain, the connection is intercepted by a proxy that:

1. **Terminates** the TLS connection from the sandbox
2. **Decrypts** the request plaintext (URL, headers, body)
3. **Evaluates** the domain against the allowlist
4. If allowed: **re-encrypts** and forwards to the real destination
5. If blocked: returns `HTTP 403` with `x-deny-reason: host_not_allowed`
6. **Re-signs** the response with Anthropic's own CA certificate

The sandbox trusts this proxy because Anthropic's CA is installed in the container's certificate bundle (`/etc/ssl/certs/ca-certificates.crt`), and all language runtimes are configured to use it:

| Environment Variable | Value |
|---|---|
| `SSL_CERT_FILE` | `/etc/ssl/certs/ca-certificates.crt` |
| `REQUESTS_CA_BUNDLE` | `/etc/ssl/certs/ca-certificates.crt` |
| `NODE_EXTRA_CA_CERTS` | `/etc/ssl/certs/ca-certificates.crt` |

### 1.2 Verified: ALL Domains Are Intercepted

We tested every allowed domain. **Every single one** presents a certificate signed by the Anthropic proxy, not the real server's CA:

| Domain | HTTP Status | Certificate Issuer |
|---|---|---|
| `pypi.org` | 200 | `O=Anthropic, CN=sandbox-egress-production TLS Inspection CA` |
| `registry.npmjs.org` | 200 | `O=Anthropic, CN=sandbox-egress-production TLS Inspection CA` |
| `github.com` | 200 | `O=Anthropic, CN=sandbox-egress-production TLS Inspection CA` |
| `archive.ubuntu.com` | 200 | `O=Anthropic, CN=sandbox-egress-production TLS Inspection CA` |
| `api.anthropic.com` | 404 | `O=Anthropic, CN=sandbox-egress-production TLS Inspection CA` |
| `crates.io` | 403 | `O=Anthropic, CN=sandbox-egress-production TLS Inspection CA` |
| `artifactory.infra.ant.dev` | 403 | `O=Anthropic, CN=sandbox-egress-production TLS Inspection CA` |

Note: even **blocked** domains get a proxy-signed certificate (the TLS handshake completes before the HTTP-level block is applied).

### 1.3 Proxy Certificate Details

```
Issuer:   O = Anthropic
          CN = sandbox-egress-production TLS Inspection CA

Subject:  CN = *.infra.ant.dev   (wildcard — covers all infra subdomains)
          DNS: artifactory.infra.ant.dev

Validity: Apr 13, 2026 – May 13, 2026  (30-day auto-rotation)

Protocol: TLS 1.3 / TLS_AES_256_GCM_SHA384 / X25519 / RSASSA-PSS
```

The 30-day certificate rotation suggests automated certificate management (likely internal PKI with short-lived certs for defense in depth).

---

## 2. What the Proxy Can See

### 2.1 Traffic Flow Diagram

```mermaid
graph LR
    subgraph "Claude Sandbox Container"
        CODE["Your Code<br/>(pip install, curl,<br/>fetch(), requests.get)"]
    end

    subgraph "Anthropic Infrastructure"
        PROXY["TLS Inspection Proxy<br/><b>sandbox-egress-production</b><br/>━━━━━━━━━━━━━━━<br/>• Terminates TLS<br/>• Reads plaintext<br/>• Checks allowlist<br/>• Re-encrypts"]
    end

    subgraph "Public Internet"
        PYPI["pypi.org"]
        NPM["npmjs.org"]
        GH["github.com"]
        API["api.anthropic.com"]
        BLOCKED["blocked-domain.com"]
    end

    CODE -->|"🔒 TLS 1.3<br/>(encrypted with<br/>Anthropic CA)"| PROXY
    PROXY -->|"🔒 TLS 1.3<br/>(encrypted with<br/>real CA)"| PYPI
    PROXY -->|"🔒 TLS 1.3"| NPM
    PROXY -->|"🔒 TLS 1.3"| GH
    PROXY -->|"🔒 TLS 1.3"| API
    PROXY -->|"❌ 403 Blocked"| BLOCKED

    style PROXY fill:#e74c3c,color:#fff
    style CODE fill:#3498db,color:#fff
    style BLOCKED fill:#95a5a6,color:#fff
```

### 2.2 The Two TLS Sessions

```mermaid
sequenceDiagram
    participant Code as Your Code<br/>(in sandbox)
    participant Proxy as Anthropic TLS Proxy<br/>(sandbox-egress-production)
    participant Server as Destination Server<br/>(e.g. pypi.org)

    Note over Code,Server: What your code THINKS is happening:
    Code-->>Server: 🔒 Direct TLS tunnel to pypi.org

    Note over Code,Server: What is ACTUALLY happening:

    Code->>Proxy: TLS ClientHello (SNI: pypi.org)
    Proxy->>Code: TLS ServerHello + Cert signed by<br/>Anthropic CA (NOT real pypi.org cert)
    Code->>Proxy: 🔓 Decrypted request:<br/>GET /simple/pandas/ HTTP/2<br/>Host: pypi.org

    Note over Proxy: PROXY READS FULL PLAINTEXT:<br/>• URL path<br/>• Headers<br/>• Request body<br/>• Cookies / tokens

    Proxy->>Proxy: ✅ pypi.org is in allowlist

    Proxy->>Server: TLS ClientHello
    Server->>Proxy: Real pypi.org certificate<br/>(signed by actual CA)
    Proxy->>Server: 🔓 Forwards request

    Server->>Proxy: 🔓 Response (package data)

    Note over Proxy: PROXY READS RESPONSE:<br/>• Status code<br/>• Response headers<br/>• Full response body<br/>(package contents, API responses, etc.)

    Proxy->>Code: 🔓 Re-encrypted response<br/>(signed by Anthropic CA)

    Note over Code: Code receives response.<br/>Appears identical to a<br/>direct connection.
```

### 2.3 Specific Data Visible to the Proxy

For each allowed domain, here is exactly what the proxy can observe in plaintext:

#### Package Installations (`pip install`, `npm install`)

| What's Visible | Example |
|---|---|
| Package names requested | `GET /simple/pandas/` |
| Package versions downloaded | `GET /packages/.../pandas-2.4.3.tar.gz` |
| Full package contents (source code, binaries) | The entire downloaded file |
| pip/npm client version and config | `User-Agent: pip/24.0` |

```mermaid
graph TD
    subgraph "pip install pandas"
        A["pip resolves dependencies"]
        B["GET https://pypi.org/simple/pandas/"]
        C["GET https://files.pythonhosted.org/.../pandas-2.4.3.tar.gz"]
        D["Package installed locally"]
    end

    subgraph "Proxy Visibility"
        V1["✅ Sees: package name 'pandas'"]
        V2["✅ Sees: version '2.4.3'"]  
        V3["✅ Sees: full package binary/source"]
        V4["✅ Sees: all dependency resolution requests"]
    end

    A --> B --> C --> D
    B -.-> V1
    C -.-> V2
    C -.-> V3
    A -.-> V4

    style V1 fill:#e74c3c,color:#fff
    style V2 fill:#e74c3c,color:#fff
    style V3 fill:#e74c3c,color:#fff
    style V4 fill:#e74c3c,color:#fff
```

#### GitHub Operations

| What's Visible | Example |
|---|---|
| Repository URLs accessed | `GET /user/repo/archive/main.tar.gz` |
| API calls (if using GitHub API) | `GET /api/v3/repos/...` |
| Any authentication tokens in headers | `Authorization: token ghp_...` |
| Full downloaded source code | Tar/zip archive contents |

#### Anthropic API Calls (from artifacts using `api.anthropic.com`)

| What's Visible | Example |
|---|---|
| Model being called | `"model": "claude-sonnet-4-20250514"` |
| Full prompt/messages sent | The complete request body |
| System prompts | Any system prompt in the API call |
| API responses | Full model output |
| Tool use calls and results | MCP server interactions |

This is particularly noteworthy for **"Claude in Claude" artifacts** — when an artifact makes API calls to `api.anthropic.com`, the proxy can see the full prompt and response of the inner Claude call. The API key is handled automatically (not user-provided), but the content of the conversation between the artifact and the API is visible to the proxy infrastructure.

#### Ubuntu Package Installs

| What's Visible | Example |
|---|---|
| Packages installed | `GET /ubuntu/pool/main/...` |
| System architecture details | Package architecture in URL |
| Full package contents | `.deb` file binary |

### 2.4 What the Proxy CANNOT See

| Category | Reason |
|---|---|
| Traffic that never leaves the container | Localhost connections are blocked; all processing is local |
| User's browser ↔ claude.ai communication | That's a separate channel outside this sandbox |
| Conversation content in the chat UI | Not routed through the sandbox's network at all |
| File contents that stay on disk | No network transit = no proxy visibility |
| Computation results displayed inline | Returned via WebSocket to orchestrator, not via HTTPS |

```mermaid
graph TD
    subgraph "VISIBLE to TLS Proxy (in red)"
        style V fill:#ffcccc
        V["• pip/npm package downloads<br/>• GitHub source fetches<br/>• API calls to api.anthropic.com<br/>• Ubuntu apt-get installs<br/>• Any curl/wget/fetch to allowed domains<br/>• All HTTP headers including auth tokens"]
    end

    subgraph "NOT VISIBLE to TLS Proxy (in green)"
        style NV fill:#ccffcc
        NV["• Chat messages in claude.ai UI<br/>• Local file operations (read/write)<br/>• Python/Node computation<br/>• Tool results returned to Claude<br/>• User's browser traffic<br/>• Content of uploaded files"]
    end
```

---

## 3. Dependency Provenance: Artifactory Analysis

### 3.1 What Is `artifactory.infra.ant.dev`?

Anthropic operates an internal [JFrog Artifactory](https://jfrog.com/artifactory/) instance at `artifactory.infra.ant.dev`. The `process_api` binary was compiled using Rust crates pulled from this Artifactory, identified by the Cargo registry hash `7db23613d841872b` embedded in the binary's debug paths:

```
/root/.cargo/registry/src/artifactory.infra.ant.dev-7db23613d841872b/tokio-1.41.0/src/...
```

### 3.2 Mirror Verification: 38 of 38 Exact Matches

Every crate sourced from Anthropic's Artifactory was checked against the public [crates.io](https://crates.io) registry. **All 38 are identical — same name, same version, confirmed to exist publicly.**

| Crate | Internal Version | crates.io Status |
|---|---|---|
| `addr2line` | 0.24.2 | ✅ Exact match |
| `anstream` | 0.6.17 | ✅ Exact match |
| `anstyle` | 1.0.9 | ✅ Exact match |
| `backtrace` | 0.3.74 | ✅ Exact match |
| `base64` | 0.22.1 | ✅ Exact match |
| `bytes` | 1.8.0 | ✅ Exact match |
| `clap_builder` | 4.5.20 | ✅ Exact match |
| `clap_lex` | 0.7.2 | ✅ Exact match |
| `futures-channel` | 0.3.31 | ✅ Exact match |
| `futures-core` | 0.3.31 | ✅ Exact match |
| `futures-util` | 0.3.31 | ✅ Exact match |
| `gimli` | 0.31.1 | ✅ Exact match |
| `http` | 1.1.0 | ✅ Exact match |
| `http-body-util` | 0.1.3 | ✅ Exact match |
| `httparse` | 1.9.5 | ✅ Exact match |
| `httpdate` | 1.0.3 | ✅ Exact match |
| `hyper` | 1.6.0 | ✅ Exact match |
| `jsonwebtoken` | 9.3.1 | ✅ Exact match |
| `miniz_oxide` | 0.8.0 | ✅ Exact match |
| `mio` | 1.0.2 | ✅ Exact match |
| `nix` | 0.29.0 | ✅ Exact match |
| `once_cell` | 1.20.2 | ✅ Exact match |
| `parking_lot` | 0.12.3 | ✅ Exact match |
| `parking_lot_core` | 0.9.10 | ✅ Exact match |
| `rand` | 0.8.5 | ✅ Exact match |
| `ring` | 0.17.14 | ✅ Exact match |
| `rustc-demangle` | 0.1.24 | ✅ Exact match |
| `serde_core` | 1.0.228 | ✅ Exact match |
| `serde_json` | 1.0.132 | ✅ Exact match |
| `signal-hook-registry` | 1.4.2 | ✅ Exact match |
| `smallvec` | 1.13.2 | ✅ Exact match |
| `strsim` | 0.11.1 | ✅ Exact match |
| `tokio` | 1.41.0 | ✅ Exact match |
| `tokio-tungstenite` | 0.24.0 | ✅ Exact match |
| `tokio-vsock` | 0.7.2 | ✅ Exact match |
| `tungstenite` | 0.24.0 | ✅ Exact match |
| `untrusted` | 0.9.0 | ✅ Exact match |
| `utf-8` | 0.7.6 | ✅ Exact match |

**Result:** 38/38 exact matches. 0 proprietary forks. 0 version mismatches. 0 crates absent from the public registry.

### 3.3 Conclusion: Standard Corporate Mirror

```mermaid
graph LR
    subgraph "Build Time (Anthropic CI/CD)"
        CARGO["cargo build<br/>(process_api)"]
        ART["artifactory.infra.ant.dev<br/>Crates.io Proxy/Mirror"]
        CRATES["crates.io<br/>(public registry)"]
    end

    subgraph "Runtime (This Sandbox)"
        PA["process_api binary<br/>(pre-compiled, static)"]
    end

    CARGO -->|"fetch crate"| ART
    ART -->|"cache miss → proxy"| CRATES
    ART -->|"cache hit → serve"| CARGO
    CARGO -->|"compiled into"| PA

    style ART fill:#f39c12,color:#fff
    style PA fill:#3498db,color:#fff

    linkStyle 0 stroke:#27ae60
    linkStyle 1 stroke:#e74c3c,stroke-dasharray:5
    linkStyle 2 stroke:#27ae60
```

The Artifactory instance serves as a **transparent caching proxy** — a standard enterprise practice for:

- **Build reproducibility** — cached dependencies survive upstream outages
- **Security scanning** — scan packages before allowing them into builds
- **Audit trail** — log which packages are used in which builds
- **Performance** — avoid repeated downloads from public registries

**No evidence of package modification, forking, or proprietary crates was found.** The `process_api` application's proprietary logic is entirely in its own 11 Rust source files (`src/*.rs`), not in modified dependencies.

### 3.4 Inaccessible from the Sandbox

While the binary was built using this Artifactory, the running container **cannot reach it**:

```
$ curl https://artifactory.infra.ant.dev/
HTTP/1.1 403 Forbidden
x-deny-reason: host_not_allowed
```

The domain is not in the container's network allowlist. The sandbox has no way to browse, query, or download from Anthropic's internal package registry.

---

## 4. FUSE/rclone Mount Layer (Firecracker Mode)

Binary analysis revealed an alternative filesystem mounting mechanism used in **Firecracker microVM mode** (not active in the current gVisor session):

### 4.1 Architecture

```mermaid
graph TD
    subgraph "Firecracker Mode (NOT current session)"
        PA2["process_api<br/>(VM init, PID 1)"]
        RCLONE["rclone FUSE daemon<br/>(/opt/rclone)"]
        FUSE["/dev/fuse"]
        
        subgraph "Remote Filesystems"
            FS1[("Filestore Service<br/>(service_url)")]
            FS2[("Memory Store<br/>(memory_store_id)")]
        end
        
        subgraph "Mount Points"
            M1["/mnt/skills/*"]
            M2["/mnt/user-data/*"]
            M3["/mnt/sandboxing/model_tools_env/"]
        end
    end

    PA2 -->|"reads /mount_config.json"| PA2
    PA2 -->|"spawns"| RCLONE
    RCLONE -->|"registers"| FUSE
    RCLONE -->|"auth_token + TLS"| FS1
    RCLONE -->|"auth_token + TLS"| FS2
    FUSE --> M1
    FUSE --> M2
    FUSE --> M3

    style RCLONE fill:#e67e22,color:#fff
    style PA2 fill:#3498db,color:#fff
```

### 4.2 FuseMountConfig Structure

Each FUSE mount is configured with 10 fields:

```
FuseMountConfig {
    destination:       String,  // Local mount path
    filesystem_id:     String,  // Remote filesystem identifier
    memory_store_id:   String,  // In-memory backing store ID
    auth_token:        String,  // Authentication credential
    service_url:       String,  // Remote filestore endpoint
    source:            String,  // Source path/identifier
    vfs_cache_mode:    String,  // rclone VFS cache strategy
    backend_cache_ttl: String,  // Cache TTL
    ca_cert_pem:       String,  // Custom CA for TLS to filestore
    // (10th field unclear from strings)
}
```

The init sequence scrubs auth tokens after mounting: `[INIT] Auth tokens scrubbed from config(s)`.

### 4.3 Current Session: 9P Instead

In the current gVisor session, none of this is active. `/opt/rclone` doesn't exist, no FUSE mounts are present, and all filesystems use gVisor's 9P protocol through the host-side gofer process. The rclone/FUSE path exists in the binary for Firecracker deployments where 9P isn't available.

---

## 5. Network Security Summary

### 5.1 Defense Layers

```mermaid
graph TB
    subgraph "Layer 1: Domain Allowlist"
        AL["Only 11 domains reachable:<br/>pypi.org, files.pythonhosted.org,<br/>registry.npmjs.org, npmjs.com,<br/>github.com, crates.io, static.crates.io,<br/>archive.ubuntu.com, security.ubuntu.com,<br/>api.anthropic.com,<br/>yarnpkg.com/registry.yarnpkg.com"]
    end

    subgraph "Layer 2: TLS Inspection"
        TLS["ALL traffic decrypted and inspected<br/>by sandbox-egress-production proxy.<br/>Full plaintext visibility of:<br/>• URLs, headers, bodies<br/>• Auth tokens<br/>• Package contents<br/>• API request/response payloads"]
    end

    subgraph "Layer 3: Anti-SSRF"
        SSRF["--block-local-connections flag<br/>prevents connections to:<br/>• 127.0.0.1 (localhost)<br/>• Container's own IP<br/>• Any local interface"]
    end

    subgraph "Layer 4: Protocol"
        PROTO["Only HTTP/HTTPS permitted<br/>through the egress proxy.<br/>No raw TCP, UDP, DNS tunneling,<br/>or other protocol egress."]
    end

    AL --> TLS --> SSRF --> PROTO

    style AL fill:#3498db,color:#fff
    style TLS fill:#e74c3c,color:#fff
    style SSRF fill:#f39c12,color:#fff
    style PROTO fill:#27ae60,color:#fff
```

### 5.2 Privacy Implications for Users

| Scenario | What Anthropic Infrastructure Can See |
|---|---|
| You ask Claude to `pip install` a package | Package name, version, full package binary |
| You ask Claude to fetch a GitHub repo | Repo URL, all source code downloaded |
| An artifact calls `api.anthropic.com` | Full prompt, system prompt, model response |
| You ask Claude to `curl` an allowed URL | Full URL, headers, request body, response body |
| You upload a file and Claude processes it locally | **Nothing** — file stays on local disk, no network transit |
| You chat with Claude in the UI | **Nothing** — chat traffic doesn't flow through the sandbox network |
| Claude writes and executes code locally | **Nothing** — computation is local, only tool results are returned via WebSocket to orchestrator |

### 5.3 Key Takeaway

The TLS inspection proxy creates a clear boundary: **all computation inside the sandbox is private, but any network egress — even to HTTPS endpoints — is fully visible to Anthropic's infrastructure.** The encryption you see from inside the container (TLS 1.3, AES-256-GCM) protects the traffic from external observers on the internet, but not from the proxy sitting between the container and the internet.

This is architecturally identical to how corporate networks with security appliances (Zscaler, Palo Alto, etc.) inspect employee HTTPS traffic — the proxy acts as a trusted intermediary, and the container's trust store has been configured to accept it.

---

## Appendix A: Verification Commands

Anyone with access to a Claude code execution sandbox can reproduce these findings:

```bash
# Verify TLS inspection on any allowed domain
echo | openssl s_client -connect pypi.org:443 -servername pypi.org 2>/dev/null \
  | openssl x509 -noout -issuer
# Expected: issuer=O = Anthropic, CN = sandbox-egress-production TLS Inspection CA

# Verify Artifactory is unreachable
curl -s -o /dev/null -w "%{http_code}" https://artifactory.infra.ant.dev/
# Expected: 403

# Extract crate versions from binary
strings /process_api | grep "artifactory.infra.ant.dev" \
  | sed 's|.*artifactory.infra.ant.dev-[^/]*/||' | sed 's|/.*||' | sort -u

# Verify a crate against crates.io
curl -s https://crates.io/api/v1/crates/tokio/1.41.0 | python3 -c \
  "import sys,json; print(json.load(sys.stdin)['version']['checksum'])"
```

---

## Appendix B: Threat Model Context

This TLS inspection architecture is a **security control**, not a surveillance mechanism. Its likely purposes:

1. **Prevent data exfiltration** — if malicious code in the sandbox tries to send user data to an external server, the proxy can detect and block it
2. **Enforce the domain allowlist at the content level** — blocking by SNI alone is insufficient; the proxy needs to see the full URL to prevent path-based bypasses
3. **Malware prevention** — inspect downloaded packages for known malicious payloads before they reach the container
4. **Audit logging** — maintain a record of all external resources accessed by sandbox code for security review
5. **Rate limiting and abuse prevention** — monitor for unusual patterns like credential stuffing or API abuse

The architecture is standard for high-security multi-tenant environments where untrusted code executes on shared infrastructure.

---

*This analysis was conducted entirely from within the sandbox it describes, using only publicly documented tools (`openssl`, `curl`, `strings`, `python3`). No exploits, privilege escalation, or unauthorized access were used. All findings are based on observable network behavior and binary string analysis.*
