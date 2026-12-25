# chemeng-core-mcp

Zero-cost, SI-strict Chemical & Process Engineering MCP server built on open-source Python scientific libraries (`CoolProp`, `Cantera`, `chemicals`, `fastmcp`) plus a stdlib-only First/Second-Law physics grader.

> **Budget Note:** Runs 100% locally at `$0` using open-source scientific Python packages without commercial or Patreon-gated simulation servers.

## Exposed MCP Tools (Strict SI Units)

| Tool | Backend | Purpose |
| --- | --- | --- |
| `thermo_flash` | `CoolProp` | Single-phase (`temp_k`, `pressure_pa`) or two-phase (`quality` + `pressure_pa` or `temp_k`) thermodynamic flash (`K`, `Pa`, `kg/m^3`, `J/kg`, `J/(kg*K)`). |
| `reactor_ignition_delay` | `Cantera` | 0D adiabatic constant-pressure ideal-gas reactor integration (`K`, `Pa`, `s`, `K/s`) over allowlisted Cantera mechanisms. |
| `chemical_identifiers` | `chemicals` | CAS number lookup, molar mass (`kg/mol`), normal boiling point (`K`), and critical constants (`Tc` in `K`, `Pc` in `Pa`). |
| `verify_mass_energy_balance` | Analytic (`< 1e-6`) | Steady-state mass (`kg/s`), species (`mass_fractions`), and shifted-datum enthalpy/energy (`W`) closure gate. |
| `verify_heat_exchanger_2nd_law` | Analytic 2nd-Law Grader | Checks mass balance, First-Law duty, terminal temperature approach / cross, LMTD, pressure-drop sign, and Second-Law entropy generation (`S_gen >= 0`). Defaults to incompressible `m * cp * ln(T_out / T_in)` when explicit entropies are absent, or adds compressible ideal-gas `-m * R_s * ln(P_out / P_in)` when `r_specific_j_kg_k` and inlet/outlet pressures are provided. |
| `verify_carnot_bound` | Analytic Carnot Bound | Verifies heat-engine thermal efficiency or refrigerator/heat-pump COP against the reversible Carnot limit (`t_hot_k`, `t_cold_k`). |

## Installation

Create an isolated Python virtual environment and install dependencies:

```bash
python -m venv .venv
# Linux / macOS:
source .venv/bin/activate
# Windows PowerShell:
# .\.venv\Scripts\Activate.ps1

pip install --upgrade pip
pip install -r plugins/chemeng-core-mcp/requirements.txt
```

### Portable Runs Directory (`CHEMENG_RUNS_DIR`)

Every successful tool invocation writes an immutable JSON run artifact using atomic `.tmp` write + `fsync` + `os.replace`:

1. `CHEMENG_RUNS_DIR` environment variable (recommended for custom paths).
2. `E:\AI-Workspace\chemeng-runs` on Windows **only if that directory already exists**.
3. `~/.chemeng-core-mcp/runs` (`Path.home() / ".chemeng-core-mcp" / "runs"`) on all other platforms and fresh installations.

## `claude_desktop_config.json` Snippet

Add `chemeng-core` to your Claude Desktop MCP configuration (`~/.config/Claude/claude_desktop_config.json` on Linux, `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, or `%APPDATA%\Claude\claude_desktop_config.json` on Windows):

```json
{
  "mcpServers": {
    "chemeng-core": {
      "command": "/ABS/PATH/TO/.venv/bin/python",
      "args": [
        "/ABS/PATH/TO/AI-Agent-Bridge/plugins/chemeng-core-mcp/server.py"
      ],
      "env": {
        "CHEMENG_RUNS_DIR": "/ABS/PATH/TO/chemeng-runs"
      }
    }
  }
}
```

On Windows, point `"command"` to `C:\\path\\to\\.venv\\Scripts\\python.exe` and `"args"` to `["C:\\path\\to\\AI-Agent-Bridge\\plugins\\chemeng-core-mcp\\server.py"]`.

## SI Tool Examples

### 1. `thermo_flash` (Water at 300 K, 101325 Pa)

```json
{
  "fluid": "Water",
  "temp_k": 300.0,
  "pressure_pa": 101325.0
}
```

### 2. `verify_mass_energy_balance`

```json
{
  "inlet_streams": [
    { "mass_flow_kg_s": 2.0, "enthalpy_j_kg": 420000.0 }
  ],
  "outlet_streams": [
    { "mass_flow_kg_s": 2.0, "enthalpy_j_kg": 520000.0 }
  ],
  "heat_duty_w": 200000.0,
  "work_power_w": 0.0
}
```

### 3. `verify_heat_exchanger_2nd_law` (Compressible Ideal-Gas Option)

```json
{
  "hot_in": {
    "mass_flow_kg_s": 1.0,
    "temp_k": 500.0,
    "cp_j_kg_k": 1005.0,
    "pressure_pa": 200000.0,
    "r_specific_j_kg_k": 287.0
  },
  "hot_out": {
    "mass_flow_kg_s": 1.0,
    "temp_k": 400.0,
    "cp_j_kg_k": 1005.0,
    "pressure_pa": 180000.0,
    "r_specific_j_kg_k": 287.0
  },
  "cold_in": { "mass_flow_kg_s": 1.0, "temp_k": 300.0, "cp_j_kg_k": 1005.0 },
  "cold_out": { "mass_flow_kg_s": 1.0, "temp_k": 400.0, "cp_j_kg_k": 1005.0 },
  "arrangement": "counter-current",
  "entropy_tolerance_w_k": 1e-6
}
```

### 4. `verify_carnot_bound`

```json
{
  "t_hot_k": 600.0,
  "t_cold_k": 300.0,
  "actual": 0.40,
  "mode": "engine",
  "tolerance": 1e-6
}
```

## Reproducibility & SHA-256 Audit Trail

Every tool result embeds a `reproducibility` object and persists a JSON artifact (`allow_nan=False`) containing:

- `kind`: tool run category (`flash`, `reactor`, `chemical`, `balance`, `hx2ndlaw`, `carnot`).
- `inputs`: exact SI input dictionary.
- `input_sha256`: SHA-256 hex digest of the canonical `json.dumps(..., sort_keys=True, ensure_ascii=False)` input payload.
- `backend` & `library_version`: underlying library (`CoolProp`, `Cantera`, `chemicals`, `analytic-2nd-law`, `analytic-carnot`) and version string.
- `duration_s` & `recorded_at`: monotonic wall duration in seconds and UTC ISO-8601 timestamp.

## Engineering Disclaimer (PE Notice)

This MCP server is an **engineering screening and thermodynamic verification aid** intended for preliminary calculations, educational workflows, and automated physics sanity checks. It is **not** a substitute for a licensed **Professional Engineer (PE)** review, plant-specific equation-of-state calibration, multiphase/non-ideal property validation, or compliance with ASME, API, NFPA, OSHA, or local regulatory design codes. All process equipment sizing, relief systems, and safety-critical decisions must be independently verified and signed off by qualified engineering personnel.

## Running Unit Tests

```bash
pytest plugins/chemeng-core-mcp/
# or stdlib unittest:
python -m unittest plugins/chemeng-core-mcp/tests/test_chemeng_core.py
```
