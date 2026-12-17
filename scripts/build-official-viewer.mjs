// Kurulu SuperSplat viewer paketinden markasiz local runtime build'i uretir.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { css, html, js } from "@playcanvas/supersplat-viewer";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = path.join(rootDir, "downloads", "supersplat-viewer");
const bootstrapFile = path.join(rootDir, "viewer-runtime", "bootstrap.js");
const inlineModulePattern = /<script type="module">[\s\S]*?<\/script>/g;
const inlineModules = html.match(inlineModulePattern) || [];

if (inlineModules.length !== 2) {
  throw new Error("Resmi viewer HTML yapisi beklenmedik bicimde degisti.");
}

const productHtml = html
  .replace("<title>SuperSplat Viewer</title>", "<title>3D Viewer</title>")
  .replace(inlineModules[0], '<script type="module" src="./bootstrap.js"></script>')
  .replace(inlineModules[1], "")
  .replace('<base href="">', "")
  .replace(/ on(?:pointerdown|wheel)="event\.stopPropagation\(\)"/g, "")
  .replace(
    /<!-- SuperSplat Branding -->[\s\S]*?<\/a>/,
    '<span id="viewerBranding" class="hidden" hidden aria-hidden="true"></span>'
  )
  .replace(
    /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="20" height="20" viewBox="0 0 32 32">[\s\S]*?#supersplatIcon[\s\S]*?<\/svg>/,
    ""
  )
  .replace(
    '<span class="title-name">SuperSplat Viewer</span>',
    '<span class="title-name">3D Viewer</span>'
  );

if (/SuperSplat|supersplatIcon/.test(productHtml)) {
  throw new Error("Viewer arayuzunde upstream marka kaldi.");
}

const productCss = css + String.raw`

/* Product shell overrides: keep the MIT viewer controls without visible upstream branding. */
#viewerBranding,
#viewerTitle > svg,
#viewerTitle .title-version {
    display: none !important;
}

#viewerTitle {
    pointer-events: none;
    text-decoration: none;
}

#viewerTitle .title-name {
    color: #f6f7f2;
}
`;

await mkdir(outputDir, { recursive: true });
const bootstrap = await readFile(bootstrapFile, "utf8");
await Promise.all([
  writeFile(path.join(outputDir, "index.html"), productHtml, "utf8"),
  writeFile(path.join(outputDir, "index.css"), productCss, "utf8"),
  writeFile(path.join(outputDir, "index.js"), js, "utf8"),
  writeFile(path.join(outputDir, "bootstrap.js"), bootstrap, "utf8"),
  writeFile(
    path.join(outputDir, "LICENSE"),
    "SuperSplat Viewer is distributed under the MIT License. See @playcanvas/supersplat-viewer in node_modules for the complete license text.\n",
    "utf8"
  )
]);

console.log("Resmi viewer runtime hazir: " + outputDir);
