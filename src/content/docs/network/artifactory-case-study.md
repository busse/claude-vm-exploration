---
title: "Artifactory DNS Case Study"
description: "Complete DNS delegation chain for artifactory.infra.ant.dev, from root servers through Cloudflare to AWS Route 53."
sidebar:
  order: 3
lastUpdated: 2026-04-20
---
**Date:** April 20, 2026
**Method:** Raw UDP DNS queries to public and authoritative nameservers, zone enumeration
**Environment:** Claude code execution sandbox (gVisor)

---

## Summary

`artifactory.infra.ant.dev` resolves through a **three-tier public DNS delegation chain** — there is nothing private, split-horizon, or container-injected about it. The domain is publicly registered under `ant.dev` (Anthropic's infrastructure domain), delegated to Cloudflare, then sub-delegated to AWS Route 53 for the `infra.ant.dev` zone. The final A records point to two EC2 instances in `us-east-1`. Any device on the internet can resolve this domain identically.

---

## 1. The Delegation Chain

```mermaid
graph TD
    ROOT["Root DNS Servers<br/>(.dev TLD managed by Google)"]
    CF["Cloudflare DNS<br/>isla.ns.cloudflare.com<br/>randy.ns.cloudflare.com"]
    R53["AWS Route 53<br/>ns-117.awsdns-14.com<br/>ns-726.awsdns-26.net<br/>ns-1146.awsdns-15.org<br/>ns-1944.awsdns-51.co.uk"]
    
    A1["54.174.170.169<br/>EC2 us-east-1"]
    A2["54.243.140.209<br/>EC2 us-east-1"]
    
    ROOT -->|"ant.dev NS delegation"| CF
    CF -->|"infra.ant.dev<br/>NS sub-delegation"| R53
    R53 -->|"artifactory.infra.ant.dev<br/>A record (TTL ~60s)"| A1
    R53 -->|"artifactory.infra.ant.dev<br/>A record (TTL ~60s)"| A2

    style ROOT fill:#95a5a6,color:#fff
    style CF fill:#f39c12,color:#fff
    style R53 fill:#e67e22,color:#fff
    style A1 fill:#3498db,color:#fff
    style A2 fill:#3498db,color:#fff
```

### Step by Step

**Step 1: `.dev` TLD → Cloudflare**

The `ant.dev` domain is registered under Google's `.dev` TLD. Its nameservers are Cloudflare:

```
ant.dev    NS    isla.ns.cloudflare.com
ant.dev    NS    randy.ns.cloudflare.com
ant.dev    SOA   isla.ns.cloudflare.com  dns.cloudflare.com
```

This means Anthropic uses **Cloudflare** for their top-level `ant.dev` DNS management.

**Step 2: Cloudflare → AWS Route 53 (sub-delegation)**

Cloudflare delegates the `infra.ant.dev` subdomain to **AWS Route 53** via NS records:

```
infra.ant.dev    NS    ns-117.awsdns-14.com
infra.ant.dev    NS    ns-726.awsdns-26.net
infra.ant.dev    NS    ns-1146.awsdns-15.org
infra.ant.dev    NS    ns-1944.awsdns-51.co.uk
infra.ant.dev    SOA   ns-1146.awsdns-15.org  awsdns-hostmaster.amazon.com
```

This is a standard **NS sub-delegation** — Cloudflare handles `ant.dev` but tells the world "for anything under `infra.ant.dev`, ask these AWS nameservers instead."

**Step 3: Route 53 → EC2 A Records**

The Route 53 zone returns two A records for `artifactory.infra.ant.dev`:

```
artifactory.infra.ant.dev    A    54.174.170.169    (TTL ~60s)
artifactory.infra.ant.dev    A    54.243.140.209    (TTL ~60s)
```

No CNAME. No AAAA (IPv6). Direct A records pointing to two EC2 instances.

---

## 2. Resolution Sequence Diagram

```mermaid
sequenceDiagram
    participant Code as Sandbox Code<br/>(getaddrinfo)
    participant Stub as glibc Stub Resolver
    participant Google as 8.8.8.8<br/>(Google Public DNS)
    participant CF as Cloudflare NS<br/>(isla/randy)
    participant R53 as AWS Route 53<br/>(ns-117, ns-726,<br/>ns-1146, ns-1944)

    Code->>Stub: getaddrinfo("artifactory.infra.ant.dev")
    Stub->>Google: UDP query: A artifactory.infra.ant.dev?

    Note over Google: Google's recursive resolver<br/>follows the delegation chain:

    Google->>CF: A artifactory.infra.ant.dev?
    CF->>Google: REFER → infra.ant.dev NS at Route 53

    Google->>R53: A artifactory.infra.ant.dev?
    R53->>Google: A 54.174.170.169<br/>A 54.243.140.209<br/>(TTL=60s)

    Google->>Stub: A 54.174.170.169, 54.243.140.209
    Stub->>Code: [('54.174.170.169', ...), ('54.243.140.209', ...)]

    Note over Code: Resolution complete.<br/>IPs are public AWS EC2 addresses.<br/>No internal/private resolution involved.
```

---

## 3. Key Characteristics

### 3.1 TTL Behavior

The A records have a **very short TTL of approximately 60 seconds**, though observed values fluctuate between 4–60s depending on cache state:

| Query | Observed TTL | First IP Returned |
|---|---|---|
| t=0 | 26s | 54.174.170.169 |
| t=1 | 37s | 54.174.170.169 |
| t=2 | 30s | 54.243.140.209 |
| t=3 | 41s | 54.174.170.169 |
| t=4 | 40s | 54.174.170.169 |

The short TTL and IP rotation suggest Route 53 **health-checked routing** — if one EC2 instance goes down, Route 53 can remove it from responses within 60 seconds. The order of IPs rotates between queries, providing basic **round-robin load balancing**.

### 3.2 No CNAME, No AAAA

```
CNAME query:  0 answers (not an alias)
AAAA query:   0 answers (no IPv6)
```

The record is a direct A record, not a CNAME to an ELB or CloudFront distribution. This means the EC2 instances likely have **Elastic IPs** assigned directly (which is consistent with the `ec2-*` reverse DNS pattern).

### 3.3 Cross-Server Consistency

| DNS Provider | IP(s) Returned |
|---|---|
| Google (8.8.8.8) | 54.174.170.169, 54.243.140.209 |
| Cloudflare (1.1.1.1) | 54.174.170.169, 54.243.140.209 |
| Quad9 (9.9.9.9) | 54.243.140.209, 54.174.170.169 |

All public resolvers return identical IPs. No split-horizon DNS, no resolver-specific manipulation.

---

## 4. Infrastructure Topology

### 4.1 Reverse DNS

| IP | PTR Record | AWS Region |
|---|---|---|
| 54.174.170.169 | `ec2-54-174-170-169.compute-1.amazonaws.com` | **us-east-1** (N. Virginia) |
| 54.243.140.209 | `ec2-54-243-140-209.compute-1.amazonaws.com` | **us-east-1** (N. Virginia) |

Both IPs are in `compute-1` (AWS's original US-East-1 region). The `ec2-` prefix in the PTR record indicates these are **EC2 Elastic IPs**, not load balancer VIPs.

### 4.2 Zone Enumeration: What Else Lives at `infra.ant.dev`?

We probed 37 common infrastructure subdomains. Only **two** have DNS records:

| Subdomain | IP | Reverse DNS | Service |
|---|---|---|---|
| `artifactory.infra.ant.dev` | 54.174.170.169, 54.243.140.209 | EC2 us-east-1 | JFrog Artifactory (package mirror) |
| `grafana.infra.ant.dev` | 3.137.19.174 | EC2 us-east-2 (Ohio) | Grafana (monitoring dashboards) |

**Not found** (35 subdomains): docker, npm, pypi, git, ci, cd, jenkins, gitlab, vault, consul, k8s, kube, prometheus, sentry, registry, nexus, api, internal, staging, prod, dev, postgres, redis, mongo, elastic, kafka, auth, sso, ldap, vpn, bastion, _dmarc, mail, smtp, mx.

Both discovered services are also blocked by the sandbox's egress proxy (`403 host_not_allowed`).

```mermaid
graph TD
    subgraph "ant.dev (Cloudflare)"
        ANT["ant.dev<br/>(no A record)"]
    end

    subgraph "infra.ant.dev (AWS Route 53)"
        ART["artifactory.infra.ant.dev<br/>54.174.170.169<br/>54.243.140.209<br/><i>us-east-1</i>"]
        GRAF["grafana.infra.ant.dev<br/>3.137.19.174<br/><i>us-east-2</i>"]
    end

    ANT -->|"NS delegation"| ART
    ANT -->|"NS delegation"| GRAF

    style ART fill:#3498db,color:#fff
    style GRAF fill:#27ae60,color:#fff
    style ANT fill:#95a5a6,color:#fff
```

### 4.3 Anthropic's Broader DNS Footprint

| Domain | IP | Notes |
|---|---|---|
| `anthropic.com` | 160.79.104.10 | Main website |
| `api.anthropic.com` | 160.79.104.10 | Claude API endpoint |
| `console.anthropic.com` | 160.79.104.10 | Developer console |
| `ant.dev` | (no A record) | Infrastructure domain, DNS only |
| `infra.ant.dev` | (no A record) | Subdomain delegation to Route 53 |
| `artifactory.infra.ant.dev` | 54.174.170.169/54.243.140.209 | Package mirror (EC2, us-east-1) |
| `grafana.infra.ant.dev` | 3.137.19.174 | Monitoring (EC2, us-east-2) |

Public-facing services use IP `160.79.104.10` (not AWS — likely a dedicated hosting provider or CDN). Internal infrastructure uses AWS EC2 across two regions.

---

## 5. How the Sandbox Resolves It

### 5.1 No Special Handling

The sandbox resolves `artifactory.infra.ant.dev` the same way it resolves any domain:

1. Application calls `getaddrinfo()`
2. glibc stub resolver reads `/etc/resolv.conf` → `nameserver 8.8.8.8`
3. Sends UDP query to Google's recursive resolver
4. Google follows the Cloudflare → Route 53 delegation chain
5. Returns the A records to the sandbox

**There is no:**
- Private/internal DNS server
- `/etc/hosts` entry for Artifactory
- DNS interception or rewriting
- Split-horizon DNS (internal vs external views)
- Container-injected DNS records
- VPN or private network route to Artifactory

### 5.2 Resolution Works, Connection Blocked

```mermaid
graph LR
    subgraph "DNS (works)"
        Q["Query: artifactory.infra.ant.dev"]
        R["Response: 54.174.170.169"]
    end

    subgraph "HTTP (blocked)"
        CONN["TCP connect to<br/>54.174.170.169:443"]
        TLS["TLS handshake<br/>(proxy intercepts)"]
        BLOCK["403 Forbidden<br/>host_not_allowed"]
    end

    Q --> R
    R -->|"IP obtained"| CONN
    CONN --> TLS
    TLS --> BLOCK

    style R fill:#27ae60,color:#fff
    style BLOCK fill:#e74c3c,color:#fff
```

The sandbox can **learn the IP** of Artifactory but **cannot communicate** with it. DNS and HTTP filtering operate independently:

| Layer | artifactory.infra.ant.dev |
|---|---|
| DNS resolution | ✅ Resolves normally (public A records) |
| TCP connection | ✅ Connects (any IP, port 443) |
| TLS handshake | ✅ Completes (proxy re-signs cert) |
| HTTP request | ❌ Blocked (`host_not_allowed`) |

---

## 6. Why This Architecture?

The fact that `artifactory.infra.ant.dev` uses **public DNS** rather than private/internal DNS tells us something about Anthropic's infrastructure philosophy:

1. **Public DNS + Network-level ACLs** — The Artifactory is accessible to authorized networks (Anthropic's CI/CD systems, office VPN, etc.) but not to the public internet or sandbox containers. Security is enforced at the network/firewall layer, not the DNS layer.

2. **No split-horizon complexity** — Using public DNS avoids the operational burden of maintaining internal DNS resolvers, split-horizon zones, and the subtle bugs they can cause.

3. **AWS-native infrastructure** — Route 53 for DNS, EC2 for compute, Elastic IPs for addressing. Standard AWS patterns.

4. **Short TTLs for resilience** — The 60-second TTL enables fast failover if one of the two Artifactory instances goes down, without requiring a load balancer in front.

---

## Appendix: Raw Query Results

### A Record (via Google 8.8.8.8)
```
artifactory.infra.ant.dev    40s    A    54.243.140.209
artifactory.infra.ant.dev    40s    A    54.174.170.169
```

### AAAA Record
```
(no answers)
AUTHORITY: infra.ant.dev    889s   SOA   ns-1146.awsdns-15.org  awsdns-hostmaster.amazon.com
```

### CNAME Check
```
(no answers — not an alias)
AUTHORITY: infra.ant.dev    900s   SOA   ns-1146.awsdns-15.org  awsdns-hostmaster.amazon.com
```

### NS for ant.dev
```
ant.dev    21600s    NS    randy.ns.cloudflare.com
ant.dev    21600s    NS    isla.ns.cloudflare.com
```

### NS for infra.ant.dev
```
infra.ant.dev    21600s    NS    ns-117.awsdns-14.com
infra.ant.dev    21600s    NS    ns-1944.awsdns-51.co.uk
infra.ant.dev    21600s    NS    ns-726.awsdns-26.net
infra.ant.dev    21600s    NS    ns-1146.awsdns-15.org
```

### SOA for ant.dev
```
ant.dev    1800s    SOA    mname=isla.ns.cloudflare.com
                           rname=dns.cloudflare.com
                           serial=2401948005
```

### SOA for infra.ant.dev
```
infra.ant.dev    900s    SOA    mname=ns-1146.awsdns-15.org
                                rname=awsdns-hostmaster.amazon.com
                                serial=1
```

---

*All DNS queries in this analysis were standard UDP queries to public DNS resolvers and publicly accessible authoritative nameservers. No private infrastructure was accessed.*
