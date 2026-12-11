# Design-Doc Mermaid: Resilient Workflow, Styling, and Utilities

Detailed resilient workflow steps, error recovery, Unicode semantic snippets, Python CLI commands, high-contrast styling, and directory layout extracted from `SKILL.md`.

## Resilient Workflow

Full guide: `references/guides/resilient-workflow.md`. Never add a diagram to Markdown until it passes validation.

```mermaid
flowchart LR
    A[1. Identify Type] --> B[2. Save .mmd + Image]
    B --> C{3. Valid?}
    C -->|Yes| D[4. Add to Markdown]
    C -->|No| E[5. Error Recovery]
    E --> F{Fix Found?}
    F -->|Yes| A
    F -->|No| G[Search External]
    G --> A

    classDef step fill:#90EE90,stroke:#333,color:darkgreen
    classDef decision fill:#FFD700,stroke:#333,color:black
    class A,B,D,E,G step
    class C,F decision
```

### Generate with Full Error Recovery
```bash
python scripts/resilient_diagram.py \
    --code "flowchart TD; A-->B" \
    --markdown-file design_doc \
    --diagram-num 1 \
    --title "process_flow" \
    --format png \
    --json
```

Outputs both `.mmd` and `.png` under `./diagrams/` using the naming convention:
`./diagrams/<markdown_file>_<num>_<type>_<title>.{mmd,png}` (e.g., `./diagrams/api_design_01_sequence_auth_flow.png`).

### Error Recovery Priority & Manual Fallback
1. Check `references/guides/troubleshooting.md` (28 documented errors).
2. Search with `perplexity_ask` MCP, `brave_web_search` MCP, `gemini` skill, or `WebSearch`.
3. Manual fallback: identify diagram type -> load `references/guides/diagrams/*.md` -> save `.mmd` -> validate with `mmdc -i file.mmd -o file.png -b transparent` -> troubleshoot -> link `./diagrams/filename.png` in Markdown.

## Python Utilities (`scripts/`)

### Extract & Validate Mermaid Diagrams
```bash
python scripts/extract_mermaid.py document.md --list-only
python scripts/extract_mermaid.py document.md --output-dir diagrams/
python scripts/extract_mermaid.py document.md --validate
python scripts/extract_mermaid.py document.md --replace-with-images \
  --image-format png --output-markdown output.md
```

### Convert `.mmd` to PNG/SVG
```bash
python scripts/mermaid_to_image.py diagram.mmd output.png
python scripts/mermaid_to_image.py diagram.mmd output.svg --theme dark --background white --width 1200
python scripts/mermaid_to_image.py diagrams/ output/ --format png --recursive
echo "graph TD; A-->B" | python scripts/mermaid_to_image.py - output.png
```

## Unicode Semantic Symbols & High-Contrast Styling

Full symbol reference: `references/guides/unicode-symbols/guide.md`.

```mermaid
graph TB
    Client[👤 User] --> LB[🌐 Load Balancer]
    LB --> App1[⚙️ App Server 1]
    App1 --> DB[(💾 Database)]
    App1 --> Cache[(⚡ Redis)]

    classDef primary fill:#90EE90,stroke:#333,stroke-width:2px,color:darkgreen
    classDef secondary fill:#87CEEB,stroke:#333,stroke-width:2px,color:darkblue
    classDef database fill:#E6E6FA,stroke:#333,stroke-width:2px,color:darkblue
    classDef error fill:#FFB6C1,stroke:#DC143C,stroke-width:2px,color:black
```

- **Quick icon groups**: Infrastructure (`☁️ 🌐 🔌 📡 🗄️`), Compute (`⚙️ ⚡ 🔄 ♻️ 🚀 💨`), Data (`💾 📦 📊 📈 🗃️ 🧊`), Messaging (`📨 📬 📤 📥 🐰 📢`), Security (`🔐 🔑 🛡️ 🚪 👤 🎫`), Monitoring (`📝 📊 🚨 ⚠️ ✅ ❌`).
- **Styling invariant**: Every `classDef` MUST specify `color:` explicitly (light fill -> dark text; dark fill -> light text).

## Skill Directory Layout

- `references/mermaid-diagram-guide.md` — general Mermaid syntax guide
- `references/guides/diagrams/{activity,deployment,architecture,sequence}-diagrams.md`
- `references/guides/{resilient-workflow,troubleshooting,wiki-ticket-and-github}.md`
- `references/guides/code-to-diagram/README.md` & `references/guides/unicode-symbols/guide.md`
- `assets/{architecture,api,feature,database,system}-design-template.md`
- `scripts/{extract_mermaid,mermaid_to_image,resilient_diagram}.py`
- `examples/{spring-boot,fastapi,react,python-etl,node-webapp,java-webapp}/`
