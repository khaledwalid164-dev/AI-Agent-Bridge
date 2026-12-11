# Design-Doc Mermaid: Decision Tree and Examples

Intent analysis flowchart and worked decision-path examples extracted from `SKILL.md`.

## Decision Tree Flow

1. **User makes a request** -> Skill analyzes intent
2. **Skill determines diagram/document type** -> Loads appropriate guide(s)
3. **AI reads specialized guide** -> Generates diagram/document using templates
4. **Result delivered** -> With validation and export options

```mermaid
flowchart TD
    Start([User Request]) --> Analyze{Analyze Intent}

    Analyze -->|"workflow, process, business logic"| Activity[Load Activity Diagram Guide<br/>references/guides/diagrams/activity-diagrams.md]
    Analyze -->|"infrastructure, deployment, cloud"| Deploy[Load Deployment Diagram Guide<br/>references/guides/diagrams/deployment-diagrams.md]
    Analyze -->|"system architecture, components"| Arch[Load Architecture Guide<br/>references/guides/diagrams/architecture-diagrams.md]
    Analyze -->|"API flow, interactions"| Sequence[Load Sequence Diagram Guide<br/>references/guides/diagrams/sequence-diagrams.md]
    Analyze -->|"class, ER, state, wiki, walkthrough"| WikiGuide[Load WikiTicket GitHub Guide<br/>references/guides/wiki-ticket-and-github.md]
    Analyze -->|"code to diagram"| CodeToDiag[Load Code-to-Diagram Guide<br/>references/guides/code-to-diagram/]
    Analyze -->|"design document, full docs"| DesignDoc[Load Design Document Template<br/>assets/*-design-template.md]
    Analyze -->|"unicode symbols, icons"| Unicode[Load Unicode Symbols Guide<br/>references/guides/unicode-symbols/guide.md]
    Analyze -->|"extract, validate, convert"| Scripts[Use Python Scripts<br/>scripts/extract_mermaid.py<br/>scripts/mermaid_to_image.py]

    Activity --> Generate[Generate Diagram]
    Deploy --> Generate
    Arch --> Generate
    Sequence --> Generate
    WikiGuide --> Generate
    CodeToDiag --> Generate
    DesignDoc --> Generate
    Unicode --> Generate
    Scripts --> Execute[Execute Script]

    Generate --> Validate{Validate?}
    Validate -->|Yes| RunValidation[Run mmdc validation]
    Validate -->|No| Output
    RunValidation --> Output[Output Result]
    Execute --> Output

    classDef decision fill:#FFD700,stroke:#333,stroke-width:2px,color:black
    classDef guide fill:#90EE90,stroke:#333,stroke-width:2px,color:darkgreen
    classDef action fill:#87CEEB,stroke:#333,stroke-width:2px,color:darkblue

    class Analyze,Validate decision
    class Activity,Deploy,Arch,Sequence,WikiGuide,CodeToDiag,DesignDoc,Unicode,Scripts guide
    class Generate,Execute,RunValidation,Output action
```

## Decision Tree Examples

### Example 1: Workflow Diagram
- **Input**: "Show the checkout process workflow"
- **Path**: Activity diagram -> load `references/guides/diagrams/activity-diagrams.md` -> apply e-commerce checkout pattern + Unicode symbols -> output activity diagram with decision points.

### Example 2: Spring Boot Code-to-Diagram
- **Input**: "Here's my Spring Boot controller, create diagrams"
- **Path**: Load `references/guides/code-to-diagram/README.md`, `architecture-diagrams.md`, `sequence-diagrams.md`, and `activity-diagrams.md` -> generate architecture (annotations), sequence (method call chain), and activity (business logic) diagrams.

### Example 3: Infrastructure Documentation (GCP Cloud Run + AlloyDB)
- **Input**: "Document my GCP Cloud Run deployment with AlloyDB"
- **Path**: Load `references/guides/diagrams/deployment-diagrams.md` (and `code-to-diagram/README.md` if IaC provided), inspect IaC files (Pulumi/Terraform/docker-compose), and generate a deployment diagram covering Cloud Run specs, VPC connector, AlloyDB, IAM/Secret Manager, and monitoring with Unicode icons.

## Learning Paths

- **New to Mermaid**: `unicode-symbols/guide.md` -> `diagrams/activity-diagrams.md` -> `code-to-diagram/README.md` -> `scripts/extract_mermaid.py --validate`.
- **Documenting Code**: `code-to-diagram/README.md` -> match code pattern to diagram guide -> validate with scripts.
- **Creating Design Docs**: Pick template from `assets/*-design-template.md` -> load matching diagram guides per section -> add Unicode icons -> save timestamped document.
