import assert from "node:assert/strict";
import test from "node:test";

import { Effect } from "effect";
import * as Y from "yjs";

import { decodeBase64, encodeBase64 } from "@earendil-works/inkling-collaboration";

import { makeCollaborationClient, unsavedAfterMilliseconds } from "../src/collaboration.ts";
import type { CollaborationCallbacks, ConnectionState } from "../src/collaboration.ts";

interface FakeSocketEvent {
  readonly data?: unknown;
}

type FakeSocketListener = (event: FakeSocketEvent) => void;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readonly sent: string[] = [];
  closeCode: number | undefined;
  readyState = FakeWebSocket.CONNECTING;
  readonly #listeners = new Map<string, Set<FakeSocketListener>>();

  addEventListener(type: string, listener: FakeSocketListener): void {
    const listeners = this.#listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(type, listeners);
  }

  close(code?: number): void {
    this.closeCode = code;
    this.readyState = FakeWebSocket.CLOSED;
    this.#emit("close", {});
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.#emit("open", {});
  }

  receive(data: string): void {
    this.#emit("message", { data });
  }

  send(data: unknown): void {
    this.sent.push(String(data));
  }

  #emit(type: string, event: FakeSocketEvent): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }
}

interface CollaborationHarness {
  readonly sockets: readonly FakeWebSocket[];
  /** Scheduled `window.setTimeout` callbacks when timers are manual. */
  readonly timers: Map<number, () => void>;
  /** Dispatches `beforeunload` and reports whether a listener asked to keep the page. */
  readonly unload: () => boolean;
  readonly windowListenerCount: () => number;
}

async function withCollaborationGlobals(
  options: { readonly manualTimers: boolean },
  run: (harness: CollaborationHarness) => Promise<void>,
): Promise<void> {
  const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const sockets: FakeWebSocket[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const unloadListeners = new Set<(event: { preventDefault: () => void }) => void>();
  const windowListeners = {
    addEventListener: (type: string, listener: (event: { preventDefault: () => void }) => void) => {
      if (type === "beforeunload") unloadListeners.add(listener);
    },
    removeEventListener: (
      type: string,
      listener: (event: { preventDefault: () => void }) => void,
    ) => {
      if (type === "beforeunload") unloadListeners.delete(listener);
    },
  };
  const unload = (): boolean => {
    let prevented = false;
    const event = { preventDefault: () => (prevented = true), returnValue: undefined };
    for (const listener of unloadListeners) listener(event);
    return prevented;
  };
  class TestWebSocket extends FakeWebSocket {
    constructor() {
      super();
      sockets.push(this);
    }
  }

  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    value: TestWebSocket,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: options.manualTimers
      ? {
          ...windowListeners,
          clearTimeout: (id: number) => timers.delete(id),
          setTimeout: (callback: () => void) => {
            const id = nextTimer++;
            timers.set(id, callback);
            return id;
          },
        }
      : {
          ...windowListeners,
          clearTimeout: globalThis.clearTimeout.bind(globalThis),
          setTimeout: globalThis.setTimeout.bind(globalThis),
        },
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: new URL("http://inkling.example/documents/document_test/edit"),
  });

  try {
    await run({ sockets, timers, unload, windowListenerCount: () => unloadListeners.size });
  } finally {
    restoreGlobal("WebSocket", originalWebSocket);
    restoreGlobal("window", originalWindow);
    restoreGlobal("location", originalLocation);
  }
}

function testCallbacks(states: ConnectionState[]): CollaborationCallbacks {
  return {
    onComments: () => undefined,
    onError: (message) => assert.fail(message),
    onMetadata: () => undefined,
    onPermissions: () => undefined,
    onPresence: () => undefined,
    onPresenceLeft: () => undefined,
    onRevision: () => undefined,
    onState: (state) => states.push(state),
  };
}

