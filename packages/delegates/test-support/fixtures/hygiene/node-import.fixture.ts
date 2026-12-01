import { readFileSync } from "node:fs";

/** The guard's bad example: a test file that reaches for a node: module. */
export const contents = (path: string): string => readFileSync(path, "utf8");
