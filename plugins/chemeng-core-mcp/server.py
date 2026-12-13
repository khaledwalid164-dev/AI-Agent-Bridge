"""Zero-cost Chemical & Process Engineering MCP server (SI units, mass/energy closure < 1e-6)."""
from __future__ import annotations

import json
import math
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

def _default_runs_dir() -> Path:
    if os.name == "nt":
        return Path(r"E:\AI-Workspace\chemeng-runs")
    return Path(tempfile.gettempdir()) / "chemeng-runs"


RUNS_DIR = Path(os.environ["CHEMENG_RUNS_DIR"]) if os.environ.get("CHEMENG_RUNS_DIR") else _default_runs_dir()
CLOSURE_TOLERANCE = 1e-6


MAX_REACTOR_STEPS = 100_000


def _finite_number(value: Any, name: str) -> float:
    parsed = float(value)
    if not math.isfinite(parsed):
        raise ValueError(f"{name} must be a finite number")
    return parsed


def _write_run_artifact(kind: str, payload: dict[str, Any]) -> str:
    RUNS_DIR.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    out = RUNS_DIR / f"{kind}-{ts}-{uuid4().hex[:8]}.json"
    tmp = out.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as handle:
        handle.write(json.dumps(payload, indent=2))
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, out)
    return str(out)


def verify_mass_energy_balance(
    inlet_streams: list[dict[str, float]],
    outlet_streams: list[dict[str, float]],
    heat_duty_w: float = 0.0,
    work_power_w: float = 0.0,
) -> dict[str, Any]:
    """Check steady-state mass (kg/s) and enthalpy/energy (W) closure strictly within < 1e-6 relative error."""
    if not inlet_streams or not outlet_streams:
        raise ValueError("Both inlet_streams and outlet_streams must be non-empty")

    heat_val = _finite_number(heat_duty_w, "heat_duty_w")
    work_val = _finite_number(work_power_w, "work_power_w")

    m_in = 0.0
    h_in = 0.0
    for s in inlet_streams:
        m = _finite_number(s["mass_flow_kg_s"], "mass_flow_kg_s")
        h = _finite_number(s["enthalpy_j_kg"], "enthalpy_j_kg")
        if m < 0:
            raise ValueError("mass_flow_kg_s must be non-negative")
        m_in += m
        h_in += m * h

    m_out = 0.0
    h_out = 0.0
    for s in outlet_streams:
        m = _finite_number(s["mass_flow_kg_s"], "mass_flow_kg_s")
        h = _finite_number(s["enthalpy_j_kg"], "enthalpy_j_kg")
        if m < 0:
            raise ValueError("mass_flow_kg_s must be non-negative")
        m_out += m
        h_out += m * h

    mass_residual = abs(m_in - m_out)
    mass_rel = mass_residual / max(abs(m_in), abs(m_out), 1e-12)

    # First Law steady-state open system: sum(m_in * h_in) + Q_in - W_out = sum(m_out * h_out)
    energy_in_total = h_in + heat_val - work_val
    energy_residual = abs(energy_in_total - h_out)
    # Reference-invariant scale (external review): dividing by total
    # enthalpy rates makes the verdict depend on the arbitrary
    # enthalpy datum. Scale by duty instead — enthalpy differences
    # from the outlet-mean datum, plus heat/work — and allow a small
    # absolute tolerance so near-zero duties are not impossible.
    datum = (h_out / m_out) if m_out > 0 else 0.0
    duty_scale = abs(heat_val) + abs(work_val)
    for s in inlet_streams:
        duty_scale += abs(float(s["mass_flow_kg_s"]) * (float(s["enthalpy_j_kg"]) - datum))
    for s in outlet_streams:
        duty_scale += abs(float(s["mass_flow_kg_s"]) * (float(s["enthalpy_j_kg"]) - datum))
    energy_rel = energy_residual / max(duty_scale, 1e-12)
    energy_abs_tolerance_w = 1e-6

    closed = mass_rel < CLOSURE_TOLERANCE and (energy_rel < CLOSURE_TOLERANCE or energy_residual <= energy_abs_tolerance_w)
    result = {
        "units": {"mass_flow": "kg/s", "enthalpy": "J/kg", "energy_rate": "W"},
        "mass_in_kg_s": m_in,
        "mass_out_kg_s": m_out,
        "mass_relative_error": mass_rel,
        "energy_in_w": energy_in_total,
        "energy_out_w": h_out,
        "energy_relative_error": energy_rel,
        "energy_residual_w": energy_residual,
        "energy_duty_scale_w": duty_scale,
        "tolerance": CLOSURE_TOLERANCE,
        "closed": closed,
    }
    if not closed:
        raise ValueError(
            f"Mass/energy closure failed: mass_rel={mass_rel:.3e}, energy_rel={energy_rel:.3e} (limit {CLOSURE_TOLERANCE:.1e})"
        )
    result["artifact_path"] = _write_run_artifact("balance", result)
    return result


