import type { AppContext, Preset, PresetPlugin } from './types.js';

/**
 * 简化版 DSH（Cordis）插件容器。
 *
 * 原理：插件的 `inject` 声明它依赖哪些上下文 key。加载某个插件前，
 * 先把它的依赖按同样规则递归加载好；如果有依赖名对应的插件，就先加载那个插件，
 * 加载完再检查 ctx 上是否真的出现了这个 key，没有就报错。
 * 用 loading 结合 loaded 做环检测，避免 A→B→A 无限递归。
 */
export class PresetContainer {
  private ctx: AppContext;
  private loaded = new Set<string>();
  private loading: string[] = [];
  private loadedOrder: string[] = [];

  constructor(ctx: AppContext) {
    this.ctx = ctx;
  }

  loadPreset(preset: Preset): string[] {
    for (const plugin of preset.plugins) {
      this.loadPlugin(preset, plugin);
    }
    return this.loadedOrder;
  }

  /** 已加载插件顺序，TUI 里用来展示 */
  get order(): string[] {
    return [...this.loadedOrder];
  }

  private loadPlugin(preset: Preset, plugin: PresetPlugin): void {
    if (this.loaded.has(plugin.name)) return;

    if (this.loading.includes(plugin.name)) {
      throw new Error(`插件循环依赖: ${[...this.loading, plugin.name].join(' → ')}`);
    }

    this.loading.push(plugin.name);

    for (const dep of plugin.inject ?? []) {
      const depPlugin = preset.plugins.find(p => p.name === dep);
      if (depPlugin) {
        this.loadPlugin(preset, depPlugin);
      }
      if (!this.hasContextKey(dep)) {
        throw new Error(`插件 "${plugin.name}" 缺少依赖: ${dep}`);
      }
    }

    plugin.apply(this.ctx);
    this.loading.pop();
    this.loaded.add(plugin.name);
    this.loadedOrder.push(plugin.name);
  }

  private hasContextKey(key: string): boolean {
    return (this.ctx as unknown as Record<string, unknown>)[key] !== undefined;
  }
}