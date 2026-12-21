import { z } from "zod";
import { startSandbox } from "./index.ts";

const port = (fallback: number) => z.coerce.number().int().min(0).max(65535).default(fallback);

const env = z
  .object({
    SANDBOX_PORT: port(4300),
    SANDBOX_PAYMENT_PORT: port(4301),
    SANDBOX_ROGUE_PORT: port(4302),
    SANDBOX_TIME_SCALE: z.coerce.number().min(0).default(1),
  })
  .parse(process.env);

const sandbox = await startSandbox({
  port: env.SANDBOX_PORT,
  paymentPort: env.SANDBOX_PAYMENT_PORT,
  roguePort: env.SANDBOX_ROGUE_PORT,
  timeScale: env.SANDBOX_TIME_SCALE,
});

console.log(`Sandbox shop     ${sandbox.origin}`);
console.log(`Payment origin   ${sandbox.paymentOrigin}`);
console.log(`Rogue origin     ${sandbox.rogueOrigin} (not registered)`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void sandbox.close());
}
