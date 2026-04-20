---
title: "Skills Directory Inventory"
description: "Complete inventory of the 18 skills mounted at /mnt/skills/: capabilities, bundled assets, and triggering architecture."
sidebar:
  order: 2
lastUpdated: 2026-04-20
---
**Date:** April 20, 2026
**Source:** `/mnt/skills/` (read-only mount inside gVisor sandbox)
**Total Size:** 9.9 MB across 351 files

---

## Overview

The skills directory is a read-only filesystem mounted into every Claude sandbox container. It contains **instruction sets** ("skills") that Claude reads before performing specific tasks — essentially a retrieval-augmented generation (RAG) layer for tool use. Each skill has a `SKILL.md` file with YAML frontmatter (name, description, triggers) and markdown instructions.

Skills are organized into two tiers:

- **`/mnt/skills/public/`** (3.9 MB) — Core production skills for document generation, file handling, and product knowledge. Always available.
- **`/mnt/skills/examples/`** (6.0 MB) — Example/template skills for creative workflows, MCP server building, and skill creation. Serve as both functional skills and documentation for the skill authoring system.

Each skill directory is mounted as a **separate 9P filesystem** (confirmed by `/proc/mounts`), meaning Anthropic can update individual skills independently without rebuilding the container image.

---

## Directory Statistics

| Metric | Value |
|---|---|
| Total files | 351 |
| Total SKILL.md files | 18 |
| Total size | 9.9 MB |
| File types | .xsd (117), .py (68), .ttf (54), .txt (45), .md (45), .skill (8), .xml (6), .html (3), .sh (2), .pdf (1), .js (1), .gz (1) |

The .xsd files (117) are ISO/IEC 29500 Office Open XML schemas — the same schemas used to validate .docx, .pptx, and .xlsx files. They're duplicated across the docx, pptx, and xlsx skills (each carries its own copy).

The .ttf files (54) are bundled fonts for the canvas-design skill.

```mermaid
graph TD
    SKILLS["/mnt/skills<br/>9.9 MB total"]
    
    subgraph "Public Skills (3.9 MB)"
        DOCX["docx<br/>1.1 MB<br/>Word documents"]
        XLSX["xlsx<br/>1.1 MB<br/>Spreadsheets"]
        PPTX["pptx<br/>1.2 MB<br/>Presentations"]
        PDF["pdf<br/>60 KB<br/>PDF manipulation"]
        PDFR["pdf-reading<br/>18 KB<br/>PDF inspection"]
        FR["file-reading<br/>14 KB<br/>File type router"]
        FD["frontend-design<br/>15 KB<br/>Web UI creation"]
        PSK["product-self-knowledge<br/>3 KB<br/>Anthropic product info"]
    end
    
    subgraph "Example Skills (6.0 MB)"
        SC["skill-creator<br/>224 KB<br/>Meta: create skills"]
        CD["canvas-design<br/>5.4 MB<br/>Visual art/posters"]
        TF["theme-factory<br/>146 KB<br/>Slide themes"]
        MCP["mcp-builder<br/>122 KB<br/>MCP server dev"]
        AA["algorithmic-art<br/>61 KB<br/>Generative art"]
        WAB["web-artifacts-builder<br/>46 KB<br/>React artifacts"]
        SGC["slack-gif-creator<br/>45 KB<br/>Animated GIFs"]
        IC["internal-comms<br/>24 KB<br/>Corp comms templates"]
        DC["doc-coauthoring<br/>16 KB<br/>Doc writing workflow"]
        BG["brand-guidelines<br/>14 KB<br/>Anthropic branding"]
    end
    
    SKILLS --> DOCX
    SKILLS --> XLSX
    SKILLS --> PPTX
    SKILLS --> PDF
    SKILLS --> PDFR
    SKILLS --> FR
    SKILLS --> FD
    SKILLS --> PSK
    SKILLS --> SC
    SKILLS --> CD
    SKILLS --> TF
    SKILLS --> MCP
    SKILLS --> AA
    SKILLS --> WAB
    SKILLS --> SGC
    SKILLS --> IC
    SKILLS --> DC
    SKILLS --> BG

    style DOCX fill:#3498db,color:#fff
    style XLSX fill:#27ae60,color:#fff
    style PPTX fill:#e74c3c,color:#fff
    style PDF fill:#f39c12,color:#fff
    style PDFR fill:#f39c12,color:#fff
    style FR fill:#9b59b6,color:#fff
    style FD fill:#1abc9c,color:#fff
    style PSK fill:#95a5a6,color:#fff
    style SC fill:#e67e22,color:#fff
    style CD fill:#e67e22,color:#fff
    style TF fill:#e67e22,color:#fff
    style MCP fill:#e67e22,color:#fff
    style AA fill:#e67e22,color:#fff
    style WAB fill:#e67e22,color:#fff
    style SGC fill:#e67e22,color:#fff
    style IC fill:#e67e22,color:#fff
    style DC fill:#e67e22,color:#fff
    style BG fill:#e67e22,color:#fff
```

