import { createScope } from "async-data-views";
import { score, readScore, scoreSnapshot, scoreSource } from "./score.ts";
export function server(revision: number, scopeKey = "viewer") {
  return createScope({
    scopeKey,
    bindings: [
      score.bind({
        maxBatchSize: 40,
        async read({ keys }) {
          return keys.map((key) =>
            scoreSnapshot(key, key === "B" ? 2 : revision),
          );
        },
      }),
    ],
  });
}

export async function delivery(revision: number, scopeKey = "viewer") {
  const scope = server(revision, scopeKey);
  const data = await readScore(scope, "A");
  scope.dispose();
  return structuredClone(data);
}

export function browser() {
  let reads = 0;
  const source = scoreSource();
  const scope = createScope({
    scopeKey: "viewer",
    sources: [source.connect],
    bindings: [
      score.bind({
        maxBatchSize: 40,
        async read({ keys }) {
          reads += keys.length;
          return keys.map((key) => scoreSnapshot(key, 3));
        },
      }),
    ],
  });
  return {
    scope,
    publish: (revision: number) => {
      source.publish("A", revision);
    },
    reads: () => reads,
  };
}
