import type { PluginContext } from "@lmstudio/sdk";
import { configSchematics, globalConfigSchematics } from "./config";
import { createToolsProvider, type PluginRuntime } from "./toolsProvider";

let shutdownHooksRegistered = false;
const activeRuntimes = new Set<{ current?: PluginRuntime }>();

function registerShutdownHooks(): void {
  if (shutdownHooksRegistered) return;
  shutdownHooksRegistered = true;

  const disposeAll = () => {
    for (const ref of activeRuntimes) {
      void ref.current?.dispose();
    }
  };
  const disposeAllSync = () => {
    for (const ref of activeRuntimes) {
      ref.current?.disposeSync();
    }
  };

  process.once("SIGINT", disposeAll);
  process.once("SIGTERM", disposeAll);
  process.once("beforeExit", disposeAll);
  process.once("exit", disposeAllSync);
}

export async function main(context: PluginContext): Promise<void> {
  const runtimeRef: { current?: PluginRuntime } = {};
  activeRuntimes.add(runtimeRef);
  registerShutdownHooks();

  context
    .withConfigSchematics(configSchematics)
    .withGlobalConfigSchematics(globalConfigSchematics)
    .withToolsProvider(createToolsProvider(runtimeRef));
}
