# chemeng-core-mcp ($0 Local FastMCP Showcase)

Self-contained `$0` Chemical & Process Engineering MCP server built on open-source Python scientific libraries:

- **CoolProp** (`thermo_flash`): SI thermodynamic state (`T` in K, `P` in Pa, `h` in J/kg, `s` in J/(kg*K)).
- **Cantera** (`reactor_ignition_delay`): 0D constant-pressure reactor simulation.
- **chemicals** (`chemical_identifiers`): CAS lookup, molar mass (kg/mol), boiling/critical properties.
- **First-Law & Mass Conservation Gate** (`verify_mass_energy_balance`): Enforces `< 1e-6` relative mass and energy balance closure and archives JSON run artifacts under `E:\AI-Workspace\chemeng-runs`.

> **Budget Note:** Explicitly avoids DWSIM 10's Patreon-gated built-in MCP server.

## Run Unit Tests
```powershell
python -m unittest plugins/chemeng-core-mcp/tests/test_chemeng_core.py
```
