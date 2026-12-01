import { stat, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = process.cwd();
const dist = resolve(root, "dist");
await stat(resolve(dist, "index.html"));
await stat(resolve(dist, "assets"));
await stat(resolve(root, "server/cpanel/api/social-auth.php"));
await stat(resolve(root, "server/cpanel/api/.htaccess"));
const entry = resolve(dist, "index.html");
const html = await readFile(entry, "utf8");
const bridge = '<script defer src="/ai-room-visualizer/storefront-entry.js"></script>';
if (!html.includes(bridge)) {
  if (!html.includes("</head>")) throw new Error("Missing index head for visualizer bridge");
  await writeFile(entry, html.replace("</head>", bridge + "\\n</head>"), "utf8");
}
console.log("IDEA cPanel frontend package prepared in dist/. PHP APIs, MySQL data and routing remain host-managed and are never bundled into the frontend release.");
