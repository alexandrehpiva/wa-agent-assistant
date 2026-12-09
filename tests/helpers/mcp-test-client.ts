/**
 * Minimal MCP client for tests: speaks raw JSON-RPC to the server over a pair of in-memory transports.
 * (The SDK client package is not installed; the protocol is small enough for this.)
 */
import { InMemoryTransport, type JSONRPCMessage, type McpServer } from "@modelcontextprotocol/server";

type Pending = { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void };

export interface RpcResponse {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export class McpTestClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private constructor(private readonly transport: InMemoryTransport) {}

  static async connect(server: McpServer): Promise<McpTestClient> {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new McpTestClient(clientSide);
    clientSide.onmessage = (message: JSONRPCMessage) => client.handle(message);
    await server.connect(serverSide);
    await clientSide.start();
    await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.0" },
    });
    await clientSide.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return client;
  }

  private handle(message: JSONRPCMessage): void {
    const record = message as unknown as {
      id?: number;
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    };
    if (record.id === undefined) return;
    const pending = this.pending.get(record.id);
    if (!pending) return;
    this.pending.delete(record.id);
    pending.resolve(record as unknown as Record<string, unknown>);
  }

  async rawRequest(method: string, params?: Record<string, unknown>): Promise<RpcResponse> {
    const id = this.nextId++;
    const response = new Promise<Record<string, unknown>>((resolve, reject) =>
      this.pending.set(id, { resolve, reject }),
    );
    await this.transport.send({ jsonrpc: "2.0", id, method, params } as JSONRPCMessage);
    return (await response) as RpcResponse;
  }

  async request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.rawRequest(method, params);
    if (response.error) throw new Error(`${method}: ${response.error.message}`);
    return response.result ?? {};
  }

  async listTools(): Promise<Record<string, unknown>[]> {
    const result = await this.request("tools/list");
    return result.tools as Record<string, unknown>[];
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolCallResult> {
    return (await this.request("tools/call", { name, arguments: args })) as unknown as ToolCallResult;
  }

  async close(): Promise<void> {
    await this.transport.close();
  }
}

export interface ToolCallResult {
  isError?: boolean;
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  structuredContent?: Record<string, unknown>;
}
