type Config = Record<string, unknown>;
interface KeyedArgs {
  where: { guildId_pluginId: { guildId: string; pluginId: string } };
}

/**
 * Stateful `PluginConfig` fake for `buildTestApp`, so a GET through `GuildConfigStore` reflects what a prior PUT
 * stored. Like Prisma, an upsert on an existing row (or an update) only changes the fields it was given. `configs`
 * is keyed `guildId:pluginId`; pass your own map to seed or inspect stored configs.
 */
export function pluginConfigFake(configs = new Map<string, Config>()) {
  const keyOf = ({ where: { guildId_pluginId: id } }: KeyedArgs) => `${id.guildId}:${id.pluginId}`;
  const write = (key: string, config: Config | undefined) => {
    if (config) configs.set(key, config);
    return { config: configs.get(key) };
  };

  return {
    findUnique: async (...args: unknown[]) => {
      const key = keyOf(args[0] as KeyedArgs);
      return configs.has(key) ? { config: configs.get(key) } : null;
    },
    upsert: async (...args: unknown[]) => {
      const input = args[0] as KeyedArgs & { create: { config: Config }; update: { config?: Config } };
      const key = keyOf(input);
      return write(key, configs.has(key) ? input.update.config : input.create.config);
    },
    update: async (...args: unknown[]) => {
      const input = args[0] as KeyedArgs & { data: { config?: Config } };
      return write(keyOf(input), input.data.config);
    },
  };
}
