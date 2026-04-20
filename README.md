# Inside the Claude Code Sandbox

A static documentation site built with [Astro Starlight](https://starlight.astro.build/), documenting a reverse-engineering teardown of the Claude Code sandbox.

Live site: `https://busse.github.io/claude-vm-exploration/` (once GitHub Pages is enabled).

## Local development

```sh
npm install
npx playwright install chromium   # once, for build-time Mermaid rendering
npm run dev                       # http://localhost:4321
npm run build                     # writes static site to ./dist
npm run preview                   # serve ./dist locally
```

## Mermaid rendering

Diagrams are rendered to inline SVG at build time via `rehype-mermaid` (strategy: `inline-svg`), which uses Playwright's headless Chromium. No runtime JavaScript is shipped for diagrams.

## Deployment

Pushing to `main` triggers `.github/workflows/deploy.yml`, which builds the site and publishes it to GitHub Pages.

To enable deployment:

1. Create the `claude-vm-exploration` repo on GitHub.
2. `git remote add origin git@github.com:<user>/claude-vm-exploration.git`
3. `git push -u origin main`
4. Repo Settings → Pages → Source: **GitHub Actions**.