---

## Public Skills (Production)

### 1. `docx` — Word Document Creation & Editing
- **Path:** `/mnt/skills/public/docx/`
- **Size:** 1.1 MB | SKILL.md: 593 lines (20,159 bytes)
- **Triggers:** "Word doc", ".docx", "report", "memo", "letter", "template"
- **Approach:** Uses `docx` npm package (JavaScript) for creation, XML unpacking/repacking for editing existing documents
- **Key capabilities:** Create new .docx with styles, tables, images, lists, TOC, headers/footers, hyperlinks, footnotes, multi-column layouts. Edit existing via XML manipulation with tracked changes and comments. Convert .doc to .docx via LibreOffice.
- **Bundled scripts:** `accept_changes.py`, `comment.py`, Office XML pack/unpack/validate suite, ISO/IEC 29500 XSD schemas
- **Notable details:** Enforces smart quote XML entities, uses "Claude" as default tracked-changes author, includes full XML reference for OOXML editing

### 2. `xlsx` — Spreadsheet Creation & Editing
- **Path:** `/mnt/skills/public/xlsx/`
- **Size:** 1.1 MB | SKILL.md: 299 lines (11,679 bytes)
- **Triggers:** ".xlsx", ".xlsm", ".csv", ".tsv", spreadsheet references
- **Approach:** openpyxl for creation/editing, pandas for analysis
- **Key capabilities:** Create/edit Excel files with formulas, formatting, charts. Financial model standards (blue/black/green/red text color coding). Formula recalculation via LibreOffice. Error scanning.
- **Bundled scripts:** `recalc.py` (LibreOffice formula recalculation), Office XML suite
- **Notable details:** Enforces "formulas not hardcoded values" — calculated cells must use Excel formulas, not Python-computed constants. Includes financial modeling conventions (parentheses for negatives, zero-dash formatting, source documentation for hardcodes)

### 3. `pptx` — Presentation Creation & Editing
- **Path:** `/mnt/skills/public/pptx/`
- **Size:** 1.2 MB | SKILL.md: 230 lines (10,329 bytes)
- **Triggers:** "deck", "slides", "presentation", ".pptx"
- **Approach:** `pptxgenjs` npm package for creation, XML unpacking for editing
- **Key capabilities:** Create from scratch or edit templates. Includes detailed design guidelines with 10 color palettes, typography pairings, layout options. QA workflow with visual inspection via LibreOffice→PDF→image conversion.
- **Bundled scripts:** `thumbnail.py`, `add_slide.py`, `clean.py`, Office XML suite
- **Notable details:** Explicitly anti-"AI slop" — bans accent lines under titles, decorative bars, cream/beige defaults, centered body text, and uniform rounded corners. Requires visual QA via subagent inspection of rendered slide images.

### 4. `pdf` — PDF Manipulation
- **Path:** `/mnt/skills/public/pdf/`
- **Size:** 60 KB | SKILL.md: 314 lines (8,072 bytes)
- **Triggers:** Any PDF task — merge, split, rotate, watermark, create, fill forms, encrypt
- **Approach:** pypdf, pdfplumber, reportlab, qpdf CLI
- **Key capabilities:** Merge/split, rotate, extract text/tables, create new PDFs, OCR scanned PDFs, watermark, encrypt/decrypt, extract images
- **Bundled scripts:** Form filling scripts, bounding box checkers, validation image creation
- **Additional docs:** `FORMS.md` (PDF form filling), `REFERENCE.md` (advanced features)

### 5. `pdf-reading` — PDF Inspection & Content Extraction
- **Path:** `/mnt/skills/public/pdf-reading/`
- **Size:** 18 KB | SKILL.md: 305 lines (10,942 bytes)
- **Triggers:** Reading, inspecting, extracting content from PDFs
- **Approach:** Multi-tool strategy based on document type
- **Key capabilities:** Content inventory (pdfinfo, pdftotext, pdfimages, pdfdetach, pdffonts), text extraction (pypdf, pdfplumber, pdftotext), page rasterization for visual inspection, embedded image/attachment extraction, form field reading, font diagnostics
- **Notable details:** Includes token cost estimates per approach (~200-400 tokens/page for text extraction vs ~1,600 for rasterization). Strategy varies by document type (text-heavy, scanned, slide-deck, forms, data-heavy)

