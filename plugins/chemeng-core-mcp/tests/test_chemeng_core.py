import importlib.util
import queue
import shutil
import sys
import tempfile
import time as _time
import types
import unittest
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parents[1]
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))
TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))
import server as SERVER  # noqa: E402


def _slow_spawn_worker(
    clean_mechanism, t_val, p_val, composition, end_t, max_steps, out_queue
):
    _time.sleep(5.0)
    out_queue.put(("ok", {"steps": 0}))


class ChemEngClosureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="chemeng-test-"))
        SERVER.RUNS_DIR = self.tmp

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_mass_energy_balance_closes_within_tolerance(self):
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 420000.0}],
            outlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 520000.0}],
            heat_duty_w=200000.0,
            work_power_w=0.0,
        )
        self.assertTrue(res["closed"])
        self.assertLess(res["mass_relative_error"], 1e-6)
        self.assertLess(res["energy_relative_error"], 1e-6)
        self.assertTrue(Path(res["artifact_path"]).exists())

    def test_mass_energy_balance_rejects_unclosed_system(self):
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 420000.0}],
                outlet_streams=[{"mass_flow_kg_s": 1.9, "enthalpy_j_kg": 520000.0}],
                heat_duty_w=200000.0,
            )

    def test_balance_verdict_is_enthalpy_reference_invariant(self):
        # External review: same residual must get same verdict at any datum, including huge datums.
        for shift in (0.0, 100000.0, 1e12):
            with self.subTest(shift=shift), self.assertRaises(ValueError):
                SERVER.verify_mass_energy_balance(
                    inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": shift}],
                    outlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": shift + 0.0005}],
                )
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 1e12}],
            outlet_streams=[{"mass_flow_kg_s": 2.0, "enthalpy_j_kg": 1e12 + 10000.0}],
            heat_duty_w=20000.0,
        )
        self.assertTrue(res["closed"])
        self.assertAlmostEqual(res["energy_residual_w"], 0.0, places=6)

    def test_finite_number_rejects_booleans(self):
        for val in (True, False):
            with self.subTest(val=val), self.assertRaises(ValueError):
                SERVER._finite_number(val, "x")
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": True, "enthalpy_j_kg": 100.0}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0}],
            )
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water", True, 101325.0)
        with self.assertRaises(ValueError):
            SERVER.reactor_ignition_delay("h2o2.yaml", "H2:2, O2:1", True, 101325.0)

    def test_mass_and_mole_fractions_and_species_closure(self):
        # Closed species balance succeeds
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[
                {
                    "mass_flow_kg_s": 1.0,
                    "enthalpy_j_kg": 1000.0,
                    "mass_fractions": {"A": 0.6, "B": 0.4},
                },
                {
                    "mass_flow_kg_s": 1.0,
                    "enthalpy_j_kg": 1000.0,
                    "mass_fractions": {"A": 0.2, "B": 0.8},
                },
            ],
            outlet_streams=[
                {
                    "mass_flow_kg_s": 2.0,
                    "enthalpy_j_kg": 1000.0,
                    "mass_fractions": {"A": 0.4, "B": 0.6},
                },
            ],
        )
        self.assertTrue(res["closed"])

        # Fractions not summing to 1.0 rejected
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[
                    {
                        "mass_flow_kg_s": 1.0,
                        "enthalpy_j_kg": 1000.0,
                        "mass_fractions": {"A": 0.6, "B": 0.3},
                    }
                ],
                outlet_streams=[
                    {
                        "mass_flow_kg_s": 1.0,
                        "enthalpy_j_kg": 1000.0,
                        "mass_fractions": {"A": 0.6, "B": 0.4},
                    }
                ],
            )
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[
                    {
                        "mass_flow_kg_s": 1.0,
                        "enthalpy_j_kg": 1000.0,
                        "mole_fractions": {"A": 0.7, "B": 0.5},
                    }
                ],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1000.0}],
            )

        # Unclosed species mass balance rejected even when total mass closes
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[
                    {
                        "mass_flow_kg_s": 2.0,
                        "enthalpy_j_kg": 1000.0,
                        "mass_fractions": {"A": 0.5, "B": 0.5},
                    }
                ],
                outlet_streams=[
                    {
                        "mass_flow_kg_s": 2.0,
                        "enthalpy_j_kg": 1000.0,
                        "mass_fractions": {"A": 0.6, "B": 0.4},
                    }
                ],
            )

    def test_degenerate_and_unverifiable_inputs_rejected(self):
        # Zero-flow closure is degenerate, not closed.
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 0.0, "enthalpy_j_kg": 9999.0}],
                outlet_streams=[{"mass_flow_kg_s": 0.0, "enthalpy_j_kg": -9999.0}],
            )
        # Mole fractions cannot be closure-verified without molar masses.
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[
                    {"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1.0, "mole_fractions": {"A": 1.0}}
                ],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1.0}],
            )
        # Duplicate species after stripping, string numbers, missing keys.
        for bad in ({"H2": 0.5, " H2 ": 0.5},):
            with self.assertRaises(ValueError):
                SERVER._validate_composition_fractions(bad, "mass_fractions")
        for val in ("1e3", None, [1]):
            with self.assertRaises(ValueError):
                SERVER._finite_number(val, "x")
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"enthalpy_j_kg": 1.0}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1.0}],
            )

    def test_thermo_flash_rejects_non_positive_si(self):
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water", -10.0, 101325.0)

    def test_thermo_flash_rejects_non_finite_values_and_empty_fluid(self):
        for value in (float("nan"), float("inf")):
            with self.subTest(value=value), self.assertRaises(ValueError):
                SERVER.thermo_flash("Water", value, 101325.0)
        for fluid in ("", "   "):
            with self.subTest(fluid=fluid), self.assertRaises(ValueError):
                SERVER.thermo_flash(fluid, 300.0, 101325.0)

    def test_reactor_rejects_path_traversal_and_unlisted_mechanisms(self):
        for bad in (
            "../etc/passwd",
            "/etc/passwd",
            r"..\secret.yaml",
            "custom_unlisted.yaml",
            "",
            "   ",
        ):
            with self.subTest(mechanism=bad), self.assertRaises(ValueError):
                SERVER.reactor_ignition_delay(bad, "H2:2, O2:1", 1200.0, 101325.0)

    def test_reactor_rejects_non_finite_values_and_empty_strings(self):
        for value in (float("nan"), float("inf")):
            with self.subTest(value=value), self.assertRaises(ValueError):
                SERVER.reactor_ignition_delay("h2o2.yaml", "H2:2, O2:1", value, 101325.0)
        for mechanism, composition in (
            ("", "H2:2"),
            ("   ", "H2:2"),
            ("h2o2.yaml", ""),
            ("h2o2.yaml", "   "),
        ):
            with (
                self.subTest(mechanism=mechanism, composition=composition),
                self.assertRaises(ValueError),
            ):
                SERVER.reactor_ignition_delay(mechanism, composition, 1200.0, 101325.0)

    def test_reactor_sub_picosecond_dt_and_end_time_interpolation(self):
        # Verify dt is NOT clamped to 1e-12 and final_temp is linearly interpolated at end_time_s
        fake_ct = types.ModuleType("cantera")

        class FakeGas:
            def __init__(self, mech):
                self.mech = mech
                self.T = 1000.0

            @property
            def TPX(self):
                return (self.T, 101325.0, "")

            @TPX.setter
            def TPX(self, val):
                self.T = val[0]

        class FakeReactor:
            def __init__(self, gas, clone=True):
                self.phase = gas

        class FakeNet:
            def __init__(self, reactors):
                self.reactor = reactors[0]
                self.time = 0.0
                # Step 1: sub-picosecond step (1e-15 s) with +1e-10 K -> dT/dt = 1e5 K/s
                # (would be 100 K/s if clamped to 1e-12)
                # Step 2: overshoot end_time_s=0.005 to t=0.010 with T rising
                # linearly from 1000.0 to 2000.0
                self._steps = [
                    (1e-15, 1000.0 + 1e-10),
                    (0.010, 2000.0),
                ]
                self._idx = 0

            def step(self):
                t, temp = self._steps[self._idx]
                self._idx += 1
                self.time = t
                self.reactor.phase.T = temp
                return t

        data_dir = self.tmp / "ct_sub_ps"
        data_dir.mkdir(exist_ok=True)
        (data_dir / "h2o2.yaml").write_text("dummy", encoding="utf-8")
        fake_ct.get_data_directories = lambda: [str(data_dir)]
        fake_ct.Solution = FakeGas
        fake_ct.IdealGasConstPressureReactor = FakeReactor
        fake_ct.ReactorNet = FakeNet

        prev = sys.modules.get("cantera")
        sys.modules["cantera"] = fake_ct
        out_q = queue.Queue(maxsize=1)
        try:
            SERVER._cantera_ignition_worker(
                "h2o2.yaml", 1000.0, 101325.0, "H2:2, O2:1", 0.005, 1000, out_q
            )
            status, data = out_q.get_nowait()
        finally:
            if prev is None:
                sys.modules.pop("cantera", None)
            else:
                sys.modules["cantera"] = prev

        self.assertEqual(status, "ok")
        # Without 1e-12 clamp, step 1 dT/dt is ~1e5 K/s; step 2 dT/dt is ~1e5 K/s
        self.assertGreater(data["max_dtemp_dt"], 5e4)
        # Linear interpolation at end_time_s=0.005 between (1e-15, 1000) and
        # (0.010, 2000) -> ~1500 K
        self.assertAlmostEqual(data["final_temp"], 1500.0, places=2)
        self.assertLessEqual(min(data["t_peak"], 0.005), 0.005)

    def test_reactor_ignition_delay_samples_reactor_state(self):
        if not importlib.util.find_spec("cantera"):
            self.skipTest("Cantera is not installed")

        result = SERVER.reactor_ignition_delay(
            "h2o2.yaml", "H2:2, O2:1, N2:3.76", 1200.0, 101325.0, 0.005
        )
        self.assertEqual(result["backend"], "Cantera")
        self.assertGreater(result["final_temp_k"], result["initial_temp_k"] + 200.0)
        self.assertTrue(result["ignited"])

    def test_concurrent_artifacts_have_unique_paths(self):
        p1 = SERVER._write_run_artifact("flash", {"i": 1})
        p2 = SERVER._write_run_artifact("flash", {"i": 2})
        self.assertNotEqual(p1, p2)
        self.assertTrue(Path(p1).exists() and Path(p2).exists())
        self.assertEqual(list(self.tmp.glob("*.tmp")), [])

    def test_default_runs_dir_is_platform_appropriate(self):
        prev = SERVER.os.environ.get("CHEMENG_RUNS_DIR")
        try:
            SERVER.os.environ["CHEMENG_RUNS_DIR"] = str(self.tmp / "custom-runs")
            self.assertEqual(SERVER._default_runs_dir(), self.tmp / "custom-runs")

            SERVER.os.environ.pop("CHEMENG_RUNS_DIR", None)
            expected_legacy = Path(r"E:\AI-Workspace\chemeng-runs")
            if SERVER.os.name == "nt" and expected_legacy.exists():
                self.assertEqual(SERVER._default_runs_dir(), expected_legacy)
            else:
                self.assertEqual(
                    SERVER._default_runs_dir(), Path.home() / ".chemeng-core-mcp" / "runs"
                )
        finally:
            if prev is None:
                SERVER.os.environ.pop("CHEMENG_RUNS_DIR", None)
            else:
                SERVER.os.environ["CHEMENG_RUNS_DIR"] = prev

    def test_live_coolprop_when_installed(self):
        if not importlib.util.find_spec("CoolProp"):
            self.skipTest("CoolProp is not installed")
        res = SERVER.thermo_flash("Water", 300.0, 101325.0)
        self.assertEqual(res["backend"], "CoolProp")
        self.assertFalse(res["two_phase"])
        self.assertGreater(res["density_kg_m3"], 990.0)
        two_phase = SERVER.thermo_flash("Water", pressure_pa=101325.0, quality=0.5)
        self.assertTrue(two_phase["two_phase"])
        self.assertEqual(two_phase["quality"], 0.5)
        self.assertAlmostEqual(two_phase["temp_k"], 373.124, places=2)
        self.assertGreater(two_phase["density_kg_m3"], 0.5)

    def test_thermo_flash_two_phase_cp_error_and_bool_quality(self):
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water", pressure_pa=101325.0, quality=True)
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water", pressure_pa=101325.0, quality=1.5)
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water")

        fake_cp = types.ModuleType("CoolProp")
        fake_cp.__version__ = "test-0"
        fake_cp.iphase_twophase = 6
        fake_inner = types.ModuleType("CoolProp.CoolProp")

        def fake_props_si(output, k1, v1, k2, v2, fluid):
            if output == "T":
                return 373.15
            if output == "Phase":
                return 6.0
            if output == "C":
                raise ValueError("Cp undefined in two-phase")
            if output == "D":
                return 1.2
            if output == "H":
                return 1.5e6
            if output == "S":
                return 4300.0
            raise ValueError(f"unexpected {output}")

        fake_inner.PropsSI = fake_props_si
        fake_cp.CoolProp = fake_inner
        prev_outer = sys.modules.get("CoolProp")
        prev_inner = sys.modules.get("CoolProp.CoolProp")
        sys.modules["CoolProp"] = fake_cp
        sys.modules["CoolProp.CoolProp"] = fake_inner
        try:
            res = SERVER.thermo_flash("Water", pressure_pa=101325.0, quality=0.5)
        finally:
            if prev_outer is None:
                sys.modules.pop("CoolProp", None)
            else:
                sys.modules["CoolProp"] = prev_outer
            if prev_inner is None:
                sys.modules.pop("CoolProp.CoolProp", None)
            else:
                sys.modules["CoolProp.CoolProp"] = prev_inner
        self.assertTrue(res["two_phase"])
        self.assertIsNone(res["cp_j_kg_k"])
        self.assertEqual(res["density_kg_m3"], 1.2)

    def test_live_chemicals_when_installed(self):
        if not importlib.util.find_spec("chemicals"):
            self.skipTest("chemicals is not installed")
        chem = SERVER.chemical_identifiers("water")
        self.assertEqual(chem["cas"], "7732-18-5")
        with self.assertRaises(ValueError):
            SERVER.chemical_identifiers("__nonexistent_chemical_xyz__")

    def test_live_fastmcp_when_installed(self):
        if not importlib.util.find_spec("fastmcp"):
            self.skipTest("fastmcp is not installed")
        mcp = SERVER.build_mcp_server()
        self.assertEqual(mcp.name, "chemeng-core-mcp")

    def test_mass_energy_and_chemicals_reject_non_finite_or_blank(self):
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": float("nan"), "enthalpy_j_kg": 100.0}],
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0}],
            )
        with self.assertRaises(ValueError):
            SERVER.chemical_identifiers("   ")

    def test_balance_result_carries_reproducibility_record(self):
        # C18: composition/inputs, input hash, backend, duration recorded.
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[
                {
                    "mass_flow_kg_s": 1.0,
                    "enthalpy_j_kg": 100.0,
                    "mass_fractions": {"H2": 0.5, "O2": 0.5},
                }
            ],
            outlet_streams=[
                {
                    "mass_flow_kg_s": 1.0,
                    "enthalpy_j_kg": 100.0,
                    "mass_fractions": {"H2": 0.5, "O2": 0.5},
                }
            ],
        )
        rec = res["reproducibility"]
        self.assertEqual(rec["kind"], "balance")
        self.assertEqual(rec["backend"], "analytic")
        self.assertEqual(len(rec["input_sha256"]), 64)
        self.assertGreaterEqual(rec["duration_s"], 0.0)
        self.assertEqual(
            rec["inputs"]["inlet_streams"][0]["mass_fractions"], {"H2": 0.5, "O2": 0.5}
        )
        # Different composition -> different input hash.
        res2 = SERVER.verify_mass_energy_balance(
            inlet_streams=[
                {
                    "mass_flow_kg_s": 1.0,
                    "enthalpy_j_kg": 100.0,
                    "mass_fractions": {"H2": 0.25, "O2": 0.75},
                }
            ],
            outlet_streams=[
                {
                    "mass_flow_kg_s": 1.0,
                    "enthalpy_j_kg": 100.0,
                    "mass_fractions": {"H2": 0.25, "O2": 0.75},
                }
            ],
        )
        self.assertNotEqual(rec["input_sha256"], res2["reproducibility"]["input_sha256"])

    def test_adversarial_micro_flow_energy_error_rejected(self):
        # 100% relative energy error on micro-flow must FAIL (not slip under absolute 1e-6 W floor).
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 1e-9, "enthalpy_j_kg": 0.0}],
                outlet_streams=[{"mass_flow_kg_s": 1e-9, "enthalpy_j_kg": 100.0}],
            )

    def test_mass_fractions_species_count_cap(self):
        # 128 species accepted; 129 species rejected (P7-PLG-05).
        ok_mf = {f"S{i}": (1.0 if i == 0 else 0.0) for i in range(128)}
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[
                {"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0, "mass_fractions": ok_mf}
            ],
            outlet_streams=[
                {"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0, "mass_fractions": ok_mf}
            ],
        )
        self.assertTrue(res["closed"])

        too_many = {f"S{i}": (1.0 if i == 0 else 0.0) for i in range(129)}
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[
                    {"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0, "mass_fractions": too_many}
                ],
                outlet_streams=[
                    {"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0, "mass_fractions": too_many}
                ],
            )

    def test_reactor_end_time_cap_and_wall_clock_timeout(self):
        # end_time_s > MAX_REACTOR_END_TIME_S rejected (P7-PLG-04).
        with self.assertRaises(ValueError):
            SERVER.reactor_ignition_delay("h2o2.yaml", "H2:2, O2:1", 1000.0, 101325.0, 1500.0)

        data_dir = self.tmp / "ct_timeout_data"
        data_dir.mkdir()
        (data_dir / "h2o2.yaml").write_text("dummy", encoding="utf-8")
        fake_ct = types.ModuleType("cantera")
        fake_ct.get_data_directories = lambda: [str(data_dir)]

        prev_ct = sys.modules.get("cantera")
        prev_wall = SERVER.MAX_REACTOR_WALL_SECONDS
        prev_worker = SERVER._cantera_ignition_worker
        sys.modules["cantera"] = fake_ct
        SERVER.MAX_REACTOR_WALL_SECONDS = 0.2
        SERVER._cantera_ignition_worker = _slow_spawn_worker
        t0 = _time.perf_counter()
        try:
            with self.assertRaisesRegex(RuntimeError, r"REACTOR_TIMEOUT"):
                SERVER.reactor_ignition_delay("h2o2.yaml", "H2:2, O2:1", 1000.0, 101325.0, 0.05)
        finally:
            SERVER._cantera_ignition_worker = prev_worker
            SERVER.MAX_REACTOR_WALL_SECONDS = prev_wall
            if prev_ct is None:
                sys.modules.pop("cantera", None)
            else:
                sys.modules["cantera"] = prev_ct
        # Verify spawned child process was terminated promptly rather than sleeping 5s.
        self.assertLess(_time.perf_counter() - t0, 3.0)

    def test_carnot_bound_rejects_unbounded_tolerance_and_hx_checks_pressure_in_out(self):
        # P7-PLG-06: tolerance >= 1.0 or < 0.0 rejected.
        for bad_tol in (-0.01, 1.0, 2.5, float("nan")):
            with self.subTest(tol=bad_tol), self.assertRaises(ValueError):
                SERVER.verify_carnot_bound(600.0, 300.0, 0.9, mode="engine", tolerance=bad_tol)

        # P7-PLG-07: pressure_in_pa / pressure_out_pa checked for passive pressure gain.
        pg_edge = SERVER.verify_heat_exchanger_2nd_law(
            hot_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 400.0,
                "cp_j_kg_k": 4000.0,
                "pressure_in_pa": 100000.0,
            },
            hot_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 350.0,
                "cp_j_kg_k": 4000.0,
                "pressure_out_pa": 150000.0,
            },
            cold_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 300.0,
                "cp_j_kg_k": 4000.0,
                "pressure_in_pa": 200000.0,
            },
            cold_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 350.0,
                "cp_j_kg_k": 4000.0,
                "pressure_out_pa": 250000.0,
            },
        )
        self.assertFalse(pg_edge["valid"])
        self.assertIn("hot_side_pressure_gain", pg_edge["violations"])
        self.assertIn("cold_side_pressure_gain", pg_edge["violations"])
        self.assertFalse(pg_edge["checks"]["pressure_drop"])

    def test_adversarial_overflow_and_non_list_streams_rejected(self):
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams="not-a-list",
                outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1.0}],
            )
        # Equal huge enthalpies cancel cleanly via datum shift without false overflow.
        huge_ok = SERVER.verify_mass_energy_balance(
            inlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1e200}],
            outlet_streams=[{"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 1e200}],
        )
        self.assertTrue(huge_ok["closed"])
        # Opposing extreme enthalpies overflow shifted subtraction and must fail closed.
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[{"mass_flow_kg_s": 1e200, "enthalpy_j_kg": 1e200}],
                outlet_streams=[{"mass_flow_kg_s": 1e200, "enthalpy_j_kg": -1e200}],
            )

    def test_adversarial_mechanism_drive_null_and_symlink_escape_rejected(self):
        for bad in ("C:h2o2.yaml", "h2o2.yaml\x00.txt", "h2o2.yaml\n", "/h2o2.yaml"):
            with self.subTest(mechanism=bad), self.assertRaises(ValueError):
                SERVER.reactor_ignition_delay(bad, "H2:2, O2:1", 1200.0, 101325.0)

        data_dir = self.tmp / "ct_data"
        data_dir.mkdir()
        outside = self.tmp / "outside.yaml"
        outside.write_text("dummy", encoding="utf-8")
        fake_ct = types.ModuleType("cantera")
        fake_ct.get_data_directories = lambda: [str(data_dir)]
        link = data_dir / "h2o2.yaml"
        try:
            link.symlink_to(outside)
        except (OSError, NotImplementedError):
            # Windows without symlink privilege: test confined helper directly with mock.
            link.write_text("ok", encoding="utf-8")
            SERVER._verify_mechanism_path_confined("h2o2.yaml", fake_ct)
        else:
            with self.assertRaises(ValueError):
                SERVER._verify_mechanism_path_confined("h2o2.yaml", fake_ct)

        # Missing/empty canonical data directories must fail closed (P8-DIF-06).
        empty_ct = types.ModuleType("cantera")
        empty_ct.get_data_directories = lambda: [str(self.tmp / "nonexistent_ct_dir")]
        with self.assertRaises(ValueError):
            SERVER._verify_mechanism_path_confined("h2o2.yaml", empty_ct)

    def test_allowed_species_and_case_sensitivity(self):
        res = SERVER.verify_mass_energy_balance(
            inlet_streams=[
                {
                    "mass_flow_kg_s": 1.0,
                    "enthalpy_j_kg": 100.0,
                    "mass_fractions": {"CO": 0.5, "Co": 0.5},
                }
            ],
            outlet_streams=[
                {
                    "mass_flow_kg_s": 1.0,
                    "enthalpy_j_kg": 100.0,
                    "mass_fractions": {"CO": 0.5, "Co": 0.5},
                }
            ],
            allowed_species=["CO", "Co"],
        )
        self.assertTrue(res["closed"])
        with self.assertRaises(ValueError):
            SERVER.verify_mass_energy_balance(
                inlet_streams=[
                    {"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0, "mass_fractions": {"H2": 1.0}}
                ],
                outlet_streams=[
                    {"mass_flow_kg_s": 1.0, "enthalpy_j_kg": 100.0, "mass_fractions": {"H2": 1.0}}
                ],
                allowed_species=["N2", "O2"],
            )

    def test_thermo_flash_rejects_overspecified_tpq_and_control_chars(self):
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water", temp_k=373.15, pressure_pa=101325.0, quality=0.5)
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water\x00bad", temp_k=300.0, pressure_pa=101325.0)

    def test_reactor_ultra_stiff_step_and_bad_integrator_state(self):
        def run_with_steps(step_list, end_t=1e-6):
            fake_ct = types.ModuleType("cantera")

            class FakeGas:
                def __init__(self, mech):
                    self.T = 1000.0

                @property
                def TPX(self):
                    return (self.T, 101325.0, "")

                @TPX.setter
                def TPX(self, val):
                    self.T = val[0]

            class FakeReactor:
                def __init__(self, gas, clone=True):
                    self.phase = gas

            class FakeNet:
                def __init__(self, reactors):
                    self.reactor = reactors[0]
                    self.time = 0.0
                    self._idx = 0

                def step(self):
                    t, temp = step_list[self._idx]
                    self._idx += 1
                    self.time = t
                    self.reactor.phase.T = temp
                    return t

            data_dir = self.tmp / "ct_stiff"
            data_dir.mkdir(exist_ok=True)
            (data_dir / "h2o2.yaml").write_text("dummy", encoding="utf-8")
            fake_ct.get_data_directories = lambda: [str(data_dir)]
            fake_ct.Solution = FakeGas
            fake_ct.IdealGasConstPressureReactor = FakeReactor
            fake_ct.ReactorNet = FakeNet
            prev = sys.modules.get("cantera")
            sys.modules["cantera"] = fake_ct
            out_q = queue.Queue(maxsize=1)
            try:
                SERVER._cantera_ignition_worker(
                    "h2o2.yaml", 1000.0, 101325.0, "H2:2, O2:1", end_t, 1000, out_q
                )
                item = out_q.get_nowait()
            finally:
                if prev is None:
                    sys.modules.pop("cantera", None)
                else:
                    sys.modules["cantera"] = prev
            if item[0] == "err":
                _, exc_name, msg = item
                raise ValueError(msg) if exc_name == "ValueError" else RuntimeError(msg)
            return item[1]

        # Ultra-stiff 1e-19 s step advances cleanly without false stall error.
        res = run_with_steps([(1e-19, 1000.0001), (1e-6, 1500.0)], end_t=1e-6)
        self.assertEqual(res["prev_time"], 1e-6)
        self.assertGreater(res["max_dtemp_dt"], 100.0)

        # NaN reactor temperature fails closed.
        with self.assertRaises(ValueError):
            run_with_steps([(5e-7, float("nan"))], end_t=1e-6)

        # Negative reactor temperature fails closed.
        with self.assertRaises(RuntimeError):
            run_with_steps([(5e-7, -10.0)], end_t=1e-6)

    def test_heat_exchanger_2nd_law_valid_and_adversarial(self):
        # Balanced counter-current HX with equal terminal delta-T = 20 K (LMTD limit check).
        ok = SERVER.verify_heat_exchanger_2nd_law(
            hot_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 400.0,
                "cp_j_kg_k": 4000.0,
                "pressure_pa": 200000.0,
            },
            hot_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 340.0,
                "cp_j_kg_k": 4000.0,
                "pressure_pa": 190000.0,
            },
            cold_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 320.0,
                "cp_j_kg_k": 4000.0,
                "pressure_pa": 200000.0,
            },
            cold_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 380.0,
                "cp_j_kg_k": 4000.0,
                "pressure_pa": 195000.0,
            },
            arrangement="counter-current",
            min_approach_k=10.0,
        )
        self.assertTrue(ok["valid"])
        self.assertAlmostEqual(ok["lmtd_k"], 20.0, places=6)
        self.assertGreater(ok["entropy_generation_w_k"], 0.0)
        self.assertEqual(ok["score"], 1.0)
        self.assertTrue(Path(ok["artifact_path"]).exists())

        # Temperature cross (co-current impossible exit) fails.
        cross = SERVER.verify_heat_exchanger_2nd_law(
            hot_in={"mass_flow_kg_s": 1.0, "temp_k": 400.0, "cp_j_kg_k": 4000.0},
            hot_out={"mass_flow_kg_s": 1.0, "temp_k": 340.0, "cp_j_kg_k": 4000.0},
            cold_in={"mass_flow_kg_s": 1.0, "temp_k": 300.0, "cp_j_kg_k": 4000.0},
            cold_out={"mass_flow_kg_s": 1.0, "temp_k": 360.0, "cp_j_kg_k": 4000.0},
            arrangement="co-current",
        )
        self.assertFalse(cross["valid"])
        self.assertFalse(cross["checks"]["temperature_approach"])

        # Second-law negative entropy generation via explicit entropies fails.
        neg_s = SERVER.verify_heat_exchanger_2nd_law(
            hot_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 400.0,
                "enthalpy_j_kg": 400000.0,
                "entropy_j_kg_k": 2000.0,
            },
            hot_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 360.0,
                "enthalpy_j_kg": 360000.0,
                "entropy_j_kg_k": 1800.0,
            },
            cold_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 300.0,
                "enthalpy_j_kg": 300000.0,
                "entropy_j_kg_k": 1000.0,
            },
            cold_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 340.0,
                "enthalpy_j_kg": 340000.0,
                "entropy_j_kg_k": 1100.0,
            },
        )
        self.assertFalse(neg_s["valid"])
        self.assertFalse(neg_s["checks"]["second_law_entropy"])

        # Passive pressure gain fails.
        pg = SERVER.verify_heat_exchanger_2nd_law(
            hot_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 400.0,
                "cp_j_kg_k": 4000.0,
                "pressure_pa": 100000.0,
            },
            hot_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 350.0,
                "cp_j_kg_k": 4000.0,
                "pressure_pa": 150000.0,
            },
            cold_in={"mass_flow_kg_s": 1.0, "temp_k": 300.0, "cp_j_kg_k": 4000.0},
            cold_out={"mass_flow_kg_s": 1.0, "temp_k": 350.0, "cp_j_kg_k": 4000.0},
        )
        self.assertFalse(pg["valid"])
        self.assertFalse(pg["checks"]["pressure_drop"])

        # Bool inputs rejected.
        with self.assertRaises(ValueError):
            SERVER.verify_heat_exchanger_2nd_law(
                hot_in={"mass_flow_kg_s": True, "temp_k": 400.0, "cp_j_kg_k": 4000.0},
                hot_out={"mass_flow_kg_s": 1.0, "temp_k": 350.0, "cp_j_kg_k": 4000.0},
                cold_in={"mass_flow_kg_s": 1.0, "temp_k": 300.0, "cp_j_kg_k": 4000.0},
                cold_out={"mass_flow_kg_s": 1.0, "temp_k": 350.0, "cp_j_kg_k": 4000.0},
            )

    def test_carnot_bound_grader(self):
        grader = SERVER._PHYSICS_GRADER
        eng_ok = grader.verify_carnot_bound(600.0, 300.0, 0.4, mode="engine")
        self.assertTrue(eng_ok["valid"])
        eng_bad = grader.verify_carnot_bound(600.0, 300.0, 0.6, mode="engine")
        self.assertFalse(eng_bad["valid"])
        hp_ok = grader.verify_carnot_bound(300.0, 270.0, 8.0, mode="heat_pump")
        self.assertTrue(hp_ok["valid"])
        ref_bad = grader.verify_carnot_bound(300.0, 270.0, 12.0, mode="refrigerator")
        self.assertFalse(ref_bad["valid"])
        with self.assertRaises(ValueError):
            grader.verify_carnot_bound(300.0, 400.0, 0.2)
        with self.assertRaises(ValueError):
            grader.verify_carnot_bound(True, 300.0, 0.2)

    def test_server_registers_verify_carnot_bound_and_forwards_entropy_tolerance(self):
        # Verify server.verify_carnot_bound produces reproducibility + artifact_path.
        carnot_res = SERVER.verify_carnot_bound(600.0, 300.0, 0.4, mode="engine")
        self.assertTrue(carnot_res["valid"])
        self.assertEqual(carnot_res["reproducibility"]["kind"], "carnot_bound")
        self.assertTrue(Path(carnot_res["artifact_path"]).exists())

        # Verify entropy_tolerance_w_k is forwarded cleanly through verify_heat_exchanger_2nd_law.
        hx_res = SERVER.verify_heat_exchanger_2nd_law(
            hot_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 400.0,
                "enthalpy_j_kg": 400000.0,
                "entropy_j_kg_k": 2000.0,
            },
            hot_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 360.0,
                "enthalpy_j_kg": 360000.0,
                "entropy_j_kg_k": 1800.0,
            },
            cold_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 300.0,
                "enthalpy_j_kg": 300000.0,
                "entropy_j_kg_k": 1000.0,
            },
            cold_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 340.0,
                "enthalpy_j_kg": 340000.0,
                "entropy_j_kg_k": 1199.5,
            },
            entropy_tolerance_w_k=1.0,
        )
        self.assertTrue(hx_res["valid"])
        self.assertGreaterEqual(hx_res["entropy_tolerance_w_k"], 1.0)
        self.assertEqual(hx_res["reproducibility"]["inputs"]["entropy_tolerance_w_k"], 1.0)

        # Verify build_mcp_server registers verify_carnot_bound (works with real or mocked fastmcp).
        registered = []
        fake_fm = types.ModuleType("fastmcp")

        class FakeFastMCP:
            def __init__(self, name):
                self.name = name

            def tool(self):
                def decorator(fn):
                    registered.append(fn.__name__)
                    return fn

                return decorator

        fake_fm.FastMCP = FakeFastMCP
        prev_fm = sys.modules.get("fastmcp")
        sys.modules["fastmcp"] = fake_fm
        try:
            mcp = SERVER.build_mcp_server()
            self.assertEqual(mcp.name, "chemeng-core-mcp")
        finally:
            if prev_fm is None:
                sys.modules.pop("fastmcp", None)
            else:
                sys.modules["fastmcp"] = prev_fm
        self.assertIn("verify_carnot_bound", registered)
        self.assertIn("verify_heat_exchanger_2nd_law", registered)

    def test_compressible_ideal_gas_pressure_entropy_term(self):
        import math

        grader = SERVER._PHYSICS_GRADER
        # Default (no r_specific_j_kg_k) stays incompressible cp * ln(T_out / T_in)
        # even with pressures.
        incomp = grader.verify_heat_exchanger_2nd_law(
            hot_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 500.0,
                "cp_j_kg_k": 1005.0,
                "pressure_pa": 200000.0,
            },
            hot_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 400.0,
                "cp_j_kg_k": 1005.0,
                "pressure_pa": 100000.0,
            },
            cold_in={"mass_flow_kg_s": 1.0, "temp_k": 300.0, "cp_j_kg_k": 1005.0},
            cold_out={"mass_flow_kg_s": 1.0, "temp_k": 400.0, "cp_j_kg_k": 1005.0},
        )
        self.assertEqual(incomp["entropy_methods"]["hot"], "cp_ln_t")
        self.assertEqual(incomp["entropy_assumption"], "incompressible_cp_ln_t")

        # Supplying r_specific_j_kg_k adds -m * R_s * ln(P_out / P_in) = +m * 287 * ln(2).
        comp = grader.verify_heat_exchanger_2nd_law(
            hot_in={
                "mass_flow_kg_s": 1.0,
                "temp_k": 500.0,
                "cp_j_kg_k": 1005.0,
                "pressure_pa": 200000.0,
                "r_specific_j_kg_k": 287.0,
            },
            hot_out={
                "mass_flow_kg_s": 1.0,
                "temp_k": 400.0,
                "cp_j_kg_k": 1005.0,
                "pressure_pa": 100000.0,
                "r_specific_j_kg_k": 287.0,
            },
            cold_in={"mass_flow_kg_s": 1.0, "temp_k": 300.0, "cp_j_kg_k": 1005.0},
            cold_out={"mass_flow_kg_s": 1.0, "temp_k": 400.0, "cp_j_kg_k": 1005.0},
        )
        self.assertEqual(comp["entropy_methods"]["hot"], "cp_ln_t_ideal_gas")
        self.assertEqual(comp["entropy_assumption"], "ideal_gas_compressible")
        expected_delta = 1.0 * 287.0 * math.log(2.0)
        self.assertAlmostEqual(
            comp["entropy_generation_w_k"] - incomp["entropy_generation_w_k"],
            expected_delta,
            places=6,
        )

        # Direct _side_entropy_rate call with pressure_in_pa, pressure_out_pa, r_specific_j_kg_k.
        rate, method = grader._side_entropy_rate(
            {
                "m": 2.0,
                "t": 400.0,
                "cp": 1000.0,
                "s": None,
                "p": None,
                "p_in": None,
                "p_out": None,
                "r_s": None,
            },
            {
                "m": 2.0,
                "t": 300.0,
                "cp": 1000.0,
                "s": None,
                "p": None,
                "p_in": None,
                "p_out": None,
                "r_s": None,
            },
            "hot_side",
            pressure_in_pa=200000.0,
            pressure_out_pa=100000.0,
            r_specific_j_kg_k=287.0,
        )
        self.assertEqual(method, "cp_ln_t_ideal_gas")
        expected_rate = 2.0 * 1000.0 * math.log(300.0 / 400.0) - 2.0 * 287.0 * math.log(
            100000.0 / 200000.0
        )
        self.assertAlmostEqual(rate, expected_rate, places=6)

        # Incomplete pressure pair with r_specific_j_kg_k fails closed.
        with self.assertRaises(ValueError):
            grader.verify_heat_exchanger_2nd_law(
                hot_in={
                    "mass_flow_kg_s": 1.0,
                    "temp_k": 500.0,
                    "cp_j_kg_k": 1005.0,
                    "pressure_pa": 200000.0,
                    "r_specific_j_kg_k": 287.0,
                },
                hot_out={"mass_flow_kg_s": 1.0, "temp_k": 400.0, "cp_j_kg_k": 1005.0},
                cold_in={"mass_flow_kg_s": 1.0, "temp_k": 300.0, "cp_j_kg_k": 1005.0},
                cold_out={"mass_flow_kg_s": 1.0, "temp_k": 400.0, "cp_j_kg_k": 1005.0},
            )


if __name__ == "__main__":
    unittest.main()
