import { snapshot } from "./identity.js";
import type {
  Handler,
  Load,
  Read,
  ResourceBinding,
  ResourceRef,
} from "./model.js";
import type { DecodedSnapshot } from "./observations.js";

export class Entry {
  generation = 0;
  failed = false;
  pins = 0;
  wake: (() => void) | undefined;
  cached: Read | undefined;
  active: Read | undefined;
  staged: Entry | undefined;
  accepted: DecodedSnapshot | undefined;
  readonly parents: Set<Entry> = new Set();
  readonly dependencies: Set<Entry> = new Set();
  readonly listeners: Set<() => void> = new Set();
  readonly ref: ResourceRef;
  readonly binding: ResourceBinding | undefined;
  constructor(ref: ResourceRef, bindings: ReadonlyMap<string, Handler>) {
    this.ref = ref;
    const binding = bindings.get(ref.id);
    if (!binding && !ref.compute) {
      throw new TypeError("Missing binding: " + ref.id);
    }
    if (binding) {
      if (binding.type !== "resource" || binding.resource !== ref.resource) {
        throw new TypeError("Conflicting binding: " + ref.id);
      }
      this.binding = binding;
    }
  }

  async compose(load: Load): Promise<unknown> {
    if (!this.ref.compute) {
      throw new TypeError("Missing server data: " + this.ref.id);
    }
    return snapshot(await this.ref.compute(load));
  }

  link(child: Entry): void {
    if (dependsOn(child, this)) {
      throw new Error("Cyclic resource dependency: " + child.ref.id);
    }
    this.dependencies.add(child);
    child.parents.add(this);
  }

  retainDependencies(
    used: ReadonlySet<Entry>,
    release: (child: Entry) => void,
  ): void {
    for (const child of this.dependencies) {
      if (!used.has(child)) {
        child.parents.delete(this);
        this.dependencies.delete(child);
        release(child);
      }
    }
  }
}

function dependsOn(
  entry: Entry,
  target: Entry,
  visited: Set<Entry> = new Set(),
): boolean {
  if (entry === target) {
    return true;
  }
  if (visited.has(entry)) {
    return false;
  }
  visited.add(entry);
  return [...entry.dependencies].some((child) =>
    dependsOn(child, target, visited),
  );
}
