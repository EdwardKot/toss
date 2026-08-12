import { readdir } from "node:fs/promises";

const files = await readdir(new URL("../dist/web/", import.meta.url));
const forbidden = files.filter((file) => file.endsWith(".map") || file.includes(".test."));
const required = ["app.js", "index.html", "style.css"];
const missing = required.filter((file) => !files.includes(file));

if (forbidden.length > 0 || missing.length > 0) {
  throw new Error(`Invalid production output: forbidden=${forbidden.join(",")} missing=${missing.join(",")}`);
}
