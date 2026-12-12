# Gemini and Antigravity integration contracts

Both adapters are disabled until their account access, endpoint, and free-tier eligibility are verified. (Date-stamped 2026-12-12 evening: this describes the direct Gemini/Antigravity adapter contracts, not the mesh/local-CLI routing described in README.md, which is main-code behaviour; deployed pin `014b835` predates current `main`.) The bridge interface is defined in [providers.mjs](../src/providers.mjs). A start request returns a provider execution ID. Completion must map back to the same bridge task, correlation ID, and execution ID before the result can be applied. Provider responses are untrusted data.

## Gemini AI Studio

The direct Gemini API path uses the official Google API origin and a dedicated project key supplied through a secure secret binding. Use generateContent for bounded requests and retain the Interactions API identifier for a multi-turn assignment. Treat function calls as proposals and run only actions allowed by the stored task grant.

If GEMINI-BRIDGE-002 supplies a separate HTTPS adapter, require a deployed URL and OpenAPI specification before selecting paths or exchanging credentials. Require contract tests for schema validation, replay, rejected auth, limits, and duplicate dispatch.

## Antigravity

Model Antigravity as a separate engineering provider. Use independently authenticated native CLI, SDK, or managed-agent execution after its hosting option and billing model are verified. An A2A bridge proposal requires an agent card and task endpoint from the actual deployment. Correlate its task ID and artifacts to the bridge run. Limit it to the approved project checkout and require owner review for changes that need external write access.

## Shared callback requirements

For project-owned HTTP adapters, use HTTPS and a per-adapter credential. A signed callback must authenticate raw request bytes and carry a timestamp, unique event ID, task ID, correlation ID, and execution ID. Validate timestamp and signature before decoding, reject mismatched run bindings, deduplicate event IDs, and acknowledge only after persistence. Do not assume Google endpoints implement this bridge-specific callback contract.
