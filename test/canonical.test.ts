import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement, act, useLayoutEffect } from "react";
import {
  executeCommand,
  recoverOperation,
  type CommandOperation,
} from "async-data-views";
import { useResourceView, useViewSnapshot } from "async-data-views/react";
import { course, renameCourse, open, makeCourseSnapshot } from "./course.ts";
import { render, container } from "./dom.ts";
import { Slot } from "./fixtures.ts";

void test("rename a course and recover the same operation after a lost reply", async () => {
  const calls: string[] = [];
  const scope = open({
    async read(id) {
      return makeCourseSnapshot(id, "1", "Before");
    },
    async send({ operationId, payload }) {
      calls.push(operationId);
      if (calls.length === 1) {
        throw new Error("Reply lost");
      }
      return {
        status: "committed",
        output: payload.title,
        snapshots: [makeCourseSnapshot(payload.courseId, "2", payload.title)],
      };
    },
  });
  const saveTitle = new Slot<
    (title: string) => CommandOperation<typeof renameCourse>
  >();
  function Editor({ courseId }: { readonly courseId: string }) {
    const view = useResourceView({ scope, resource: course, key: courseId });
    const snapshot = useViewSnapshot({ view });
    function save(title: string) {
      return executeCommand({
        command: renameCourse,
        target: snapshot,
        input: { title },
      });
    }
    useLayoutEffect(() => {
      saveTitle.current = save;
    });
    return snapshot.data.title;
  }
  await render(createElement(Editor, { courseId: "intro" }));
  assert.equal(container.textContent, "Before");
  await act(async () => {
    const result = await saveTitle.current("After");
    if (result.status !== "unknown" || !result.recoveryToken) {
      throw new Error("Expected a recovery token");
    }
    const { recoveryToken } = result;
    const recovered = await recoverOperation({ recoveryToken });
    assert.equal(recovered.status, "committed");
  });
  assert.deepEqual(calls, [calls[0], calls[0]]);
  assert.equal(container.textContent, "After");
  await render(null);
  scope.dispose();
});
