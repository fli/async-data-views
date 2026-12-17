import { canonical, snapshot, type Json } from "./identity.js";
import type {
  Handler,
  RawSnapshot,
  Read,
  ResourceBinding,
  ResourceRef,
} from "./model.js";
import { refOf } from "./resources.js";

export interface SerializedSnapshot {
  readonly scopeKey: string;
  readonly id: string;
  readonly key: Json;
  readonly revision: string;
  readonly rawData: Json;
}

export interface DecodedSnapshot extends RawSnapshot {
  readonly data: unknown;
}

export function readSnapshot(item: DecodedSnapshot): Read {
  return { ref: item.ref, promise: Promise.resolve(item) };
}

interface Host {
  readonly scopeKey: string;
  binding(id: string): Handler;
}

export class Revisions {
  private readonly floors = new Map<string, string>();
  private readonly host: Host;
  constructor(host: Host) {
    this.host = host;
  }

  private binding(ref: ResourceRef): ResourceBinding {
    const binding = this.host.binding(ref.id);
    if (binding.type !== "resource" || binding.resource !== ref.resource) {
      throw new TypeError("Expected a bound resource: " + ref.id);
    }
    return binding;
  }

  fromServer(row: SerializedSnapshot): DecodedSnapshot {
    if (row.scopeKey !== this.host.scopeKey) {
      throw new Error("Snapshot scope mismatch");
    }
    const binding = this.host.binding(row.id);
    if (binding.type !== "resource" || typeof row.revision !== "string") {
      throw new TypeError("Invalid server snapshot");
    }
    return this.decode({
      ref: refOf(binding.resource, row.key),
      revision: row.revision,
      rawData: canonical(row.rawData),
    });
  }

  decode(row: RawSnapshot): DecodedSnapshot {
    const binding = this.binding(row.ref);
    return { ...row, data: snapshot(binding.decode(row.rawData)) };
  }

  choose(
    incoming: DecodedSnapshot,
    previous?: DecodedSnapshot,
  ): DecodedSnapshot | undefined {
    const { ref, revision } = incoming;
    const floor = previous?.revision ?? this.floors.get(ref.cacheKey);
    if (floor === undefined) {
      return incoming;
    }
    const order = this.binding(ref).compareRevisions(revision, floor);
    if (!Number.isFinite(order)) {
      throw new TypeError("Invalid revision comparison");
    }
    if (order < 0) {
      return previous;
    }
    if (order === 0 && previous) {
      if (
        JSON.stringify(incoming.rawData) !== JSON.stringify(previous.rawData)
      ) {
        throw new Error("Conflicting values at equal revision");
      }
      return previous;
    }
    return incoming;
  }

  acceptRead(row: RawSnapshot, previous?: DecodedSnapshot): DecodedSnapshot {
    const accepted = this.choose(this.decode(row), previous);
    if (!accepted) {
      throw new Error("Read is older than the accepted revision");
    }
    this.record(accepted);
    return accepted;
  }

  record(item: DecodedSnapshot): void {
    this.floors.set(item.ref.cacheKey, item.revision);
  }

  clear(): void {
    this.floors.clear();
  }
}
