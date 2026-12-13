import { describe, expect, it, vi } from "vitest";
import type { TaggedEvent } from "@comfy-workbench/protocol";
import { WorkbenchHttpError } from "../src/errors";
import { WorkbenchClient } from "../src/http";

function sseStreamResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("WorkbenchEventStream", () => {
  it("parses chunked SSE frames, dispatches typed events, and sends Bearer + Last-Event-ID", async () => {
    const ev1: TaggedEvent = {
      id: 1,
      timestampMs: 1_700_000_000_000,
      sensitivity: "public",
      event: { type: "settings_changed", keys: ["locale"], updatedAt: "2026-12-08T17:00:00Z" },
    };
    const ev2: TaggedEvent = {
      id: 2,
      timestampMs: 1_700_000_001_000,
      sensitivity: "userContent",
      event: {
        type: "collection_updated",
        collectionId: "col-7",
        revision: "rev-2",
        updatedAt: "2026-12-08T17:00:01Z",
      },
    };

    const payload1 = JSON.stringify(ev1);
    const payload2 = JSON.stringify(ev2);

    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseStreamResponse([
          ": ping\n\n",
          `id: 1\nevent: domain\ndata: ${payload1.slice(0, 18)}`,
          `${payload1.slice(18)}\n\n`,
        ]),
      )
      .mockResolvedValueOnce(
        sseStreamResponse([`id: 2\r\ndata: ${payload2}\r\n\r\n`]),
      );

    const client = new WorkbenchClient({
      baseUrl: "http://127.0.0.1:8765",
      getToken: () => "tok-123",
      fetch: mockFetch,
    });

    const received: TaggedEvent[] = [];
    const collectionUpdates: Array<{ collectionId: string; revision: string }> = [];
    const connectionStates: boolean[] = [];
    const sleepCalls: number[] = [];

    const stream = client.events({
      maxRetries: 2,
      initialReconnectMs: 100,
      jitterRatio: 0,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      onConnectionChange: (connected) => connectionStates.push(connected),
    });

    stream.subscribe((tagged) => received.push(tagged));
    stream.on("collection_updated", (event) => {
      collectionUpdates.push({ collectionId: event.collectionId, revision: event.revision });
      stream.close();
    });

    stream.start();
    await stream.waitForClose();

    expect(received).toHaveLength(2);
    expect(received[0]?.id).toBe(1);
    expect(received[1]?.id).toBe(2);
    expect(collectionUpdates).toEqual([{ collectionId: "col-7", revision: "rev-2" }]);
    expect(stream.lastEventId).toBe("2");
    expect(sleepCalls).toEqual([100]);
    expect(connectionStates).toEqual([true, false, true, false]);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const firstHeaders = new Headers(mockFetch.mock.calls[0]?.[1]?.headers);
    expect(firstHeaders.get("Authorization")).toBe("Bearer tok-123");
    expect(firstHeaders.get("Last-Event-ID")).toBeNull();
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe("http://127.0.0.1:8765/api/events");

    const secondHeaders = new Headers(mockFetch.mock.calls[1]?.[1]?.headers);
    expect(secondHeaders.get("Last-Event-ID")).toBe("1");
  });

  it("backs off exponentially and stops after maxRetries on transient errors", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("socket closed"));
    const client = new WorkbenchClient({ baseUrl: "http://127.0.0.1:8765", fetch: mockFetch });
    const sleepCalls: number[] = [];
    const errors: unknown[] = [];

    const stream = client.events({
      initialReconnectMs: 50,
      maxReconnectMs: 150,
      backoffFactor: 2,
      jitterRatio: 0,
      maxRetries: 3,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      onError: (err) => errors.push(err),
    });

    stream.start();
    await stream.waitForClose();

    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(sleepCalls).toEqual([50, 100, 150]);
    expect(errors).toHaveLength(4);
  });

  it("stops retrying immediately on 401 UNAUTHORIZED", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: "UNAUTHORIZED",
          message: "Token expired",
          retryable: false,
          details: null,
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = new WorkbenchClient({ baseUrl: "http://127.0.0.1:8765", fetch: mockFetch });
    const errors: unknown[] = [];
    const sleep = vi.fn(async () => undefined);

    const stream = client.events({
      maxRetries: 5,
      sleep,
      onError: (err) => errors.push(err),
    });

    stream.start();
    await stream.waitForClose();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(WorkbenchHttpError);
  });
});
