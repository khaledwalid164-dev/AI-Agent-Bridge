import {
  createPluginRegistry,
  defineAgentSkill,
  defineBridgePlugin,
  defineTelegramCommand,
} from '../sdk/plugin-sdk.mjs';

const unitConverterPlugin = defineBridgePlugin({
  id: 'unit-converter',
  name: 'Engineering Unit Converter',
  version: '1.0.0',
  costTier: 'free',
  permissions: ['ai:read'],
  commands: [
    defineTelegramCommand({
      name: 'kelvin',
      description: 'Convert Celsius to Kelvin',
      descriptionAr: 'تحويل درجة الحرارة من مئوية إلى كلفن',
      handler: async ({ args = '25', lang = 'en' } = {}) => {
        const c = Number.parseFloat(args);
        if (!Number.isFinite(c)) return lang === 'ar' ? 'أدخل رقماً صحيحاً.' : 'Provide a valid number.';
        const k = (c + 273.15).toFixed(2);
        return lang === 'ar' ? `${c}°م = ${k} كلفن` : `${c}°C = ${k} K`;
      },
    }),
  ],
  skills: [
    defineAgentSkill({
      id: 'c_to_k',
      title: 'Celsius to Kelvin',
      description: 'Deterministic temperature unit conversion',
      tags: ['physics', 'units'],
      handler: async ({ celsius }) => ({ kelvin: Number((celsius + 273.15).toFixed(2)) }),
    }),
  ],
});

const registry = createPluginRegistry({ maxTimeoutMs: 2000 });
registry.register(unitConverterPlugin);

console.log('EN command:', await registry.runCommand('kelvin', { args: '100', lang: 'en' }));
console.log('AR command:', await registry.runCommand('kelvin', { args: '100', lang: 'ar' }));
console.log('Skill out :', await registry.runSkill('c_to_k', { celsius: 25 }));
