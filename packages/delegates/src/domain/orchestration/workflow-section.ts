/* oxlint-disable effecttsgo/async-function, effecttsgo/prefer-effect-array -- imports no Effect module, so the Effect-native form is unavailable */
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { section, type PromptSection } from "@earendil-works/pi-durable";

/**
 * The instruction a codemode definition gets instead of an ordinary task: the
 * user message is a script, and the model's one job is to pass it to `codemode`.
 */
export const WORKFLOW_SECTION_KEY = "workflow-script";

const WORKFLOW_INSTRUCTION = [
  "This conversation runs a workflow. The user message is a JavaScript script.",
  "Pass it verbatim to the codemode tool as its `code` argument, then answer with",
  "the value the script returns. Do not rewrite the script and do not run it any",
  "other way. The script calls the session's callable tools under the `runs`",
  "namespace, for example `await tools.launch({ agent, task })`.",
].join(" ");

/** The `workflow-script` section: selected with the `runs` extension, so only a workflow reads it. */
export const workflowSection = (): PromptSection =>
  section(WORKFLOW_SECTION_KEY, () => WORKFLOW_INSTRUCTION);

const REFUSAL = "this runtime runs no script.";

/**
 * The read-only runtime's sandbox: it never starts a worker, and a start fails
 * with a text the registry's diagnostic wrapper prefixes, so a viewer stays a viewer.
 */
export class RefusingSandbox {
  readonly tools: readonly never[] = [];
  readonly globals: readonly never[] = [];
  registerTool(): void {}
  unregisterTool(): boolean {
    return false;
  }
  async execute(): Promise<never> {
    throw new Error(`workflow sandbox: ${REFUSAL}`);
  }
  start(): never {
    throw new Error(REFUSAL);
  }
  async close(): Promise<void> {}
}

/** The read-only sandbox, typed for the registry. */
export const refusingSandbox = (): CodemodeSandboxBase =>
  new RefusingSandbox() as unknown as CodemodeSandboxBase;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The sandbox the registry installs: it delegates everything, and a `start()`
 * rejection carries the sandbox's name, so a failed run says where it failed.
 */
class DiagnosticSandbox {
  constructor(readonly inner: CodemodeSandboxBase) {}

  get tools() {
    return this.inner.tools;
  }

  get globals() {
    return this.inner.globals;
  }

  registerTool(tool: Parameters<CodemodeSandboxBase["registerTool"]>[0]): void {
    this.inner.registerTool(tool);
  }

  unregisterTool(name: string): boolean {
    return this.inner.unregisterTool(name);
  }

  execute(
    code: string,
    options?: Parameters<CodemodeSandboxBase["execute"]>[1],
  ): ReturnType<CodemodeSandboxBase["execute"]> {
    return this.inner.execute(code, options);
  }

  start(
    code: string,
    options: Parameters<CodemodeSandboxBase["start"]>[1],
  ): ReturnType<CodemodeSandboxBase["start"]> {
    try {
      return this.inner.start(code, options);
    } catch (error) {
      throw new Error(`workflow sandbox: ${messageOf(error)}`);
    }
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

/** The one sandbox per runtime, with the diagnostic prefix. */
export const diagnosticSandbox = (inner: CodemodeSandboxBase): CodemodeSandboxBase =>
  new DiagnosticSandbox(inner) as unknown as CodemodeSandboxBase;
