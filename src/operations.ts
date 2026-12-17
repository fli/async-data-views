import { ScopeUnavailableError } from "./authority.js";
import type {
  Call,
  Command,
  CommandOperation,
  CommandOptions,
  CommandRequest,
  CommandResponse,
  CommandResult,
  ConfirmedTarget,
  Exact,
  ExactCall,
  BuildPayload,
  RecoveryToken,
  Scope,
  Schema,
  TargetDefinition,
  WriteBinding,
} from "./contracts.js";
import { canonical } from "./identity.js";
import {
  createBinding,
  exact,
  lookup,
  register,
  synchronous,
  validateDefinition,
  type CommandBinding,
  type CommandDefinition,
  type ResourceRef,
} from "./model.js";
import type { DecodedSnapshot } from "./observations.js";
import { isResource } from "./resources.js";
import { runtimeOf, type Runtime } from "./scope.js";

interface Target {
  readonly runtime: Runtime;
  readonly ref: ResourceRef;
  readonly revision: string;
  readonly data: unknown;
  readonly command?: Command;
  readonly isCurrent?: () => boolean;
}

interface Operation {
  readonly runtime: Runtime;
  readonly binding: CommandBinding;
  readonly definition: CommandDefinition;
  readonly ref: ResourceRef | undefined;
  readonly request: CommandRequest<Command>;
  recoveryToken?: RecoveryToken<Command>;
  recovery?: CommandOperation;
}

const definitions = new WeakMap<Command, CommandDefinition>();
const targets = new WeakMap<object, Target>();
const owners = new WeakMap<CommandOperation, Runtime>();
const recoveries = new WeakMap<RecoveryToken<Command>, Operation>();

export function defineCommand<
  const Id extends string,
  const B extends TargetDefinition,
  I,
  T,
  A extends object = object,
>(
  options: Exact<A, CommandOptions<Id, B, I, T>>,
): {
  readonly prepare: Command.Prepare<Id, B, I, T>;
} {
  exact(options, ["id", "target", "inputSchema", "outputSchema"]);
  const { id, target, inputSchema, outputSchema } = options;
  validateDefinition(id, inputSchema, outputSchema);
  if (target !== "scope" && !isResource(target)) {
    throw new TypeError("Invalid command");
  }
  function prepare<const P>(
    build: BuildPayload<B, I, P>,
  ): Command<Id, B, I, Schema.Result<P>, T> {
    if (typeof build !== "function") {
      throw new TypeError("Expected a command payload builder");
    }
    const command = Object.freeze({
      bind(binding: WriteBinding<Command>) {
        exact(binding, ["execute", "recover"]);
        const { execute, recover } = binding;
        if (
          typeof execute !== "function" ||
          ("recover" in binding && typeof recover !== "function")
        ) {
          throw new TypeError("Invalid command binding");
        }
        return createBinding({
          type: "command",
          command,
          id,
          execute,
          ...(recover ? { recover } : {}),
        });
      },
    }) as unknown as Command<Id, B, I, Schema.Result<P>, T>;
    definitions.set(command, {
      id,
      target,
      inputSchema,
      outputSchema,
      prepare: build,
    } as unknown as CommandDefinition);
    return command;
  }
  return Object.freeze({ prepare });
}

export function attachTarget(snapshot: object, target: Target): () => void {
  targets.set(snapshot, target);
  return () => {
    targets.delete(snapshot);
  };
}

function confirm(
  operation: Operation,
  row: DecodedSnapshot,
): ConfirmedTarget<Command> {
  const confirmed = Object.freeze({
    key: row.ref.key,
    data: row.data,
  }) as ConfirmedTarget<Command>;
  targets.set(confirmed, {
    runtime: operation.runtime,
    ref: row.ref,
    revision: row.revision,
    data: row.data,
    command: operation.binding.command,
  });
  return confirmed;
}

export function operationOwner(
  operation: CommandOperation,
): Runtime | undefined {
  return owners.get(operation);
}

function blocked(reason: "stale" | "closed" | "invalid"): CommandOperation {
  return Promise.resolve({
    status: "not-started" as const,
    reason,
  }) as CommandOperation;
}

function uncertain(
  operation: Operation,
  reason: unknown,
): CommandResult<Command> {
  const { runtime, binding, request } = operation;
  let recoveryToken: RecoveryToken<Command> | null = null;
  if (binding.recover && !runtime.signal.aborted) {
    operation.recoveryToken ??= register(recoveries, operation);
    recoveryToken = operation.recoveryToken;
    delete operation.recovery;
  }
  return {
    status: "unknown",
    reason,
    recoveryToken,
    operationId: request.operationId,
  };
}

