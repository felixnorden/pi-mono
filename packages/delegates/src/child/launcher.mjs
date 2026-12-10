/**
 * The child's process entry, in plain JavaScript so the loader needs no
 * transform to reach it. `jiti` loads the TypeScript entry with the version Pi
 * ships; the dynamic module load is the second promise periphery in the
 * change, and it stops here.
 */
import { createJiti } from "jiti";

process.title = "pi-delegates-child";

const jiti = createJiti(import.meta.url, { fsCache: true, moduleCache: true });
const loaded = await jiti.import("./main.ts");

if (typeof loaded.main !== "function") {
  process.exitCode = 1;
} else {
  await loaded.main();
}
