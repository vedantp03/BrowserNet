// Loaded into the console before anything else. Its input is a pipe that nobody writes to, and that ends when the
// program that started it is gone, even when that one had no chance to say so.
import { isMainThread } from "node:worker_threads";

if (isMainThread) process.stdin.once("close", () => process.exit(1)).resume().unref();
