"""Zero-cost Chemical & Process Engineering MCP server (SI units, mass/energy closure < 1e-6)."""
from __future__ import annotations

import hashlib
import json
import math
import time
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

ALLOWED_CANTERA_MECHANISMS: frozenset[str] = frozenset({
    "h2o2.yaml",
    "gri30.yaml",
    "air.yaml",
    "methane.yaml",
    "nDodecane_Reitz.yaml",
    "nasa_gas.yaml",
})


def _finite_number(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a finite number")
    parsed = float(value)
    if not math.isfinite(parsed):
        raise ValueError(f"{name} must be a finite number")
    return parsed


def _validate_mechanism_name(mechanism: Any) -> str:
    if not isinstance(mechanism, str) or not mechanism.strip():
        raise ValueError("mechanism must be a non-empty string")
    clean = mechanism.strip()
    if "/" in clean or "\\" in clean or ".." in clean or Path(clean).name != clean:
        raise ValueError(f"Invalid mechanism name (path traversal rejected): {mechanism!r}")
    if clean not in ALLOWED_CANTERA_MECHANISMS:
        raise ValueError(
            f"Mechanism {clean!r} is not in ALLOWED_CANTERA_MECHANISMS: {sorted(ALLOWED_CANTERA_MECHANISMS)}"
        )
    return clean


def _validate_composition_fractions(fractions: Any, field_name: str) -> dict[str, float]:
    if not isinstance(fractions, dict) or not fractions:
        raise ValueError(f"{field_name} must be a non-empty mapping of species to fractions")
    parsed: dict[str, float] = {}
    total = 0.0
    for species, raw_val in fractions.items():
        if not isinstance(species, str) or not species.strip():
            raise ValueError(f"{field_name} species keys must be non-empty strings")
        val = _finite_number(raw_val, f"{field_name}[{species}]")
        if val < 0.0 or val > 1.0 + CLOSURE_TOLERANCE:
            raise ValueError(f"{field_name}[{species}] must be in [0, 1]")
        key = species.strip()
        if key in parsed:
            raise ValueError(f"{field_name} has duplicate species after stripping: {key!r}")
        if len(key) > 64:
            raise ValueError(f"{field_name} species name too long")
        parsed[key] = val
        total += val
    if abs(total - 1.0) > CLOSURE_TOLERANCE:
        raise ValueError(f"{field_name} must sum to 1.0 within {CLOSURE_TOLERANCE:.1e} (got {total:.9f})")
    return parsed


def _reproducibility_record(kind: str, inputs: dict[str, Any], started: float,
                            backend: str, library_version: Any = None) -> dict[str, Any]:
    """C18: every result carries its reproducibility record — canonical
    inputs + input hash, backend library version (honest 'unknown'
    when the library exposes none), and wall duration."""
    canonical = json.dumps(inputs, sort_keys=True, ensure_ascii=False, default=str)
    return {
        "kind": kind,
        "inputs": inputs,
        "input_sha256": hashlib.sha256(canonical.encode("utf-8")).hexdigest(),
        "backend": backend,
        "library_version": str(library_version) if library_version else "unknown",
        "duration_s": max(0.0, time.perf_counter() - started),
        "recorded_at": datetime.now(timezone.utc).isoformat(),
    }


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
    inlet_streams: list[dict[str, Any]],
    outlet_streams: list[dict[str, Any]],
    heat_duty_w: float = 0.0,
    work_power_w: float = 0.0,
) -> dict[str, Any]:
    """Check steady-state mass (kg/s), species, and enthalpy/energy (W) closure strictly within < 1e-6 relative error."""
    _started = time.perf_counter()
    if not inlet_streams or not outlet_streams:
        raise ValueError("Both inlet_streams and outlet_streams must be non-empty")
    if len(inlet_streams) > 64 or len(outlet_streams) > 64:
        raise ValueError("At most 64 streams per side")

    heat_val = _finite_number(heat_duty_w, "heat_duty_w")
    work_val = _finite_number(work_power_w, "work_power_w")

    parsed_inlets: list[tuple[float, float, dict[str, float] | None]] = []
    parsed_outlets: list[tuple[float, float, dict[str, float] | None]] = []
    any_mass_fractions = False

    for s in inlet_streams:
        m = _finite_number(s.get("mass_flow_kg_s") if isinstance(s, dict) else None, "mass_flow_kg_s")
        h = _finite_number(s.get("enthalpy_j_kg") if isinstance(s, dict) else None, "enthalpy_j_kg")
        if m < 0:
            raise ValueError("mass_flow_kg_s must be non-negative")
        mf = None
        if s.get("mass_fractions") is not None:
            mf = _validate_composition_fractions(s["mass_fractions"], "mass_fractions")
            any_mass_fractions = True
        if s.get("mole_fractions") is not None:
            raise ValueError("mole_fractions are not closure-verified without molar masses; provide mass_fractions")
        parsed_inlets.append((m, h, mf))

    for s in outlet_streams:
        m = _finite_number(s.get("mass_flow_kg_s") if isinstance(s, dict) else None, "mass_flow_kg_s")
        h = _finite_number(s.get("enthalpy_j_kg") if isinstance(s, dict) else None, "enthalpy_j_kg")
        if m < 0:
            raise ValueError("mass_flow_kg_s must be non-negative")
        mf = None
        if s.get("mass_fractions") is not None:
            mf = _validate_composition_fractions(s["mass_fractions"], "mass_fractions")
            any_mass_fractions = True
        if s.get("mole_fractions") is not None:
            raise ValueError("mole_fractions are not closure-verified without molar masses; provide mass_fractions")
        parsed_outlets.append((m, h, mf))

    m_in = sum(m for m, _, _ in parsed_inlets)
    m_out = sum(m for m, _, _ in parsed_outlets)
    if m_in <= 0 or m_out <= 0:
        raise ValueError("Total inlet and outlet mass flow must be positive (zero-flow closure is degenerate)")
    h_in_raw = sum(m * h for m, h, _ in parsed_inlets)
    h_out_raw = sum(m * h for m, h, _ in parsed_outlets)

    mass_residual = abs(m_in - m_out)
    mass_rel = mass_residual / max(abs(m_in), abs(m_out), 1e-12)

    species_max_rel = 0.0
    if any_mass_fractions:
        for m, _, mf in parsed_inlets + parsed_outlets:
            if m > 0.0 and mf is None:
                raise ValueError("All positive-flow streams must provide mass_fractions for species closure")
        all_species: set[str] = set()
        for _, _, mf in parsed_inlets + parsed_outlets:
            if mf:
                all_species.update(mf.keys())
        for sp in sorted(all_species):
            sp_in = sum(m * (mf.get(sp, 0.0) if mf else 0.0) for m, _, mf in parsed_inlets)
            sp_out = sum(m * (mf.get(sp, 0.0) if mf else 0.0) for m, _, mf in parsed_outlets)
            sp_rel = abs(sp_in - sp_out) / max(abs(sp_in), abs(sp_out), 1e-12)
            if sp_rel > species_max_rel:
                species_max_rel = sp_rel
            if sp_rel >= CLOSURE_TOLERANCE:
                raise ValueError(
                    f"Species mass closure failed for {sp!r}: species_rel={sp_rel:.3e} (limit {CLOSURE_TOLERANCE:.1e})"
                )

    # Shift all enthalpies by the outlet-mean datum BEFORE computing energy_residual
    # and duty_scale so large arbitrary enthalpy datums never cause catastrophic cancellation.
    datum = (h_out_raw / m_out) if m_out > 0 else 0.0
    h_in_shifted = sum(m * (h - datum) for m, h, _ in parsed_inlets)
    h_out_shifted = sum(m * (h - datum) for m, h, _ in parsed_outlets)

    # First Law steady-state open system: sum(m_in * (h_in - datum)) + Q_in - W_out = sum(m_out * (h_out - datum))
    energy_in_shifted = h_in_shifted + heat_val - work_val
    energy_residual = abs(energy_in_shifted - h_out_shifted)

    duty_scale = abs(heat_val) + abs(work_val)
    for m, h, _ in parsed_inlets:
        duty_scale += abs(m * (h - datum))
    for m, h, _ in parsed_outlets:
        duty_scale += abs(m * (h - datum))
    energy_rel = energy_residual / max(duty_scale, 1e-12)
    energy_abs_tolerance_w = 1e-6

    closed = mass_rel < CLOSURE_TOLERANCE and (energy_rel < CLOSURE_TOLERANCE or energy_residual <= energy_abs_tolerance_w)
    result = {
        "units": {"mass_flow": "kg/s", "enthalpy": "J/kg", "energy_rate": "W"},
        "mass_in_kg_s": m_in,
        "mass_out_kg_s": m_out,
        "mass_relative_error": mass_rel,
        "energy_in_w": h_in_raw + heat_val - work_val,
        "energy_out_w": h_out_raw,
        "energy_relative_error": energy_rel,
        "energy_residual_w": energy_residual,
        "energy_duty_scale_w": duty_scale,
        "enthalpy_datum_j_kg": datum,
        "species_max_relative_error": species_max_rel,
        "tolerance": CLOSURE_TOLERANCE,
        "closed": closed,
        "reproducibility": _reproducibility_record(
            "balance",
            {"inlet_streams": inlet_streams, "outlet_streams": outlet_streams,
             "heat_duty_w": heat_val, "work_power_w": work_val},
            _started, "analytic"),
    }
    if not closed:
        raise ValueError(
            f"Mass/energy closure failed: mass_rel={mass_rel:.3e}, energy_rel={energy_rel:.3e} (limit {CLOSURE_TOLERANCE:.1e})"
        )
    result["artifact_path"] = _write_run_artifact("balance", result)
    return result


