// Renders docs/architecture.puml to docs/architecture.svg on a white background.
// PlantUML 1.2020 ignores `skinparam backgroundColor` in SVG output, so a full-size white
// rectangle is added behind the diagram here.
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"

const svgPath = "docs/architecture.svg"
execFileSync("plantuml", ["-tsvg", "docs/architecture.puml"], { stdio: "inherit" })

// PlantUML writes \r\n into the diagram source it embeds; keep LF so re-renders diff cleanly.
let svg = readFileSync(svgPath, "utf8").replace(/\r\n?/g, "\n")
const open = svg.match(/<svg[^>]*>/)?.[0]
if (!open) throw new Error(`${svgPath}: no <svg> tag`)
const withStyle = /style="/.test(open)
  ? open.replace(/style="([^"]*)"/, (_, css) => `style="${css.replace(/;?$/, ";")}background:#FFFFFF;"`)
  : open.replace(/>$/, ' style="background:#FFFFFF;">')
svg = svg.replace(open, `${withStyle}<rect x="0" y="0" width="100%" height="100%" fill="#FFFFFF"/>`)
writeFileSync(svgPath, svg)
console.log(`${svgPath}: rendered on a white background`)
