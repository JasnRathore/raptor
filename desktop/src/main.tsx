import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./index.css";

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);

// An app window, not a web page: no browser menu (text fields keep theirs for copy and paste), reload, find or print.
window.addEventListener("contextmenu", (e) => {
  if (!(e.target as Element).closest("input, textarea")) e.preventDefault();
});
window.addEventListener("keydown", (e) => {
  const key = e.key.toLowerCase();
  if (["f3", "f5", "f7"].includes(key) || ((e.ctrlKey || e.metaKey) && ["r", "f", "g", "p", "j", "u"].includes(key))) e.preventDefault();
}, true);