def thermo_flash(
    fluid: str,
    temp_k: float | None = None,
    pressure_pa: float | None = None,
    quality: float | None = None,
) -> dict[str, Any]:
    """Compute SI thermodynamic state via CoolProp (single-phase T,P or two-phase P,Q / T,Q)."""
    _started = time.perf_counter()
    if not isinstance(fluid, str) or not fluid.strip():
        raise ValueError("fluid must be a non-empty string")
    t_val = _finite_number(temp_k, "temp_k") if temp_k is not None else None
    p_val = _finite_number(pressure_pa, "pressure_pa") if pressure_pa is not None else None
    q_val = _finite_number(quality, "quality") if quality is not None else None
    if t_val is not None and t_val <= 0:
        raise ValueError("SI temperature (K) must be strictly positive")
    if p_val is not None and p_val <= 0:
        raise ValueError("SI pressure (Pa) must be strictly positive")
    if q_val is not None and (q_val < 0.0 or q_val > 1.0):
        raise ValueError("Vapor quality must be in [0, 1]")
    if q_val is None:
        if t_val is None or p_val is None:
            raise ValueError("Provide temp_k and pressure_pa (or supply quality in [0, 1] with either)")
        in1_name, in1_val, in2_name, in2_val = "T", t_val, "P", p_val
    elif p_val is not None:
        in1_name, in1_val, in2_name, in2_val = "P", p_val, "Q", q_val
    elif t_val is not None:
        in1_name, in1_val, in2_name, in2_val = "T", t_val, "Q", q_val
    else:
        raise ValueError("Two-phase flash with quality requires either pressure_pa or temp_k")
    try:
        import CoolProp  # type: ignore
        from CoolProp.CoolProp import PropsSI  # type: ignore

        if q_val is not None and p_val is not None:
            t_val = _finite_number(PropsSI("T", in1_name, in1_val, in2_name, in2_val, fluid), "temp_k")
        elif q_val is not None and t_val is not None:
            p_val = _finite_number(PropsSI("P", in1_name, in1_val, in2_name, in2_val, fluid), "pressure_pa")

        phase_idx: float | None = None
        try:
            phase_idx = float(PropsSI("Phase", in1_name, in1_val, in2_name, in2_val, fluid))
        except Exception:
            phase_idx = None
        twophase_idx = getattr(CoolProp, "iphase_twophase", 6)
        is_two_phase = (q_val is not None) or (
            phase_idx is not None and math.isfinite(phase_idx) and int(round(phase_idx)) == int(twophase_idx)
        )

        cp_val: float | None = None
        try:
            cp_val = _finite_number(PropsSI("C", in1_name, in1_val, in2_name, in2_val, fluid), "cp_j_kg_k")
        except Exception as cp_exc:
            if not is_two_phase:
                raise cp_exc

        flash_quality = q_val
        if flash_quality is None and is_two_phase:
            try:
                raw_q = float(PropsSI("Q", in1_name, in1_val, in2_name, in2_val, fluid))
                if math.isfinite(raw_q) and 0.0 <= raw_q <= 1.0:
                    flash_quality = raw_q
            except Exception:
                pass

        result = {
            "backend": "CoolProp",
            "fluid": fluid,
            "temp_k": t_val,
            "pressure_pa": p_val,
            "two_phase": is_two_phase,
            **({"quality": flash_quality} if flash_quality is not None else {}),
            "density_kg_m3": _finite_number(PropsSI("D", in1_name, in1_val, in2_name, in2_val, fluid), "density_kg_m3"),
            "enthalpy_j_kg": _finite_number(PropsSI("H", in1_name, in1_val, in2_name, in2_val, fluid), "enthalpy_j_kg"),
            "entropy_j_kg_k": _finite_number(PropsSI("S", in1_name, in1_val, in2_name, in2_val, fluid), "entropy_j_kg_k"),
            "cp_j_kg_k": cp_val,
            "reproducibility": _reproducibility_record(
                "flash",
                {"fluid": fluid, "temp_k": t_val, "pressure_pa": p_val, **({"quality": q_val} if q_val is not None else {})},
                _started, "CoolProp", getattr(CoolProp, "__version__", None)),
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
    _started = time.perf_counter()
    clean_mechanism = _validate_mechanism_name(mechanism)
    if not isinstance(composition, str) or not composition.strip():
        raise ValueError("composition must be a non-empty string")
    t_val = _finite_number(temp_k, "temp_k")
    p_val = _finite_number(pressure_pa, "pressure_pa")
    end_t = _finite_number(end_time_s, "end_time_s")
    if t_val <= 0 or p_val <= 0 or end_t <= 0:
        raise ValueError("temp_k, pressure_pa, and end_time_s must be positive SI values")
    try:
        import cantera as ct  # type: ignore
    except ImportError as exc:
        raise RuntimeError("Cantera is required for reactor_ignition_delay; install requirements.txt") from exc

    gas = ct.Solution(clean_mechanism)
    gas.TPX = t_val, p_val, composition
    try:
        reactor = ct.IdealGasConstPressureReactor(gas, clone=True)
    except TypeError:
        reactor = ct.IdealGasConstPressureReactor(gas)
    sim = ct.ReactorNet([reactor])
    t_peak = 0.0
    max_dtemp_dt = 0.0
    prev_t = float(reactor.phase.T)
    prev_time = 0.0
    final_temp = prev_t
    steps = 0
    while sim.time < end_t:
        steps += 1
        if steps > MAX_REACTOR_STEPS:
            raise RuntimeError(f"[REACTOR_STALLED] Reactor integration exceeded {MAX_REACTOR_STEPS} solver steps")
        t_now = sim.step()
        if t_now <= prev_time + 1e-18:
            raise RuntimeError("[REACTOR_STALLED] Reactor integrator failed to advance simulation time")
        dt = t_now - prev_time
        reactor_temp = float(reactor.phase.T)
        d_temp_dt = (reactor_temp - prev_t) / dt
        if t_now > end_t:
            frac = (end_t - prev_time) / dt
            final_temp = prev_t + frac * (reactor_temp - prev_t)
            if d_temp_dt > max_dtemp_dt:
                max_dtemp_dt = d_temp_dt
                t_peak = end_t
            prev_t = final_temp
            prev_time = end_t
            break
        if d_temp_dt > max_dtemp_dt:
            max_dtemp_dt = d_temp_dt
            t_peak = t_now
        prev_t = reactor_temp
        prev_time = t_now
        final_temp = reactor_temp

    ignited = bool(max_dtemp_dt > 100.0 or (final_temp - t_val) >= 200.0)
    result = {
        "backend": "Cantera",
        "mechanism": clean_mechanism,
        "initial_temp_k": t_val,
        "pressure_pa": p_val,
        "final_temp_k": final_temp,
        "ignition_delay_s": float(t_peak) if ignited else None,
        "ignited": ignited,
        "max_dtemp_dt_k_s": float(max_dtemp_dt),
        "reproducibility": _reproducibility_record(
            "reactor",
            {"mechanism": clean_mechanism, "composition": composition,
             "temp_k": t_val, "pressure_pa": p_val, "end_time_s": end_t,
             "mechanism_name_sha256": hashlib.sha256(clean_mechanism.encode("utf-8")).hexdigest(),
             "integration_steps": steps},
            _started, "Cantera", getattr(ct, "__version__", None)),
    }
    result["artifact_path"] = _write_run_artifact("reactor", result)
    return result


def chemical_identifiers(query: str) -> dict[str, Any]:
    """Lookup CAS, MW (kg/mol), boiling point (K), and critical constants via chemicals/thermo."""
    _started = time.perf_counter()
    if not isinstance(query, str) or not query.strip():
        raise ValueError("query must be a non-empty string")
    try:
        import chemicals as _chemicals  # type: ignore
        from chemicals import CAS_from_any, MW, Tb, Tc, Pc  # type: ignore
    except ImportError as exc:
        raise RuntimeError("chemicals package is required; install requirements.txt") from exc

    clean_query = query.strip()
    cas = CAS_from_any(clean_query)
    if not cas:
        raise ValueError(f"Unknown chemical identifier: {query}")

    def _opt_finite(val: Any) -> float | None:
        if val is None or isinstance(val, bool):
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
        "reproducibility": _reproducibility_record(
            "chemical", {"query": clean_query, "cas": cas},
            _started, "chemicals", getattr(_chemicals, "__version__", None)),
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
