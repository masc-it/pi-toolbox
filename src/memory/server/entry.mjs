import { dirname } from "node:path";
import { createJiti } from "jiti";

const rawConfig = process.env.PI_TOOLBOX_MEMORY_SERVER_CONFIG;
if (!rawConfig) throw new Error("PI_TOOLBOX_MEMORY_SERVER_CONFIG is required");
const config = JSON.parse(rawConfig);
if (typeof config?.databasePath !== "string") throw new Error("Memory server database path is required");

const jiti = createJiti(import.meta.url);
const { MemorySettingsStore } = await jiti.import("../settings.ts");
if (new MemorySettingsStore(dirname(config.databasePath)).isEnabled()) {
	const { runMemoryServerFromEnvironment } = await jiti.import("./runtime.ts");
	await runMemoryServerFromEnvironment();
}
