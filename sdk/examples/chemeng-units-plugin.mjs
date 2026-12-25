import { defineAgentSkill, defineBridgePlugin, defineTelegramCommand } from '../plugin-sdk.mjs';

const PRESSURE_TO_PA = Object.freeze({
  pa: 1,
  kpa: 1_000,
  mpa: 1_000_000,
  bar: 100_000,
  atm: 101_325,
  psi: 6894.757293168361,
});

const MASS_FLOW_TO_KG_S = Object.freeze({
  'kg/s': 1,
  'kg/h': 1 / 3600,
  'kg/hr': 1 / 3600,
  'lb/s': 0.45359237,
  'lb/h': 0.45359237 / 3600,
  'lb/hr': 0.45359237 / 3600,
  't/h': 1000 / 3600,
});

function convertTemperature(value, from, to) {
  const f = from.toLowerCase();
  const t = to.toLowerCase();
  const tempUnits = new Set(['c', 'k', 'f']);
  if (!tempUnits.has(f) || !tempUnits.has(t)) return null;
  const kelvin = f === 'c' ? value + 273.15 : f === 'f' ? (value - 32) * (5 / 9) + 273.15 : value;
  return t === 'c' ? kelvin - 273.15 : t === 'f' ? (kelvin - 273.15) * (9 / 5) + 32 : kelvin;
}

export function convertChemEngUnit(value, fromUnit, toUnit) {
  const num = Number(value);
  if (!Number.isFinite(num)) throw new Error('value must be a finite number');
  const from = String(fromUnit ?? '').trim().toLowerCase();
  const to = String(toUnit ?? '').trim().toLowerCase();
  if (!from || !to) throw new Error('from and to units are required');

  const temp = convertTemperature(num, from, to);
  if (temp !== null) return { ok: true, value: Number(temp.toPrecision(8)), from, to, category: 'temperature' };

  if (Object.hasOwn(PRESSURE_TO_PA, from) && Object.hasOwn(PRESSURE_TO_PA, to)) {
    const out = (num * PRESSURE_TO_PA[from]) / PRESSURE_TO_PA[to];
    return { ok: true, value: Number(out.toPrecision(8)), from, to, category: 'pressure' };
  }

  if (Object.hasOwn(MASS_FLOW_TO_KG_S, from) && Object.hasOwn(MASS_FLOW_TO_KG_S, to)) {
    const out = (num * MASS_FLOW_TO_KG_S[from]) / MASS_FLOW_TO_KG_S[to];
    return { ok: true, value: Number(out.toPrecision(8)), from, to, category: 'mass_flow' };
  }

  throw new Error(`Incompatible or unsupported units: ${from} -> ${to}`);
}

export const chemengUnitsPlugin = defineBridgePlugin({
  id: 'chemeng-units',
  name: 'ChemEng Units Converter',
  version: '1.0.0',
  description: 'Pure $0 chemical engineering unit conversions (pressure, temperature, mass flow).',
  costTier: 'free',
  permissions: [],
  commands: [
    defineTelegramCommand({
      name: 'convert',
      description: 'Convert engineering units: /convert <value> <from> <to>',
      descriptionAr: 'تحويل الوحدات الهندسية: /convert <القيمة> <من> <إلى>',
      handler: async ({ args = '' } = {}) => {
        const parts = String(args).trim().split(/\s+/).filter(Boolean);
        if (parts.length < 3) return 'Usage: /convert <value> <from> <to> (e.g. /convert 10 bar psi)';
        const [rawVal, from, rawTo] = parts[1]?.toLowerCase() === 'to'
          ? [parts[0], parts[1], parts[2]]
          : (parts[2]?.toLowerCase() === 'to' && parts[3] ? [parts[0], parts[1], parts[3]] : parts);
        const res = convertChemEngUnit(Number(rawVal), from, rawTo);
        return `${rawVal} ${res.from} = ${res.value} ${res.to}`;
      },
    }),
  ],
  skills: [
    defineAgentSkill({
      id: 'chemeng_unit_convert',
      title: 'ChemEng Unit Conversion',
      description: 'Converts pressure, temperature, and mass flow rates deterministically.',
      tags: ['chemeng', 'units', 'engineering'],
      handler: async ({ value, from, to } = {}) => convertChemEngUnit(value, from, to),
    }),
  ],
});
