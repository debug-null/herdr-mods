// Herdr 0.1.17 link handler: Cmd+click any .md path in a local or remote terminal
// to render it in a Markdown preview pane (with Cmd+F in-doc search) beside the terminal!
import { home, panes, run } from "herdr";

function resolvePath(raw, cwd, isRemote) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (s.startsWith("file://")) {
    try { s = decodeURIComponent(s.replace(/^file:\/\/(localhost)?/, "")); } catch {}
  }
  s = s.replace(/:\d+(?::\d+)?$/, "").replace(/#.*$/, "");
  if (s.startsWith("~/")) {
    if (!isRemote) return `${home()}${s.slice(1)}`;
    return null;
  }
  if (s.startsWith("/")) return s;
  if (cwd) return `${String(cwd).replace(/\/+$/, "")}/${s.replace(/^\.\//, "")}`;
  return null;
}

export function handleLink(click) {
  const { link, source } = click || {};
  const machine = source?.machine || null;
  const file = (!machine && link?.path) || resolvePath(link?.raw, source?.cwd, Boolean(machine));
  if (!file) return "pass";

  const inTab = Boolean(source?.pane && panes().some((p) => p.pane === source.pane));
  if (inTab) {
    run("pane.split", {
      direction: "right",
      pane: source.pane,
      mod: "md-preview",
      props: { file, on: machine },
    });
  } else {
    const name = file.split("/").pop() || "Markdown";
    run("tab.new", {
      name: name.slice(0, 20),
      mod: "md-preview",
      props: { file, on: machine },
      focus: true,
    });
  }
  return "handled";
}
