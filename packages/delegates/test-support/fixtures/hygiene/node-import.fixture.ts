/* oxlint-disable effecttsgo/node-builtin-import -- imports no Effect module, so the Effect-native form is unavailable */
import { readFileSync } from "node:fs";

/** The guard's bad example: a test file that reaches for a node: module. */
export const contents = (path: string): string => readFileSync(path, "utf8");
