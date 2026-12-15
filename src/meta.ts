// The project's name and version, from package.json only.
import pkg from "../package.json" with { type: "json" }

export const NAME = pkg.name
export const VERSION = pkg.version