### 6. `file-reading` — File Type Router
- **Path:** `/mnt/skills/public/file-reading/`
- **Size:** 14 KB | SKILL.md: 350 lines (12,637 bytes)
- **Triggers:** Uploaded file at `/mnt/user-data/uploads/` that hasn't been read yet
- **Approach:** Dispatch table mapping file extensions to correct reading tools
- **Key capabilities:** Routes to correct tool for PDF, DOCX, XLSX, CSV, JSON, images, archives, EPUB, RTF, IPYNB, plain text, and unknown files. Prevents naive `cat` on binary files.
- **Notable details:** Covers edge cases like .xlsm (use `--format xlsx`), .xls legacy (xlrd engine), .ods (odf engine), .gz standalone vs .tar.gz. Notes that uploaded images are already in context as vision inputs.

### 7. `frontend-design` — Web UI Creation
- **Path:** `/mnt/skills/public/frontend-design/`
- **Size:** 15 KB | SKILL.md: 42 lines (4,440 bytes)
- **Triggers:** Web components, pages, dashboards, React/HTML/CSS, any web UI
- **Approach:** Design-first philosophy, then implementation
- **Key capabilities:** Create production-grade HTML/CSS/JS, React, Vue components with distinctive aesthetics
- **Notable details:** Explicitly anti-generic — bans Inter/Roboto/Arial, purple gradients, predictable layouts. Mandates bold aesthetic direction ("brutally minimal, maximalist chaos, retro-futuristic, organic/natural, luxury/refined..."). Emphasizes typography, motion, spatial composition, backgrounds.

### 8. `product-self-knowledge` — Anthropic Product Information
- **Path:** `/mnt/skills/public/product-self-knowledge/`
- **Size:** 3 KB | SKILL.md: 65 lines (2,605 bytes)
- **Triggers:** Any factual claims about Claude Code, Claude API, or claude.ai features/pricing
- **Approach:** Route to official docs, never rely on training data
- **Key capabilities:** Routes questions to correct documentation: API docs map, Claude Code docs map, or claude.ai support center
- **Notable details:** Exists because Claude's training data may be outdated for Anthropic's own products. Provides URL routing table for API, Claude Code, and claude.ai questions.

---

## Example Skills

### 9. `skill-creator` — Meta-Skill for Creating Skills
- **Path:** `/mnt/skills/examples/skill-creator/`
- **Size:** 224 KB | SKILL.md: 485 lines (33,168 bytes)
- **Purpose:** Create, test, iterate, and package new skills
- **Workflow:** Capture intent → Interview → Write SKILL.md → Test with eval prompts → Review with HTML viewer → Iterate → Optimize description triggering → Package as .skill file
- **Bundled:** Grader/comparator/analyzer agent prompts, evaluation runner scripts, HTML review viewer, benchmark aggregation, description optimization loop
- **Notable details:** The largest and most complex skill. Includes philosophy on "generalize from feedback", "keep the prompt lean", "explain the why". Supports Claude.ai, Claude Code, and Cowork environments with different execution paths. Description optimization uses a train/test split with 3x runs per query.

### 10. `canvas-design` — Visual Art & Poster Creation
- **Path:** `/mnt/skills/examples/canvas-design/`
- **Size:** 5.4 MB | SKILL.md: 129 lines (12,068 bytes)
- **Purpose:** Create museum/magazine-quality visual art as PDF or PNG
- **Approach:** Design philosophy creation (manifesto) → Deduce subtle conceptual reference → Canvas creation with PIL/reportlab
- **Bundled:** 54 TTF font files (Arsenal SC, Big Shoulders, Boldonse, Bricolage Grotesque, Crimson Pro, DM Mono, Erica One, Geist Mono, Gloock, IBM Plex Mono/Serif, Instrument Sans/Serif, Italiana, JetBrains Mono, Jura, Libre Baskerville, Lora, National Park, Nothing You Could Do, Outfit, Pixelify Sans, Poiret One, Red Hat Mono, Silkscreen, Smooch Sans, Tektur, Work Sans, Young Serif)
- **Notable details:** Treats design as "creating an aesthetic movement." Jazz metaphor for subtle references: "only those who know will catch it, but everyone appreciates the music."

