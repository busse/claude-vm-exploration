import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

const docs = [
  {
    path: "src/content/docs/architecture/sandbox-teardown.md",
    title: "Sandbox Architecture",
    description:
      "A reverse-engineering teardown of the Claude sandbox: gVisor runtime, process_api init binary, dual-backend design, resource allocation, and security model.",
    order: 1,
  },
  {
    path: "src/content/docs/architecture/skills-inventory.md",
    title: "Skills Directory Inventory",
    description:
      "Complete inventory of the 18 skills mounted at /mnt/skills/: capabilities, bundled assets, and triggering architecture.",
    order: 2,
  },
  {
    path: "src/content/docs/architecture/syscalls-capabilities-memory.md",
    title: "Syscalls, Capabilities & Memory",
    description:
      "Deep internals: gVisor syscall filtering matrix, Linux capabilities, seccomp status, and the process_api memory layout.",
    order: 3,
  },
  {
    path: "src/content/docs/network/tls-inspection.md",
    title: "TLS Inspection & Dependency Provenance",
    description:
      "TLS-intercepting proxy architecture, what traffic is visible to Anthropic infrastructure, and crate dependency verification.",
    order: 1,
  },
  {
    path: "src/content/docs/network/dns-architecture.md",
    title: "DNS Architecture",
    description:
      "DNS configuration in the sandbox, protocol analysis, filtering asymmetry with HTTP, and DNS as an uninspected channel.",
    order: 2,
  },
  {
    path: "src/content/docs/network/artifactory-case-study.md",
    title: "Artifactory DNS Case Study",
    description:
      "Complete DNS delegation chain for artifactory.infra.ant.dev, from root servers through Cloudflare to AWS Route 53.",
    order: 3,
  },
  {
    path: "src/content/docs/network/dns-hijacking.md",
    title: "DNS Hijacking Threat Analysis",
    description:
      "Empirical proof that DNS hijacking attacks fail against the TLS proxy, which re-resolves domains independently.",
    order: 4,
  },
  {
    path: "src/content/docs/reference/process-api-protocol.md",
    title: "process_api WebSocket Protocol",
    description:
      "Complete reverse-engineered reference for the WebSocket protocol on port 2024 — authentication, messages, I/O streaming, process lifecycle.",
    order: 1,
  },
];

for (const doc of docs) {
  const full = resolve(root, doc.path);
  const body = readFileSync(full, "utf8");
  const withoutH1 = body.replace(/^#\s+.+\n+/, "");
  const frontmatter = [
    "---",
    `title: ${JSON.stringify(doc.title)}`,
    `description: ${JSON.stringify(doc.description)}`,
    "sidebar:",
    `  order: ${doc.order}`,
    "lastUpdated: 2026-04-20",
    "---",
    "",
  ].join("\n");
  writeFileSync(full, frontmatter + withoutH1);
  console.log(`✓ ${doc.path}`);
}
