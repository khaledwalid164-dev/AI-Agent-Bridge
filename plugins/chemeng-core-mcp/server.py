"""Zero-cost Chemical & Process Engineering MCP server (SI units, mass/energy closure < 1e-6)."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import logging
import math
import multiprocessing
import os
import queue
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

logger = logging.getLogger(__name__)


def _load_physics_grader():
    grader_path = Path(__file__).resolve().parent / "chemeng_physics_grader.py"
    spec = importlib.util.spec_from_file_location("chemeng_physics_grader", grader_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Failed to load physics grader from {grader_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_PHYSICS_GRADER = _load_physics_grader()


def _default_runs_dir() -> Path:
    env_dir = os.environ.get("CHEMENG_RUNS_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    if os.name == "nt":
        legacy = Path(r"E:\AI-Workspace\chemeng-runs")
        if legacy.exists():
            return legacy
    return Path.home() / ".chemeng-core-mcp" / "runs"


RUNS_DIR = _default_runs_dir()
CLOSURE_TOLERANCE = 1e-6
MAX_REACTOR_STEPS = 100_000
MAX_REACTOR_END_TIME_S = 1_000.0
MAX_REACTOR_WALL_SECONDS = 30.0
MAX_COMPOSITION_SPECIES = 128

ALLOWED_CANTERA_MECHANISMS: frozenset[str] = frozenset(
    {
        "h2o2.yaml",
        "gri30.yaml",
        "air.yaml",
        "methane.yaml",
        "nDodecane_Reitz.yaml",
        "nasa_gas.yaml",
    }
)


def _finite_number(value: Any, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a finite number")
    parsed = float(value)
    if not math.isfinite(parsed):
        raise ValueError(f"{name} must be a finite number")
    return parsed


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in value)


def _validate_mechanism_name(mechanism: Any) -> str:
    if not isinstance(mechanism, str) or not mechanism.strip():
        raise ValueError("mechanism must be a non-empty string")
    if _has_control_chars(mechanism):
        raise ValueError("mechanism must not contain control characters")
    clean = mechanism.strip()
    if (
        "/" in clean
        or "\\" in clean
        or ".." in clean
        or ":" in clean
        or Path(clean).is_absolute()
        or Path(clean).name != clean
    ):
        raise ValueError(f"Invalid mechanism name (path traversal rejected): {mechanism!r}")
    if clean not in ALLOWED_CANTERA_MECHANISMS:
        raise ValueError(
            f"Mechanism {clean!r} is not in ALLOWED_CANTERA_MECHANISMS: "
            f"{sorted(ALLOWED_CANTERA_MECHANISMS)}"
        )
    return clean


def _verify_mechanism_path_confined(clean_mechanism: str, cantera_mod: Any) -> None:
    """Reject symlink/path escapes or missing canonical roots for Cantera mechanisms."""
    allowed_dirs: list[Path] = []
    get_dirs = getattr(cantera_mod, "get_data_directories", None)
    if callable(get_dirs):
        try:
            for d in get_dirs():
                if isinstance(d, (str, os.PathLike)):
                    try:
                        resolved_root = Path(d).resolve(strict=True)
                    except (OSError, RuntimeError):
                        continue
                    if resolved_root.is_dir():
                        allowed_dirs.append(resolved_root)
        except Exception as exc:
            logger.debug("Ignoring Cantera get_data_directories error: %s", exc)
    ct_file = getattr(cantera_mod, "__file__", None)
    if isinstance(ct_file, (str, os.PathLike)):
        try:
            pkg_data = (Path(ct_file).resolve(strict=True).parent / "data").resolve(
                strict=True
            )
            if pkg_data.is_dir():
                allowed_dirs.append(pkg_data)
        except (OSError, RuntimeError) as exc:
            logger.debug("Ignoring Cantera package data dir error: %s", exc)

    if not allowed_dirs:
        raise ValueError(
            "Cantera data directories unavailable; cannot verify mechanism path confinement"
        )
    for base in allowed_dirs:
        candidate = base / clean_mechanism
        if candidate.is_symlink() or candidate.exists():
            try:
                resolved = candidate.resolve(strict=True)
                parent_resolved = resolved.parent.resolve(strict=True)
            except (OSError, RuntimeError) as exc:
                raise ValueError(
                    f"Mechanism path cannot be resolved safely: {clean_mechanism!r}"
                ) from exc
            if (
                not resolved.is_file()
                or not parent_resolved.is_dir()
                or not any(resolved.is_relative_to(root) for root in allowed_dirs)
                or not any(parent_resolved.is_relative_to(root) for root in allowed_dirs)
            ):
                raise ValueError(
                    f"Mechanism path escapes allowed Cantera directories: {clean_mechanism!r}"
                )


def _validate_composition_fractions(
    fractions: Any,
    field_name: str,
    allowed_species: set[str] | frozenset[str] | None = None,
) -> dict[str, float]:
    if not isinstance(fractions, dict) or not fractions:
        raise ValueError(f"{field_name} must be a non-empty mapping of species to fractions")
    if len(fractions) > MAX_COMPOSITION_SPECIES:
        raise ValueError(
            f"{field_name} must contain at most {MAX_COMPOSITION_SPECIES} species entries"
        )
    parsed: dict[str, float] = {}
    values: list[float] = []
    for species, raw_val in fractions.items():
        if not isinstance(species, str) or not species.strip() or _has_control_chars(species):
            raise ValueError(f"{field_name} species keys must be non-empty clean strings")
        val = _finite_number(raw_val, f"{field_name}[{species}]")
        if val < 0.0 or val > 1.0 + CLOSURE_TOLERANCE:
            raise ValueError(f"{field_name}[{species}] must be in [0, 1]")
        key = species.strip()
        if key in parsed:
            raise ValueError(f"{field_name} has duplicate species after stripping: {key!r}")
        if len(key) > 64:
            raise ValueError(f"{field_name} species name too long")
        if allowed_species is not None and key not in allowed_species:
            raise ValueError(f"{field_name} contains unexpected species {key!r}")
        parsed[key] = val
        values.append(val)
    total = math.fsum(values)
    if abs(total - 1.0) > CLOSURE_TOLERANCE:
        raise ValueError(
            f"{field_name} must sum to 1.0 within {CLOSURE_TOLERANCE:.1e} (got {total:.9f})"
        )
    return parsed


def _reproducibility_record(
    kind: str, inputs: dict[str, Any], started: float, backend: str, library_version: Any = None
) -> dict[str, Any]:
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
        handle.write(json.dumps(payload, indent=2, allow_nan=False))
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, out)
    return str(out)


def verify_mass_energy_balance(
    inlet_streams: list[dict[str, Any]],
    outlet_streams: list[dict[str, Any]],
    heat_duty_w: float = 0.0,
    work_power_w: float = 0.0,
    allowed_species: list[str] | set[str] | None = None,
) -> dict[str, Any]:
    """Check steady-state mass (kg/s), species, and enthalpy/energy (W) closure
    strictly within < 1e-6 relative error."""
    _started = time.perf_counter()
    if not isinstance(inlet_streams, (list, tuple)) or not isinstance(
        outlet_streams, (list, tuple)
    ):
        raise ValueError("inlet_streams and outlet_streams must be lists of stream mappings")
    if not inlet_streams or not outlet_streams:
        raise ValueError("Both inlet_streams and outlet_streams must be non-empty")
    if len(inlet_streams) > 64 or len(outlet_streams) > 64:
        raise ValueError("At most 64 streams per side")

    species_allowset: frozenset[str] | None = None
    if allowed_species is not None:
        if not isinstance(allowed_species, (list, tuple, set, frozenset)) or not allowed_species:
            raise ValueError("allowed_species must be a non-empty collection of species names")
        species_allowset = frozenset(
            str(s).strip() for s in allowed_species if isinstance(s, str) and s.strip()
        )
        if len(species_allowset) != len(allowed_species):
            raise ValueError("allowed_species entries must be non-empty strings")

    heat_val = _finite_number(heat_duty_w, "heat_duty_w")
    work_val = _finite_number(work_power_w, "work_power_w")

    parsed_inlets: list[tuple[float, float, dict[str, float] | None]] = []
    parsed_outlets: list[tuple[float, float, dict[str, float] | None]] = []
    any_mass_fractions = False

    for s in inlet_streams:
        m = _finite_number(
            s.get("mass_flow_kg_s") if isinstance(s, dict) else None, "mass_flow_kg_s"
        )
        h = _finite_number(s.get("enthalpy_j_kg") if isinstance(s, dict) else None, "enthalpy_j_kg")
        if m < 0:
            raise ValueError("mass_flow_kg_s must be non-negative")
        mf = None
        if s.get("mass_fractions") is not None:
            mf = _validate_composition_fractions(
                s["mass_fractions"], "mass_fractions", species_allowset
            )
            any_mass_fractions = True
        if s.get("mole_fractions") is not None:
            raise ValueError(
                "mole_fractions are not closure-verified without molar masses; "
                "provide mass_fractions"
            )
        parsed_inlets.append((m, h, mf))

    for s in outlet_streams:
        m = _finite_number(
            s.get("mass_flow_kg_s") if isinstance(s, dict) else None, "mass_flow_kg_s"
        )
        h = _finite_number(s.get("enthalpy_j_kg") if isinstance(s, dict) else None, "enthalpy_j_kg")
        if m < 0:
            raise ValueError("mass_flow_kg_s must be non-negative")
        mf = None
        if s.get("mass_fractions") is not None:
            mf = _validate_composition_fractions(
                s["mass_fractions"], "mass_fractions", species_allowset
            )
            any_mass_fractions = True
        if s.get("mole_fractions") is not None:
            raise ValueError(
                "mole_fractions are not closure-verified without molar masses; "
                "provide mass_fractions"
            )
        parsed_outlets.append((m, h, mf))

    m_in = math.fsum(m for m, _, _ in parsed_inlets)
    m_out = math.fsum(m for m, _, _ in parsed_outlets)
    if not (math.isfinite(m_in) and math.isfinite(m_out)):
        raise ValueError("Total mass flow overflowed finite range")
    if m_in <= 0 or m_out <= 0:
        raise ValueError(
            "Total inlet and outlet mass flow must be positive (zero-flow closure is degenerate)"
        )

    mass_residual = abs(m_in - m_out)
    mass_rel = mass_residual / max(abs(m_in), abs(m_out), 1e-12)

    species_max_rel = 0.0
    if any_mass_fractions:
        for m, _, mf in parsed_inlets + parsed_outlets:
            if m > 0.0 and mf is None:
                raise ValueError(
                    "All positive-flow streams must provide mass_fractions for species closure"
                )
        all_species: set[str] = set()
        for _, _, mf in parsed_inlets + parsed_outlets:
            if mf:
                all_species.update(mf.keys())
        for sp in sorted(all_species):
            sp_in = math.fsum(m * (mf.get(sp, 0.0) if mf else 0.0) for m, _, mf in parsed_inlets)
            sp_out = math.fsum(m * (mf.get(sp, 0.0) if mf else 0.0) for m, _, mf in parsed_outlets)
            sp_rel = abs(sp_in - sp_out) / max(abs(sp_in), abs(sp_out), 1e-12)
            if sp_rel > species_max_rel:
                species_max_rel = sp_rel
            if sp_rel >= CLOSURE_TOLERANCE:
                raise ValueError(
                    f"Species mass closure failed for {sp!r}: species_rel={sp_rel:.3e} "
                    f"(limit {CLOSURE_TOLERANCE:.1e})"
                )

    # Shift all enthalpies by the outlet-mean datum computed around a local anchor
    # BEFORE computing energy_residual and duty_scale so huge enthalpy datums never
    # suffer catastrophic cancellation.
    h_ref = next(h for m, h, _ in parsed_outlets if m > 0.0)
    h_out_deltas = [m * (h - h_ref) for m, h, _ in parsed_outlets]
    if not all(math.isfinite(x) for x in h_out_deltas):
        raise ValueError("Outlet enthalpy terms overflowed finite range")
    datum = h_ref + (math.fsum(h_out_deltas) / m_out)
    if not math.isfinite(datum):
        raise ValueError("Enthalpy datum overflowed finite range")

    in_shifted_terms = [m * (h - datum) for m, h, _ in parsed_inlets]
    out_shifted_terms = [m * (h - datum) for m, h, _ in parsed_outlets]
    if not (
        all(math.isfinite(x) for x in in_shifted_terms)
        and all(math.isfinite(x) for x in out_shifted_terms)
    ):
        raise ValueError("Shifted enthalpy terms overflowed finite range")

    h_in_shifted = math.fsum(in_shifted_terms)
    h_out_shifted = math.fsum(out_shifted_terms)

    # First Law steady-state open system:
    # sum(m_in * (h_in - datum)) + Q_in - W_out = sum(m_out * (h_out - datum))
    energy_in_shifted = math.fsum((h_in_shifted, heat_val, -work_val))
    energy_residual = abs(energy_in_shifted - h_out_shifted)

    duty_scale = math.fsum(
        [abs(heat_val), abs(work_val)]
        + [abs(x) for x in in_shifted_terms]
        + [abs(x) for x in out_shifted_terms]
    )
    if not (math.isfinite(energy_residual) and math.isfinite(duty_scale)):
        raise ValueError("Energy balance computation overflowed finite range")
    energy_rel = energy_residual / max(duty_scale, 1e-12)

    raw_in_terms = [m * h for m, h, _ in parsed_inlets]
    raw_out_terms = [m * h for m, h, _ in parsed_outlets]
    h_in_raw = (
        math.fsum(raw_in_terms) if all(math.isfinite(x) for x in raw_in_terms) else float("nan")
    )
    h_out_raw = (
        math.fsum(raw_out_terms) if all(math.isfinite(x) for x in raw_out_terms) else float("nan")
    )
    energy_in_reported = (
        math.fsum((h_in_raw, heat_val, -work_val)) if math.isfinite(h_in_raw) else None
    )
    energy_out_reported = h_out_raw if math.isfinite(h_out_raw) else None

    closed = mass_rel < CLOSURE_TOLERANCE and energy_rel < CLOSURE_TOLERANCE
    result = {
        "units": {"mass_flow": "kg/s", "enthalpy": "J/kg", "energy_rate": "W"},
        "mass_in_kg_s": m_in,
        "mass_out_kg_s": m_out,
        "mass_relative_error": mass_rel,
        "energy_in_w": energy_in_reported,
        "energy_out_w": energy_out_reported,
        "energy_relative_error": energy_rel,
        "energy_residual_w": energy_residual,
        "energy_duty_scale_w": duty_scale,
        "enthalpy_datum_j_kg": datum,
        "species_max_relative_error": species_max_rel,
        "tolerance": CLOSURE_TOLERANCE,
        "closed": closed,
        "reproducibility": _reproducibility_record(
            "balance",
            {
                "inlet_streams": inlet_streams,
                "outlet_streams": outlet_streams,
                "heat_duty_w": heat_val,
                "work_power_w": work_val,
            },
            _started,
            "analytic",
        ),
    }
    if not closed:
        raise ValueError(
            f"Mass/energy closure failed: mass_rel={mass_rel:.3e}, energy_rel={energy_rel:.3e} "
            f"(limit {CLOSURE_TOLERANCE:.1e})"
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
    if (
        not isinstance(fluid, str)
        or not fluid.strip()
        or _has_control_chars(fluid)
        or len(fluid.strip()) > 128
    ):
        raise ValueError("fluid must be a clean non-empty string (<= 128 chars)")
    t_val = _finite_number(temp_k, "temp_k") if temp_k is not None else None
    p_val = _finite_number(pressure_pa, "pressure_pa") if pressure_pa is not None else None
    q_val = _finite_number(quality, "quality") if quality is not None else None
    if t_val is not None and t_val <= 0:
        raise ValueError("SI temperature (K) must be strictly positive")
    if p_val is not None and p_val <= 0:
        raise ValueError("SI pressure (Pa) must be strictly positive")
    if q_val is not None and (q_val < 0.0 or q_val > 1.0):
        raise ValueError("Vapor quality must be in [0, 1]")
    if q_val is not None and t_val is not None and p_val is not None:
        raise ValueError(
            "Over-specified flash: provide (temp_k, pressure_pa) or (quality with one of them)"
        )
    if q_val is None:
        if t_val is None or p_val is None:
            raise ValueError(
                "Provide temp_k and pressure_pa (or supply quality in [0, 1] with either)"
            )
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
            t_val = _finite_number(
                PropsSI("T", in1_name, in1_val, in2_name, in2_val, fluid), "temp_k"
            )
        elif q_val is not None and t_val is not None:
            p_val = _finite_number(
                PropsSI("P", in1_name, in1_val, in2_name, in2_val, fluid), "pressure_pa"
            )

        phase_idx: float | None = None
        try:
            phase_idx = float(PropsSI("Phase", in1_name, in1_val, in2_name, in2_val, fluid))
        except Exception:
            phase_idx = None
        twophase_idx = getattr(CoolProp, "iphase_twophase", 6)
        is_two_phase = (q_val is not None) or (
            phase_idx is not None
            and math.isfinite(phase_idx)
            and int(round(phase_idx)) == int(twophase_idx)
        )

        cp_val: float | None = None
        try:
            cp_val = _finite_number(
                PropsSI("C", in1_name, in1_val, in2_name, in2_val, fluid), "cp_j_kg_k"
            )
        except Exception as cp_exc:
            if not is_two_phase:
                raise cp_exc

        flash_quality = q_val
        if flash_quality is None and is_two_phase:
            try:
                raw_q = float(PropsSI("Q", in1_name, in1_val, in2_name, in2_val, fluid))
                if math.isfinite(raw_q) and 0.0 <= raw_q <= 1.0:
                    flash_quality = raw_q
            except Exception as exc:
                logger.debug("Unable to query two-phase quality for %s: %s", fluid, exc)

        density_val = _finite_number(
            PropsSI("D", in1_name, in1_val, in2_name, in2_val, fluid), "density_kg_m3"
        )
        if density_val <= 0.0:
            raise ValueError("Computed density_kg_m3 must be strictly positive")
        result = {
            "backend": "CoolProp",
            "fluid": fluid,
            "temp_k": t_val,
            "pressure_pa": p_val,
            "two_phase": is_two_phase,
            **({"quality": flash_quality} if flash_quality is not None else {}),
            "density_kg_m3": density_val,
            "enthalpy_j_kg": _finite_number(
                PropsSI("H", in1_name, in1_val, in2_name, in2_val, fluid), "enthalpy_j_kg"
            ),
            "entropy_j_kg_k": _finite_number(
                PropsSI("S", in1_name, in1_val, in2_name, in2_val, fluid), "entropy_j_kg_k"
            ),
            "cp_j_kg_k": cp_val,
            "reproducibility": _reproducibility_record(
                "flash",
                {
                    "fluid": fluid,
                    "temp_k": t_val,
                    "pressure_pa": p_val,
                    **({"quality": q_val} if q_val is not None else {}),
                },
                _started,
                "CoolProp",
                getattr(CoolProp, "__version__", None),
            ),
        }
    except ImportError as exc:
        raise RuntimeError(
            "CoolProp is required for live thermo_flash calculations; install requirements.txt"
        ) from exc
    except Exception as exc:
        raise RuntimeError(f"[FLASH_FAILED] {exc}") from exc
    result["artifact_path"] = _write_run_artifact("flash", result)
    return result


def _cantera_ignition_worker(
    clean_mechanism: str,
    t_val: float,
    p_val: float,
    composition: str,
    end_t: float,
    max_steps: int,
    out_queue: Any,
) -> None:
    """Isolated Cantera ODE integration worker safe for multiprocessing spawn."""
    try:
        import cantera as ct  # type: ignore

        _verify_mechanism_path_confined(clean_mechanism, ct)
        gas = ct.Solution(clean_mechanism)
        gas.TPX = t_val, p_val, composition
        try:
            reactor = ct.IdealGasConstPressureReactor(gas, clone=True)
        except TypeError:
            reactor = ct.IdealGasConstPressureReactor(gas)
        sim = ct.ReactorNet([reactor])
        min_progress = min(1e-24, end_t * 1e-15)
        t_peak = 0.0
        max_dtemp_dt = 0.0
        prev_t = _finite_number(float(reactor.phase.T), "reactor_temp_k")
        prev_time = 0.0
        final_temp = prev_t
        steps = 0
        while _finite_number(float(sim.time), "sim_time_s") < end_t:
            steps += 1
            if steps > max_steps:
                raise RuntimeError(
                    "[REACTOR_STALLED] Reactor integration exceeded "
                    f"{max_steps} solver steps"
                )
            t_now = _finite_number(sim.step(), "sim_time_s")
            if t_now <= prev_time + min_progress:
                raise RuntimeError(
                    "[REACTOR_STALLED] Reactor integrator failed to advance simulation time"
                )
            dt = t_now - prev_time
            reactor_temp = _finite_number(float(reactor.phase.T), "reactor_temp_k")
            if reactor_temp <= 0.0:
                raise RuntimeError(
                    "[REACTOR_INVALID_STATE] Reactor temperature became non-positive"
                )
            d_temp_dt = (reactor_temp - prev_t) / dt
            if not math.isfinite(d_temp_dt):
                raise RuntimeError("[REACTOR_INVALID_STATE] Non-finite dT/dt encountered")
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

        out_queue.put(
            (
                "ok",
                {
                    "t_peak": t_peak,
                    "max_dtemp_dt": max_dtemp_dt,
                    "prev_time": prev_time,
                    "final_temp": final_temp,
                    "steps": steps,
                    "ct_version": getattr(ct, "__version__", None),
                },
            )
        )
    except Exception as exc:
        out_queue.put(("err", type(exc).__name__, str(exc)))


def _drain_and_close_queue(out_queue: Any, cancel_join: bool = False) -> None:
    try:
        while True:
            try:
                out_queue.get_nowait()
            except queue.Empty:
                break
            except Exception as exc:
                logger.debug("Ignoring queue drain error: %s", exc)
                break
    finally:
        if cancel_join:
            cancel_fn = getattr(out_queue, "cancel_join_thread", None)
            if callable(cancel_fn):
                cancel_fn()
        close_fn = getattr(out_queue, "close", None)
        if callable(close_fn):
            close_fn()
        if not cancel_join:
            join_fn = getattr(out_queue, "join_thread", None)
            if callable(join_fn):
                join_fn()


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
    if (
        not isinstance(composition, str)
        or not composition.strip()
        or _has_control_chars(composition)
        or len(composition.strip()) > 4096
    ):
        raise ValueError("composition must be a clean non-empty string (<= 4096 chars)")
    t_val = _finite_number(temp_k, "temp_k")
    p_val = _finite_number(pressure_pa, "pressure_pa")
    end_t = _finite_number(end_time_s, "end_time_s")
    if t_val <= 0 or p_val <= 0 or end_t <= 0:
        raise ValueError("temp_k, pressure_pa, and end_time_s must be positive SI values")
    if end_t > MAX_REACTOR_END_TIME_S:
        raise ValueError(f"end_time_s must be <= {MAX_REACTOR_END_TIME_S:g} s")
    wall_budget = _finite_number(MAX_REACTOR_WALL_SECONDS, "MAX_REACTOR_WALL_SECONDS")
    if wall_budget <= 0.0:
        raise ValueError("MAX_REACTOR_WALL_SECONDS must be strictly positive")
    try:
        import cantera as ct  # type: ignore
    except ImportError as exc:
        raise RuntimeError(
            "Cantera is required for reactor_ignition_delay; install requirements.txt"
        ) from exc

    _verify_mechanism_path_confined(clean_mechanism, ct)
    deadline = _started + wall_budget
    mp_ctx = multiprocessing.get_context("spawn")
    out_queue = mp_ctx.Queue(maxsize=1)
    proc = mp_ctx.Process(
        target=_cantera_ignition_worker,
        args=(
            clean_mechanism,
            t_val,
            p_val,
            composition,
            end_t,
            MAX_REACTOR_STEPS,
            out_queue,
        ),
        daemon=True,
    )
    timed_out = False
    payload: Any = None
    try:
        proc.start()
        remaining = max(0.001, deadline - time.perf_counter())
        proc.join(remaining)
        if proc.is_alive():
            timed_out = True
            proc.terminate()
            proc.join(1.0)
            if proc.is_alive():
                proc.kill()
                proc.join(1.0)
            raise RuntimeError(
                f"[REACTOR_TIMEOUT] Reactor integration exceeded {wall_budget:g}s wall-clock limit"
            )
        try:
            payload = out_queue.get_nowait()
        except queue.Empty as exc:
            exit_code = proc.exitcode
            raise RuntimeError(
                f"[REACTOR_CRASHED] Reactor worker exited without result (exitcode={exit_code})"
            ) from exc
    finally:
        if proc.pid is not None and proc.is_alive():
            proc.kill()
            proc.join(1.0)
        _drain_and_close_queue(out_queue, cancel_join=timed_out)
        if proc.pid is not None:
            proc.close()

    if not isinstance(payload, tuple) or not payload:
        raise RuntimeError("[REACTOR_INVALID_STATE] Malformed worker response")
    if payload[0] == "err":
        exc_name = payload[1] if len(payload) > 1 else "RuntimeError"
        exc_msg = payload[2] if len(payload) > 2 else "Reactor integration failed"
        if exc_name == "ValueError":
            raise ValueError(exc_msg)
        raise RuntimeError(exc_msg)
    if payload[0] != "ok" or len(payload) < 2 or not isinstance(payload[1], dict):
        raise RuntimeError("[REACTOR_INVALID_STATE] Malformed worker result payload")

    worker_out = payload[1]
    t_peak = float(worker_out["t_peak"])
    max_dtemp_dt = float(worker_out["max_dtemp_dt"])
    prev_time = float(worker_out["prev_time"])
    final_temp = float(worker_out["final_temp"])
    steps = int(worker_out["steps"])
    ct_version = worker_out.get("ct_version") or getattr(ct, "__version__", None)

    ignited = bool(max_dtemp_dt > 100.0 or (final_temp - t_val) >= 200.0)
    result = {
        "backend": "Cantera",
        "mechanism": clean_mechanism,
        "initial_temp_k": t_val,
        "pressure_pa": p_val,
        "final_time_s": prev_time,
        "final_temp_k": final_temp,
        "ignition_delay_s": float(min(t_peak, end_t)) if ignited else None,
        "ignited": ignited,
        "max_dtemp_dt_k_s": float(max_dtemp_dt),
        "reproducibility": _reproducibility_record(
            "reactor",
            {
                "mechanism": clean_mechanism,
                "composition": composition,
                "temp_k": t_val,
                "pressure_pa": p_val,
                "end_time_s": end_t,
                "mechanism_name_sha256": hashlib.sha256(
                    clean_mechanism.encode("utf-8")
                ).hexdigest(),
                "integration_steps": steps,
            },
            _started,
            "Cantera",
            ct_version,
        ),
    }
    result["artifact_path"] = _write_run_artifact("reactor", result)
    return result


def chemical_identifiers(query: str) -> dict[str, Any]:
    """Lookup CAS, MW (kg/mol), boiling point (K), and critical constants via chemicals/thermo."""
    _started = time.perf_counter()
    if (
        not isinstance(query, str)
        or not query.strip()
        or _has_control_chars(query)
        or len(query.strip()) > 256
    ):
        raise ValueError("query must be a clean non-empty string (<= 256 chars)")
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
            "chemical",
            {"query": clean_query, "cas": cas},
            _started,
            "chemicals",
            getattr(_chemicals, "__version__", None),
        ),
    }
    result["artifact_path"] = _write_run_artifact("chemical", result)
    return result


def _with_resolved_hx_pressure(stream: Any, is_inlet: bool) -> Any:
    """Resolve pressure_in_pa / pressure_out_pa onto pressure_pa for passive HX pressure check."""
    if not isinstance(stream, dict):
        return stream
    p_key = "pressure_in_pa" if is_inlet else "pressure_out_pa"
    p_edge = stream.get(p_key)
    if p_edge is None:
        return stream
    p_base = stream.get("pressure_pa")
    if p_base is not None:
        p_base_val = _finite_number(p_base, "pressure_pa")
        if p_base_val <= 0.0:
            raise ValueError("pressure_pa must be strictly positive (Pa)")
    copied = dict(stream)
    copied["pressure_pa"] = p_edge
    return copied


def verify_heat_exchanger_2nd_law(
    hot_in: dict[str, Any],
    hot_out: dict[str, Any],
    cold_in: dict[str, Any],
    cold_out: dict[str, Any],
    arrangement: str = "counter-current",
    min_approach_k: float = 0.0,
    heat_loss_w: float = 0.0,
    ambient_temp_k: float = 298.15,
    tolerance: float = CLOSURE_TOLERANCE,
    entropy_tolerance_w_k: float = CLOSURE_TOLERANCE,
) -> dict[str, Any]:
    """Verify a steady-state heat exchanger against First-Law, temperature-cross,
    and Second-Law entropy bounds.

    Uses the incompressible / isobaric approximation (m * cp * ln(T_out / T_in)) by default
    when explicit entropy_j_kg_k values are absent, or includes the compressible ideal-gas
    pressure-change term (-m * R_s * ln(P_out / P_in)) when r_specific_j_kg_k and inlet/outlet
    pressures are provided on a stream.
    """
    _started = time.perf_counter()
    checked = _PHYSICS_GRADER.grade_heat_exchanger_physics(
        hot_in=_with_resolved_hx_pressure(hot_in, True),
        hot_out=_with_resolved_hx_pressure(hot_out, False),
        cold_in=_with_resolved_hx_pressure(cold_in, True),
        cold_out=_with_resolved_hx_pressure(cold_out, False),
        arrangement=arrangement,
        min_approach_k=min_approach_k,
        heat_loss_w=heat_loss_w,
        ambient_temp_k=ambient_temp_k,
        tolerance=tolerance,
        entropy_tolerance_w_k=entropy_tolerance_w_k,
    )
    checked["reproducibility"] = _reproducibility_record(
        "heat_exchanger_2nd_law",
        {
            "hot_in": hot_in,
            "hot_out": hot_out,
            "cold_in": cold_in,
            "cold_out": cold_out,
            "arrangement": arrangement,
            "min_approach_k": min_approach_k,
            "heat_loss_w": heat_loss_w,
            "ambient_temp_k": ambient_temp_k,
            "tolerance": tolerance,
            "entropy_tolerance_w_k": entropy_tolerance_w_k,
        },
        _started,
        "analytic-2nd-law",
    )
    checked["artifact_path"] = _write_run_artifact("hx2ndlaw", checked)
    return checked


def verify_carnot_bound(
    t_hot_k: float,
    t_cold_k: float,
    actual: float,
    mode: str = "engine",
    tolerance: float = CLOSURE_TOLERANCE,
) -> dict[str, Any]:
    """Verify heat-engine thermal efficiency or refrigerator/heat-pump COP
    against the Carnot bound."""
    _started = time.perf_counter()
    tol = _finite_number(tolerance, "tolerance")
    if tol < 0.0 or tol >= 1.0:
        raise ValueError("tolerance must be in [0, 1)")
    checked = _PHYSICS_GRADER.verify_carnot_bound(
        t_hot_k=t_hot_k,
        t_cold_k=t_cold_k,
        actual=actual,
        mode=mode,
        tolerance=tol,
    )
    checked["reproducibility"] = _reproducibility_record(
        "carnot_bound",
        {
            "t_hot_k": t_hot_k,
            "t_cold_k": t_cold_k,
            "actual": actual,
            "mode": mode,
            "tolerance": tolerance,
        },
        _started,
        "analytic-carnot",
    )
    checked["artifact_path"] = _write_run_artifact("carnot", checked)
    return checked


def build_mcp_server():
    from fastmcp import FastMCP  # type: ignore

    mcp = FastMCP("chemeng-core-mcp")
    mcp.tool()(thermo_flash)
    mcp.tool()(reactor_ignition_delay)
    mcp.tool()(chemical_identifiers)
    mcp.tool()(verify_mass_energy_balance)
    mcp.tool()(verify_heat_exchanger_2nd_law)
    mcp.tool()(verify_carnot_bound)
    return mcp


if __name__ == "__main__":
    build_mcp_server().run()