function welcomeMessage(serverDocument: Y.Doc): string {
  return JSON.stringify({
    actions: ["edit-body", "read-working"],
    comments: { revision: 0, threads: [] },
    metadata: {
      approvers: [],
      authors: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      headRevision: 0,
      id: "document_test",
      labels: [],
      lifecycleState: "draft",
      relatedDocuments: [],
      reviewers: [],
      sharing: { access: "disabled", generation: 0 },
      title: "Server title",
      updatedAt: "2026-01-01T00:00:00.000Z",
      visibility: "private",
    },
    protocolVersion: 1,
    sequence: 0,
    stateUpdate: encodeBase64(Y.encodeStateAsUpdate(serverDocument)),
    type: "welcome",
  });
}

test("edits made before the collaboration welcome remain pending until acknowledged", async () => {
  await withCollaborationGlobals({ manualTimers: false }, async ({ sockets }) => {
    const localDocument = new Y.Doc();
    const serverDocument = new Y.Doc();
    serverDocument.getText("body").insert(0, "# Server title\n");
    const states: ConnectionState[] = [];

    try {
      const client = await Effect.runPromise(
        makeCollaborationClient(
          "document_test",
          localDocument,
          undefined,
          undefined,
          testCallbacks(states),
        ),
      );
      const socket = sockets[0];
      assert.ok(socket);

      localDocument.getText("body").insert(0, "typed before welcome");
      socket.open();
      await waitFor(() => socket.sent.some((payload) => JSON.parse(payload).type === "hello"));

      socket.receive(welcomeMessage(serverDocument));

      await waitFor(() => states.at(-1) === "saving");
      const updateMessage = await waitForValue(() =>
        socket.sent
          .map((payload) => JSON.parse(payload) as Readonly<Record<string, unknown>>)
          .find((message) => message["type"] === "body-update"),
      );
      assert.equal(states.at(-1), "saving");

      let flushed = false;
      const flush = Effect.runPromise(client.flush).then(() => {
        flushed = true;
        return undefined;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(flushed, false);

      const encodedUpdate = updateMessage["update"];
      const clientUpdateId = updateMessage["clientUpdateId"];
      assert.equal(typeof encodedUpdate, "string");
      assert.equal(typeof clientUpdateId, "string");
      Y.applyUpdate(serverDocument, await Effect.runPromise(decodeBase64(encodedUpdate)));
      assert.match(serverDocument.getText("body").toString(), /typed before welcome/u);

      socket.receive(
        JSON.stringify({
          clientUpdateId,
          documentRevision: 1,
          serverSequence: 1,
          type: "update-accepted",
        }),
      );
      await flush;
      assert.equal(states.at(-1), "ready");
      await Effect.runPromise(client.close);
    } finally {
      localDocument.destroy();
      serverDocument.destroy();
    }
  });
});

test("an edit is reported unsaved only after its acknowledgement stalls", async () => {
  await withCollaborationGlobals({ manualTimers: true }, async ({ sockets, timers }) => {
    const localDocument = new Y.Doc();
    const serverDocument = new Y.Doc();
    const states: ConnectionState[] = [];
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    const runTimers = (): void => {
      const due = [...timers.values()];
      timers.clear();
      for (const callback of due) callback();
    };

    try {
      const client = await Effect.runPromise(
        makeCollaborationClient(
          "document_test",
          localDocument,
          undefined,
          undefined,
          testCallbacks(states),
        ),
      );
      const socket = sockets[0];
      assert.ok(socket);
      socket.open();
      socket.receive(welcomeMessage(serverDocument));
      await waitFor(() => states.at(-1) === "ready");

      localDocument.getText("body").insert(0, "first");
      const firstId = await waitForValue(() => lastClientUpdateId(socket));
      assert.equal(states.at(-1), "saving");

      now += unsavedAfterMilliseconds - 1;
      localDocument.getText("body").insert(0, "second ");
      const secondId = await waitForValue(() => {
        const id = lastClientUpdateId(socket);
        return id === firstId ? undefined : id;
      });
      socket.receive(acceptedMessage(firstId, 1));
      await waitFor(() => states.filter((state) => state === "saving").length === 1);
      assert.equal(states.at(-1), "saving");

      now += unsavedAfterMilliseconds - 1;
      runTimers();
      assert.equal(states.at(-1), "saving", "the oldest pending edit has not stalled yet");

      now += 1;
      runTimers();
      assert.equal(states.at(-1), "unsaved");

      socket.receive(acceptedMessage(secondId, 2));
      await waitFor(() => states.at(-1) === "ready");
      assert.equal(timers.size, 0);
      assert.deepEqual(states, ["connecting", "ready", "saving", "unsaved", "ready"]);
      await Effect.runPromise(client.close);
    } finally {
      Date.now = realNow;
      localDocument.destroy();
      serverDocument.destroy();
    }
  });
});

test("closing the editor keeps pending edits on the wire until they are accepted", async () => {
  await withCollaborationGlobals(
    { manualTimers: true },
    async ({ sockets, timers, unload, windowListenerCount }) => {
      const localDocument = new Y.Doc();
      const serverDocument = new Y.Doc();
      const states: ConnectionState[] = [];

      try {
        const client = await Effect.runPromise(
          makeCollaborationClient(
            "document_test",
            localDocument,
            undefined,
            undefined,
            testCallbacks(states),
          ),
        );
        const socket = sockets[0];
        assert.ok(socket);
        socket.open();
        socket.receive(welcomeMessage(serverDocument));
        await waitFor(() => states.at(-1) === "ready");
        assert.equal(unload(), false, "nothing is pending, so leaving is fine");

        localDocument.getText("body").insert(0, "typed just before leaving");
        const firstId = await waitForValue(() => lastClientUpdateId(socket));
        assert.equal(unload(), true, "leaving now would drop the edit");

        await Effect.runPromise(client.close);
        assert.equal(socket.readyState, FakeWebSocket.OPEN, "the edit is still in flight");

        // A dropped connection reconnects and resends the edit.
        socket.close(1006);
        // Fire only the reconnect; the drain deadline stays pending.
        const [reconnectId, reconnect] = [...timers.entries()].at(-1) ?? [];
        assert.ok(reconnectId !== undefined && reconnect !== undefined);
        timers.delete(reconnectId);
        reconnect();
        const retry = sockets[1];
        assert.ok(retry);
        retry.open();
        retry.receive(welcomeMessage(serverDocument));
        await waitFor(() => lastClientUpdateId(retry) === firstId);

        retry.receive(acceptedMessage(firstId, 1));
        await waitFor(() => retry.readyState === FakeWebSocket.CLOSED);
        assert.equal(retry.closeCode, 1000);
        assert.equal(windowListenerCount(), 0);
        assert.equal(timers.size, 0);
        assert.equal(states.includes("disconnected"), false, "a closed editor hears nothing");
      } finally {
        localDocument.destroy();
        serverDocument.destroy();
      }
    },
  );
});

function lastClientUpdateId(socket: FakeWebSocket): string | undefined {
  const message = socket.sent
    .map((payload) => JSON.parse(payload) as Readonly<Record<string, unknown>>)
    .findLast((candidate) => candidate["type"] === "body-update");
  const id = message?.["clientUpdateId"];
  return typeof id === "string" ? id : undefined;
}

function acceptedMessage(clientUpdateId: string, documentRevision: number): string {
  return JSON.stringify({
    clientUpdateId,
    documentRevision,
    serverSequence: documentRevision,
    type: "update-accepted",
  });
}

async function waitFor(predicate: () => boolean, timeout = 2_000): Promise<void> {
  return waitUntil(predicate, Date.now() + timeout);
}

async function waitUntil(predicate: () => boolean, deadline: number): Promise<void> {
  if (predicate()) return;
  if (Date.now() >= deadline) throw new Error("Timed out waiting for collaboration state.");
  await new Promise((resolve) => setTimeout(resolve, 5));
  return waitUntil(predicate, deadline);
}

async function waitForValue<A>(read: () => A | undefined, timeout = 2_000): Promise<A> {
  let value = read();
  await waitFor(() => {
    value = read();
    return value !== undefined;
  }, timeout);
  return value as A;
}

function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor === undefined) {
    Reflect.deleteProperty(globalThis, name);
  } else {
    Object.defineProperty(globalThis, name, descriptor);
  }
}
