import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");

const common = {
  bundle: true,
  platform: "browser",
  logLevel: "info",
};

async function build() {
  await esbuild.build({
    ...common,
    entryPoints: ["src/background.ts"],
    outfile: "dist/background.js",
    format: "esm",
  });
  await esbuild.build({
    ...common,
    entryPoints: ["src/content.ts"],
    outfile: "dist/content.js",
    format: "iife",
  });
  await esbuild.build({
    ...common,
    entryPoints: ["src/inject-main.ts"],
    outfile: "dist/inject-main.js",
    format: "iife",
  });
  await esbuild.build({
    ...common,
    entryPoints: ["src/popup.ts"],
    outfile: "dist/popup.js",
    format: "esm",
  });
}

if (watch) {
  const ctxs = await Promise.all([
    esbuild.context({
      ...common,
      entryPoints: ["src/background.ts"],
      outfile: "dist/background.js",
      format: "esm",
    }),
    esbuild.context({
      ...common,
      entryPoints: ["src/content.ts"],
      outfile: "dist/content.js",
      format: "iife",
    }),
    esbuild.context({
      ...common,
      entryPoints: ["src/inject-main.ts"],
      outfile: "dist/inject-main.js",
      format: "iife",
    }),
    esbuild.context({
      ...common,
      entryPoints: ["src/popup.ts"],
      outfile: "dist/popup.js",
      format: "esm",
    }),
  ]);
  await Promise.all(ctxs.map((c) => c.watch()));
} else {
  await build();
}
