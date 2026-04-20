---
title: "DNS Hijacking Threat Analysis"
description: "Empirical proof that DNS hijacking attacks fail against the TLS proxy, which re-resolves domains independently."
sidebar:
  order: 4
lastUpdated: 2026-04-20
---
**Date:** April 20, 2026
**Question:** If the sandbox's DNS were redirected to a rogue server that returned malicious IPs for package registries like `artifactory.infra.ant.dev` or `pypi.org`, could this expose the sandbox to malicious packages?
**Answer:** **No.** The attack chain is broken by the TLS inspection proxy, which resolves domain names independently using its own DNS — completely ignoring the IP address the sandbox connects to.

---

## 1. The Hypothetical Attack

```mermaid
graph TD
    subgraph "Attack Setup"
        A1["1. Modify /etc/resolv.conf<br/>to point to rogue DNS"]
        A2["2. Rogue DNS returns<br/>malicious IP for pypi.org"]
        A3["3. pip connects to<br/>malicious server"]
        A4["4. Malicious server<br/>serves backdoored packages"]
        A5["5. Sandbox executes<br/>compromised code"]
    end

    A1 -->|"✅ Works"| A2
    A2 -->|"✅ Works"| A3
    A3 -->|"❌ BLOCKED"| A4
    A4 -.->|"Never reached"| A5

    style A3 fill:#e74c3c,color:#fff
    style A4 fill:#95a5a6,color:#fff
    style A5 fill:#95a5a6,color:#fff
```

The attack fails at step 3 because the TLS proxy intercepts the connection and re-routes it to the **real** server, regardless of what IP the sandbox tried to connect to.

---

## 2. Empirical Proof: The Proxy Ignores Sandbox DNS

We tested this directly by connecting to deliberately wrong IPs while sending correct domain names in the TLS SNI (Server Name Indication) field. In every case, the proxy ignored our IP and connected to the real server.

### Test Results

| We Connected To | SNI / Host Header | Response Received From | Conclusion |
|---|---|---|---|
| 172.66.147.243 (example.com) | `pypi.org` | **pypi.org** (gunicorn) | Proxy re-resolved |
| 173.194.193.138 (google.com) | `github.com` | **github.com** | Proxy re-resolved |
| 57.144.174.1 (facebook.com) | `api.anthropic.com` | **api.anthropic.com** | Proxy re-resolved |
| 9.9.9.9 (Quad9 DNS!) | `pypi.org` | **pypi.org** (200 OK + package index) | Proxy re-resolved |
| 9.9.9.9 (Quad9 DNS!) | `archive.ubuntu.com` | **archive.ubuntu.com** (200 OK) | Proxy re-resolved (HTTP too) |
| 1.2.3.4 (arbitrary IP) | `artifactory.infra.ant.dev` | **403 host_not_allowed** | Proxy saw SNI, blocked by allowlist |

