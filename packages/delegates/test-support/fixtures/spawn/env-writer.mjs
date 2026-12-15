// The environment probe the spawner test starts as a real child: it writes the
// names of the environment it received into its own working directory.
import { writeFileSync } from "node:fs";

writeFileSync(`${process.cwd()}/env.json`, JSON.stringify(Object.keys(process.env)));
