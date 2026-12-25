import { App } from "holon-sh/app";
import type { File } from "holon-sh/ext/files";

export const press = new App({ name: "com.example/press", version: "0.1.0", description: "A press" });

/** Print a page. */
export const print = press.fn.read((input: { padding?: string }): File => new Blob([]));