### 11. `algorithmic-art` — Generative Art with p5.js
- **Path:** `/mnt/skills/examples/algorithmic-art/`
- **Size:** 61 KB | SKILL.md: 404 lines (20,173 bytes)
- **Purpose:** Create interactive generative art as self-contained HTML artifacts
- **Approach:** Algorithmic philosophy creation → Conceptual seed deduction → p5.js implementation with seeded randomness
- **Bundled:** `viewer.html` (Anthropic-branded interactive viewer template), `generator_template.js` (p5.js patterns reference)
- **Notable details:** Follows Art Blocks pattern (seeded randomness for reproducibility). Viewer includes seed navigation (prev/next/random/jump), parameter sliders, and download. Uses Anthropic branding (Poppins/Lora fonts, specific color scheme).

### 12. `mcp-builder` — MCP Server Development
- **Path:** `/mnt/skills/examples/mcp-builder/`
- **Size:** 122 KB | SKILL.md: 236 lines (9,092 bytes)
- **Purpose:** Build Model Context Protocol servers for LLM tool integration
- **Approach:** Research → Plan → Implement → Review/Test → Create evaluations
- **Bundled:** Reference docs for Python/TypeScript MCP SDK patterns, best practices, evaluation guide, connection scripts
- **Notable details:** Recommends TypeScript over Python for MCP servers. Covers tool naming, error messages, pagination, output schemas, annotations. Includes evaluation creation (10 complex questions with XML format).

### 13. `theme-factory` — Presentation Themes
- **Path:** `/mnt/skills/examples/theme-factory/`
- **Size:** 146 KB | SKILL.md: 59 lines (3,124 bytes)
- **Purpose:** Apply consistent color/font themes to slides and artifacts
- **Bundled:** 10 pre-built theme definitions (Ocean Depths, Sunset Boulevard, Forest Canopy, Modern Minimalist, Golden Hour, Arctic Frost, Desert Rose, Tech Innovation, Botanical Garden, Midnight Galaxy), theme showcase PDF
- **Notable details:** Shows theme showcase PDF first, lets user choose, then applies. Can also generate custom themes on-the-fly.

### 14. `web-artifacts-builder` — Complex React Artifacts
- **Path:** `/mnt/skills/examples/web-artifacts-builder/`
- **Size:** 46 KB | SKILL.md: 73 lines (3,087 bytes)
- **Purpose:** Build multi-component React artifacts with Tailwind and shadcn/ui
- **Stack:** React 18 + TypeScript + Vite + Parcel + Tailwind CSS + shadcn/ui
- **Bundled:** `init-artifact.sh`, `bundle-artifact.sh`, `shadcn-components.tar.gz` (40+ pre-installed components)
- **Notable details:** Creates full React projects that are then bundled into single self-contained HTML files for claude.ai artifact rendering.

### 15. `slack-gif-creator` — Animated GIF Creation
- **Path:** `/mnt/skills/examples/slack-gif-creator/`
- **Size:** 45 KB | SKILL.md: 254 lines (7,841 bytes)
- **Purpose:** Create animated GIFs optimized for Slack emoji/messages
- **Approach:** PIL ImageDraw for frames, custom GIFBuilder for assembly and optimization
- **Bundled:** `gif_builder.py`, `validators.py`, `easing.py` (bounce, elastic, back-out), `frame_composer.py`
- **Notable details:** Covers Slack-specific requirements (128x128 for emoji, 480x480 for messages, 48-128 colors, 10-30 FPS). Explicitly bans emoji fonts ("unreliable across platforms"). Includes animation concepts (shake, pulse, bounce, spin, fade, slide, zoom, explode).

### 16. `internal-comms` — Corporate Communications
- **Path:** `/mnt/skills/examples/internal-comms/`
- **Size:** 24 KB | SKILL.md: 32 lines (1,511 bytes)
- **Purpose:** Write internal communications using company-specific formats
- **Bundled:** Example templates for 3P updates (Progress/Plans/Problems), company newsletters, FAQ answers, general communications
- **Notable details:** Simple router skill — identifies communication type, loads the appropriate guideline file, follows its format.

### 17. `doc-coauthoring` — Collaborative Document Writing
- **Path:** `/mnt/skills/examples/doc-coauthoring/`
- **Size:** 16 KB | SKILL.md: 375 lines (15,815 bytes)
- **Purpose:** Structured workflow for co-authoring documentation
- **Approach:** Three stages: Context Gathering → Refinement & Structure → Reader Testing
- **Notable details:** The "Reader Testing" stage sends the finished doc to a fresh Claude instance (no context bleed) to catch blind spots. The brainstorming step generates 5-20 options per section for user curation. Supports integration with Slack, Google Drive, and other MCP connectors for context gathering.

