import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ROOT, startServer, type TestServer } from "./helpers";

let server: TestServer;

beforeAll(async () => {
  server = await startServer();
});

afterAll(() => server.stop());

/** Send JSON-RPC messages to mcp.ts over stdin and collect one reply per request. */
async function mcp(messages: Array<object | string>): Promise<any[]> {
  const proc = Bun.spawn(["bun", join(ROOT, "mcp.ts")], {
    env: { ...process.env, BUNDO_PORT: String(server.port) },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const hasId = (m: object | string): boolean => {
    let value: unknown = m;
    if (typeof m === "string") {
      try {
        value = JSON.parse(m.trim());
      } catch {
        return false;
      }
    }
    return (
      typeof value === "object" &&
      value !== null &&
      "id" in (value as Record<string, unknown>)
    );
  };
  const expected = messages.filter(hasId).length;
  for (const m of messages) {
    if (typeof m === "string") {
      await proc.stdin.write(m.endsWith("\n") ? m : m + "\n");
    } else {
      await proc.stdin.write(JSON.stringify(m) + "\n");
    }
  }
  await proc.stdin.flush();

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 10_000;
  while (
    text.split("\n").filter(Boolean).length < expected &&
    Date.now() < deadline
  ) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  proc.kill();
  const replies = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  if (replies.length < expected) {
    // Say what came back, so a missing reply can be traced to a crash or a slow server.
    const stderr = await new Response(proc.stderr).text();
    throw new Error(
      `mcp.ts sent ${replies.length} of ${expected} replies; stdout: ${text.slice(0, 500)}; stderr: ${stderr.slice(0, 2000)}`,
    );
  }
  return replies;
}

describe("mcp server", () => {
  test("initialize, list tools, add and list a task", async () => {
    const replies = await mcp([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "add_task", arguments: { title: "From MCP" } },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "list_tasks", arguments: {} },
      },
    ]);
    const byId = (id: number) => replies.find((r) => r.id === id);

    expect(byId(1).result.serverInfo.name).toBe("bun-do");
    expect(byId(2).result.tools.map((t: { name: string }) => t.name)).toContain(
      "add_task",
    );
    expect(JSON.parse(byId(3).result.content[0].text).title).toBe("From MCP");
    const listed = JSON.parse(byId(4).result.content[0].text).tasks;
    expect(listed.map((t: { title: string }) => t.title)).toContain("From MCP");
  });

  test("an unknown method is a JSON-RPC error", async () => {
    const [reply] = await mcp([{ jsonrpc: "2.0", id: 9, method: "nope" }]);
    expect(reply.error.code).toBe(-32601);
  });

  test("add_task and update_task accept tags, and list_tasks can filter", async () => {
    const replies = await mcp([
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "add_task",
          arguments: {
            title: "Tagged via MCP",
            tags: ["Agent"],
            amount: "12",
            currency: "EUR",
            recurrence: { type: "weekly", dow: 0 },
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_tasks", arguments: { tag: "#AGENT" } },
      },
    ]);
    const byId = (id: number) => replies.find((r) => r.id === id);
    const tools = byId(1).result.tools;
    const addTool = tools.find((t: { name: string }) => t.name === "add_task");
    const updateTool = tools.find(
      (t: { name: string }) => t.name === "update_task",
    );
    const listTool = tools.find(
      (t: { name: string }) => t.name === "list_tasks",
    );
    for (const field of ["tags", "recurrence", "amount", "currency"]) {
      expect(addTool.inputSchema.properties[field]).toBeDefined();
      expect(updateTool.inputSchema.properties[field]).toBeDefined();
    }
    expect(listTool.inputSchema.properties.tag).toBeDefined();

    const added = JSON.parse(byId(2).result.content[0].text);
    expect(added.tags).toEqual(["agent"]);
    expect(added.amount).toBe("12");
    expect(added.currency).toBe("EUR");
    expect(added.recurrence).toEqual({ type: "weekly", dow: 0 });

    const listed = JSON.parse(byId(3).result.content[0].text).tasks;
    expect(
      listed.every((t: { tags: string[] }) => t.tags.includes("agent")),
    ).toBe(true);
    expect(listed.map((t: { id: string }) => t.id)).toContain(added.id);

    const updated = await mcp([
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "update_task",
          arguments: { id: added.id, tags: "home, work" },
        },
      },
    ]);
    expect(JSON.parse(updated[0].result.content[0].text).tags).toEqual([
      "home",
      "work",
    ]);
  });

  test("recurrence accepts the new types and interval", async () => {
    const replies = await mcp([
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "add_task",
          arguments: {
            title: "Weekday task",
            recurrence: { type: "weekdays" },
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "add_task",
          arguments: {
            title: "Biweekly task",
            date: "2026-10-07",
            recurrence: { type: "weekly", interval: 2 },
          },
        },
      },
    ]);
    const byId = (id: number) => replies.find((r) => r.id === id);
    const tools = byId(1).result.tools;
    for (const name of ["add_task", "update_task"]) {
      const tool = tools.find((t: { name: string }) => t.name === name);
      const schema = tool.inputSchema.properties.recurrence.anyOf.find(
        (s: { type: string }) => s.type === "object",
      );
      expect(schema.properties.type.enum).toEqual([
        "daily",
        "weekdays",
        "weekly",
        "monthly",
        "yearly",
      ]);
      expect(schema.properties.interval).toBeDefined();
    }

    expect(JSON.parse(byId(2).result.content[0].text).recurrence).toEqual({
      type: "weekdays",
    });
    // A weekly rule without dow takes it from the task's date (2026-10-07 is a Wednesday, dow 2).
    expect(JSON.parse(byId(3).result.content[0].text).recurrence).toEqual({
      type: "weekly",
      dow: 2,
      interval: 2,
    });
  });

  test("a failed tool call is a result with isError, not a JSON-RPC error", async () => {
    const [reply] = await mcp([
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "update_task",
          arguments: { id: "no-such-id", done: true },
        },
      },
    ]);
    expect(reply.result.isError).toBe(true);
    expect(reply.error).toBeUndefined();
    expect(reply.result.content[0].type).toBe("text");
  });

  test("tools/call with an unknown tool name returns an isError result", async () => {
    const [reply] = await mcp([
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "no_such_tool", arguments: {} },
      },
    ]);
    expect(reply.result.isError).toBe(true);
    expect(reply.error).toBeUndefined();
    expect(reply.result.content[0].text).toBe("Unknown tool: no_such_tool");
  });

  test("non-JSON and empty lines are skipped and the next request still replies", async () => {
    const [reply] = await mcp([
      "this is not json",
      "",
      { jsonrpc: "2.0", id: 8, method: "tools/list" },
    ]);
    expect(reply.id).toBe(8);
    expect(Array.isArray(reply.result.tools)).toBe(true);
  });

  test("the text of a failed call to the task server contains the HTTP status", async () => {
    const [reply] = await mcp([
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "update_task",
          arguments: { id: "no-such-id", done: true },
        },
      },
    ]);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("HTTP 404");
  });

  test("id null is echoed, a missing or non-text method is -32601, and a missing version still starts", async () => {
    const replies = await mcp([
      { jsonrpc: "2.0", id: null, method: "tools/list" },
      { jsonrpc: "2.0", id: 10 },
      { jsonrpc: "2.0", id: 11, method: 999 },
    ]);
    expect(replies).toHaveLength(3);
    expect(replies[0].id).toBeNull();
    expect(Array.isArray(replies[0].result.tools)).toBe(true);
    expect(replies[1].id).toBe(10);
    expect(replies[1].error.code).toBe(-32601);
    expect(replies[2].id).toBe(11);
    expect(replies[2].error.code).toBe(-32601);

    const dir = mkdtempSync(join(tmpdir(), "bun-do-mcp-"));
    try {
      copyFileSync(join(ROOT, "mcp.ts"), join(dir, "mcp.ts"));
      writeFileSync(join(dir, "package.json"), "{}\n");
      const proc = Bun.spawn(["bun", join(dir, "mcp.ts")], {
        env: { ...process.env, BUNDO_PORT: String(server.port) },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      await proc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n",
      );
      await proc.stdin.flush();
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const deadline = Date.now() + 10_000;
      while (!text.includes("\n") && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
      }
      proc.kill();
      expect(text.trim().length).toBeGreaterThan(0);
      const reply = JSON.parse(text.trim().split("\n")[0]);
      expect(reply.id).toBe(1);
      expect(reply.result.serverInfo.name).toBe("bun-do");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
