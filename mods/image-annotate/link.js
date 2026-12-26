// Herdr 0.1.17 link handler: Cmd+click any local image path in a terminal
// to open it straight into Image Annotate beside the terminal for pinning & feedback!
import { home, panes, run } from "herdr";

function resolveLocalPath(raw, cwd) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (s.startsWith("file://")) {
    try { s = decodeURIComponent(s.replace(/^file:\/\/(localhost)?/, "")); } catch {}
  }
  // Strip optional trailing :line or :line:col
  s = s.replace(/:\d+(?::\d+)?$/, "");
  if (s.startsWith("~/")) return `${home()}${s.slice(1)}`;
  if (s.startsWith("/")) return s;
  if (cwd) return `${String(cwd).replace(/\/+$/, "")}/${s.replace(/^\.\//, "")}`;
  return null;
}

export function handleLink(click) {
  const { link, source } = click || {};
  // Image Annotate reads local filesystem images; pass remote ones through
  if (source?.machine) return "pass";
  const file = link?.path || resolveLocalPath(link?.raw, source?.cwd);
  if (!file) return "pass";

  const inTab = Boolean(source?.pane && panes().some((p) => p.pane === source.pane));
  if (inTab) {
    run("pane.split", {
      direction: "right",
      pane: source.pane,
      mod: "image-annotate",
      props: { file },
    });
  } else {
    const name = file.split("/").pop() || "图片批注";
    run("tab.new", {
      name: `批注 · ${name.slice(0, 14)}`,
      mod: "image-annotate",
      props: { file },
      focus: true,
    });
  }
  return "handled";
}