function complete(
  operation: Operation,
  response: CommandResponse<unknown>,
): CommandResult<Command> {
  const { runtime, ref, definition, request } = operation;
  const { operationId } = request;
  let accepted: DecodedSnapshot | undefined;
  if (!runtime.signal.aborted) {
    try {
      accepted = runtime.applySnapshots(
        response.snapshots,
        response.status === "rejected" ? undefined : ref,
      );
    } catch (reason) {
      if (response.status === "committed") {
        return {
          status: "committed-with-unusable-response",
          operationId,
          reason,
        };
      }
    }
  }
  switch (response.status) {
    case "unknown":
      return uncertain(operation, response.reason);
    case "rejected":
    case "committed-with-unusable-response":
      return { status: response.status, operationId, reason: response.reason };
    case "committed":
      try {
        const output = definition.outputSchema.parse(response.output);
        return {
          status: "committed",
          operationId,
          output,
          confirmedTarget:
            accepted && !runtime.signal.aborted
              ? confirm(operation, accepted)
              : null,
        };
      } catch (reason) {
        return {
          status: "committed-with-unusable-response",
          operationId,
          reason,
        };
      }
    default:
      return uncertain(operation, new TypeError("Invalid command response"));
  }
}

function validateResponse(value: unknown): void {
  if (
    typeof value !== "object" ||
    value === null ||
    !("status" in value) ||
    (value.status !== "committed" &&
      value.status !== "rejected" &&
      value.status !== "committed-with-unusable-response" &&
      value.status !== "unknown")
  ) {
    throw new TypeError("Invalid command response");
  }
}

function start(
  operation: Operation,
  send: CommandBinding["execute"],
): CommandOperation {
  const { runtime, request } = operation;
  const promise = Promise.resolve().then(async () => {
    if (request.signal.aborted) {
      return { status: "not-started", reason: "closed" } as const;
    }
    let response: CommandResponse<unknown>;
    try {
      response = await send(request);
      validateResponse(response);
    } catch (reason) {
      if (reason instanceof ScopeUnavailableError) {
        runtime.dispose(reason);
      }
      response = { status: "unknown", reason, snapshots: [] };
    }
    return complete(operation, response);
  }) as CommandOperation;
  owners.set(promise, runtime);
  return promise;
}

function prepareCommand({
  command,
  target,
  input,
}: Call<Command>): CommandOperation {
  const definition = lookup(definitions, command);
  const selected = targets.get(target);
  const runtime =
    definition.target === "scope"
      ? runtimeOf(target as Scope)
      : selected?.runtime;
  if (!runtime || selected?.isCurrent?.() === false) {
    return blocked("stale");
  }
  if (runtime.signal.aborted) {
    return blocked("closed");
  }
  if (
    (definition.target !== "scope" &&
      definition.target !== selected?.ref.resource) ||
    (selected?.command && selected.command !== command)
  ) {
    return blocked("invalid");
  }
  const binding = runtime.binding(definition.id);
  if (binding.type !== "command" || binding.command !== command) {
    return blocked("invalid");
  }
  const data = selected
    ? Object.freeze({
        key: selected.ref.key,
        revision: selected.revision,
        data: selected.data,
      })
    : null;
  const payload = synchronous(
    definition.prepare({
      target: data,
      input: canonical(definition.inputSchema.parse(input)),
    }),
  );
  const request = Object.freeze({
    payload: canonical(payload),
    operationId: crypto.randomUUID(),
    scopeKey: runtime.scopeKey,
    signal: runtime.signal,
  });
  return start(
    { runtime, binding, definition, ref: selected?.ref, request },
    binding.execute,
  );
}

export function executeCommand<C extends Command, const A extends Call<C>>(
  options: ExactCall<C, A>,
): CommandOperation<C>;
export function executeCommand(options: Call<Command>): CommandOperation {
  try {
    exact(options, ["command", "target", "input"]);
    return prepareCommand(options);
  } catch {
    return blocked("invalid");
  }
}

export function recoverOperation<
  C extends Command,
  A extends { readonly recoveryToken: RecoveryToken<C> },
>(
  options: Exact<A, { readonly recoveryToken: RecoveryToken<C> }>,
): CommandOperation<C>;
export function recoverOperation(options: {
  readonly recoveryToken: RecoveryToken<Command>;
}): CommandOperation {
  try {
    exact(options, ["recoveryToken"]);
    const operation = lookup(recoveries, options.recoveryToken);
    if (operation.runtime.signal.aborted) {
      return blocked("closed");
    }
    if (!operation.binding.recover) {
      return blocked("invalid");
    }
    operation.recovery ??= start(operation, operation.binding.recover);
    return operation.recovery;
  } catch {
    return blocked("invalid");
  }
}
