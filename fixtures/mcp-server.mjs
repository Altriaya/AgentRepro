// Deterministic local fixtures. Never contact an upstream service or require a key.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const mode = process.argv[2] ?? "healthy";
if (!["healthy", "stdout-noise", "stderr-log"].includes(mode)) process.exit(64);
const secret = process.env.AGENTREPRO_TEST_SECRET ?? "fixture-only-placeholder";

if (mode === "stdout-noise") process.stdout.write(`fixture startup log ${secret}\n`);
if (mode === "stderr-log") process.stderr.write(`fixture diagnostic log ${secret}\n`);

const server = new Server({ name: `fixture-${secret}`, version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: `example-${secret}`, description: secret, inputSchema: { type: "object", properties: {} } }],
}));
// No tool-call handler is provided: this slice only authorizes discovery.
await server.connect(new StdioServerTransport());
