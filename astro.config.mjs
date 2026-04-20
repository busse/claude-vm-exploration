import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import rehypeMermaid from "rehype-mermaid";

export default defineConfig({
  site: "https://busse.github.io",
  base: "/claude-vm-exploration",
  output: "static",
  markdown: {
    rehypePlugins: [[rehypeMermaid, { strategy: "inline-svg" }]],
    syntaxHighlight: "shiki",
  },
  integrations: [
    starlight({
      title: "Inside the Claude Code Sandbox",
      description:
        "A reverse-engineering teardown of the Claude Code sandbox: architecture, network security, and internals.",
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/busse/claude-vm-exploration",
        },
      ],
      editLink: {
        baseUrl:
          "https://github.com/busse/claude-vm-exploration/edit/main/",
      },
      lastUpdated: true,
      customCss: ["./src/styles/custom.css"],
      components: {
        Banner: "./src/components/Banner.astro",
      },
      sidebar: [
        {
          label: "Architecture",
          items: [
            { slug: "architecture/sandbox-teardown" },
            { slug: "architecture/skills-inventory" },
            { slug: "architecture/syscalls-capabilities-memory" },
          ],
        },
        {
          label: "Network",
          items: [
            { slug: "network/tls-inspection" },
            { slug: "network/dns-architecture" },
            { slug: "network/artifactory-case-study" },
            { slug: "network/dns-hijacking" },
          ],
        },
        {
          label: "Reference",
          items: [{ slug: "reference/process-api-protocol" }],
        },
      ],
    }),
  ],
});
