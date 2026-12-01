import { createConnection } from "node:net";
import { DISCOVERY_LIMITS } from "../policy/budget.js";

// The private socket carries Inspector's requests verbatim. In the other
// direction a stream byte and uint32 length preserve the target's two streams.
const path = process.argv[2];
if (process.argv.length !== 3 || !path || !/^\/tmp\/agentrepro-b1-[A-Za-z0-9]{6}\/wire\.sock$/.test(path)) process.exitCode = 64;
else {
  const socket = createConnection(path);
  process.stdin.on("error", () => socket.destroy());
  process.stdout.on("error", () => socket.destroy());
  process.stderr.on("error", () => socket.destroy());
  process.stdin.pipe(socket);
  try {
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    for await (const chunk of socket) {
      pending = Buffer.concat([pending, chunk as Buffer]);
      while (pending.length >= 5) {
        const stream = pending[0];
        const size = pending.readUInt32BE(1);
        if ((stream !== 1 && stream !== 2) || size > DISCOVERY_LIMITS.maxOutputBytes) throw new Error("Invalid relay frame.");
        if (pending.length < 5 + size) break;
        const output = stream === 1 ? process.stdout : process.stderr;
        const bytes = pending.subarray(5, 5 + size);
        pending = pending.subarray(5 + size);
        await new Promise<void>((resolve, reject) => output.write(bytes, error => error ? reject(error) : resolve()));
      }
    }
    if (pending.length) process.exitCode = 1;
  } catch { process.exitCode = 1; }
  finally { process.stdin.unpipe(socket); process.stdin.pause(); socket.destroy(); }
}
