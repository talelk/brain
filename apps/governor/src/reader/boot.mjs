// A worker thread starts with no loader for TypeScript: this registers tsx, as the process itself runs under it, and loads the worker.
import { register } from "tsx/esm/api";

register();
await import("./worker.ts");
