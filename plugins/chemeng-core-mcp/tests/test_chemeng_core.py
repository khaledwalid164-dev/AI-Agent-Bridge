import os
import shutil
import tempfile
import unittest
from pathlib import Path
import importlib.util

SERVER_PATH = Path(__file__).resolve().parents[1] / "server.py"
SPEC = importlib.util.spec_from_file_location("chemeng_server", SERVER_PATH)
SERVER = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(SERVER)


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

    def test_thermo_flash_rejects_non_positive_si(self):
        with self.assertRaises(ValueError):
            SERVER.thermo_flash("Water", -10.0, 101325.0)


if __name__ == "__main__":
    unittest.main()
