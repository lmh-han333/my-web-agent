import type { AppContext, Preset } from './types.js';

export class PresetContainer {
  private ctx: AppContext;

  constructor(ctx: AppContext) {
    this.ctx = ctx;
  }

  loadPreset(preset: Preset) {
    const loaded = new Set<string>();

    const load = (pluginName: string) => {
      if (loaded.has(pluginName)) return;
      const plugin = preset.plugins.find(p => p.name === pluginName);
      if (!plugin) throw new Error(`插件不存在: ${pluginName}`);

      // 核心：检查依赖是否就绪
      for (const dep of plugin.inject ?? []) {
        if (!this.ctx[dep as keyof AppContext]) {
          throw new Error(`插件 "${pluginName}" 缺少依赖: ${dep}`);
        }
        // 如果依赖本身也是插件，先加载它
        const depPlugin = preset.plugins.find(p => p.name === dep);
        if (depPlugin) load(depPlugin.name);
      }

      plugin.apply(this.ctx);
      loaded.add(pluginName);
    };

    for (const p of preset.plugins) load(p.name);
  }
}