def thermo_flash(fluid: str, temp_k: float, pressure_pa: float) -> dict[str, Any]:
    """Compute SI thermodynamic state via CoolProp (requires CoolProp installed)."""
    if not isinstance(fluid, str) or not fluid.strip():
        raise ValueError("fluid must be a non-empty string")
    if not math.isfinite(temp_k) or not math.isfinite(pressure_pa) or temp_k <= 0 or pressure_pa <= 0:
        raise ValueError("SI temperature (K) and pressure (Pa) must be strictly positive")
    try:
        from CoolProp.CoolProp import PropsSI  # type: ignore

        result = {
            "backend": "CoolProp",
            "fluid": fluid,
            "temp_k": _finite_number(temp_k, "temp_k"),
            "pressure_pa": _finite_number(pressure_pa, "pressure_pa"),
            "density_kg_m3": _finite_number(PropsSI("D", "T", temp_k, "P", pressure_pa, fluid), "density_kg_m3"),
            "enthalpy_j_kg": _finite_number(PropsSI("H", "T", temp_k, "P", pressure_pa, fluid), "enthalpy_j_kg"),
            "entropy_j_kg_k": _finite_number(PropsSI("S", "T", temp_k, "P", pressure_pa, fluid), "entropy_j_kg_k"),
            "cp_j_kg_k": _finite_number(PropsSI("C", "T", temp_k, "P", pressure_pa, fluid), "cp_j_kg_k"),
        }
    except ImportError as exc:
        raise RuntimeError("CoolProp is required for live thermo_flash calculations; install requirements.txt") from exc
    except Exception as exc:
        raise RuntimeError(f"[FLASH_FAILED] {exc}") from exc
    result["artifact_path"] = _write_run_artifact("flash", result)
    return result


def reactor_ignition_delay(
    mechanism: str,
    composition: str,
    temp_k: float,
    pressure_pa: float,
    end_time_s: float = 0.05,
) -> dict[str, Any]:
    """Simulate a 0D adiabatic ideal-gas constant-pressure reactor via Cantera."""
    if not isinstance(mechanism, str) or not mechanism.strip():
        raise ValueError("mechanism must be a non-empty string")
    if not isinstance(composition, str) or not composition.strip():
        raise ValueError("composition must be a non-empty string")
    if not all(math.isfinite(value) for value in (temp_k, pressure_pa, end_time_s)) or temp_k <= 0 or pressure_pa <= 0 or end_time_s <= 0:
        raise ValueError("temp_k, pressure_pa, and end_time_s must be positive SI values")
    try:
        import cantera as ct  # type: ignore
    except ImportError as exc:
        raise RuntimeError("Cantera is required for reactor_ignition_delay; install requirements.txt") from exc

    gas = ct.Solution(mechanism)
    gas.TPX = float(temp_k), float(pressure_pa), composition
    try:
        reactor = ct.IdealGasConstPressureReactor(gas, clone=True)
    except TypeError:
        reactor = ct.IdealGasConstPressureReactor(gas)
    sim = ct.ReactorNet([reactor])
    t_peak = 0.0
    max_dtemp_dt = 0.0
    prev_t = float(reactor.phase.T)
    prev_time = 0.0
    steps = 0
    while sim.time < end_time_s:
        steps += 1
        if steps > MAX_REACTOR_STEPS:
            raise RuntimeError(f"[REACTOR_STALLED] Reactor integration exceeded {MAX_REACTOR_STEPS} solver steps")
        t_now = sim.step()
        if t_now <= prev_time + 1e-18:
            raise RuntimeError("[REACTOR_STALLED] Reactor integrator failed to advance simulation time")
        dt = max(t_now - prev_time, 1e-12)
        reactor_temp = float(reactor.phase.T)
        d_temp_dt = (reactor_temp - prev_t) / dt
        if d_temp_dt > max_dtemp_dt:
            max_dtemp_dt = d_temp_dt
            t_peak = t_now
        prev_t = reactor_temp
        prev_time = t_now

    final_temp = float(reactor.phase.T)
    ignited = bool(max_dtemp_dt > 100.0 or (final_temp - float(temp_k)) >= 200.0)
    result = {
        "backend": "Cantera",
        "mechanism": mechanism,
        "initial_temp_k": float(temp_k),
        "pressure_pa": float(pressure_pa),
        "final_temp_k": final_temp,
        "ignition_delay_s": float(t_peak) if ignited else None,
        "ignited": ignited,
        "max_dtemp_dt_k_s": float(max_dtemp_dt),
    }
    result["artifact_path"] = _write_run_artifact("reactor", result)
    return result


def chemical_identifiers(query: str) -> dict[str, Any]:
    """Lookup CAS, MW (kg/mol), boiling point (K), and critical constants via chemicals/thermo."""
    if not isinstance(query, str) or not query.strip():
        raise ValueError("query must be a non-empty string")
    try:
        from chemicals import CAS_from_any, MW, Tb, Tc, Pc  # type: ignore
    except ImportError as exc:
        raise RuntimeError("chemicals package is required; install requirements.txt") from exc

    clean_query = query.strip()
    cas = CAS_from_any(clean_query)
    if not cas:
        raise ValueError(f"Unknown chemical identifier: {query}")

    def _opt_finite(val: Any) -> float | None:
        if val is None:
            return None
        num = float(val)
        return num if math.isfinite(num) else None

    mw_g_mol = _opt_finite(MW(cas))
    result = {
        "backend": "chemicals",
        "query": clean_query,
        "cas": cas,
        "molar_mass_kg_mol": (mw_g_mol / 1000.0) if mw_g_mol is not None else None,
        "normal_boiling_point_k": _opt_finite(Tb(cas)),
        "critical_temp_k": _opt_finite(Tc(cas)),
        "critical_pressure_pa": _opt_finite(Pc(cas)),
    }
    result["artifact_path"] = _write_run_artifact("chemical", result)
    return result


def build_mcp_server():
    from fastmcp import FastMCP  # type: ignore

    mcp = FastMCP("chemeng-core-mcp")
    mcp.tool()(thermo_flash)
    mcp.tool()(reactor_ignition_delay)
    mcp.tool()(chemical_identifiers)
    mcp.tool()(verify_mass_energy_balance)
    return mcp


if __name__ == "__main__":
    build_mcp_server().run()