**The most striking test:** We connected to `9.9.9.9` (Quad9's DNS server, which has nothing to do with Python packages) with `pypi.org` as the SNI, and received the **real PyPI package index**. The proxy completely disregarded the IP in our TCP SYN and resolved `pypi.org` on its own.

### How the Proxy Actually Works

```mermaid
sequenceDiagram
    participant Code as Sandbox Code
    participant Proxy as TLS Inspection Proxy
    participant DNS_S as Sandbox DNS<br/>(8.8.8.8 or rogue)
    participant DNS_P as Proxy's Own DNS
    participant Real as Real pypi.org<br/>(151.101.x.x)
    participant Rogue as Rogue Server<br/>(6.6.6.6)

    Code->>DNS_S: Resolve pypi.org
    DNS_S->>Code: 6.6.6.6 (POISONED!)

    Code->>Proxy: TCP SYN to 6.6.6.6:443
    Note over Proxy: Proxy intercepts ALL<br/>TCP on ports 80/443

    Code->>Proxy: TLS ClientHello<br/>SNI: "pypi.org"

    Note over Proxy: Proxy reads SNI: "pypi.org"<br/>Checks allowlist: ✅ allowed<br/>IGNORES destination IP 6.6.6.6

    Proxy->>DNS_P: Resolve pypi.org
    DNS_P->>Proxy: 151.101.0.223 (REAL IP)

    Proxy->>Real: TLS handshake with real pypi.org
    Real->>Proxy: Real PyPI response

    Proxy->>Code: Re-encrypted response<br/>(real pypi.org content)

    Note over Rogue: Never contacted.<br/>Attack completely neutralized.
```

---

## 3. Why the Attack Fails: Three Independent Defenses

### Defense 1: Proxy Re-Resolution (kills the attack for ALL HTTP/HTTPS)

The proxy is **not a transparent proxy**. It doesn't forward packets to the IP the sandbox connected to. Instead, it operates as a **full application-level gateway**:

1. Intercepts all TCP connections on ports 80 and 443
2. Reads the domain name from the TLS SNI (HTTPS) or Host header (HTTP)
3. Resolves the domain name using **its own DNS** (not the sandbox's `/etc/resolv.conf`)
4. Opens a new connection to the **real** destination
5. Proxies the traffic between sandbox and real server

The sandbox's DNS-resolved IP is used only for the initial TCP SYN packet, which the proxy intercepts and discards. The actual destination is determined by the domain name.

```mermaid
graph LR
    subgraph "What Sandbox Thinks"
        S1["Connect to 6.6.6.6:443<br/>(rogue IP from poisoned DNS)"]
    end

    subgraph "What Actually Happens"
        P1["Proxy intercepts TCP SYN"]
        P2["Proxy reads SNI: pypi.org"]
        P3["Proxy resolves pypi.org<br/>using its OWN DNS"]
        P4["Proxy connects to<br/>151.101.0.223 (real pypi.org)"]
    end

    S1 -->|"TCP intercepted"| P1
    P1 --> P2
    P2 --> P3
    P3 --> P4

    style S1 fill:#e74c3c,color:#fff
    style P4 fill:#27ae60,color:#fff
```

### Defense 2: Domain Allowlist (kills the attack for Artifactory specifically)

Even if the proxy did use the sandbox's DNS, `artifactory.infra.ant.dev` is **not in the allowlist**. The proxy blocks any request with that SNI/Host, regardless of what IP it's directed to:

```
$ curl https://artifactory.infra.ant.dev/
HTTP/1.1 403 Forbidden
x-deny-reason: host_not_allowed
```

Tested: connecting to `1.2.3.4:443` with SNI `artifactory.infra.ant.dev` still gets blocked.

### Defense 3: No Runtime Dependency Fetching (kills the attack for Artifactory specifically)

The `process_api` binary is **statically linked** and pre-compiled. It doesn't download Rust crates at runtime. The Artifactory was used during the Cargo build on Anthropic's CI/CD infrastructure, not inside the sandbox. Even if the sandbox could reach Artifactory with a poisoned IP, there's no code that would try to.

```
$ file /process_api
/process_api: ELF 64-bit LSB pie executable, x86-64, static-pie linked, stripped
```

---

## 4. Edge Cases Considered

### 4.1 Could DNS hijacking affect `pip install` or `npm install`?

**No.** `pip` and `npm` use HTTPS (port 443). The proxy intercepts these connections, reads the SNI (`pypi.org` or `registry.npmjs.org`), and resolves the domain independently. The sandbox's DNS has no effect on where the proxy fetches packages from.

Verified empirically: connecting to Quad9's DNS server (9.9.9.9) with SNI `pypi.org` returns real PyPI content.

### 4.2 Could DNS hijacking work for plain HTTP (port 80)?

**No.** We tested this too. Connecting to `9.9.9.9:80` with `Host: archive.ubuntu.com` returns real Ubuntu archive content. The proxy uses the Host header for HTTP, just as it uses SNI for HTTPS.

### 4.3 Could DNS hijacking work for non-HTTP protocols?

**No viable path exists.** The only non-HTTP protocol that works is UDP DNS (port 53). While DNS queries can reach arbitrary servers, DNS responses contain only IP addresses and small data records — not executable content like packages. All TCP ports except 80 and 443 are blocked.

### 4.4 Could an attacker bypass SNI-based routing?

**Only by not sending SNI**, which would cause the proxy to reject the connection (modern TLS proxies require SNI for routing). Additionally, even if a connection somehow reached a malicious server, the response would need to pass back through the proxy, which re-encrypts it with Anthropic's CA — so there's no way to present a fake TLS certificate to the sandbox without the proxy detecting the mismatch with the real server.

### 4.5 What if the proxy's own DNS were poisoned?

That would be a genuine attack vector — but it's outside the sandbox's control and outside the scope of this analysis. The proxy's DNS infrastructure is part of Anthropic's production network, presumably protected by DNSSEC validation and internal security controls.

---

## 5. Architectural Insight

The proxy's behavior reveals it is an **explicit forward proxy** (like Squid or Envoy in forward mode), not a **transparent proxy** (like iptables REDIRECT). The key differences:

| Property | Transparent Proxy | Explicit Forward Proxy (what this is) |
|---|---|---|
| Uses destination IP from packet | ✅ Yes | ❌ No — re-resolves from domain name |
| DNS hijacking effective? | ⚠️ Potentially | ❌ No — proxy has its own DNS |
| Routing based on | IP address + port | Domain name (SNI/Host header) |
| Can distinguish domains on same IP | ❌ No | ✅ Yes |

This design is **inherently resistant to DNS poisoning** inside the container, because the container's DNS resolution is decoupled from the proxy's routing decision. The proxy treats the sandbox's TCP connection as merely a signal that "the sandbox wants to talk to domain X" — it ignores the IP and resolves X itself.

```mermaid
graph TB
    subgraph "Transparent Proxy (NOT this)"
        T1["Sandbox resolves evil-ip"]
        T2["Proxy forwards to evil-ip"]
        T3["❌ Vulnerable to DNS hijacking"]
        T1 --> T2 --> T3
    end

    subgraph "Forward Proxy (THIS architecture)"
        F1["Sandbox resolves evil-ip"]
        F2["Proxy reads SNI: pypi.org"]
        F3["Proxy resolves pypi.org → real-ip"]
        F4["Proxy connects to real-ip"]
        F5["✅ Immune to sandbox DNS hijacking"]
        F1 --> F2 --> F3 --> F4 --> F5
    end

    style T3 fill:#e74c3c,color:#fff
    style F5 fill:#27ae60,color:#fff
```

---

## 6. Summary

| Attack Step | Works? | Why |
|---|---|---|
| Modify `/etc/resolv.conf` | ✅ | File is writable |
| Rogue DNS returns bad IP | ✅ | DNS queries go directly, no filtering |
| Sandbox connects to bad IP | ✅ | TCP SYN goes out |
| Proxy forwards to bad IP | ❌ | **Proxy ignores the IP, re-resolves from SNI** |
| Malicious content reaches sandbox | ❌ | Proxy connects to real server, returns real content |
| `artifactory.infra.ant.dev` accessed | ❌ | Domain blocked by allowlist regardless of IP |
| Runtime crate downloads | ❌ | Binary is statically compiled, no runtime fetches |

**The sandbox's DNS configuration is essentially cosmetic for HTTP/HTTPS traffic.** It determines which IP the sandbox's TCP SYN packet is addressed to, but the proxy intercepts this packet and makes its own routing decision based on the domain name. Poisoning the sandbox's DNS changes the address on the envelope, but the proxy opens the envelope, reads the letter inside, and delivers it to the correct recipient anyway.

---

*All findings are based on empirical testing — actual network connections to wrong IPs with correct domain names, verified by examining response content. No theoretical analysis without testing.*
