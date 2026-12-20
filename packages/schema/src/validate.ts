// Usage: bun run validate <workspace.json>
import { validateWorkspace } from "./index";

const file = process.argv[2];
if (!file) {
  console.error("usage: bun run validate <workspace.json>");
  process.exit(2);
}
const errors = validateWorkspace(await Bun.file(file).json());
for (const e of errors.slice(0, 50)) console.log(e.path, "-", e.message);
console.log(`${errors.length} error(s)`);
process.exit(errors.length ? 1 : 0);
