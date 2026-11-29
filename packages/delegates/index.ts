/**
 * The package root. A local extension re-exports `createDelegatesExtension`
 * with its own definitions. The `@ftrdotdev/pi-delegates/agents` subpath exposes the
 * declarative surface without the factory.
 */
import { createDelegatesExtension } from "./src/extension/entry.ts";

export { createDelegatesExtension } from "./src/extension/entry.ts";
export default createDelegatesExtension();
