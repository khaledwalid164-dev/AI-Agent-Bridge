---
name: design-doc-mermaid
description: Create Mermaid diagrams (flowchart, sequence, class, ER, state, C4, architecture) from text or source code. Default for GitHub wiki. Use when asked to create a diagram, generate mermaid, document architecture, or convert code to diagram. PlantUML is only for leftover types. Confluence needs PNG/SVG as well as the fence.
---

# Mermaid Architect - Hierarchical Diagram and Documentation Skill

Hierarchical Mermaid diagram and design-document system with on-demand guides, templates, and validation scripts.

## Workflow & Core Invariants

1. **Analyze intent** -> choose the matching diagram/template guide (load on-demand, never all guides at once).
2. **Apply templates + Unicode symbols + high-contrast styles**: Every `classDef` MUST include an explicit `color:` property (light fill -> dark text; dark fill -> light text). One diagram = one concept.
3. **Validate before adding to Markdown**: Never embed an unvalidated diagram. Use `scripts/resilient_diagram.py` (or `mmdc`) and check `references/guides/troubleshooting.md` on syntax errors.

## GitHub Wiki, WikiTicket, and Confluence Rules

- **Default for GitHub wiki / WikiTicket**: Use Mermaid for `classDiagram`, `erDiagram`, `stateDiagram-v2`, `sequenceDiagram`, `flowchart`, and C4 (do NOT send these to PlantUML). If GitHub fails to render C4 / `architecture-beta` / `block-beta`, fall back to `flowchart TD`.
- **Confluence / Notion / Word / PDF**: Always also render PNG or SVG (`scripts/resilient_diagram.py` or `scripts/mermaid_to_image.py`) and upload the image; never rely on Confluence to render Mermaid fences.
- **PlantUML (opt-in only)**: Reserve for leftover types (Salt wireframes, use case, timing, ArchiMate, nwdiag, WBS) and always ship as PNG/SVG.

## When to Use What

| User Request / Intent | Load This Resource |
|---|---|
| Activity / workflow / process flow | `references/guides/diagrams/activity-diagrams.md` |
| Deployment / infrastructure / cloud / K8s | `references/guides/diagrams/deployment-diagrams.md` |
| Architecture / system design / components | `references/guides/diagrams/architecture-diagrams.md` + `assets/*-design-template.md` |
| API / sequence / interactions | `references/guides/diagrams/sequence-diagrams.md` |
| Class / ER / state / WikiTicket / GitHub wiki / walkthrough | `references/guides/wiki-ticket-and-github.md` + matching diagram guide |
| Code-to-diagram analysis | `references/guides/code-to-diagram/README.md` + `examples/` |
| Design document templates | `assets/{architecture,api,feature,database,system}-design-template.md` |
| Unicode semantic symbols | `references/guides/unicode-symbols/guide.md` |
| Syntax error / troubleshooting | `references/guides/troubleshooting.md` |
| Resilient generation & validation | `scripts/resilient_diagram.py` + `references/guides/resilient-workflow.md` |
| Extract / validate diagrams in Markdown | `scripts/extract_mermaid.py` |
| Convert `.mmd` to PNG/SVG (Confluence, etc.) | `scripts/mermaid_to_image.py` |

## Additional References

- [references/decision-tree-and-examples.md](references/decision-tree-and-examples.md) — visual intent decision tree, worked Spring Boot / workflow / GCP examples, and learning paths
- [references/workflow-and-utilities.md](references/workflow-and-utilities.md) — resilient workflow diagram, `./diagrams/<markdown_file>_<num>_<type>_<title>.{mmd,png}` naming, CLI commands, Unicode icon groups, high-contrast `classDef` block, and directory layout
- [references/mermaid-diagram-guide.md](references/mermaid-diagram-guide.md) — general Mermaid syntax reference