### 18. `brand-guidelines` — Anthropic Brand Identity
- **Path:** `/mnt/skills/examples/brand-guidelines/`
- **Size:** 14 KB | SKILL.md: 73 lines (2,235 bytes)
- **Purpose:** Apply Anthropic's official brand colors and typography
- **Brand colors:** Dark `#141413`, Light `#faf9f5`, Mid Gray `#b0aea5`, Light Gray `#e8e6dc`, Orange accent `#d97757`, Blue accent `#6a9bcc`, Green accent `#788c5d`
- **Typography:** Poppins (headings), Lora (body text)

---

## Shared Infrastructure

### Office XML Suite (duplicated in docx, pptx, xlsx)

Each of the three Office document skills bundles an identical copy of a shared Python toolkit for working with OOXML files:

```
scripts/office/
├── pack.py              # Repack unpacked XML → .docx/.pptx/.xlsx
├── unpack.py            # Unpack → pretty-print XML, merge runs
├── validate.py          # Validate against XSD schemas, auto-repair
├── soffice.py           # LibreOffice wrapper (sandbox-safe)
├── helpers/
│   ├── merge_runs.py    # Merge adjacent identical XML runs
│   └── simplify_redlines.py  # Simplify tracked changes
├── validators/
│   ├── base.py          # Base validation logic
│   ├── docx.py          # DOCX-specific validation
│   ├── pptx.py          # PPTX-specific validation
│   └── redlining.py     # Tracked changes validation
└── schemas/             # ISO/IEC 29500 + Microsoft extension XSDs
    ├── ISO-IEC29500-4_2016/  # 17 XSD files
    ├── ecma/                  # 4 XSD files (OPC)
    ├── mce/                   # 1 XSD file
    └── microsoft/             # 7 XSD files (extensions)
```

This suite represents ~1 MB per copy × 3 copies = ~3 MB, accounting for roughly a third of the total skills directory size. The duplication ensures each skill is self-contained and can be mounted/updated independently.

### .skill Files

Eight `.skill` files exist in `/mnt/skills/public/` alongside their directories. These appear to be packaged/bundled versions of the skills (likely used for distribution/installation in Claude Code or other environments):

```
docx.skill       (155 KB)
xlsx.skill       (148 KB)
pptx.skill       (161 KB)
pdf.skill        (22 KB)
pdf-reading.skill (8 KB)
file-reading.skill (5.5 KB)
frontend-design.skill (6 KB)
product-self-knowledge.skill (1.5 KB)
```

---

## Skill Triggering Architecture

Skills use a two-layer triggering mechanism:

1. **Description matching** — Claude's system prompt includes `<available_skills>` with each skill's name and description. When a user request matches, Claude reads the full SKILL.md.
2. **SKILL.md instructions** — The loaded skill provides detailed procedures, code templates, and references to bundled scripts/assets.

```mermaid
sequenceDiagram
    participant User
    participant Claude as Claude Model
    participant Skills as /mnt/skills/

    User->>Claude: "Create a Word doc report"
    
    Note over Claude: System prompt contains<br/>available_skills with<br/>name + description for each skill
    
    Claude->>Claude: Match "Word doc" → docx skill
    Claude->>Skills: view /mnt/skills/public/docx/SKILL.md
    Skills-->>Claude: 593 lines of DOCX instructions
    
    Claude->>Claude: Follow SKILL.md procedures
    Claude->>Claude: Execute: npm docx script
    Claude->>Claude: Execute: validate.py
    
    Claude->>User: Present completed .docx file
```

The skill-creator meta-skill includes a description optimization loop (`run_loop.py`) that iteratively improves a skill's description to maximize correct triggering and minimize false triggers, using a train/test split methodology.

---

## Key Observations

**Design philosophy:** Skills are "progressive disclosure" instruction sets — Claude loads only what's needed, when it's needed. The system prompt sees ~100 words per skill (name + description), SKILL.md provides working instructions (~300 lines average), and bundled scripts/references provide unlimited depth.

**Anti-AI-slop mandate:** Multiple skills (frontend-design, pptx, web-artifacts-builder) explicitly ban generic AI aesthetics — Inter/Arial fonts, purple gradients, centered layouts, accent lines, decorative bars. This represents a deliberate quality standard built into the instruction layer.

**Self-contained architecture:** Each skill bundles everything it needs — scripts, schemas, fonts, templates. The tradeoff is ~3 MB of duplicated Office XML schemas across docx/pptx/xlsx, but each skill can be independently mounted, updated, or removed.

**Meta-recursion:** The skill-creator skill exists to create and optimize other skills, including description optimization for better triggering. It even documents how to handle different execution environments (Claude.ai, Claude Code, Cowork).

---

*This inventory was generated by reading every file in `/mnt/skills/` from within the sandbox. All SKILL.md contents were read in full; binary files (fonts, schemas, archives) were inventoried by path and size.*
