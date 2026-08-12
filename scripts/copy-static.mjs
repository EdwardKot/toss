import { cp, mkdir } from "node:fs/promises";

const target = process.argv[2] ?? "dist";
if (target !== "dist" && target !== ".test-dist") {
  throw new Error("Unsupported build target");
}

const destination = new URL(`../${target}/web/`, import.meta.url);
const source = new URL("../src/web/", import.meta.url);

await mkdir(destination, { recursive: true });

for (const file of ["index.html", "style.css", "favicon.svg"]) {
  await cp(new URL(file, source), new URL(file, destination));
}
